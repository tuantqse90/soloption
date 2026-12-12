import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { ed25519 } from "@noble/curves/ed25519";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { type Connection, type Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";

import { describeFailure, type NetworkName } from "../node.js";
import { fromChainPrice, type KeyPair, type SignedPrice, toChainPrice, verifyMessage } from "../oracle/sign.js";
import { type Oracle, sourceLabel } from "../oracle/source.js";
import {
  claimAmount,
  entryNav,
  exposureOk,
  MIN_SHARES,
  protocolFee,
  quiet,
  reserveFor,
  resultAt,
  sharePrice,
  type Side,
} from "../protocol/math.js";
import {
  type AccountView,
  newNonce,
  type OpenArgs,
  type Params,
  type PositionView,
  type RequestView,
  type Solo,
  type VaultView,
} from "../protocol/solo.js";
import { Buckets, type Limits, NO_LIMITS, Window } from "./limits.js";
import { addSample, dayOf, performanceOf, readSamples, type Sample, SAMPLE_EVERY_MS } from "./performance.js";
import { DEFAULT_SCHEDULE, type Payout, payoutOf, type PayoutSchedule, volumes, withinBand } from "./payout.js";
import {
  AVATARS,
  type FeedEvent,
  type LeaderRow,
  type LeaderWindow,
  profileMessage,
  Social,
  SocialError,
  WINDOWS,
} from "./social.js";

// The operator service: it quotes prices, builds every transaction a client
// asks for, pays its fee, adds the oracle's signature, submits, and settles
// positions when they expire. Clients only ever sign.
//
// On Solana a transaction names its fee payer, and here that is always the
// operator: a trader needs no SOL at all. The operator signs as fee payer
// when it builds, so the transaction's id is known before the client signs.
// What a client's signature can be used for is fixed by the message it signs
// and by the program, not by this service.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type PositionState =
  | "sending"
  | "open"
  | "settling"
  | "won"
  | "lost"
  | "tie"
  | "refunded"
  | "failed";

/** A position as the API reports it. Amounts are strings in base units. */
export type ApiPosition = {
  /** The position account's address. */
  id: string;
  owner: string;
  feed: string;
  side: Side;
  stake: string;
  reserve: string;
  payout: string;
  strike: number;
  openedAt: number;
  expiry: number;
  state: PositionState;
  openTx: string;
  closeTx: string | null;
  closePrice: number | null;
  oneTap: boolean;
};

type Tracked = ApiPosition & {
  /** The position's account, as the chain will hold it once its transaction lands. */
  view?: PositionView;
  /** When its opening transaction was seen confirmed. */
  confirmedAt?: number;
  /** What a submitted settlement will make of it. */
  outcome?: { state: PositionState; closePrice: number | null };
  /** How many transactions closing it did not land. */
  missed?: number;
  /** The oracle has a price for its expiry: it can be settled. */
  priced?: boolean;
  /** It was reported as late. */
  alerted?: boolean;
};

export type Duration = { seconds: number; cutoff: number };

export type ServiceOptions = {
  solo: Solo;
  connection: Connection;
  /** The operator: pays every fee, settles, runs the faucet. */
  operator: Keypair;
  oracle: Oracle;
  oracleKey: KeyPair;
  networkName: NetworkName;
  durations: Duration[];
  /**
   * The keeper takes the protocol's fees out of the vault when they reach
   * this much (tUSD units), if the operator is the treasury. Left out, or 0:
   * it never does.
   */
  collectAt?: bigint;
  /** The expected time to a confirmation, reported to the UI. */
  blockTimeMs: number;
  /** How long a quote signed by a wallet is held. */
  quoteHoldMs: number;
  /** How long a wallet has to sign a transaction that is not a trade. */
  walletHoldMs: number;
  /** How long a read of the vault or of an account is shared between requests. */
  cacheMs: number;
  /** How often the chain is scanned for positions the service did not open. */
  scanMs: number;
  /** A priced position still open this long after its expiry is reported. */
  lateAfterMs: number;
  faucet: { tusd: bigint; everyMs: number };
  /** What a win pays, by a market's volume. Left out: the default schedule. */
  payout?: PayoutSchedule;
  /** Rationing of what the operator pays for. Left out: no limits. */
  limits?: Limits;
  /** A block explorer's transaction URL with `{tx}` where the id goes; null: none. */
  explorer: string | null;
  /**
   * When the instance was launched (POSIX ms). The first shares are minted one
   * for one, so the share price there is 1: the start of the vault's record.
   */
  launchedAt?: number;
  /** Where closed positions and the share price's record are kept between runs. */
  statePath: string;
  log?: (line: string) => void;
};

type Quote = {
  feed: string;
  side: Side;
  stake: bigint;
  reserve: bigint;
  strike: bigint;
  openedAt: number;
  expiry: number;
  /** After this the service no longer sends the trade. */
  until: number;
};

type Action =
  | { action: "account.fund"; amount: bigint; session: { key: string; expiry: number } }
  | { action: "account.withdraw"; amount: bigint | "all" }
  /** `fromAccount` of `amount` comes out of the trading account, the rest from the wallet. */
  | { action: "vault.deposit"; amount: bigint; fromAccount: bigint }
  /** Lock shares in a withdrawal request, paid after the delay. */
  | { action: "vault.withdraw"; shares: bigint }
  /** Take a request back; `request` is its id. */
  | { action: "vault.cancel"; request: string }
  /** Take a due request's payment now, at the exit price, signed by its owner. */
  | { action: "vault.claim"; request: string }
  | { action: "trade"; quote: Quote }
  | { action: "onetap"; quote: Quote };

type Draft = {
  id: string;
  spec: Action;
  owner: string;
  /** The transaction, signed by the operator as fee payer. */
  tx: Transaction;
  /** What the client signs: the transaction's message. */
  message: Buffer;
  /** The transaction's id: the operator's signature, base58. */
  txHash: string;
  lastValidBlockHeight: number;
  /** The key whose signature the client owes: the owner's, or the trading key's. */
  signer: string;
  expiresAt: number;
  positionId: string | null;
  /** For a trade: the position as the chain will hold it. */
  view?: PositionView;
  /** For a withdrawal request: from when it can be paid. */
  claimableAt?: number;
};

type Watch =
  | { kind: "open"; positionId: string }
  | { kind: "settle"; positionIds: string[] }
  | { kind: "pay"; owners: string[]; requests: string[] }
  | { kind: "collect"; amount: bigint }
  | { kind: "other"; owner: string | null };

/** A transaction on its way to a block. */
type Pending = {
  signature: string;
  raw: Buffer;
  lastValidBlockHeight: number;
  submittedAt: number;
  resentAt: number;
  watch: Watch;
};

/** A withdrawal request as the API reports it. */
export type ApiRequest = {
  id: string;
  shares: string;
  /** What it would be paid now: its part of the vault's free funds. */
  value: string;
  claimableAt: number;
  state: "waiting" | "due";
};

export type Listener = {
  owner: string | null;
  address: string | null;
  send: (event: string, data: unknown) => void;
};

/** Positions settled in one transaction: each brings an Ed25519 proof of its price. */
const MAX_BATCH = 3;
/** Settlement transactions sent in one round of the keeper. */
const MAX_SETTLEMENTS = 4;
/** Withdrawal requests paid in one transaction. */
const MAX_PAYMENTS = 4;
/** A request is paid this long after it is due, by the chain's clock. */
const DUE_MARGIN_MS = 1_000;
/** After this many failed payments the keeper leaves a request to its owner. */
const MAX_PAY_FAILURES = 3;
/** A trade stops being sent this long before its quote would be too old for the program. */
const QUOTE_MARGIN_MS = 10_000;
/** The longest a trade is sent after its quote: a transaction's blockhash lives about a minute. */
const TRADE_TTL_MS = 45_000;
/** Closed positions kept, in memory and between runs: a few days of them. */
const HISTORY_LIMIT = 2_000;
/** A signed profile change is taken this long after it was signed, and no later. */
const PROFILE_FRESH_MS = 600_000;
/** How far back `GET /v1/prices` goes: what the chart can be dragged through. */
export const PRICE_HISTORY_SECONDS = 21_600;
/** A transaction not confirmed yet is sent again this often: a public RPC forgets. */
const RESEND_MS = 4_000;
/** How long the chain's block height and clock are trusted between reads. */
const CLOCK_MS = 15_000;

const SIGNATURE_HEX = /^[0-9a-f]{128}$/;

/** A Solana address (a 32-byte public key in base58), or null. */
export function addressOf(input: unknown): string | null {
  if (typeof input !== "string" || input.length < 32 || input.length > 44) return null;
  try {
    return new PublicKey(input.trim()).toBase58();
  } catch {
    return null;
  }
}

/** The owner a request names; refused unless it is an address. */
export function ownerOf(input: unknown, code = "BAD_OWNER"): string {
  const address = addressOf(input);
  if (address === null) throw new ApiError(400, code, "A Solana address is needed: a public key in base58");
  return address;
}

/**
 * Until when a trade's transaction may be sent: a little short of how old the
 * program lets its quote be (`max_quote_age_ms`), never longer than a
 * blockhash lives, and never past the end of its round.
 */
export function tradeUntil(now: number, expiry: number, maxQuoteAgeMs: number): number {
  return Math.min(now + Math.min(TRADE_TTL_MS, maxQuoteAgeMs - QUOTE_MARGIN_MS), expiry - 1_000);
}

/** The expiry a trade placed now gets: the next round end at least `cutoff` away. */
export function expiryFor(now: number, duration: Duration): number {
  const period = duration.seconds * 1000;
  return Math.ceil((now + duration.cutoff * 1000) / period) * period;
}

function amount(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !/^[0-9]{1,30}$/.test(value)) {
    throw new ApiError(400, "BAD_AMOUNT", `${name} must be a whole number of base units`);
  }
  const parsed = BigInt(value);
  if (parsed <= 0n) throw new ApiError(400, "BAD_AMOUNT", `${name} must be more than zero`);
  return parsed;
}

/** tUSD units as a figure for the log: 12.50. */
function money(units: bigint): string {
  return `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Service {
  private readonly positions = new Map<string, Tracked>();
  private readonly drafts = new Map<string, Draft>();
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<Listener>();
  private readonly faucetAt = new Map<string, number>();
  private readonly limits: Limits;
  private readonly faucetGrants: Window;
  private readonly faucetClients: Window;
  private readonly taps: Buckets;
  private queue: Promise<unknown> = Promise.resolve();
  private params!: Params;
  private paused = false;
  private treasury = "";
  private paramsAt = 0;
  private lastScan = 0;
  private batch = MAX_BATCH;
  private readonly operatorAddress: string;
  /** The protocol's fees this service took out of the vault, in all. */
  private feesCollected = 0n;
  /** A collection is on its way to a block: one at a time. */
  private collecting = false;
  private readonly log: (line: string) => void;
  /** The share price over time, oldest first. */
  private sharePrices: Sample[] = [];
  /** How often the keeper failed to pay a withdrawal request, by its id. */
  private readonly payFailures = new Map<string, number>();
  /** Requests a payment is on its way for. */
  private readonly paying = new Set<string>();
  /** Names, the feed everybody sees, and the leaderboard. */
  social = new Social();
  private readonly profileChanges = new Window(6, 3_600_000);
  private readonly schedule: PayoutSchedule;
  /** What the open pages were last told of each market's rate. */
  private readonly payoutsSent = new Map<string, string>();
  // Reads shared between requests for a moment.
  private vaultCache: { at: number; value: Promise<VaultView> } | null = null;
  private requestsCache: { at: number; value: Promise<RequestView[]> } | null = null;
  private readonly accountCache = new Map<string, { at: number; value: Promise<AccountView | null> }>();
  private blockhash: { at: number; value: Promise<{ blockhash: string; lastValidBlockHeight: number }> } | null = null;
  private height: { at: number; value: number } | null = null;
  /** The chain's clock less ours: what the program's time checks see. */
  private clock: { at: number; offset: number } | null = null;
  private tip = { slot: 0, time: 0, at: 0 };
  private operatorLamportsCache: { at: number; value: bigint } | null = null;

  private constructor(private readonly options: ServiceOptions) {
    this.log = options.log ?? (() => {});
    this.limits = options.limits ?? NO_LIMITS;
    this.schedule = options.payout ?? DEFAULT_SCHEDULE;
    this.faucetGrants = new Window(this.limits.faucetPerHour, 3_600_000);
    this.faucetClients = new Window(this.limits.faucetPerClient, 3_600_000);
    this.taps = new Buckets(this.limits.tapBurst, this.limits.tapRefillMs);
    this.operatorAddress = options.operator.publicKey.toBase58();
  }

  static async create(options: ServiceOptions): Promise<Service> {
    const service = new Service(options);
    await service.refreshParams(true);
    service.loadState();
    service.anchorSharePrices();
    await service.scan();
    service.publishPayouts();
    options.oracle.onPrice((feed, point) => {
      service.broadcast("price", { feed, price: point.price, t: point.t });
    });
    return service;
  }

  private get solo(): Solo {
    return this.options.solo;
  }

  private get connection(): Connection {
    return this.options.connection;
  }

  /**
   * Run one thing at a time: a build must see the drafts before it, and the
   * keeper must not settle what a request is about to change.
   */
  private locked<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  private async refreshParams(force = false): Promise<void> {
    if (!force && Date.now() - this.paramsAt < 60_000) return;
    const config = await this.solo.fetchConfig();
    if (config === null) throw new Error("The market is not initialised on this chain");
    this.params = config.params;
    this.paused = config.paused;
    this.treasury = config.treasury;
    this.paramsAt = Date.now();
  }

  // ------------------------------------------------------------ chain reads

  private vaultView(): Promise<VaultView> {
    const now = Date.now();
    if (this.vaultCache === null || now - this.vaultCache.at > this.options.cacheMs) {
      const value = this.solo.fetchVault();
      this.vaultCache = { at: now, value };
      value.catch(() => {
        if (this.vaultCache?.value === value) this.vaultCache = null;
      });
    }
    return this.vaultCache.value;
  }

  private requests(): Promise<RequestView[]> {
    const now = Date.now();
    if (this.requestsCache === null || now - this.requestsCache.at > Math.max(this.options.cacheMs * 3, 2_000)) {
      const value = this.solo.fetchRequests();
      this.requestsCache = { at: now, value };
      value.catch(() => {
        if (this.requestsCache?.value === value) this.requestsCache = null;
      });
    }
    return this.requestsCache.value;
  }

  private account(owner: string): Promise<AccountView | null> {
    const now = Date.now();
    const cached = this.accountCache.get(owner);
    if (cached !== undefined && now - cached.at <= this.options.cacheMs) return cached.value;
    const value = this.solo.fetchAccount(owner);
    this.accountCache.set(owner, { at: now, value });
    value.catch(() => this.accountCache.delete(owner));
    return value;
  }

  /** Forget what was read: something of ours just changed the chain. */
  private touched(owner: string | null = null): void {
    this.vaultCache = null;
    this.requestsCache = null;
    this.operatorLamportsCache = null;
    if (owner !== null) this.accountCache.delete(owner);
  }

  /** A recent blockhash. A transaction built on it can land for about a minute. */
  private latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const now = Date.now();
    if (this.blockhash === null || now - this.blockhash.at > 2_000) {
      const value = this.connection.getLatestBlockhash("confirmed");
      this.blockhash = { at: now, value };
      value.catch(() => {
        if (this.blockhash?.value === value) this.blockhash = null;
      });
    }
    return this.blockhash.value;
  }

  /** The chain's clock (POSIX ms), from a reading at most a few seconds old. */
  private async chainTime(): Promise<number> {
    const now = Date.now();
    if (this.clock === null || now - this.clock.at > CLOCK_MS) {
      const chain = await this.solo.chainTime();
      this.clock = { at: Date.now(), offset: chain - Date.now() };
    }
    return Date.now() + this.clock.offset;
  }

  /**
   * Has the operator's SOL run down to what it keeps for settlements and
   * refunds? Then it stops paying for anything a stranger can ask for.
   */
  private async operatorLow(): Promise<boolean> {
    if (this.limits.reserve <= 0n) return false;
    return (await this.operatorLamports()) < this.limits.reserve;
  }

  /** The SOL the operator holds: what pays for every transaction. */
  async operatorLamports(): Promise<bigint> {
    const now = Date.now();
    if (this.operatorLamportsCache === null || now - this.operatorLamportsCache.at > 10_000) {
      const value = BigInt(await this.connection.getBalance(this.options.operator.publicKey, "confirmed"));
      this.operatorLamportsCache = { at: now, value };
    }
    return this.operatorLamportsCache.value;
  }

  // ------------------------------------------------------------------ state

  private loadState(): void {
    if (!existsSync(this.options.statePath)) return;
    try {
      const saved = JSON.parse(readFileSync(this.options.statePath, "utf-8")) as {
        closed?: ApiPosition[];
        sharePrices?: unknown;
        social?: unknown;
        feesCollected?: unknown;
      };
      if (typeof saved.feesCollected === "string" && /^[0-9]+$/.test(saved.feesCollected)) {
        this.feesCollected = BigInt(saved.feesCollected);
      }
      for (const position of saved.closed ?? []) this.positions.set(position.id, position);
      this.sharePrices = readSamples(saved.sharePrices);
      this.social = Social.from(saved.social);
      // A record from before there was a leaderboard: build it from the trades.
      if (saved.social === undefined) this.social.replay(saved.closed ?? []);
    } catch {
      // A broken state file only loses history.
    }
  }

  /** Start the share price's record at the launch, where the price was 1. */
  private anchorSharePrices(): void {
    const launchedAt = this.options.launchedAt;
    if (launchedAt === undefined || !Number.isFinite(launchedAt)) return;
    const first = this.sharePrices[0];
    if (first === undefined || first[0] > launchedAt) this.sharePrices.unshift([launchedAt, 1]);
  }

  /** Note the share price now and then, for the vault's APY. */
  private async sampleSharePrice(now: number): Promise<void> {
    const last = this.sharePrices[this.sharePrices.length - 1];
    if (last !== undefined && now - last[0] < SAMPLE_EVERY_MS) return;
    const vault = await this.vaultView();
    const price = sharePrice(vault.liquid + vault.reserved, vault.shares);
    if (addSample(this.sharePrices, now, price)) this.saveState();
  }

  private saveState(): void {
    const done = [...this.positions.values()].filter((p) => ["won", "lost", "tie", "refunded"].includes(p.state));
    // The oldest go, from memory too: a service that runs for weeks keeps days.
    for (const old of done.slice(0, Math.max(0, done.length - HISTORY_LIMIT))) this.positions.delete(old.id);
    const closed = done.slice(-HISTORY_LIMIT).map((p) => this.publicPosition(p));
    try {
      mkdirSync(dirname(this.options.statePath), { recursive: true });
      writeFileSync(
        this.options.statePath,
        JSON.stringify({
          closed,
          sharePrices: this.sharePrices,
          social: this.social.toJSON(),
          feesCollected: this.feesCollected.toString(),
        }),
      );
    } catch (error) {
      this.log(`Could not save history: ${describe(error)}`);
    }
  }

  private publicPosition(p: Tracked): ApiPosition {
    const { view: _view, confirmedAt: _at, outcome: _outcome, missed: _missed, priced: _priced, alerted: _alerted, ...rest } = p;
    return rest;
  }

  // ----------------------------------------------------------------- events

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private broadcast(event: string, data: unknown): void {
    for (const listener of this.listeners) listener.send(event, data);
  }

  /** Tell everybody what just happened. */
  private announce(event: FeedEvent | null): void {
    if (event !== null) this.broadcast("feed", event);
  }

  private changed(position: Tracked): void {
    const data = this.publicPosition(position);
    for (const listener of this.listeners) {
      if (listener.owner === position.owner) listener.send("position", data);
    }
  }

  /** Owners whose funds are being reported, and whether they moved again meanwhile. */
  private readonly reporting = new Map<string, { again: boolean }>();

  /**
   * Tell an owner's listeners their funds changed, and everyone the vault did.
   * One report at a time per owner: taps follow each other faster than a
   * report takes, and reports run side by side could arrive out of order and
   * leave an older balance on screen. A change during a report runs it again,
   * so the last one sent is always newer than the last change.
   */
  private async fundsChanged(owner: string | null): Promise<void> {
    this.touched(owner);
    const key = owner ?? "";
    const running = this.reporting.get(key);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const state = { again: false };
    this.reporting.set(key, state);
    try {
      do {
        state.again = false;
        this.touched(owner);
        const mine = [...this.listeners].filter((l) => owner !== null && l.owner === owner);
        if (mine.length > 0 && owner !== null) {
          const balance = await this.balance(owner, owner);
          for (const listener of mine) listener.send("balance", balance);
        }
        // The owner's listeners get the vault with their share and their
        // requests; everyone else the vault alone.
        const shared = await this.vault();
        const own = mine.length > 0 && owner !== null ? await this.vault(owner) : shared;
        for (const listener of this.listeners) listener.send("vault", mine.includes(listener) ? own : shared);
      } while (state.again);
    } catch (error) {
      this.log(`Could not report funds: ${describe(error)}`);
    } finally {
      this.reporting.delete(key);
    }
  }

  // ---------------------------------------------------------------- payouts

  /**
   * What a win pays on each market now: by the stakes of its last hour (see
   * payout.ts), and never outside the band the program holds a reserve to.
   */
  private payouts(now = Date.now()): Map<string, Payout> {
    const p = this.params;
    const band = (bps: number) => withinBand(bps, p.payoutMinBps, p.payoutMaxBps);
    const traded = volumes(this.positions.values(), now, this.schedule.windowMs);
    const all = new Map<string, Payout>();
    for (const feed of this.options.oracle.feeds) {
      const free = payoutOf(this.schedule, traded.get(feed.id) ?? 0n);
      const payoutBps = band(free.payoutBps);
      // A step the band cuts off is no step.
      const next =
        free.next !== null && band(free.next.payoutBps) > payoutBps
          ? { payoutBps: band(free.next.payoutBps), volume: free.next.volume }
          : null;
      all.set(feed.id, { payoutBps, volume: free.volume, next });
    }
    return all;
  }

  private static payoutView(payout: Payout) {
    return {
      payoutBps: payout.payoutBps,
      volume: payout.volume.toString(),
      next:
        payout.next === null ? null : { payoutBps: payout.next.payoutBps, volume: payout.next.volume.toString() },
    };
  }

  /** Tell the open pages which market's rate, or the volume behind it, changed. */
  private publishPayouts(now = Date.now()): void {
    for (const [feed, payout] of this.payouts(now)) {
      const view = Service.payoutView(payout);
      const key = JSON.stringify(view);
      const before = this.payoutsSent.get(feed);
      if (before === key) continue;
      this.payoutsSent.set(feed, key);
      if (before !== undefined) this.broadcast("payout", { feed, ...view });
    }
  }

  // ------------------------------------------------------------------ reads

  config() {
    const { solo, oracle } = this.options;
    const p = this.params;
    const payouts = this.payouts();
    const band = (bps: number) => withinBand(bps, p.payoutMinBps, p.payoutMaxBps);
    const simulated = oracle.source.label === "Simulated";
    return {
      network: this.options.networkName,
      explorer: this.options.explorer,
      priceSource: oracle.source.label,
      oracle: this.options.oracleKey.publicKey,
      /** Who pays the fee of every transaction: nobody else needs SOL. */
      feePayer: this.operatorAddress,
      tusd: { mint: solo.stableMint.toBase58(), decimals: 6 },
      program: {
        id: solo.programId.toBase58(),
        config: solo.config.toBase58(),
        vault: solo.vault.toBase58(),
        shareMint: solo.shareMint.toBase58(),
      },
      settings: { paused: this.paused },
      params: {
        payoutMinBps: p.payoutMinBps,
        payoutMaxBps: p.payoutMaxBps,
        minStake: p.minStake.toString(),
        maxStake: p.maxStake.toString(),
        maxExposureBps: p.maxExposureBps,
        minLeadMs: p.minLeadMs,
        maxDurationMs: p.maxDurationMs,
        maxQuoteAgeMs: p.maxQuoteAgeMs,
        refundDelayMs: p.refundDelayMs,
        withdrawDelayMs: p.withdrawDelayMs,
        autoPayMaxBps: p.autoPayMaxBps,
        // The protocol's part of every stake, set aside in the vault when a
        // position opens, and the key that may take it out.
        protocolFeeBps: p.protocolFeeBps,
        treasury: this.treasury,
      },
      feeds: oracle.feeds.map((f) => ({
        id: f.id,
        name: f.name,
        group: f.group,
        decimals: f.decimals,
        ...(f.image ? { image: f.image } : {}),
        // Where this market's price is read, said as it is.
        source: sourceLabel(f, simulated),
        ...Service.payoutView(payouts.get(f.id)!),
      })),
      // How a market's rate follows its volume: `quietBps` with nothing
      // traded in the window, `busyBps` from `fullVolume` on.
      payout: {
        quietBps: band(this.schedule.quietBps),
        busyBps: band(this.schedule.busyBps),
        stepBps: this.schedule.stepBps,
        fullVolume: this.schedule.fullVolume.toString(),
        windowMs: this.schedule.windowMs,
      },
      durations: this.options.durations,
      quoteHoldMs: this.options.quoteHoldMs,
      // The operator pays every fee, so the faucet gives no SOL: none is needed.
      faucet: { tusd: this.options.faucet.tusd.toString(), sol: null },
      blockTimeMs: this.options.blockTimeMs,
      /** The pictures a profile can wear. */
      avatars: [...AVATARS],
      // From signing a withdrawal request to its payment being due, at most:
      // the time the request has to land, then the notice.
      withdrawWaitMs: this.options.walletHoldMs + 5_000 + p.withdrawDelayMs,
    };
  }

  async health() {
    const now = Date.now();
    if (now - this.tip.at > 2_000) {
      const slot = await this.connection.getSlot("confirmed");
      this.tip = { slot, time: now, at: now };
    }
    return {
      ok: true,
      network: this.options.networkName,
      tip: { slot: this.tip.slot, time: this.tip.time },
      // Priced positions waiting to be closed. `late` should be 0: more means
      // settlements are not landing.
      settlement: this.lateness(now),
    };
  }

  prices(feed: string, seconds: number) {
    if (this.options.oracle.feed(feed) === undefined) {
      throw new ApiError(404, "NO_FEED", `Unknown feed ${feed}`);
    }
    const points = this.options.oracle.series(feed, Math.min(Math.max(seconds, 1), PRICE_HISTORY_SECONDS));
    return { feed, points: points.map((p) => [p.t, p.price]) };
  }

  /** Stakes of one-tap trades built and not landed yet: spoken for, not available. */
  private held(owner: string, now: number): bigint {
    let held = 0n;
    for (const draft of this.drafts.values()) {
      if (draft.owner === owner && draft.spec.action === "onetap" && now <= draft.expiresAt) {
        held += draft.spec.quote.stake;
      }
    }
    return held;
  }

  async balance(owner: string, address?: string) {
    const now = Date.now();
    const holdings = await this.solo.fetchHoldings(owner);
    // On Solana the owner is the address: `address` only says that the
    // wallet's own funds are wanted too.
    const wallet =
      address !== undefined && addressOf(address) === owner
        ? { tusd: holdings.tusd.toString(), lamports: holdings.lamports.toString() }
        : null;
    // Without this, a balance reported between two quick taps would give back
    // on screen the stake the second tap has just taken.
    const held = this.held(owner, now);
    const inAccount = holdings.account?.tusd ?? 0n;
    const account = holdings.account;
    return {
      wallet,
      account: {
        tusd: (inAccount > held ? inAccount - held : 0n).toString(),
        session:
          account !== null && account.sessionExpiry > now
            ? { key: account.session, expiry: account.sessionExpiry }
            : null,
      },
      shares: (wallet === null ? 0n : holdings.shares).toString(),
    };
  }

  listPositions(owner: string) {
    const mine = [...this.positions.values()].filter((p) => p.owner === owner);
    const live = (p: Tracked) => p.state === "sending" || p.state === "open" || p.state === "settling";
    return {
      open: mine.filter(live).map((p) => this.publicPosition(p)),
      closed: mine
        .filter((p) => !live(p) && p.state !== "failed")
        .sort((a, b) => b.expiry - a.expiry)
        .slice(0, 100)
        .map((p) => this.publicPosition(p)),
    };
  }

  /**
   * The vault, and with an address that wallet's share of it. Three prices:
   * what the vault reports (`sharePrice`), what a deposit pays (`entryPrice`,
   * open positions counted as won) and what a withdrawal is paid (`exitPrice`,
   * open positions counted as lost).
   */
  async vault(address?: string) {
    const vault = await this.vaultView();
    const { liquid, shares, reserved } = vault;
    const nav = liquid + reserved;
    const now = Date.now();
    let owner: string | null = null;
    let yourShares = 0n;
    let requests: ApiRequest[] = [];
    if (address) {
      owner = ownerOf(address, "BAD_ADDRESS");
      const [info, all, chainNow] = await Promise.all([
        this.connection.getAccountInfo(this.solo.ata(owner, this.solo.shareMint)),
        this.requests(),
        this.chainTime().catch(() => now),
      ]);
      yourShares = info !== null && info.data.length >= 72 ? info.data.readBigUInt64LE(64) : 0n;
      requests = all
        .filter((r) => r.owner === owner)
        .sort((a, b) => a.claimableAt - b.claimableAt)
        .map((r) => ({
          id: r.address,
          shares: r.shares.toString(),
          value: claimAmount(liquid, shares, r.shares).toString(),
          claimableAt: r.claimableAt,
          state: chainNow >= r.claimableAt + DUE_MARGIN_MS ? "due" : "waiting",
        }));
    }
    const price = sharePrice(nav, shares);
    return {
      /** Whose share `yourShares`, `yourValue` and `requests` are; null: nobody's. */
      address: owner,
      liquid: liquid.toString(),
      reserved: reserved.toString(),
      nav: nav.toString(),
      shares: shares.toString(),
      sharePrice: price,
      entryPrice: sharePrice(entryNav(liquid, reserved, this.params.payoutMinBps), shares),
      exitPrice: sharePrice(liquid, shares),
      /** Whether a due request is paid without its owner right now. */
      autoPay: quiet(liquid, reserved, this.params.autoPayMaxBps),
      // The protocol's fees: what the vault holds of them now (not the
      // providers', and in none of the figures above), and what this service
      // has taken out for the treasury so far.
      fees: vault.fees.toString(),
      feesCollected: this.feesCollected.toString(),
      protocolFeeBps: this.params.protocolFeeBps,
      performance: performanceOf(this.sharePrices, now, price),
      day: {
        ...dayOf(this.positions.values(), now, this.params.protocolFeeBps),
        bots: this.social.botTrades(now),
      },
      openPositions: [...this.positions.values()].filter(
        (p) => p.state === "open" || p.state === "sending" || p.state === "settling",
      ).length,
      exposureBps: nav === 0n ? 0 : Number((reserved * 10_000n) / nav),
      yourShares: yourShares.toString(),
      yourValue: claimAmount(liquid, shares, yourShares).toString(),
      requests,
    };
  }

  /** A withdrawal request of `owner`'s, by its id. */
  private async requestOf(owner: string, id: string): Promise<RequestView> {
    this.requestsCache = null;
    const found = (await this.requests()).find((r) => r.address === id);
    if (found === undefined) {
      throw new ApiError(404, "NO_REQUEST", "This withdrawal is not waiting any more: it was paid or cancelled.");
    }
    if (found.owner !== owner) {
      throw new ApiError(403, "NOT_YOURS", "This withdrawal belongs to another wallet");
    }
    return found;
  }

  // ----------------------------------------------------------------- quotes

  private async quote(input: {
    feed: unknown;
    side: unknown;
    stake: unknown;
    duration: unknown;
    /** The least rate the caller takes: what its screen showed. */
    minPayoutBps?: unknown;
  }): Promise<Quote> {
    await this.refreshParams();
    const p = this.params;
    const feed = this.options.oracle.feed(String(input.feed));
    if (feed === undefined) throw new ApiError(404, "NO_FEED", `Unknown feed ${String(input.feed)}`);
    if (input.side !== "higher" && input.side !== "lower") {
      throw new ApiError(400, "BAD_SIDE", "side is higher or lower");
    }
    const duration = this.options.durations.find((d) => d.seconds === Number(input.duration));
    if (duration === undefined) throw new ApiError(400, "BAD_DURATION", "Unknown duration");
    const stake = amount(input.stake, "stake");
    if (stake < p.minStake || stake > p.maxStake) {
      throw new ApiError(400, "STAKE_LIMIT", "The stake is outside the allowed range");
    }
    if (this.paused) throw new ApiError(503, "PAUSED", "Trading is paused");

    const now = Date.now();
    const price = this.options.oracle.latest(feed.id, now);
    if (price === null) throw new ApiError(503, "NO_PRICE", "No fresh price for this market");
    const expiry = expiryFor(now, duration);
    const until = tradeUntil(now, expiry, p.maxQuoteAgeMs);
    if (until - now < 3_000) throw new ApiError(409, "TOO_LATE", "This round is closing");

    // The rate of this market at this moment. A page that showed a higher one
    // is told, and nothing is built: nobody is paid less than they saw.
    const { payoutBps } = this.payouts(now).get(feed.id)!;
    if (input.minPayoutBps !== undefined && input.minPayoutBps !== null) {
      const least = Number(input.minPayoutBps);
      if (!Number.isFinite(least) || least < 0) throw new ApiError(400, "BAD_PAYOUT", "minPayoutBps is a number");
      if (payoutBps < least) {
        throw new ApiError(409, "PAYOUT_MOVED", `This market now pays ${payoutBps / 100}% on a win. Tap again to trade at it.`);
      }
    }
    const reserve = reserveFor(stake, payoutBps);
    const vault = await this.vaultView();
    // The vault puts up the reserve and sets the protocol's fee aside.
    const fee = protocolFee(stake, p.protocolFeeBps);
    if (reserve + fee > vault.liquid) {
      throw new ApiError(409, "VAULT_FULL", "The vault cannot cover this trade right now");
    }
    if (!exposureOk(vault.reserved + reserve, vault.liquid + vault.reserved, p.maxExposureBps)) {
      throw new ApiError(409, "VAULT_FULL", "The vault's exposure limit is reached, try a smaller amount");
    }
    return {
      feed: feed.id,
      side: input.side,
      stake,
      reserve,
      strike: toChainPrice(price.price, feed.decimals),
      openedAt: now,
      expiry,
      until,
    };
  }

  // ----------------------------------------------------------------- builds

  /** A transaction of `instructions`, paid and already signed by the operator. */
  private async transaction(instructions: TransactionInstruction[]) {
    const latest = await this.latestBlockhash();
    const tx = new Transaction({
      feePayer: this.options.operator.publicKey,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    }).add(...instructions);
    tx.partialSign(this.options.operator);
    return {
      tx,
      message: tx.serializeMessage(),
      txHash: bs58.encode(tx.signature!),
      lastValidBlockHeight: latest.lastValidBlockHeight,
    };
  }

  private openArgs(quote: Quote, nonce: bigint): OpenArgs {
    return {
      nonce,
      feed: quote.feed,
      side: quote.side,
      strike: quote.strike,
      openedAt: quote.openedAt,
      expiry: quote.expiry,
      stake: quote.stake,
      reserve: quote.reserve,
    };
  }

  /** The position a trade opens, as its account will read once it lands. */
  private viewOf(owner: string, quote: Quote, nonce: bigint, fromAccount: boolean): PositionView {
    const { solo } = this;
    return {
      address: solo.positionOf(owner, nonce).toBase58(),
      owner,
      payout: (fromAccount ? solo.accountTokensOf(owner) : solo.ata(owner)).toBase58(),
      rentPayer: this.operatorAddress,
      feed: quote.feed,
      side: quote.side,
      strike: quote.strike,
      openedAt: quote.openedAt,
      expiry: quote.expiry,
      stake: quote.stake,
      reserve: quote.reserve,
      nonce,
      fromAccount,
    };
  }

  /** Build the transaction of an action for `owner`. */
  private async build(id: string, spec: Action, owner: string, expiresAt: number): Promise<Draft> {
    const { solo } = this;
    const payer = this.options.operator.publicKey;
    const oracle = this.options.oracleKey.publicKey;
    const instructions: TransactionInstruction[] = [];
    let signer = owner;
    let view: PositionView | undefined;
    let claimableAt: number | undefined;

    if (spec.action === "onetap") {
      const now = Date.now();
      const account = await this.account(owner);
      if (account === null || account.sessionExpiry <= now) {
        throw new ApiError(409, "NO_SESSION", "One tap is not on for this wallet, or its trading key has expired");
      }
      if (account.tusd - this.held(owner, now) < spec.quote.stake) {
        throw new ApiError(409, "NO_FUNDS", "The trading account does not hold enough for this trade");
      }
      const nonce = newNonce();
      signer = account.session;
      view = this.viewOf(owner, spec.quote, nonce, true);
      instructions.push(
        solo.openFromAccount({ authority: account.session, owner, oracle, payer, args: this.openArgs(spec.quote, nonce) }),
      );
    } else if (spec.action === "trade") {
      const nonce = newNonce();
      view = this.viewOf(owner, spec.quote, nonce, false);
      instructions.push(solo.open({ owner, oracle, payer, args: this.openArgs(spec.quote, nonce) }));
    } else if (spec.action === "account.fund") {
      const account = await this.account(owner);
      // The operator pays a new account's rent: only for an account that is
      // being given funds, so a stranger cannot have accounts made for free.
      if (account === null && spec.amount <= 0n) {
        throw new ApiError(400, "BAD_AMOUNT", "A new trading account starts with funds in it");
      }
      instructions.push(
        solo.createAta(payer, owner),
        solo.fundAccount({ owner, payer, amount: spec.amount, session: spec.session.key, sessionExpiry: spec.session.expiry }),
      );
    } else if (spec.action === "account.withdraw") {
      const account = await this.account(owner);
      const take = spec.amount === "all" ? (account?.tusd ?? 0n) : spec.amount;
      if (account === null || take <= 0n || take > account.tusd) {
        throw new ApiError(409, "NO_FUNDS", "The trading account does not hold that much");
      }
      instructions.push(solo.createAta(payer, owner), solo.withdrawAccount({ owner, amount: take }));
    } else if (spec.action === "vault.deposit") {
      instructions.push(solo.createAta(payer, owner), solo.createAta(payer, owner, solo.shareMint));
      // Money in the trading account can go straight into the vault: the same
      // transaction takes it out first, and the owner signs once.
      if (spec.fromAccount > 0n) {
        const account = await this.account(owner);
        if (account === null || account.tusd < spec.fromAccount) {
          throw new ApiError(409, "NO_FUNDS", "The trading account does not hold that much");
        }
        instructions.push(solo.withdrawAccount({ owner, amount: spec.fromAccount }));
      }
      instructions.push(solo.deposit({ depositor: owner, amount: spec.amount }));
    } else if (spec.action === "vault.withdraw") {
      // Not paid now: the shares are locked in a request, and its wait starts
      // when this transaction lands.
      instructions.push(solo.requestWithdraw({ owner, payer, nonce: newNonce(), shares: spec.shares }));
      claimableAt = Math.max(expiresAt, Date.now()) + 5_000 + this.params.withdrawDelayMs;
    } else if (spec.action === "vault.cancel") {
      const request = await this.requestOf(owner, spec.request);
      instructions.push(solo.createAta(payer, owner, solo.shareMint), solo.cancelWithdrawal({ request }));
    } else {
      const request = await this.requestOf(owner, spec.request);
      if ((await this.chainTime()) < request.claimableAt + DUE_MARGIN_MS) {
        throw new ApiError(409, "NOT_DUE", "This withdrawal is not due yet");
      }
      instructions.push(solo.createAta(payer, owner), solo.payWithdrawal({ authority: owner, request }));
    }

    const built = await this.transaction(instructions);
    return { id, spec, owner, ...built, signer, expiresAt, positionId: view?.address ?? null, view, claimableAt };
  }

  private async wrap<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, "BUILD_FAILED", describeFailure(error));
    }
  }

  /** The position a trade's transaction opens, as the API reports it. */
  private positionOf(draft: Draft, quote: Quote, oneTap: boolean): Tracked {
    const feed = this.options.oracle.feed(quote.feed);
    return {
      id: draft.positionId!,
      owner: draft.owner,
      feed: quote.feed,
      side: quote.side,
      stake: quote.stake.toString(),
      reserve: quote.reserve.toString(),
      payout: (quote.stake + quote.reserve).toString(),
      strike: this.shown(quote.strike, feed?.decimals),
      openedAt: quote.openedAt,
      expiry: quote.expiry,
      state: "sending",
      openTx: draft.txHash,
      closeTx: null,
      closePrice: null,
      oneTap,
      view: draft.view,
    };
  }

  /** A chain price as the number the app shows: on its feed's grid. */
  private shown(price: bigint, decimals = 12): number {
    return Number(fromChainPrice(price).toFixed(decimals));
  }

  private draftInfo(draft: Draft) {
    return {
      id: draft.id,
      tx: draft.tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      message: draft.message.toString("base64"),
      txHash: draft.txHash,
      expiresAt: draft.expiresAt,
    };
  }

  /** What the operator pays for is rationed where strangers can ask for it. */
  private async ration(owner: string): Promise<void> {
    if (await this.operatorLow()) {
      throw new ApiError(503, "OPERATOR_LOW", "Trading is paused: the operator is low on SOL for fees.");
    }
    if (!this.taps.take(owner)) {
      throw new ApiError(429, "SLOW_DOWN", "That is a lot at once. Wait a few seconds and try again.");
    }
  }

  // --------------------------------------------------------- wallet-signed

  /** Build a transaction for a wallet to sign. */
  buildWalletTx(body: { action?: unknown; params?: Record<string, unknown>; wallet?: { address?: unknown } }) {
    return this.locked(() =>
      this.wrap(async () => {
        const params = body.params ?? {};
        const owner = ownerOf(body.wallet?.address, "BAD_WALLET");
        let spec: Action;
        // The wallet has this long to sign; what is left is for the block.
        let hold = this.options.walletHoldMs;
        switch (body.action) {
          case "account.fund": {
            const session = params.session as { key?: unknown; expiry?: unknown } | undefined;
            const key = addressOf(session?.key);
            if (key === null) throw new ApiError(400, "BAD_SESSION", "session.key is the trading key's public key");
            const expiry = Number(session?.expiry);
            if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) {
              throw new ApiError(400, "BAD_SESSION", "session.expiry must be in the future");
            }
            // "0" renews the trading key of an account that exists.
            const funds = params.amount === "0" ? 0n : amount(params.amount, "amount");
            spec = { action: "account.fund", amount: funds, session: { key, expiry } };
            break;
          }
          case "account.withdraw":
            spec = {
              action: "account.withdraw",
              amount: params.amount === "all" ? "all" : amount(params.amount, "amount"),
            };
            break;
          case "vault.deposit": {
            const total = amount(params.amount, "amount");
            const fromAccount = params.fromAccount === undefined ? 0n : amount(params.fromAccount, "fromAccount");
            if (fromAccount > total) throw new ApiError(400, "BAD_AMOUNT", "fromAccount is at most amount");
            spec = { action: "vault.deposit", amount: total, fromAccount };
            break;
          }
          case "vault.withdraw": {
            const shares = amount(params.shares, "shares");
            if (shares < MIN_SHARES) {
              throw new ApiError(400, "BAD_AMOUNT", "A withdrawal is at least 1 share");
            }
            spec = { action: "vault.withdraw", shares };
            break;
          }
          case "vault.cancel":
          case "vault.claim": {
            const request = addressOf(params.request);
            if (request === null) throw new ApiError(400, "BAD_REQUEST", "request is a withdrawal's id");
            spec = { action: body.action, request };
            break;
          }
          case "trade": {
            const quote = await this.quote(params as never);
            spec = { action: "trade", quote };
            hold = Math.min(this.options.quoteHoldMs, quote.until - quote.openedAt - 2_000);
            break;
          }
          default:
            throw new ApiError(400, "BAD_ACTION", `Unknown action ${String(body.action)}`);
        }
        await this.ration(owner);
        const draft = await this.build(randomUUID(), spec, owner, Date.now() + hold);
        this.drafts.set(draft.id, draft);
        // The operator pays the network's fee: nothing for the wallet.
        const summary: Record<string, unknown> = { action: spec.action, fee: "0" };
        if (draft.claimableAt !== undefined) summary.claimableAt = draft.claimableAt;
        if (spec.action !== "trade") return { ...this.draftInfo(draft), summary };
        // The position as it will open, at the price held for this draft. It
        // is tracked once the wallet has signed.
        return { ...this.draftInfo(draft), summary, position: this.publicPosition(this.positionOf(draft, spec.quote, false)) };
      }),
    );
  }

  /** Add the wallet's signature to a draft and submit it. */
  async submitWalletTx(body: { id?: unknown; signedTx?: unknown; signatures?: unknown }) {
    const sent = await this.locked(async () => {
      const draft = this.drafts.get(String(body.id));
      if (draft === undefined || draft.spec.action === "onetap") {
        throw new ApiError(404, "NO_DRAFT", "Unknown or finished transaction");
      }
      const position = await this.finish(draft, body);
      return { draft, result: { txHash: draft.txHash, ...(position ? { position } : {}) } };
    });
    // A trade is answered at once: its position shows as "sending" until its
    // block. Anything else is answered when it has landed, a second or two
    // later, so that what the client does next (a tap right after funding the
    // account) finds the chain as it expects it.
    if (sent.draft.spec.action !== "trade") await this.landed(sent.draft.txHash, sent.draft.owner);
    return sent.result;
  }

  /**
   * Wait, outside the queue, for a transaction of an owner's to be confirmed.
   * Gives up quietly after a while: the keeper follows it either way.
   */
  private async landed(signature: string, owner: string): Promise<void> {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      let status;
      try {
        status = (await this.connection.getSignatureStatuses([signature])).value[0];
      } catch {
        continue;
      }
      if (status?.err) {
        throw new ApiError(502, "TX_FAILED", "The transaction was refused by the chain. Nothing was taken.");
      }
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
        void this.fundsChanged(owner);
        return;
      }
    }
  }

  // ---------------------------------------------------------------- one tap

  /** Quote and build a trade from the owner's trading account. */
  tradeOneTap(body: {
    owner?: unknown;
    feed?: unknown;
    side?: unknown;
    stake?: unknown;
    duration?: unknown;
    minPayoutBps?: unknown;
  }) {
    return this.locked(() =>
      this.wrap(async () => {
        const owner = ownerOf(body.owner);
        const pending = [...this.drafts.values()].filter((d) => d.owner === owner).length;
        if (pending > 20) throw new ApiError(429, "TOO_MANY", "Too many trades waiting for a signature");
        // The operator pays the fee of a one-tap trade: ration them per owner.
        await this.ration(owner);
        const quote = await this.quote(body as never);
        // The trading key signs at once; a draft left alone dies quickly.
        const draft = await this.build(randomUUID(), { action: "onetap", quote }, owner, Date.now() + 15_000);
        const position = this.positionOf(draft, quote, true);
        this.positions.set(position.id, position);
        this.drafts.set(draft.id, draft);
        this.changed(position);
        return {
          id: draft.id,
          txHash: draft.txHash,
          message: draft.message.toString("base64"),
          position: this.publicPosition(position),
        };
      }),
    );
  }

  /** Add the trading key's signature to a one-tap draft and submit it. */
  signOneTap(body: { id?: unknown; vkey?: unknown; signature?: unknown }) {
    return this.locked(async () => {
      const draft = this.drafts.get(String(body.id));
      if (draft === undefined || draft.spec.action !== "onetap") {
        throw new ApiError(404, "NO_DRAFT", "Unknown or finished trade");
      }
      const position = await this.finish(draft, {
        signatures: [{ vkey: body.vkey, signature: body.signature }],
      });
      return { position };
    });
  }

  // ----------------------------------------------------------------- submit

  private dropDraft(draft: Draft): void {
    this.drafts.delete(draft.id);
    const position = draft.positionId ? this.positions.get(draft.positionId) : undefined;
    if (position !== undefined && position.state === "sending") {
      position.state = "failed";
      this.changed(position);
      this.positions.delete(position.id);
    }
  }

  /**
   * The signature the client owes on a draft, checked against the message the
   * draft was built with. A wallet may hand back the whole transaction: then
   * it must be this transaction, unchanged, or what the operator and the
   * oracle sign for would not be what the owner agreed to.
   */
  private clientSignature(draft: Draft, body: { signedTx?: unknown; signatures?: unknown }): Buffer {
    let signature: Buffer | null = null;
    if (typeof body.signedTx === "string" && body.signedTx.length > 0) {
      let signed: Transaction;
      try {
        signed = Transaction.from(Buffer.from(body.signedTx, "base64"));
      } catch {
        throw new ApiError(400, "BAD_SIGNATURE", "The signed transaction could not be read");
      }
      if (!signed.serializeMessage().equals(draft.message)) {
        throw new ApiError(400, "BAD_SIGNATURE", "The wallet changed the transaction. It has to be signed as it was built.");
      }
      const found = signed.signatures.find((s) => s.publicKey.toBase58() === draft.signer)?.signature;
      signature = found ? Buffer.from(found) : null;
    } else if (Array.isArray(body.signatures)) {
      for (const given of body.signatures as { vkey?: unknown; signature?: unknown }[]) {
        const text = typeof given?.signature === "string" ? given.signature.toLowerCase() : "";
        if (addressOf(given?.vkey) === draft.signer && SIGNATURE_HEX.test(text)) signature = Buffer.from(hexToBytes(text));
      }
    }
    if (signature === null) throw new ApiError(400, "MISSING_SIGNATURE", "A required signature is missing");
    if (!verifyMessage(draft.signer, draft.message, bytesToHex(signature))) {
      throw new ApiError(400, "BAD_SIGNATURE", "The signature does not match this transaction");
    }
    return signature;
  }

  /** Sign a draft with what the client sent and what the service holds, and submit. */
  private async finish(draft: Draft, body: { signedTx?: unknown; signatures?: unknown }): Promise<ApiPosition | null> {
    const spec = draft.spec;
    const now = Date.now();
    const trade = spec.action === "trade" || spec.action === "onetap";
    if (now > draft.expiresAt || (trade && now > spec.quote.until)) {
      this.dropDraft(draft);
      throw new ApiError(410, "QUOTE_EXPIRED", "The quote ran out. Ask for a new one.");
    }
    const signature = this.clientSignature(draft, body);
    draft.tx.addSignature(new PublicKey(draft.signer), signature);
    if (trade) {
      // The oracle signs last, and only a quote that is still young: its
      // signature on the transaction is what fixes the entry price.
      const oracle = Buffer.from(ed25519.sign(draft.message, hexToBytes(this.options.oracleKey.secretKey)));
      draft.tx.addSignature(new PublicKey(this.options.oracleKey.publicKey), oracle);
    }

    let raw: Buffer;
    try {
      raw = draft.tx.serialize();
      await this.connection.sendRawTransaction(raw, { preflightCommitment: "processed", maxRetries: 2 });
    } catch (error) {
      this.dropDraft(draft);
      throw new ApiError(502, "SUBMIT_FAILED", `The network refused the transaction: ${describeFailure(error)}`);
    }
    this.drafts.delete(draft.id);

    let position: Tracked | undefined;
    if (spec.action === "trade") {
      position = this.positionOf(draft, spec.quote, false);
      this.positions.set(position.id, position);
    } else if (draft.positionId !== null) {
      position = this.positions.get(draft.positionId);
    }
    const watch: Watch =
      position !== undefined ? { kind: "open", positionId: position.id } : { kind: "other", owner: draft.owner };
    this.watch(draft.txHash, raw, draft.lastValidBlockHeight, watch);
    if (position !== undefined) {
      this.changed(position);
      this.announce(this.social.opened(position, now));
    } else if (spec.action === "vault.deposit") {
      this.announce(this.social.deposited(draft.owner, spec.amount, draft.txHash, now));
    }
    void this.fundsChanged(draft.owner);
    return position ? this.publicPosition(position) : null;
  }

  private watch(signature: string, raw: Buffer, lastValidBlockHeight: number, watch: Watch): void {
    const now = Date.now();
    this.pending.set(signature, { signature, raw, lastValidBlockHeight, submittedAt: now, resentAt: now, watch });
  }

  /** Build, sign and send a transaction of the operator's own. Returns its id. */
  private async sendOwn(instructions: TransactionInstruction[], watch: Watch): Promise<string> {
    const built = await this.transaction(instructions);
    const raw = built.tx.serialize();
    try {
      await this.connection.sendRawTransaction(raw, { preflightCommitment: "processed", maxRetries: 2 });
    } catch (error) {
      throw new Error(describeFailure(error));
    }
    this.watch(built.txHash, raw, built.lastValidBlockHeight, watch);
    this.touched();
    return built.txHash;
  }

  // ----------------------------------------------------------------- faucet

  /** Operator-paid: test tUSD. No SOL: nobody but the operator pays fees. */
  faucet(body: { address?: unknown }, client = "local") {
    return this.locked(() =>
      this.wrap(async () => {
        const address = ownerOf(body.address, "BAD_ADDRESS");
        const last = this.faucetAt.get(address) ?? 0;
        if (Date.now() - last < this.options.faucet.everyMs) {
          throw new ApiError(429, "FAUCET_WAIT", "This address was funded a moment ago. Try again later.");
        }
        // New addresses cost nothing to make, so the address alone is no limit:
        // ration by who is asking, and overall.
        if (!this.faucetClients.allows(client) || !this.faucetGrants.allows("all")) {
          throw new ApiError(429, "FAUCET_BUSY", "The faucet has given out its share for this hour. Try again later.");
        }
        if (await this.operatorLow()) {
          throw new ApiError(503, "OPERATOR_LOW", "The faucet is paused: the operator is low on SOL.");
        }
        this.faucetClients.record(client);
        this.faucetGrants.record("all");
        this.faucetAt.set(address, Date.now());
        const txHash = await this.give(address, this.options.faucet.tusd);
        return { txHash, tusd: this.options.faucet.tusd.toString(), sol: null };
      }),
    );
  }

  /**
   * Test funds for the service's own bots: the faucet's transaction without
   * its ration, since the bots' pace is the operator's own choice. There is no
   * HTTP route to this.
   */
  grant(address: string, tusd: bigint) {
    return this.locked(() => this.wrap(async () => ({ txHash: await this.give(ownerOf(address), tusd) })));
  }

  /** Mint test tUSD to an address's token account, making the account if need be. */
  private async give(address: string, tusd: bigint): Promise<string> {
    const { solo } = this;
    if (!solo.stableMint.equals(solo.tusdMint)) {
      throw new ApiError(400, "NO_FAUCET", "This market's stablecoin is not the test token: there is no faucet");
    }
    const payer = this.options.operator.publicKey;
    const instructions = [solo.createAta(payer, address, solo.tusdMint)];
    const chunk = 10_000_000_000n;
    for (let left = tusd; left > 0n; left -= left < chunk ? left : chunk) {
      instructions.push(solo.faucet({ to: solo.ata(address, solo.tusdMint), amount: left < chunk ? left : chunk }));
    }
    const txHash = await this.sendOwn(instructions, { kind: "other", owner: address });
    void this.fundsChanged(address);
    return txHash;
  }

  // ----------------------------------------------------------------- social

  /** What is open on each side of each market, everybody's stakes together. */
  book(): Record<string, { higher: bigint; lower: bigint }> {
    const book: Record<string, { higher: bigint; lower: bigint }> = {};
    for (const p of this.positions.values()) {
      if (p.state !== "open" && p.state !== "sending") continue;
      const sides = (book[p.feed] ??= { higher: 0n, lower: 0n });
      sides[p.side] += BigInt(p.stake);
    }
    return book;
  }

  /**
   * What everybody sees: the latest events and the leaderboard. With an owner,
   * also their profile and their own rows, wherever they rank.
   */
  socialOf(owner?: string) {
    const now = Date.now();
    const per = <T>(read: (window: LeaderWindow) => T) =>
      Object.fromEntries(WINDOWS.map((window) => [window, read(window)])) as Record<LeaderWindow, T>;
    return {
      feed: this.social.recent(),
      leaders: per<LeaderRow[]>((window) => this.social.leaders(window, now)),
      you:
        owner === undefined
          ? null
          : {
              ...this.social.profile(owner),
              rows: per<LeaderRow | null>((window) => this.social.rowOf(owner, window, now)),
            },
      /** Apps listening right now. */
      online: this.listeners.size,
      /** Owners with a trade on record. */
      players: this.social.players,
      /** How many of the names are the service's own bots. */
      bots: this.social.botCount,
    };
  }

  /**
   * Change an owner's name and picture. The change is signed, over
   * `profileMessage`, by the owner's own key or by the trading key the
   * owner's account names on chain: either shows the owner is asking.
   */
  async setProfile(body: {
    owner?: unknown;
    name?: unknown;
    avatar?: unknown;
    issuedAt?: unknown;
    vkey?: unknown;
    signature?: unknown;
  }) {
    const owner = ownerOf(body.owner);
    const signer = addressOf(body.vkey);
    const signature = String(body.signature ?? "").toLowerCase();
    if (signer === null || !SIGNATURE_HEX.test(signature)) {
      throw new ApiError(400, "BAD_SIGNATURE", "vkey is a public key in base58 and signature an Ed25519 signature in hex");
    }
    const issuedAt = Number(body.issuedAt);
    const now = Date.now();
    if (!Number.isSafeInteger(issuedAt) || Math.abs(now - issuedAt) > PROFILE_FRESH_MS) {
      throw new ApiError(400, "STALE", "This change was signed too long ago. Try again.");
    }
    if (issuedAt <= this.social.profileAt(owner)) {
      throw new ApiError(409, "STALE", "A newer change is already in place");
    }
    const message = new TextEncoder().encode(
      profileMessage(owner, issuedAt, String(body.avatar ?? ""), String(body.name ?? "")),
    );
    if (!verifyMessage(signer, message, signature)) {
      throw new ApiError(400, "BAD_SIGNATURE", "The signature does not match");
    }
    if (signer !== owner) {
      const account = await this.account(owner);
      if (account === null || account.session !== signer || account.sessionExpiry <= now) {
        throw new ApiError(403, "NOT_YOURS", "Sign with this wallet's key or its trading key");
      }
    }
    if (!this.profileChanges.allows(owner)) {
      throw new ApiError(429, "SLOW_DOWN", "That is a lot of changes. Try again later.");
    }
    try {
      const profile = this.social.setProfile(owner, body.name, body.avatar, issuedAt);
      this.profileChanges.record(owner);
      this.saveState();
      this.broadcast("profile", profile);
      return { profile };
    } catch (error) {
      if (error instanceof SocialError) throw new ApiError(400, error.code, error.message);
      throw error;
    }
  }

  // ----------------------------------------------------------------- keeper

  /**
   * Which of the transactions on their way have landed, and which never will:
   * one the chain refused, or whose blockhash has run out.
   */
  private async poll(now: number): Promise<{ confirmed: Pending[]; failed: { pending: Pending; why: string }[] }> {
    const confirmed: Pending[] = [];
    const failed: { pending: Pending; why: string }[] = [];
    const waiting = [...this.pending.values()];
    if (waiting.length === 0) return { confirmed, failed };
    const statuses: (Awaited<ReturnType<Connection["getSignatureStatuses"]>>["value"][number])[] = [];
    for (let i = 0; i < waiting.length; i += 200) {
      const part = waiting.slice(i, i + 200).map((p) => p.signature);
      statuses.push(...(await this.connection.getSignatureStatuses(part)).value);
    }
    let height: number | null = null;
    for (const [i, pending] of waiting.entries()) {
      const status = statuses[i];
      if (status?.err) {
        failed.push({ pending, why: `refused by the chain: ${JSON.stringify(status.err)}` });
      } else if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
        confirmed.push(pending);
      } else if (now - pending.submittedAt > 30_000) {
        // Only a transaction that has waited is worth a look at the height.
        if (height === null) {
          if (this.height === null || now - this.height.at > 5_000) {
            this.height = { at: now, value: await this.connection.getBlockHeight("confirmed") };
          }
          height = this.height.value;
        }
        if (height > pending.lastValidBlockHeight) failed.push({ pending, why: "its blockhash ran out before a block took it" });
      } else if (status === null || status === undefined) {
        if (now - pending.resentAt > RESEND_MS) {
          pending.resentAt = now;
          void this.connection.sendRawTransaction(pending.raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
        }
      }
    }
    for (const done of confirmed) this.pending.delete(done.signature);
    for (const { pending } of failed) this.pending.delete(pending.signature);
    return { confirmed, failed };
  }

  /** One round of housekeeping. Call it on a timer. */
  async keep(): Promise<void> {
    await this.locked(async () => {
      const now = Date.now();
      const { confirmed, failed } = await this.poll(now);
      const owners = new Set<string | null>();
      if (confirmed.length > 0 || failed.length > 0) this.touched();

      for (const { signature, watch } of confirmed) {
        if (watch.kind === "open") {
          const position = this.positions.get(watch.positionId);
          if (position !== undefined && position.state === "sending") {
            position.state = "open";
            position.confirmedAt = now;
            this.changed(position);
            owners.add(position.owner);
          }
        } else if (watch.kind === "settle") {
          for (const id of watch.positionIds) {
            const position = this.positions.get(id);
            if (position === undefined || position.outcome === undefined) continue;
            position.state = position.outcome.state;
            position.closePrice = position.outcome.closePrice;
            position.closeTx = signature;
            position.view = undefined;
            this.changed(position);
            this.announce(this.social.closed(position, now));
            owners.add(position.owner);
          }
          this.saveState();
        } else if (watch.kind === "pay") {
          for (const id of watch.requests) this.paying.delete(id);
          for (const owner of watch.owners) owners.add(owner);
        } else if (watch.kind === "collect") {
          this.collecting = false;
          this.feesCollected += watch.amount;
          this.saveState();
          this.log(`Collected ${money(watch.amount)} tUSD of protocol fees in ${signature}`);
        } else {
          owners.add(watch.owner);
        }
      }

      for (const { pending, why } of failed) {
        const { watch } = pending;
        const waited = Math.round((now - pending.submittedAt) / 1000);
        this.log(`A ${watch.kind} transaction did not land (${why}): ${pending.signature}, after ${waited} s`);
        if (watch.kind === "open") {
          const position = this.positions.get(watch.positionId);
          if (position !== undefined) {
            position.state = "failed";
            this.changed(position);
            this.positions.delete(position.id);
            owners.add(position.owner);
          }
        } else if (watch.kind === "settle") {
          // The settlement did not land: the positions are still open. Before
          // any is tried again, look at the chain: a position that is no
          // longer there was closed by someone else, not missed.
          for (const id of watch.positionIds) {
            const position = this.positions.get(id);
            if (position !== undefined && position.state === "settling") {
              position.state = "open";
              position.outcome = undefined;
              position.missed = (position.missed ?? 0) + 1;
              this.changed(position);
            }
          }
          this.batch = 1;
          this.lastScan = 0;
        } else if (watch.kind === "pay") {
          for (const id of watch.requests) {
            this.paying.delete(id);
            this.payFailures.set(id, (this.payFailures.get(id) ?? 0) + 1);
          }
          for (const owner of watch.owners) owners.add(owner);
        } else if (watch.kind === "collect") {
          // The fees are still in the vault: the next round takes them.
          this.collecting = false;
        } else {
          owners.add(watch.owner);
        }
      }

      for (const draft of [...this.drafts.values()]) {
        if (now > draft.expiresAt + 2_000) this.dropDraft(draft);
      }

      // A market's rate follows the stakes of its last hour: tell the open
      // pages when a trade landing, or an old one ageing out, moved it.
      this.publishPayouts(now);

      if (now - this.lastScan > this.options.scanMs) {
        await this.scan().catch((error) => this.log(`Scan failed: ${describe(error)}`));
      }
      await this.sampleSharePrice(now).catch(() => {});
      await this.refreshParams().catch(() => {});
      await this.closeDue(now).catch((error) => {
        this.log(`Settlement failed: ${describe(error)}`);
        this.batch = 1;
        this.lastScan = 0;
      });
      this.reportLate(now);
      await this.payDue(now).catch((error) => {
        this.log(`Paying withdrawals failed: ${describe(error)}`);
      });
      await this.collectDue().catch((error) => {
        this.log(`Collecting the protocol's fees failed: ${describe(error)}`);
      });
      for (const owner of owners) void this.fundsChanged(owner);
    });
  }

  /**
   * Pay the withdrawal requests that are due, oldest first, a few per
   * transaction. Only while little of the vault is at stake: above that the
   * program wants each owner's signature, so that nobody is paid out at a
   * price somebody else pushed down. The operator pays the fee.
   */
  private async payDue(now: number): Promise<void> {
    const all = await this.requests();
    if (all.length === 0) return;
    const waiting = all
      .filter((r) => r.claimableAt + DUE_MARGIN_MS <= now + 5_000)
      .filter((r) => !this.paying.has(r.address) && (this.payFailures.get(r.address) ?? 0) < MAX_PAY_FAILURES)
      .sort((a, b) => a.claimableAt - b.claimableAt);
    if (waiting.length === 0) return;
    const vault = await this.vaultView();
    const { shares, reserved } = vault;
    if (!quiet(vault.liquid, reserved, this.params.autoPayMaxBps)) return;
    // The chain's clock decides, not ours.
    const tip = await this.chainTime();
    const picked: RequestView[] = [];
    let left = shares;
    for (const request of waiting) {
      if (picked.length >= MAX_PAYMENTS) break;
      if (request.claimableAt + DUE_MARGIN_MS > tip) continue;
      const after = left - request.shares;
      // A payment leaves at least one share, or none with nothing at stake.
      const allowed = after >= MIN_SHARES || (after === 0n && reserved === 0n);
      if (!allowed || claimAmount(vault.liquid, shares, request.shares) <= 0n) continue;
      picked.push(request);
      left = after;
    }
    if (picked.length === 0) return;

    const payer = this.options.operator.publicKey;
    const instructions: TransactionInstruction[] = [];
    for (const owner of new Set(picked.map((r) => r.owner))) instructions.push(this.solo.createAta(payer, owner));
    for (const request of picked) instructions.push(this.solo.payWithdrawal({ authority: payer, request }));
    const owners = [...new Set(picked.map((r) => r.owner))];
    const ids = picked.map((r) => r.address);
    try {
      const txHash = await this.sendOwn(instructions, { kind: "pay", owners, requests: ids });
      for (const id of ids) this.paying.add(id);
      this.log(`Paying ${picked.length} withdrawal(s) in ${txHash}`);
      // Each request is paid at the price the one before it left.
      let liquid = vault.liquid;
      let supply = shares;
      for (const request of picked) {
        const paid = claimAmount(liquid, supply, request.shares);
        liquid -= paid;
        supply -= request.shares;
        const data = { id: request.address, shares: request.shares.toString(), amount: paid.toString(), txHash };
        for (const listener of this.listeners) {
          if (listener.owner === request.owner) listener.send("withdrawal", data);
        }
      }
      for (const owner of owners) void this.fundsChanged(owner);
    } catch (error) {
      for (const id of ids) this.payFailures.set(id, (this.payFailures.get(id) ?? 0) + 1);
      throw error;
    }
  }

  /**
   * Take the protocol's fees out of the vault once they are worth a
   * transaction (`collectAt`), into the operator's wallet. Only when the
   * operator's key is the treasury in the Config: another treasury collects
   * for itself, with its own signature.
   */
  private async collectDue(least = this.options.collectAt ?? 0n): Promise<boolean> {
    if (least <= 0n || this.collecting) return false;
    if (this.treasury !== this.operatorAddress) return false;
    const vault = await this.vaultView();
    if (vault.fees < least || vault.fees <= 0n) return false;
    const payer = this.options.operator.publicKey;
    const txHash = await this.sendOwn(
      [this.solo.createAta(payer, payer), this.solo.collectFees({ treasury: payer, to: this.solo.ata(payer), amount: vault.fees })],
      { kind: "collect", amount: vault.fees },
    );
    this.collecting = true;
    this.log(`Collecting ${money(vault.fees)} tUSD of protocol fees in ${txHash}`);
    return true;
  }

  /**
   * Collect the protocol's fees now, however little the vault holds of them.
   * Says whether a transaction was sent: not when there is nothing to take,
   * one is already on its way, or the operator is not the treasury.
   */
  collectFees(): Promise<boolean> {
    return this.locked(() => this.collectDue(1n));
  }

  /** Find positions on chain the service does not know, and ones that are gone. */
  private async scan(): Promise<void> {
    const now = Date.now();
    this.lastScan = now;
    const onChain = await this.solo.fetchPositions();
    const ids = new Set(onChain.map((p) => p.address));
    for (const view of onChain) {
      const known = this.positions.get(view.address);
      if (known !== undefined) {
        // Seen on chain: it landed, whatever became of the news of it.
        if (known.state === "sending") {
          known.state = "open";
          known.confirmedAt = now;
          this.changed(known);
        }
        known.view ??= view;
        continue;
      }
      const feed = this.options.oracle.feed(view.feed);
      this.positions.set(view.address, {
        id: view.address,
        owner: view.owner,
        feed: view.feed,
        side: view.side,
        stake: view.stake.toString(),
        reserve: view.reserve.toString(),
        payout: (view.stake + view.reserve).toString(),
        strike: this.shown(view.strike, feed?.decimals),
        openedAt: view.openedAt,
        expiry: view.expiry,
        state: "open",
        // Opened by somebody else's transaction: its id is not ours to know.
        openTx: "",
        closeTx: null,
        closePrice: null,
        oneTap: view.fromAccount,
        view,
        confirmedAt: now,
      });
    }
    // An open position whose account is gone was closed by someone else.
    for (const position of this.positions.values()) {
      if (position.state !== "open" || position.view === undefined) continue;
      if (position.confirmedAt === undefined || now - position.confirmedAt < 10_000) continue;
      if (ids.has(position.id)) continue;
      const price = await this.options.oracle.priceAt(position.feed, position.expiry);
      const decimals = this.options.oracle.feed(position.feed)?.decimals ?? 12;
      if (price === null) {
        position.state = "refunded";
      } else {
        position.state = resultAt(position.side, position.view.strike, toChainPrice(price, decimals));
        position.closePrice = price;
      }
      position.view = undefined;
      this.changed(position);
      this.announce(this.social.closed(position, now));
      this.saveState();
    }
  }

  /**
   * Settle what has expired and is priced; refund what never will be.
   *
   * A settlement carries, for each position, the oracle's signed price for
   * its feed at its expiry, verified by Solana's Ed25519 program in the same
   * transaction. A few positions fit in one; nothing here is shared with
   * anybody else's transaction, so nobody can hold a result up.
   */
  private async closeDue(now: number): Promise<void> {
    const due = [...this.positions.values()]
      .filter((p) => p.state === "open" && p.view !== undefined && p.expiry <= now)
      .sort((a, b) => a.expiry - b.expiry);
    if (due.length === 0) return;

    const { oracle } = this.options;
    const prices = new Map<string, SignedPrice | null>();
    const priced: Tracked[] = [];
    const stale: Tracked[] = [];
    for (const position of due) {
      const key = `${position.feed}@${position.expiry}`;
      if (!prices.has(key)) prices.set(key, await oracle.signedAt(position.feed, position.expiry));
      if (prices.get(key) !== null) {
        position.priced = true;
        priced.push(position);
      } else if (now > position.expiry + this.params.refundDelayMs + 5_000) {
        stale.push(position);
      }
    }

    const payer = this.options.operator.publicKey;
    const oracleKey = this.options.oracleKey.publicKey;
    /** A wallet's token account can be closed by its owner: make sure it is there to be paid. */
    const payable = (group: Tracked[]) =>
      [...new Set(group.filter((p) => !p.view!.fromAccount).map((p) => p.owner))].map((owner) =>
        this.solo.createAta(payer, owner),
      );

    for (let i = 0, sent = 0; i < priced.length && sent < MAX_SETTLEMENTS; i += this.batch, sent++) {
      const group = priced.slice(i, i + this.batch);
      const instructions = payable(group);
      for (const position of group) {
        const price = prices.get(`${position.feed}@${position.expiry}`)!;
        instructions.push(...this.solo.settle({ position: position.view!, oracle: oracleKey, price }));
      }
      const txHash = await this.sendOwn(instructions, { kind: "settle", positionIds: group.map((p) => p.id) });
      for (const position of group) {
        const price = prices.get(`${position.feed}@${position.expiry}`)!;
        const decimals = this.options.oracle.feed(position.feed)?.decimals;
        position.state = "settling";
        position.outcome = {
          state: resultAt(position.side, position.view!.strike, price.price),
          closePrice: this.shown(price.price, decimals),
        };
        this.changed(position);
      }
      this.log(`Settling ${group.length} position(s) in ${txHash}`);
    }
    if (priced.length > 0) this.batch = MAX_BATCH;

    if (stale.length > 0) {
      const tip = await this.chainTime();
      const ready = stale.filter((p) => tip >= p.expiry + this.params.refundDelayMs + 1_000).slice(0, 4);
      if (ready.length === 0) return;
      const instructions = payable(ready);
      for (const position of ready) instructions.push(this.solo.refund({ position: position.view! }));
      const txHash = await this.sendOwn(instructions, { kind: "settle", positionIds: ready.map((p) => p.id) });
      for (const position of ready) {
        position.state = "settling";
        position.outcome = { state: "refunded", closePrice: null };
        this.changed(position);
      }
      this.log(`Refunding ${ready.length} position(s) in ${txHash}`);
    }
  }

  /**
   * The positions that have a price and are not closed yet: how many, how
   * many of them for longer than `lateAfterMs`, and how long the oldest has
   * waited. A late position means settlements are not landing: with the
   * unsigned refund a while away there is time to act, and this is the signal.
   */
  private lateness(now: number): { due: number; late: number; oldestMs: number } {
    let due = 0;
    let late = 0;
    let oldestMs = 0;
    for (const position of this.waitingForClose(now)) {
      due += 1;
      if (now - position.expiry > this.options.lateAfterMs) late += 1;
      oldestMs = Math.max(oldestMs, now - position.expiry);
    }
    return { due, late, oldestMs };
  }

  private *waitingForClose(now: number): Generator<Tracked> {
    for (const position of this.positions.values()) {
      if (position.expiry > now) continue;
      const open = position.state === "open" && position.priced === true;
      const sent = position.state === "settling" && position.outcome?.state !== "refunded";
      if (open || sent) yield position;
    }
  }

  /** Say so, once for each, when a priced position has stayed open for minutes. */
  private reportLate(now: number): void {
    for (const position of this.waitingForClose(now)) {
      if (position.alerted === true || now - position.expiry <= this.options.lateAfterMs) continue;
      position.alerted = true;
      this.log(
        `ALERT: position ${position.id} has a price and is still open` +
          ` ${Math.round((now - position.expiry) / 1000)} s after its expiry` +
          ` (${position.missed ?? 0} closing transaction(s) did not land)`,
      );
    }
  }
}
