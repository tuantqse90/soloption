import { expiryFor } from "../lib/grid";
import { toBase58, toBase64 } from "../lib/base58";
import { isAddress, verifyMessage, verifyText } from "../lib/keys";
import { mulBps, toBig, tusd } from "../lib/money";
import { AVATARS, defaultProfile, nameProblem, profileMessage } from "../lib/social";
import {
  ApiError,
  type ApiClient,
  type Balance,
  type BuildRequest,
  type BuildResponse,
  type Config,
  type Draft,
  type FaucetResponse,
  type FeedEvent,
  type Health,
  type LeaderRow,
  type Player,
  type PayoutSchedule,
  type Position,
  type PricePoint,
  type Profile,
  type ProfileRequest,
  type Session,
  type Side,
  type Social,
  type StreamHandlers,
  type SubmitRequest,
  type SubmitResponse,
  type TradeRequest,
  type TradeResponse,
  type TradeSignRequest,
  type Vault,
} from "./types";

// An in-memory stand-in for the whole operator service: prices that wander,
// balances, a faucet, a trading account, a vault, and trades that go
// sending -> open -> won / lost / tie on the same clock the real service keeps.
// Nothing here touches a chain. The app runs on it when no service is
// reachable (and says so), and the tests run on it with a clock they control.
//
// It is strict where the real service is strict: signatures are verified
// against the transaction hash, a trading key can only place trades, limits
// and balances are enforced, and quotes expire.

export type SimOptions = {
  /** The clock. Tests pass their own and call `step()`. */
  now?: () => number;
  /** Seed of the price walk and of every "random" hash. */
  seed?: number;
  /** Time from sending to a block. */
  blockTimeMs?: number;
  /** Share of one-tap trades that never land, 0 to 1. */
  failRate?: number;
  /** Delay of every answer, as a network would add. */
  latencyMs?: number;
  /** Share of submits answered with "the vault moved, sign again", 0 to 1. */
  rebuildRate?: number;
  /**
   * Other players: made-up bots that trade now and then, so the feed and the
   * leaderboard have somebody in them. Their trades are told and counted but
   * never touch the vault. Off unless asked for.
   */
  crowd?: boolean;
};

/** The simulation's other players, named as the real service names its bots. */
const CROWD: { name: string; avatar: string }[] = [
  { name: "Charles Hodlskinson", avatar: "🧔" },
  { name: "Bill Bytes", avatar: "💾" },
  { name: "Elon Tusk", avatar: "🚀" },
  { name: "Warren Bullfett", avatar: "🍔" },
  { name: "Satoshi Nakamoon", avatar: "👻" },
  { name: "Sam Altcoin", avatar: "🤖" },
  { name: "Jensen Hashrate", avatar: "🧥" },
  { name: "Vitalik Bullterin", avatar: "🦄" },
];

type Tally = { trades: number; wins: number; staked: bigint; pnl: bigint; streak: number };
type CrowdTrade = { owner: string; feed: string; side: Side; stake: bigint; reserve: bigint; strike: number; expiry: number };
const FEED_LIMIT = 60;

type FeedState = {
  id: string;
  name: string;
  group: string;
  decimals: number;
  base: number;
  /** Standard deviation of the relative move per second. */
  vol: number;
  price: number;
  history: PricePoint[];
};

type Wallet = {
  owner: string;
  address: string | null;
  walletTusd: bigint;
  /** Test SOL from the faucet. Nothing here spends it: the operator pays every fee. */
  walletLamports: bigint;
  accountTusd: bigint;
  session: Session | null;
  shares: bigint;
};

type SimPosition = Position & {
  signed: boolean;
  createdAt: number;
  landAt: number;
  settleAt: number;
  willFail: boolean;
  /** Where the stake came from and a win goes: the trading account or the wallet. */
  fromAccount: boolean;
};

type PendingBuild = {
  id: string;
  owner: string;
  request: BuildRequest;
  txHash: string;
  expiresAt: number;
  position?: SimPosition;
  rebuilds: number;
};

/** Shares on their way out of the vault. */
type SimRequest = { id: string; owner: string; shares: bigint; claimableAt: number };

/** One-tap trades waiting for the trading key's signature. */
type PendingTrade = { position: SimPosition; rebuilds: number };

type Subscriber = { owner: string | null; handlers: StreamHandlers };

const QUANTUM_MS = 250;
const HISTORY_SECONDS = 21_600;
const CATCH_UP_MS = 3_600_000;
const UNSIGNED_TRADE_TTL_MS = 30_000;
/** The notice a withdrawal gives. Short here, so it can be watched. */
const WITHDRAW_DELAY_MS = 120_000;
const AUTO_PAY_MAX_BPS = 100;
/** The protocol's part of every stake: the vault sets it aside when a trade opens. */
const PROTOCOL_FEE_BPS = 50;
/** The treasury collects once this much has gathered, as the service's keeper does. */
const COLLECT_FEES_AT = tusd(5);
const protocolFee = (stake: bigint): bigint => (stake * BigInt(PROTOCOL_FEE_BPS)) / 10_000n;
const PAYOUT_MIN_BPS = 7000;
/**
 * What a win pays, by a market's stakes of the last hour: 90% while it is
 * quiet, a point more for every $200, 95% from $1,000. The service's schedule
 * (off-chain payout.ts), with the same numbers.
 */
const PAYOUT: PayoutSchedule = { quietBps: 9000, busyBps: 9500, stepBps: 100, fullVolume: tusd(1000).toString(), windowMs: 3_600_000 };
/** The crowd's hour so far, so the markets do not all pay the same on the first look. */
const CROWD_VOLUME: [feed: string, dollars: number, minutesAgo: number][] = [
  ["BTC/USD", 380, 52],
  ["BTC/USD", 270, 21],
  ["ETH/USD", 240, 44],
  ["ETH/USD", 190, 9],
  ["SOL/USD", 215, 33],
  ["BONK/USD", 160, 27],
  ["WIF/USD", 90, 15],
  ["TSLAx/USD", 60, 38],
];
/** The share price a week before the simulation starts, against the price at its start. */
const WEEK_BEFORE = 1 / 1.0041;
const WEEK_MS = 7 * 86_400_000;
const YEAR_MS = 365 * 86_400_000;


/** Where a vault deposit's tUSD comes from: so much from the trading account, the rest from the wallet. */
function depositSources(
  wallet: { walletTusd: bigint; accountTusd: bigint },
  amount: bigint,
  fromAccount: bigint,
): { wallet: bigint; account: bigint } {
  if (fromAccount > amount) throw new ApiError("BAD_AMOUNT", "fromAccount is at most amount");
  if (fromAccount > wallet.accountTusd) throw new ApiError("NO_FUNDS", "The trading account does not hold that much");
  if (amount - fromAccount > wallet.walletTusd) {
    throw new ApiError("INSUFFICIENT_FUNDS", "Your wallet does not hold that much tUSD.");
  }
  return { wallet: amount - fromAccount, account: fromAccount };
}

/** mulberry32: a small seeded generator, enough for a price walk. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The address of the crowd's `index`-th bot: 32 bytes of one value, in base58. */
export function botOwner(index: number): string {
  return toBase58(new Uint8Array(32).fill(0xb0 + index));
}

/**
 * What stands for a transaction's message here: a line naming its id. The
 * wallet in this browser and the trading key sign these bytes, as they sign a
 * real message.
 */
export function simMessage(txHash: string): string {
  return toBase64(new TextEncoder().encode(`SOLOPTION simulated transaction ${txHash}`));
}

const SIM_ADDRESS = (fill: number): string => toBase58(new Uint8Array(32).fill(fill));

export class SimService implements ApiClient {
  readonly kind = "sim" as const;

  private readonly now: () => number;
  private readonly random: () => number;
  private readonly blockTimeMs: number;
  private readonly latencyMs: number;
  failRate: number;

  private readonly feeds: FeedState[];
  private readonly wallets = new Map<string, Wallet>();
  private readonly builds = new Map<string, PendingBuild>();
  private readonly trades = new Map<string, PendingTrade>();
  private readonly rebuildRate: number;
  private forcedRebuilds = 0;
  private live: SimPosition[] = [];
  private done: SimPosition[] = [];
  private readonly effects: { at: number; run: () => void }[] = [];
  private readonly subscribers = new Set<Subscriber>();
  private queue: (() => void)[] = [];
  private lastQuantum: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private counter = 0;

  private liquid = tusd(250_000);
  private reserved = 0n;
  /** The protocol's fees in the vault, and what the treasury took out so far. */
  private fees = 0n;
  private feesCollected = 0n;
  private shares = tusd(240_000);
  private requests: SimRequest[] = [];
  private readonly startedAt: number;
  /** Names people chose, by owner. */
  private readonly chosen = new Map<string, { name: string; avatar: string; at: number }>();
  private readonly bots = new Map<string, { name: string; avatar: string }>();
  private readonly tallies = new Map<string, Tally>();
  private events: FeedEvent[] = [];
  private crowdTrades: CrowdTrade[] = [];
  /** The stakes that landed, for the markets' volume. */
  private landed: { feed: string; stake: bigint; at: number }[] = [];
  /** What the open pages were last told of each market's rate. */
  private readonly ratesSent = new Map<string, string>();
  private crowdNextAt = Number.POSITIVE_INFINITY;
  /** The crowd's own dice: the trading above does not change with it. */
  private readonly crowdRandom: () => number;

  constructor(options: SimOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.random = rng(options.seed ?? 20261212);
    this.blockTimeMs = options.blockTimeMs ?? 6000;
    this.failRate = options.failRate ?? 0;
    this.latencyMs = options.latencyMs ?? 0;
    this.rebuildRate = options.rebuildRate ?? 0;
    this.startedAt = this.now();
    this.crowdRandom = rng((options.seed ?? 20261212) ^ 0xc0de);
    if (options.crowd) {
      CROWD.forEach((bot, index) => {
        const owner = botOwner(index);
        this.bots.set(owner, bot);
        // A past, so the leaderboard is not empty on the first look.
        const trades = 12 + Math.floor(this.crowdRandom() * 40);
        const wins = Math.round(trades * (0.42 + this.crowdRandom() * 0.16));
        const stake = tusd(4 + Math.floor(this.crowdRandom() * 10));
        this.tallies.set(owner, {
          trades,
          wins,
          staked: stake * BigInt(trades),
          pnl: mulBps(stake, 8200) * BigInt(wins) - stake * BigInt(trades - wins),
          streak: Math.floor(this.crowdRandom() * 3),
        });
      });
      this.crowdNextAt = this.startedAt + 4_000;
      for (const [feed, dollars, minutesAgo] of CROWD_VOLUME) {
        this.landed.push({ feed, stake: tusd(dollars), at: this.startedAt - minutesAgo * 60_000 });
      }
    }
    this.feeds = [
      { id: "SOL/USD", name: "Solana", group: "Majors", decimals: 3, base: 221.5, vol: 0.00026, price: 221.5, history: [] },
      { id: "BTC/USD", name: "Bitcoin", group: "Majors", decimals: 2, base: 97_250, vol: 0.00016, price: 97_250, history: [] },
      { id: "ETH/USD", name: "Ethereum", group: "Majors", decimals: 2, base: 3_642, vol: 0.0002, price: 3_642, history: [] },
      { id: "BONK/USD", name: "Bonk", group: "Solana long tail", decimals: 9, base: 0.00002184, vol: 0.00045, price: 0.00002184, history: [] },
      { id: "WIF/USD", name: "dogwifhat", group: "Solana long tail", decimals: 5, base: 1.8342, vol: 0.0004, price: 1.8342, history: [] },
      { id: "JUP/USD", name: "Jupiter", group: "Solana long tail", decimals: 5, base: 0.8731, vol: 0.00034, price: 0.8731, history: [] },
      { id: "TSLAx/USD", name: "Tesla xStock", group: "Tokenized stocks", decimals: 2, base: 412.6, vol: 0.00018, price: 412.6, history: [] },
      { id: "NVDAx/USD", name: "NVIDIA xStock", group: "Tokenized stocks", decimals: 2, base: 138.25, vol: 0.0002, price: 138.25, history: [] },
    ];
    // Half an hour of history, so the chart is full on the first frame.
    const now = Math.floor(this.now() / 1000) * 1000;
    let t = now - 1800_000;
    while (t < now) {
      t += QUANTUM_MS;
      this.walk(t);
    }
    this.lastQuantum = now;
    // Older prices, for dragging the chart back: a walk backwards from where
    // that half hour began, on its own generator so the trading above does
    // not change with how much history there is.
    const random = rng((options.seed ?? 20261212) ^ 0x51ed);
    const gaussian = () => Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12))) * Math.cos(2 * Math.PI * random());
    for (const feed of this.feeds) {
      const first = feed.history[0];
      if (!first) continue;
      let price = first[1];
      const older: PricePoint[] = [];
      for (let at = first[0] - 1000; at > now - HISTORY_SECONDS * 1000; at -= 1000) {
        price = Math.max(feed.base * 0.2, price * (1 + feed.vol * gaussian()) + (feed.base - price) * 0.00008);
        older.push([at, price]);
      }
      feed.history = older.reverse().concat(feed.history);
    }
  }

  // ---------------------------------------------------------------- clock

  /** Run in real time: advance four times a second. */
  start(): void {
    if (this.timer === null) this.timer = setInterval(() => this.step(), QUANTUM_MS);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Bring everything up to the clock: prices, blocks, expiries. */
  step(): void {
    const now = this.now();
    let q = this.lastQuantum;
    // A tab that slept for long does not replay more than an hour of it.
    const oldest = now - CATCH_UP_MS;
    if (q < oldest) q = Math.floor(oldest / QUANTUM_MS) * QUANTUM_MS;
    while (q + QUANTUM_MS <= now) {
      q += QUANTUM_MS;
      this.walk(q);
      this.process(q);
    }
    this.lastQuantum = q;
    for (const feed of this.feeds) {
      const event = { feed: feed.id, price: feed.price, t: q };
      this.emit(null, (h) => h.price?.(event));
    }
    this.flush();
  }

  private gaussian(): number {
    const u = Math.max(this.random(), 1e-12);
    const v = this.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  private walk(t: number): void {
    const scale = Math.sqrt(QUANTUM_MS / 1000);
    for (const feed of this.feeds) {
      const pull = (feed.base - feed.price) * 0.00002;
      feed.price = Math.max(feed.base * 0.2, feed.price * (1 + feed.vol * scale * this.gaussian()) + pull);
      if (t % 1000 === 0) {
        feed.history.push([t, feed.price]);
        if (feed.history.length > HISTORY_SECONDS) feed.history.splice(0, feed.history.length - HISTORY_SECONDS);
      }
    }
  }

  private process(t: number): void {
    for (let i = 0; i < this.effects.length; ) {
      const effect = this.effects[i]!;
      if (effect.at <= t) {
        this.effects.splice(i, 1);
        effect.run();
      } else i++;
    }
    for (const [id, build] of this.builds) if (build.expiresAt + 60_000 < t) this.builds.delete(id);
    for (const [id, trade] of this.trades) if (t - trade.position.createdAt > 300_000) this.trades.delete(id);

    for (const p of [...this.live]) {
      if (p.state === "sending") {
        const stale = !p.signed && t - p.createdAt > UNSIGNED_TRADE_TTL_MS;
        if (stale || t >= p.expiry || (p.signed && p.landAt <= t && p.willFail)) this.fail(p);
        else if (p.signed && p.landAt <= t) {
          p.state = "open";
          const reserve = toBig(p.reserve);
          const fee = protocolFee(toBig(p.stake));
          this.liquid -= reserve + fee;
          this.reserved += reserve;
          this.fees += fee;
          // The treasury takes the fees out once they are worth a transaction.
          if (this.fees >= COLLECT_FEES_AT) {
            this.feesCollected += this.fees;
            this.fees = 0n;
          }
          this.emitPosition(p);
          this.emitVault();
        }
      } else if (p.state === "open" && t >= p.expiry) {
        p.state = "settling";
        p.closePrice = this.feed(p.feed).price;
        p.settleAt = t + Math.round(this.blockTimeMs * 0.6);
        this.emitPosition(p);
      } else if (p.state === "settling" && p.settleAt <= t) {
        this.settle(p);
      }
    }

    // The keeper: a request that is due is paid by itself, while little of the
    // vault is at stake.
    for (const request of [...this.requests]) {
      if (request.claimableAt <= t && this.quiet()) this.pay(request);
    }
    this.crowdStep(t);
    this.tellRates();
  }

  // --------------------------------------------------------------- social

  private player(owner: string): Player {
    const bot = this.bots.get(owner);
    if (bot) return { owner, ...bot, bot: true };
    const chosen = this.chosen.get(owner);
    return { owner, ...(chosen ? { name: chosen.name, avatar: chosen.avatar } : defaultProfile(owner)), bot: false };
  }

  private profileOf(owner: string): Profile {
    return { ...this.player(owner), custom: this.bots.has(owner) || this.chosen.has(owner) };
  }

  /** What a win pays on a market now, the stakes behind it and the next step. */
  private rate(feedId: string): { payoutBps: number; volume: string; next: { payoutBps: number; volume: string } | null } {
    const now = this.now();
    this.landed = this.landed.filter((x) => x.at > now - PAYOUT.windowMs);
    const volume = this.landed.reduce((sum, x) => (x.feed === feedId ? sum + x.stake : sum), 0n);
    const steps = Math.ceil((PAYOUT.busyBps - PAYOUT.quietBps) / PAYOUT.stepBps);
    const full = toBig(PAYOUT.fullVolume);
    const reached = Number((volume * BigInt(steps)) / full > BigInt(steps) ? BigInt(steps) : (volume * BigInt(steps)) / full);
    const at = (step: number) => (step >= steps ? PAYOUT.busyBps : PAYOUT.quietBps + step * PAYOUT.stepBps);
    return {
      payoutBps: at(reached),
      volume: volume.toString(),
      next:
        reached >= steps
          ? null
          : { payoutBps: at(reached + 1), volume: ((full * BigInt(reached + 1) + BigInt(steps) - 1n) / BigInt(steps)).toString() },
    };
  }

  /** Tell the open pages which market's rate, or the volume behind it, changed. */
  private tellRates(): void {
    for (const feed of this.feeds) {
      const rate = this.rate(feed.id);
      const key = JSON.stringify(rate);
      const before = this.ratesSent.get(feed.id);
      if (before === key) continue;
      this.ratesSent.set(feed.id, key);
      if (before !== undefined) this.emit(null, (h) => h.payout?.({ feed: feed.id, ...rate }));
    }
  }

  /** Tell everybody what just happened. */
  private tell(owner: string, event: Omit<FeedEvent, "id" | "t" | keyof Player>): void {
    const full: FeedEvent = { id: `e${++this.counter}`, t: this.now(), ...this.player(owner), ...event };
    // A trade that opened counts toward its market's volume from here on.
    if (event.kind === "open" && event.feed !== null && event.stake !== null) {
      this.landed.push({ feed: event.feed, stake: toBig(event.stake), at: full.t });
    }
    this.events.push(full);
    if (this.events.length > FEED_LIMIT) this.events.splice(0, this.events.length - FEED_LIMIT);
    this.emit(null, (h) => h.feed?.(full));
  }

  /** A trade ended: count it for the leaderboard and tell of it. */
  private record(trade: {
    owner: string;
    feed: string;
    side: Side;
    stake: bigint;
    reserve: bigint;
    state: "won" | "lost" | "tie";
    txHash: string | null;
  }): void {
    const tally = this.tallies.get(trade.owner) ?? { trades: 0, wins: 0, staked: 0n, pnl: 0n, streak: 0 };
    tally.trades++;
    tally.staked += trade.stake;
    if (trade.state === "won") {
      tally.wins++;
      tally.pnl += trade.reserve;
      tally.streak++;
    } else if (trade.state === "lost") {
      tally.pnl -= trade.stake;
      tally.streak = 0;
    }
    this.tallies.set(trade.owner, tally);
    this.tell(trade.owner, {
      kind: trade.state,
      feed: trade.feed,
      side: trade.side,
      stake: trade.stake.toString(),
      amount: trade.state === "won" ? trade.reserve.toString() : null,
      txHash: trade.txHash,
    });
  }

  /** The other players: one of them trades now and then, and their rounds end. */
  private crowdStep(t: number): void {
    if (this.bots.size === 0) return;
    for (const trade of [...this.crowdTrades]) {
      if (t < trade.expiry) continue;
      this.crowdTrades = this.crowdTrades.filter((x) => x !== trade);
      const close = this.feed(trade.feed).price;
      const won = trade.side === "higher" ? close > trade.strike : close < trade.strike;
      this.record({ ...trade, state: close === trade.strike ? "tie" : won ? "won" : "lost", txHash: null });
    }
    if (t < this.crowdNextAt) return;
    const random = this.crowdRandom;
    this.crowdNextAt = t + 6_000 + Math.floor(random() * 22_000);
    const owners = [...this.bots.keys()];
    const owner = owners[Math.floor(random() * owners.length)]!;
    const feed = this.feeds[Math.floor(random() * this.feeds.length)]!;
    const side: Side = random() < 0.5 ? "higher" : "lower";
    const stake = tusd(2 + Math.floor(random() * random() * 38));
    this.crowdTrades.push({
      owner,
      feed: feed.id,
      side,
      stake,
      reserve: mulBps(stake, this.rate(feed.id).payoutBps),
      strike: feed.price,
      expiry: expiryFor(t, 180, 90),
    });
    this.tell(owner, { kind: "open", feed: feed.id, side, stake: stake.toString(), amount: null, txHash: null });
  }

  private rows(): LeaderRow[] {
    return [...this.tallies]
      .filter(([, tally]) => tally.trades > 0)
      .sort(([a, x], [b, y]) => (y.pnl > x.pnl ? 1 : y.pnl < x.pnl ? -1 : a < b ? -1 : 1))
      .map(([owner, tally], index) => ({
        rank: index + 1,
        ...this.player(owner),
        trades: tally.trades,
        wins: tally.wins,
        staked: tally.staked.toString(),
        pnl: tally.pnl.toString(),
        streak: tally.streak,
      }));
  }

  async social(owner?: string): Promise<Social> {
    await this.lag();
    // One session is all the simulation has: every window shows the same.
    const rows = this.rows();
    const top = rows.slice(0, 20);
    const mine = owner ? (rows.find((row) => row.owner === owner) ?? null) : null;
    return {
      // Under the name each player has now.
      feed: this.events
        .slice(-40)
        .reverse()
        .map((event) => ({ ...event, ...this.player(event.owner) })),
      leaders: { day: top, week: top, all: top },
      you: owner ? { ...this.profileOf(owner), rows: { day: mine, week: mine, all: mine } } : null,
      online: this.subscribers.size,
      players: this.tallies.size,
      bots: this.bots.size,
    };
  }

  async setProfile(request: ProfileRequest): Promise<{ profile: Profile }> {
    await this.lag();
    const { owner, issuedAt } = request;
    const message = profileMessage(owner, issuedAt, request.avatar, request.name);
    if (!isAddress(request.vkey) || !verifyText(request.vkey, message, request.signature)) {
      throw new ApiError("BAD_SIGNATURE", "The signature does not match");
    }
    const signer = request.vkey;
    const session = this.wallets.get(owner)?.session ?? null;
    if (signer !== owner && !(session !== null && session.key === signer && session.expiry > this.now())) {
      throw new ApiError("NOT_YOURS", "Sign with this wallet's key or its trading key", 403);
    }
    if (Math.abs(this.now() - issuedAt) > 600_000 || issuedAt <= (this.chosen.get(owner)?.at ?? 0)) {
      throw new ApiError("STALE", "This change was signed too long ago. Try again.");
    }
    const problem = nameProblem(request.name);
    if (problem) throw new ApiError("BAD_NAME", problem);
    const name = request.name.replace(/\s+/g, " ").trim();
    if ([...this.bots.values()].some((bot) => bot.name.toLowerCase() === name.toLowerCase())) {
      throw new ApiError("BAD_NAME", "This name is taken");
    }
    if (!AVATARS.includes(request.avatar)) throw new ApiError("BAD_AVATAR", "Pick one of the pictures on offer");
    this.chosen.set(owner, { name, avatar: request.avatar, at: issuedAt });
    const profile = this.profileOf(owner);
    this.emit(null, (h) => h.profile?.(profile));
    this.flush();
    return { profile };
  }

  /** Is little enough of the vault set aside for a due request to be paid by itself? */
  private quiet(): boolean {
    return this.reserved * 10_000n <= BigInt(AUTO_PAY_MAX_BPS) * this.nav();
  }

  /** With every open trade counted as won by the vault: what a deposit pays for. */
  private entryNav(): bigint {
    const bps = BigInt(PAYOUT_MIN_BPS);
    return this.nav() + (this.reserved * 10_000n + bps - 1n) / bps;
  }

  /** What shares redeem: their part of what is free. */
  private exitValue(shares: bigint): bigint {
    return this.shares === 0n ? 0n : (shares * this.liquid) / this.shares;
  }

  /** Pay a withdrawal request at the exit price of this moment. */
  private pay(request: SimRequest): void {
    if (!this.requests.includes(request)) return;
    const left = this.shares - request.shares;
    // The last shares stay while trades are open.
    if (left === 0n && this.reserved !== 0n) return;
    const amount = this.exitValue(request.shares);
    this.requests = this.requests.filter((r) => r !== request);
    this.shares = left;
    this.liquid -= amount;
    const wallet = this.wallet(request.owner);
    wallet.walletTusd += amount;
    const paid = { id: request.id, shares: request.shares.toString(), amount: amount.toString(), txHash: this.hash() };
    this.emit(request.owner, (h) => h.withdrawal?.(paid));
    this.emitBalance(request.owner);
    this.emitVault();
  }

  private fail(p: SimPosition): void {
    p.state = "failed";
    this.live = this.live.filter((x) => x !== p);
    const wallet = this.wallet(p.owner);
    if (p.fromAccount) wallet.accountTusd += toBig(p.stake);
    else wallet.walletTusd += toBig(p.stake);
    this.emitPosition(p);
    this.emitBalance(p.owner);
  }

  private settle(p: SimPosition): void {
    const close = p.closePrice ?? this.feed(p.feed).price;
    const stake = toBig(p.stake);
    const reserve = toBig(p.reserve);
    const won = p.side === "higher" ? close > p.strike : close < p.strike;
    const tie = close === p.strike;
    const wallet = this.wallet(p.owner);
    const credit = (amount: bigint) => {
      if (p.fromAccount) wallet.accountTusd += amount;
      else wallet.walletTusd += amount;
    };
    this.reserved -= reserve;
    if (tie) {
      p.state = "tie";
      credit(stake);
      this.liquid += reserve;
    } else if (won) {
      p.state = "won";
      credit(stake + reserve);
    } else {
      p.state = "lost";
      this.liquid += stake + reserve;
    }
    p.closeTx = this.hash();
    this.live = this.live.filter((x) => x !== p);
    this.done.unshift(p);
    this.record({ owner: p.owner, feed: p.feed, side: p.side, stake, reserve, state: p.state, txHash: p.closeTx });
    this.emitPosition(p);
    this.emitBalance(p.owner);
    this.emitVault();
  }

  // --------------------------------------------------------------- events

  private emit(owner: string | null, send: (handlers: StreamHandlers) => void): void {
    for (const sub of this.subscribers) {
      if (owner !== null && sub.owner !== owner) continue;
      this.queue.push(() => send(sub.handlers));
    }
  }

  private flush(): void {
    const queue = this.queue;
    this.queue = [];
    for (const send of queue) send();
  }

  private emitPosition(p: SimPosition): void {
    const copy = this.publicPosition(p);
    this.emit(p.owner, (h) => h.position?.(copy));
  }

  private emitBalance(owner: string): void {
    const balance = this.balanceOf(owner);
    this.emit(owner, (h) => h.balance?.(balance));
  }

  private emitVault(): void {
    for (const sub of this.subscribers) {
      const address = sub.owner ? this.wallets.get(sub.owner)?.address ?? undefined : undefined;
      const vault = this.vaultOf(address);
      this.queue.push(() => sub.handlers.vault?.(vault));
    }
  }

  // --------------------------------------------------------------- helpers

  private async lag(): Promise<void> {
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
  }

  /** Answer the next `count` submits with 409 `REBUILD`, as when the vault moves. */
  rebuildNext(count: number): void {
    this.forcedRebuilds = count;
  }

  /** Whether this submit finds the vault moved. Never more than 3 times in a row by chance. */
  private vaultMoved(rebuilds: number): boolean {
    if (this.forcedRebuilds > 0) {
      this.forcedRebuilds--;
      return true;
    }
    return this.rebuildRate > 0 && rebuilds < 3 && this.random() < this.rebuildRate;
  }

  /** Not a transaction: only its message is ever signed here. */
  private fakeTx(txHash: string): string {
    return toBase64(new TextEncoder().encode(`simulated:${txHash}`));
  }

  private bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = Math.floor(this.random() * 256);
    return out;
  }

  /** A transaction id as Solana has them: a 64-byte signature in base58. */
  private hash(): string {
    return toBase58(this.bytes(64));
  }

  /** An account's address: what a position or a withdrawal request is known by. */
  private address(): string {
    return toBase58(this.bytes(32));
  }

  private feed(id: string): FeedState {
    const feed = this.feeds.find((f) => f.id === id);
    if (!feed) throw new ApiError("UNKNOWN_FEED", `There is no market called ${id}.`, 404);
    return feed;
  }

  private wallet(owner: string): Wallet {
    if (!isAddress(owner)) throw new ApiError("BAD_OWNER", "The owner must be a wallet's public key in base58.");
    let wallet = this.wallets.get(owner);
    if (!wallet) {
      wallet = {
        owner,
        address: null,
        walletTusd: 0n,
        walletLamports: 0n,
        accountTusd: 0n,
        session: null,
        shares: 0n,
      };
      this.wallets.set(owner, wallet);
    }
    return wallet;
  }

  private walletAt(address: string): Wallet {
    if (typeof address !== "string" || !isAddress(address)) {
      throw new ApiError("BAD_ADDRESS", "That is not a wallet address.");
    }
    const wallet = this.wallet(address);
    wallet.address = address;
    return wallet;
  }

  private nav(): bigint {
    return this.liquid + this.reserved;
  }

  private publicPosition(p: SimPosition): Position {
    return {
      id: p.id,
      owner: p.owner,
      feed: p.feed,
      side: p.side,
      stake: p.stake,
      reserve: p.reserve,
      payout: p.payout,
      strike: p.strike,
      openedAt: p.openedAt,
      expiry: p.expiry,
      state: p.state,
      openTx: p.openTx,
      closeTx: p.closeTx,
      closePrice: p.closePrice,
      oneTap: p.oneTap,
    };
  }

  private balanceOf(owner: string, address?: string): Balance {
    const wallet = this.wallet(owner);
    if (address) wallet.address = address;
    return {
      wallet:
        wallet.address === null
          ? null
          : { tusd: wallet.walletTusd.toString(), lamports: wallet.walletLamports.toString() },
      account: { tusd: wallet.accountTusd.toString(), session: wallet.session },
      shares: wallet.shares.toString(),
    };
  }

  private vaultOf(address?: string): Vault {
    const nav = this.nav();
    const now = this.now();
    let owner: string | null = null;
    let yours = 0n;
    if (address) {
      if (isAddress(address)) {
        owner = address;
        yours = this.wallets.get(owner)?.shares ?? 0n;
      }
    }
    const price = this.shares === 0n ? 1 : Number(nav) / Number(this.shares);
    const per = (worth: bigint) => (this.shares === 0n ? 1 : Number(worth) / Number(this.shares));
    // The record: a week of history before the simulation started, then
    // whatever its own trades did to the share price.
    const then = (250_000 / 240_000) * WEEK_BEFORE;
    const since = this.startedAt - WEEK_MS;
    const change = price / then - 1;
    const day = { trades: 0, staked: 0n, kept: 0n, paid: 0n, fees: 0n };
    for (const p of this.done) {
      if (p.expiry <= now - 86_400_000) continue;
      if (p.state !== "won" && p.state !== "lost" && p.state !== "tie") continue;
      day.trades++;
      day.staked += toBig(p.stake);
      day.fees += protocolFee(toBig(p.stake));
      if (p.state === "lost") day.kept += toBig(p.stake);
      if (p.state === "won") day.paid += toBig(p.reserve);
    }
    return {
      address: owner === null ? null : (address ?? null),
      liquid: this.liquid.toString(),
      reserved: this.reserved.toString(),
      nav: nav.toString(),
      shares: this.shares.toString(),
      sharePrice: price,
      entryPrice: per(this.entryNav()),
      exitPrice: per(this.liquid),
      autoPay: this.quiet(),
      fees: this.fees.toString(),
      feesCollected: this.feesCollected.toString(),
      protocolFeeBps: PROTOCOL_FEE_BPS,
      performance: { since, sharePriceThen: then, change, apy: Math.pow(1 + change, YEAR_MS / (now - since)) - 1 },
      day: {
        trades: day.trades,
        staked: day.staked.toString(),
        kept: day.kept.toString(),
        paid: day.paid.toString(),
        fees: day.fees.toString(),
        // The crowd's trades are told and counted, but never touch this vault.
        bots: 0,
      },
      openPositions: this.live.filter((p) => p.state === "open" || p.state === "settling").length,
      exposureBps: nav === 0n ? 0 : Number((this.reserved * 10_000n) / nav),
      yourShares: yours.toString(),
      yourValue: this.exitValue(yours).toString(),
      requests: this.requests
        .filter((r) => r.owner === owner)
        .sort((a, b) => a.claimableAt - b.claimableAt)
        .map((r) => ({
          id: r.id,
          shares: r.shares.toString(),
          value: this.exitValue(r.shares).toString(),
          claimableAt: r.claimableAt,
          state: r.claimableAt <= now ? ("due" as const) : ("waiting" as const),
        })),
    };
  }

  private configNow(): Config {
    return {
      network: "localnet",
      explorer: null,
      tusd: { mint: SIM_ADDRESS(0x5d), decimals: 6 },
      program: { id: SIM_ADDRESS(0x3a), config: SIM_ADDRESS(0xe1), vault: SIM_ADDRESS(0x7c), shareMint: SIM_ADDRESS(0x4b) },
      settings: { paused: false },
      params: {
        payoutMinBps: PAYOUT_MIN_BPS,
        payoutMaxBps: 9500,
        minStake: tusd(1).toString(),
        maxStake: tusd(5000).toString(),
        maxExposureBps: 3000,
        minLeadMs: 30_000,
        maxDurationMs: 3_600_000,
        maxQuoteAgeMs: 180_000,
        refundDelayMs: 21_600_000,
        withdrawDelayMs: WITHDRAW_DELAY_MS,
        autoPayMaxBps: AUTO_PAY_MAX_BPS,
        protocolFeeBps: PROTOCOL_FEE_BPS,
        treasury: SIM_ADDRESS(0x7e),
      },
      feeds: this.feeds.map((f) => ({
        id: f.id,
        name: f.name,
        group: f.group,
        decimals: f.decimals,
        source: "Simulated",
        ...this.rate(f.id),
      })),
      payout: PAYOUT,
      durations: [
        { seconds: 180, cutoff: 90 },
        { seconds: 300, cutoff: 90 },
        { seconds: 900, cutoff: 120 },
      ],
      priceSource: "Simulated",
      quoteHoldMs: 20_000,
      faucet: { tusd: tusd(1000).toString(), sol: "50000000" },
      blockTimeMs: this.blockTimeMs,
      withdrawWaitMs: WITHDRAW_DELAY_MS,
      avatars: AVATARS,
    };
  }

  /** Opaque, and the same through a rebuild, when the opening transaction changes. */
  private positionId(): string {
    return this.address();
  }

  /** Check a trade against the limits and make the position it would open. */
  private quote(
    owner: string,
    feedId: string,
    side: Side,
    stakeText: string,
    duration: number,
    oneTap: boolean,
    minPayoutBps?: number,
  ): SimPosition {
    const config = this.configNow();
    const feed = this.feed(feedId);
    if (side !== "higher" && side !== "lower") throw new ApiError("BAD_SIDE", "A trade is higher or lower.");
    const slot = config.durations.find((d) => d.seconds === duration);
    if (!slot) throw new ApiError("BAD_DURATION", "Trades last 3, 5 or 15 minutes.");
    const stake = toBig(stakeText);
    if (stake < toBig(config.params.minStake)) throw new ApiError("STAKE_TOO_SMALL", "The smallest trade is $1.");
    if (stake > toBig(config.params.maxStake)) throw new ApiError("STAKE_TOO_LARGE", "The largest trade is $5,000.");
    const { payoutBps } = this.rate(feed.id);
    if (minPayoutBps !== undefined && payoutBps < minPayoutBps) {
      throw new ApiError("PAYOUT_MOVED", `This market now pays ${payoutBps / 100}% on a win. Tap again to trade at it.`, 409);
    }
    const reserve = mulBps(stake, payoutBps);
    if (reserve + protocolFee(stake) > this.liquid) {
      throw new ApiError("VAULT_EMPTY", "The vault cannot cover this trade right now.");
    }
    if ((this.reserved + reserve) * 10_000n > BigInt(config.params.maxExposureBps) * this.nav()) {
      throw new ApiError("EXPOSURE", "The vault has reached its limit of open trades. Try a smaller amount.");
    }
    const now = this.now();
    const txHash = this.hash();
    return {
      id: this.positionId(),
      owner,
      feed: feed.id,
      side,
      stake: stake.toString(),
      reserve: reserve.toString(),
      payout: (stake + reserve).toString(),
      strike: feed.price,
      openedAt: now,
      expiry: expiryFor(now, slot.seconds, slot.cutoff),
      state: "sending",
      openTx: txHash,
      closeTx: null,
      closePrice: null,
      oneTap,
      signed: false,
      createdAt: now,
      landAt: 0,
      settleAt: 0,
      willFail: false,
      fromAccount: oneTap,
    };
  }

  // ------------------------------------------------------------------ API

  async health(): Promise<Health> {
    await this.lag();
    const now = this.now();
    return { ok: true, network: "localnet", tip: { slot: Math.floor(now / 1000), time: now } };
  }

  async config(): Promise<Config> {
    await this.lag();
    return this.configNow();
  }

  stream(owner: string | null, handlers: StreamHandlers): () => void {
    const sub: Subscriber = { owner, handlers };
    this.subscribers.add(sub);
    queueMicrotask(() => handlers.status?.(true));
    return () => {
      this.subscribers.delete(sub);
    };
  }

  async prices(feedId: string, seconds: number): Promise<{ feed: string; points: PricePoint[] }> {
    await this.lag();
    const feed = this.feed(feedId);
    const from = this.now() - seconds * 1000;
    return { feed: feed.id, points: feed.history.filter(([t]) => t >= from).map(([t, p]) => [t, p]) };
  }

  async balance(owner: string, address?: string): Promise<Balance> {
    await this.lag();
    return this.balanceOf(owner, address);
  }

  async positions(owner: string): Promise<{ open: Position[]; closed: Position[] }> {
    await this.lag();
    return {
      open: this.live.filter((p) => p.owner === owner).map((p) => this.publicPosition(p)),
      closed: this.done.filter((p) => p.owner === owner).map((p) => this.publicPosition(p)),
    };
  }

  async vault(address?: string): Promise<Vault> {
    await this.lag();
    return this.vaultOf(address);
  }

  async faucet(address: string): Promise<FaucetResponse> {
    await this.lag();
    const wallet = this.walletAt(address);
    const config = this.configNow();
    if (wallet.walletTusd > tusd(50_000)) {
      throw new ApiError("FAUCET_LIMIT", "This wallet already holds plenty of test funds.", 429);
    }
    const txHash = this.hash();
    this.effects.push({
      at: this.now() + this.blockTimeMs,
      run: () => {
        wallet.walletTusd += toBig(config.faucet.tusd);
        wallet.walletLamports += toBig(config.faucet.sol);
        this.emitBalance(wallet.owner);
      },
    });
    return { txHash, tusd: config.faucet.tusd, sol: config.faucet.sol };
  }

  async buildTx(request: BuildRequest): Promise<BuildResponse> {
    await this.lag();
    const wallet = this.walletAt(request.wallet?.address);
    const now = this.now();
    let expiresAt = now + 120_000;
    let position: SimPosition | undefined;
    let summary: Record<string, unknown> = { action: request.action };

    switch (request.action) {
      case "account.fund": {
        const amount = toBig(request.params.amount);
        const session = request.params.session;
        if (amount <= 0n) throw new ApiError("BAD_AMOUNT", "Enter an amount to move.");
        if (amount > wallet.walletTusd) throw new ApiError("INSUFFICIENT_FUNDS", "Your wallet does not hold that much tUSD.");
        if (!isAddress(session.key)) throw new ApiError("BAD_SESSION", "The trading key must be a public key in base58.");
        if (session.expiry <= now) throw new ApiError("BAD_SESSION", "The trading key would already be expired.");
        summary = { ...summary, amount: amount.toString(), session };
        break;
      }
      case "account.withdraw": {
        const amount = request.params.amount === "all" ? wallet.accountTusd : toBig(request.params.amount);
        if (amount <= 0n) throw new ApiError("BAD_AMOUNT", "There is nothing to withdraw.");
        if (amount > wallet.accountTusd) throw new ApiError("INSUFFICIENT_FUNDS", "Your trading account does not hold that much.");
        summary = { ...summary, amount: amount.toString() };
        break;
      }
      case "vault.deposit": {
        const amount = toBig(request.params.amount);
        if (amount <= 0n) throw new ApiError("BAD_AMOUNT", "Enter an amount to deposit.");
        depositSources(wallet, amount, toBig(request.params.fromAccount));
        const minted = this.shares === 0n ? amount : (amount * this.shares) / this.entryNav();
        summary = { ...summary, amount: amount.toString(), shares: minted.toString() };
        break;
      }
      case "vault.withdraw": {
        const shares = toBig(request.params.shares);
        if (shares <= 0n) throw new ApiError("BAD_AMOUNT", "Enter how much to withdraw.");
        if (shares < tusd(1)) throw new ApiError("BAD_AMOUNT", "A withdrawal is at least 1 share.");
        if (shares > wallet.shares) throw new ApiError("INSUFFICIENT_FUNDS", "You do not hold that many shares.");
        summary = { ...summary, shares: shares.toString(), claimableAt: now + WITHDRAW_DELAY_MS };
        break;
      }
      case "vault.cancel":
      case "vault.claim": {
        const found = this.requests.find((r) => r.id === request.params.request);
        if (!found) throw new ApiError("NO_REQUEST", "This withdrawal is not waiting any more: it was paid or cancelled.", 404);
        if (found.owner !== wallet.owner) throw new ApiError("NOT_YOURS", "This withdrawal belongs to another wallet.", 403);
        if (request.action === "vault.claim" && found.claimableAt > now) {
          throw new ApiError("NOT_DUE", "This withdrawal is not due yet.", 409);
        }
        summary = { ...summary, shares: found.shares.toString() };
        break;
      }
      case "trade": {
        const { feed, side, stake, duration, minPayoutBps } = request.params;
        position = this.quote(wallet.owner, feed, side, stake, duration, false, minPayoutBps);
        if (toBig(stake) > wallet.walletTusd) throw new ApiError("INSUFFICIENT_FUNDS", "Your wallet does not hold that much tUSD.");
        expiresAt = Math.min(now + this.configNow().quoteHoldMs, position.expiry);
        summary = { ...summary, strike: position.strike, expiry: position.expiry };
        break;
      }
    }

    const id = `b${++this.counter}`;
    const txHash = position?.openTx ?? this.hash();
    this.builds.set(id, { id, owner: wallet.owner, request, txHash, expiresAt, position, rebuilds: 0 });
    return {
      id,
      tx: this.fakeTx(txHash),
      message: simMessage(txHash),
      txHash,
      expiresAt,
      summary,
      position: position ? this.publicPosition(position) : undefined,
    };
  }

  async submitTx(request: SubmitRequest): Promise<SubmitResponse> {
    await this.lag();
    const build = this.builds.get(request.id);
    if (!build) throw new ApiError("UNKNOWN_TX", "That transaction is no longer waiting. Start again.", 404);
    const now = this.now();
    if (now > build.expiresAt) {
      this.builds.delete(build.id);
      throw new ApiError("QUOTE_EXPIRED", "That took too long and the transaction expired. Start again.", 410);
    }
    if (request.signedTx !== undefined && !request.signatures?.length) {
      throw new ApiError("SIM_WALLET", "The simulation only takes signatures from the wallet in this browser.");
    }
    const signed = (request.signatures ?? []).some(
      (s) => s.vkey === build.owner && verifyMessage(s.vkey, simMessage(build.txHash), s.signature),
    );
    if (!signed) throw new ApiError("BAD_SIGNATURE", "The transaction was not signed by the wallet that pays for it.");
    if (this.vaultMoved(build.rebuilds)) {
      // Same request, same id, a new transaction to sign. A held price stays held.
      build.rebuilds++;
      build.txHash = this.hash();
      if (build.position) build.position.openTx = build.txHash;
      throw this.rebuild({
        id: build.id,
        tx: this.fakeTx(build.txHash),
        message: simMessage(build.txHash),
        txHash: build.txHash,
        expiresAt: build.expiresAt,
      });
    }
    this.builds.delete(build.id);

    const wallet = this.wallet(build.owner);
    const landAt = now + this.blockTimeMs;
    const action = build.request;
    let position: SimPosition | undefined;

    switch (action.action) {
      case "account.fund": {
        const amount = toBig(action.params.amount);
        if (amount > wallet.walletTusd) throw new ApiError("INSUFFICIENT_FUNDS", "Your wallet does not hold that much tUSD.");
        wallet.walletTusd -= amount;
        this.effects.push({
          at: landAt,
          run: () => {
            wallet.accountTusd += amount;
            wallet.session = action.params.session;
            this.emitBalance(wallet.owner);
          },
        });
        break;
      }
      case "account.withdraw": {
        const amount = action.params.amount === "all" ? wallet.accountTusd : toBig(action.params.amount);
        if (amount > wallet.accountTusd) throw new ApiError("INSUFFICIENT_FUNDS", "Your trading account does not hold that much.");
        wallet.accountTusd -= amount;
        const emptied = wallet.accountTusd === 0n;
        this.effects.push({
          at: landAt,
          run: () => {
            wallet.walletTusd += amount;
            if (emptied && wallet.accountTusd === 0n) wallet.session = null;
            this.emitBalance(wallet.owner);
          },
        });
        break;
      }
      case "vault.deposit": {
        const amount = toBig(action.params.amount);
        const source = depositSources(wallet, amount, toBig(action.params.fromAccount));
        wallet.walletTusd -= source.wallet;
        wallet.accountTusd -= source.account;
        this.effects.push({
          at: landAt,
          run: () => {
            const minted = this.shares === 0n ? amount : (amount * this.shares) / this.entryNav();
            this.liquid += amount;
            this.shares += minted;
            wallet.shares += minted;
            this.emitBalance(wallet.owner);
            this.emitVault();
          },
        });
        this.tell(wallet.owner, {
          kind: "deposit",
          feed: null,
          side: null,
          stake: null,
          amount: amount.toString(),
          txHash: build.txHash,
        });
        break;
      }
      case "vault.withdraw": {
        const shares = toBig(action.params.shares);
        if (shares > wallet.shares) throw new ApiError("INSUFFICIENT_FUNDS", "You do not hold that many shares.");
        // Nothing is paid now: the shares wait in a request.
        wallet.shares -= shares;
        const made: SimRequest = {
          id: this.address(),
          owner: wallet.owner,
          shares,
          claimableAt: now + WITHDRAW_DELAY_MS,
        };
        this.effects.push({
          at: landAt,
          run: () => {
            this.requests.push(made);
            this.emitBalance(wallet.owner);
            this.emitVault();
          },
        });
        break;
      }
      case "vault.cancel": {
        const found = this.requests.find((r) => r.id === action.params.request && r.owner === wallet.owner);
        if (!found) throw new ApiError("NO_REQUEST", "This withdrawal is not waiting any more: it was paid or cancelled.", 404);
        this.effects.push({
          at: landAt,
          run: () => {
            if (!this.requests.includes(found)) return;
            this.requests = this.requests.filter((r) => r !== found);
            wallet.shares += found.shares;
            this.emitBalance(wallet.owner);
            this.emitVault();
          },
        });
        break;
      }
      case "vault.claim": {
        const found = this.requests.find((r) => r.id === action.params.request && r.owner === wallet.owner);
        if (!found) throw new ApiError("NO_REQUEST", "This withdrawal is not waiting any more: it was paid or cancelled.", 404);
        // Signed by its owner: paid at the exit price, whatever is at stake.
        this.effects.push({ at: landAt, run: () => this.pay(found) });
        break;
      }
      case "trade": {
        position = build.position!;
        const stake = toBig(position.stake);
        if (stake > wallet.walletTusd) throw new ApiError("INSUFFICIENT_FUNDS", "Your wallet does not hold that much tUSD.");
        wallet.walletTusd -= stake;
        position.signed = true;
        position.landAt = landAt;
        this.live.push(position);
        this.emitPosition(position);
        this.told(position);
        break;
      }
    }
    this.emitBalance(wallet.owner);
    this.flush();
    return { txHash: build.txHash, position: position ? this.publicPosition(position) : undefined };
  }

  async trade(request: TradeRequest): Promise<TradeResponse> {
    await this.lag();
    const wallet = this.wallet(request.owner);
    const now = this.now();
    if (!wallet.session) throw new ApiError("NO_SESSION", "One tap is not turned on for this wallet.");
    if (wallet.session.expiry <= now) throw new ApiError("SESSION_EXPIRED", "Your trading key has expired. Turn one tap on again.");
    const position = this.quote(request.owner, request.feed, request.side, request.stake, request.duration, true, request.minPayoutBps);
    const stake = toBig(position.stake);
    if (stake > wallet.accountTusd) {
      throw new ApiError("INSUFFICIENT_FUNDS", "Your trading account does not hold that much. Deposit to keep trading.");
    }
    wallet.accountTusd -= stake;
    const id = `t${++this.counter}`;
    this.trades.set(id, { position, rebuilds: 0 });
    this.live.push(position);
    this.emitPosition(position);
    this.emitBalance(request.owner);
    this.flush();
    return { id, txHash: position.openTx, message: simMessage(position.openTx), position: this.publicPosition(position) };
  }

  async tradeSign(request: TradeSignRequest): Promise<{ position: Position }> {
    await this.lag();
    const pending = this.trades.get(request.id);
    if (!pending || pending.position.signed) {
      throw new ApiError("UNKNOWN_TRADE", "That trade is no longer waiting for a signature.", 404);
    }
    const position = pending.position;
    if (position.state !== "sending") {
      this.trades.delete(request.id);
      throw new ApiError("QUOTE_EXPIRED", "That trade waited too long for its signature. Place it again.", 410);
    }
    const session = this.wallet(position.owner).session;
    const ok =
      session !== null &&
      request.vkey === session.key &&
      verifyMessage(request.vkey, simMessage(position.openTx), request.signature);
    if (!ok) throw new ApiError("BAD_SIGNATURE", "The trade was not signed by this account's trading key.");
    if (this.vaultMoved(pending.rebuilds)) {
      pending.rebuilds++;
      position.openTx = this.hash();
      this.emitPosition(position);
      this.flush();
      throw this.rebuild({
        id: request.id,
        tx: this.fakeTx(position.openTx),
        message: simMessage(position.openTx),
        txHash: position.openTx,
        expiresAt: position.createdAt + UNSIGNED_TRADE_TTL_MS,
      });
    }
    this.trades.delete(request.id);
    position.signed = true;
    position.landAt = this.now() + Math.round(this.blockTimeMs * (0.6 + this.random() * 0.8));
    position.willFail = this.random() < this.failRate;
    this.told(position);
    this.flush();
    return { position: this.publicPosition(position) };
  }

  /** A trade was sent: everybody hears of it. */
  private told(position: SimPosition): void {
    this.tell(position.owner, {
      kind: "open",
      feed: position.feed,
      side: position.side,
      stake: position.stake,
      amount: null,
      txHash: position.openTx,
    });
  }

  private rebuild(draft: Draft): ApiError {
    return new ApiError("REBUILD", "The vault moved. Sign the transaction again.", 409, draft);
  }

  // ----------------------------------------------------------------- demo

  /**
   * Put a wallet into a ready-made state, for screenshots and manual checks of
   * the simulation: funded, one tap on, one trade on chain and three sending.
   * With no session: funded only.
   */
  seedDemo(address: string, session: Session | null): void {
    const wallet = this.walletAt(address);
    const now = this.now();
    wallet.walletTusd = tusd(875);
    wallet.walletLamports = 50_000_000n;
    if (session === null) {
      // Funded, nothing else: the state just before one tap is turned on.
      wallet.walletTusd = tusd(1000);
      wallet.accountTusd = 0n;
      wallet.session = null;
      return;
    }
    wallet.accountTusd = tusd(400);
    wallet.session = session;
    wallet.shares = tusd(960);
    const make = (feedId: string, side: Side, dollars: number, agoMs: number, state: "open" | "sending", offset: number): void => {
      const feed = this.feed(feedId);
      const at = now - agoMs;
      const past = feed.history.find(([t]) => t >= at)?.[1] ?? feed.price;
      const stake = tusd(dollars);
      const reserve = mulBps(stake, this.rate(feed.id).payoutBps);
      const txHash = this.hash();
      const p: SimPosition = {
        id: this.positionId(),
        owner: wallet.owner,
        feed: feed.id,
        side,
        stake: stake.toString(),
        reserve: reserve.toString(),
        payout: (stake + reserve).toString(),
        strike: past * (1 + offset),
        openedAt: at,
        expiry: expiryFor(now, 180, 45),
        state,
        openTx: txHash,
        closeTx: null,
        closePrice: null,
        oneTap: true,
        signed: true,
        createdAt: at,
        landAt: state === "sending" ? now + this.blockTimeMs + agoMs : 0,
        settleAt: 0,
        willFail: false,
        fromAccount: true,
      };
      if (state === "open") {
        this.liquid -= reserve;
        this.reserved += reserve;
      }
      this.live.push(p);
    };
    const first = this.feeds[0]!.id;
    make(first, "lower", 25, 38_000, "open", 0.00035);
    make(first, "higher", 25, 3_000, "sending", 0);
    make(first, "higher", 25, 2_000, "sending", 0.00002);
    make(first, "higher", 25, 1_000, "sending", -0.00003);
    // Two finished trades, so History is not empty.
    for (const [side, dollars, won] of [["higher", 50, true], ["lower", 25, false]] as const) {
      const feed = this.feeds[1]!;
      const stake = tusd(dollars);
      const reserve = mulBps(stake, this.rate(feed.id).payoutBps);
      const txHash = this.hash();
      const strike = feed.price * 0.999;
      this.done.push({
        id: this.positionId(),
        owner: wallet.owner,
        feed: feed.id,
        side,
        stake: stake.toString(),
        reserve: reserve.toString(),
        payout: (stake + reserve).toString(),
        strike,
        openedAt: now - 600_000,
        expiry: now - 420_000,
        state: won ? "won" : "lost",
        openTx: txHash,
        closeTx: this.hash(),
        closePrice: (side === "higher") === won ? strike * 1.0006 : strike * 0.9994,
        oneTap: true,
        signed: true,
        createdAt: now - 600_000,
        landAt: 0,
        settleAt: 0,
        willFail: false,
        fromAccount: true,
      });
    }
  }
}
