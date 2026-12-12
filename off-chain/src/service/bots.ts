import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

import { type KeyPair, keyPairFrom, signMessage } from "../oracle/sign.js";
import type { Side } from "../protocol/math.js";
import { ApiError, type Service } from "./service.js";

// The house's own traders. An instance nobody is trading on shows nothing: no
// open trades, no feed, a vault that never moves. So the operator can run a
// few bots, each with a name, a style and its own key. They are players like
// any other: each has a wallet and a trading account, asks the service for a
// trade the way the web app does, and signs it with its own trading key. They
// know nothing the public does not: prices so far, and what is open.
//
// Wherever a bot shows up it is marked as one. They are off unless asked for.

const TUSD = 1_000_000n;
const DAY_MS = 86_400_000;
/** How long a bot's trading key is good for. */
const SESSION_MS = 30 * DAY_MS;
/** What a trading bot is given at a time. */
const GRANT = 1_000n * TUSD;
/** What the liquidity bot puts in the vault at a time. */
const CHUNK = 10_000n * TUSD;
/** Trades one bot has open at once. */
const MAX_OPEN = 2;
/** How far back a bot looks at prices. */
const LOOKBACK_SECONDS = 300;

export type Style = "momentum" | "reversal" | "coin" | "hedger" | "breakout" | "trend" | "fader" | "majors";

export type Persona = {
  name: string;
  avatar: string;
  style: Style;
  /** Least and most it stakes, in whole tUSD. */
  stake: [number, number];
  /** Which of the offered round lengths it plays: the shortest, or the next. */
  rounds: "short" | "long";
};

/**
 * The traders, in the order they are switched on. The names are jokes on
 * well-known ones and nothing more: no bot is, speaks for or is backed by
 * anybody, which is why none carries a real name or a real face. Each style
 * has its opposite next to it, so together they lean neither way.
 */
export const PERSONAS: readonly Persona[] = [
  { name: "Charles Hodlskinson", avatar: "🧔", style: "momentum", stake: [3, 25], rounds: "short" },
  { name: "Bill Bytes", avatar: "💾", style: "reversal", stake: [3, 25], rounds: "short" },
  { name: "Elon Tusk", avatar: "🚀", style: "coin", stake: [2, 15], rounds: "short" },
  { name: "Warren Bullfett", avatar: "🍔", style: "hedger", stake: [5, 40], rounds: "short" },
  { name: "Satoshi Nakamoon", avatar: "👻", style: "trend", stake: [4, 30], rounds: "long" },
  { name: "Sam Altcoin", avatar: "🤖", style: "fader", stake: [4, 30], rounds: "long" },
  { name: "Jensen Hashrate", avatar: "🧥", style: "breakout", stake: [5, 30], rounds: "short" },
  { name: "Vitalik Bullterin", avatar: "🦄", style: "majors", stake: [2, 20], rounds: "short" },
];

/** The one that only provides liquidity: it mints test tUSD and puts it in the vault. */
export const LIQUIDITY_PERSONA = { name: "Jerome Printer", avatar: "💸" } as const;

/** One market as a bot sees it. */
export type Market = {
  feed: string;
  /** Prices so far, oldest first. */
  points: [t: number, price: number][];
  /** What everybody has open on each side. */
  higher: bigint;
  lower: bigint;
};

export type Idea = { feed: string; side: Side };

/** The price at `t`: the last one at or before it, or the first there is. */
function priceAt(points: Market["points"], t: number): number | null {
  let found: number | null = points[0]?.[1] ?? null;
  for (const [at, price] of points) {
    if (at > t) break;
    found = price;
  }
  return found;
}

/** The change of a market's price over the `seconds` before `now`, as a fraction. */
export function move(market: Market, seconds: number, now: number): number {
  const last = market.points[market.points.length - 1]?.[1];
  const then = priceAt(market.points, now - seconds * 1000);
  if (last === undefined || then === null || !(then > 0)) return 0;
  return last / then - 1;
}

const follow = (change: number): Side => (change > 0 ? "higher" : "lower");
const against = (change: number): Side => (change > 0 ? "lower" : "higher");

/** The market that moved most over `seconds`, with how much; null when none moved. */
function strongest(markets: Market[], seconds: number, now: number): { market: Market; change: number } | null {
  let best: { market: Market; change: number } | null = null;
  for (const market of markets) {
    const change = move(market, seconds, now);
    if (change !== 0 && (best === null || Math.abs(change) > Math.abs(best.change))) best = { market, change };
  }
  return best;
}

/**
 * What a style would trade right now, or null when it sees nothing to do.
 * Only what has happened goes in: prices up to now and the open book.
 */
export function decide(style: Style, markets: Market[], now: number, random: () => number): Idea | null {
  if (markets.length === 0) return null;
  switch (style) {
    case "coin": {
      const market = markets[Math.floor(random() * markets.length)]!;
      return { feed: market.feed, side: random() < 0.5 ? "higher" : "lower" };
    }
    case "momentum":
    case "reversal": {
      const best = strongest(markets, 60, now);
      if (best === null) return null;
      return { feed: best.market.feed, side: style === "momentum" ? follow(best.change) : against(best.change) };
    }
    case "trend":
    case "fader": {
      const best = strongest(markets, LOOKBACK_SECONDS, now);
      if (best === null) return null;
      return { feed: best.market.feed, side: style === "trend" ? follow(best.change) : against(best.change) };
    }
    case "majors": {
      const majors = markets.filter((m) => /^(SOL|BTC|ETH)\//.test(m.feed));
      const best = strongest(majors.length > 0 ? majors : markets, 30, now);
      return best === null ? null : { feed: best.market.feed, side: follow(best.change) };
    }
    case "breakout": {
      // A minute's move that stands out against the four minutes before it.
      let best: { feed: string; change: number; ratio: number } | null = null;
      for (const market of markets) {
        const change = move(market, 60, now);
        let usual = 0;
        for (let back = 1; back <= 4; back++) {
          const end = priceAt(market.points, now - back * 60_000);
          const start = priceAt(market.points, now - (back + 1) * 60_000);
          if (end !== null && start !== null && start > 0) usual += Math.abs(end / start - 1) / 4;
        }
        if (change === 0 || usual === 0) continue;
        const ratio = Math.abs(change) / usual;
        if (ratio >= 1.5 && (best === null || ratio > best.ratio)) best = { feed: market.feed, change, ratio };
      }
      return best === null ? null : { feed: best.feed, side: follow(best.change) };
    }
    case "hedger": {
      // The lighter side of the most lopsided market: it evens out the book.
      let best: { feed: string; gap: bigint } | null = null;
      for (const market of markets) {
        const gap = market.higher - market.lower;
        const size = gap < 0n ? -gap : gap;
        const bestSize = best === null ? 0n : best.gap < 0n ? -best.gap : best.gap;
        if (size > bestSize) best = { feed: market.feed, gap };
      }
      return best === null ? null : { feed: best.feed, side: best.gap > 0n ? "lower" : "higher" };
    }
  }
}

/** A stake between a persona's least and most, small ones more often. */
export function pickStake(range: [number, number], random: () => number): bigint {
  const [least, most] = range;
  const picked = Math.round(least * Math.pow(most / least, random()));
  return BigInt(Math.min(most, Math.max(least, picked))) * TUSD;
}

/** The key of a bot: the same for the same seed, label and number. */
export function botKey(seed: string, label: string): KeyPair {
  const bytes = blake2b(concatBytes(utf8ToBytes(`soloption/bot/v1/${label}/`), hexToBytes(seed)), { dkLen: 32 });
  return keyPairFrom(bytesToHex(bytes));
}

/** What the bots need of the service: the calls a player's app makes, and their funding. */
export type BotHost = Pick<
  Service,
  | "config"
  | "prices"
  | "balance"
  | "vault"
  | "listPositions"
  | "book"
  | "buildWalletTx"
  | "submitWalletTx"
  | "tradeOneTap"
  | "signOneTap"
  | "grant"
  | "operatorLamports"
>;

export type BotsOptions = {
  host: BotHost;
  /** A secret (hex) the bots' keys are derived from. */
  seed: string;
  /** How many of the traders run (at most `PERSONAS.length`). */
  count: number;
  /** One trade about this often, all bots together. */
  everyMs: number;
  /** The liquidity bot deposits until the vault holds this much; 0: no liquidity bot. */
  vaultTarget: bigint;
  /** The bots stand still while the operator holds less SOL (lamports) than this. */
  minOperatorLamports: bigint;
  /** How long a transaction of a bot's own is given before it looks again. */
  waitMs: number;
  log?: (line: string) => void;
  now?: () => number;
  random?: () => number;
};

type Bot = {
  name: string;
  avatar: string;
  persona: Persona | null;
  wallet: KeyPair;
  session: KeyPair;
  address: string;
  /** Has a funded trading account with a live trading key. */
  ready: boolean;
  /** Funds are on their way to its wallet or its account: look again soon. */
  pending: boolean;
  waitUntil: number;
  grantedAt: number;
  checkedAt: number;
  /** When it last placed a trade; 0: not since the start. */
  tradedAt: number;
};

const describe = (error: unknown): string =>
  error instanceof ApiError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);

export class Bots {
  private readonly traders: Bot[];
  private readonly liquidity: Bot | null;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (line: string) => void;
  private stepping = false;
  private nextTradeAt = 0;
  private saidLow = 0;
  /** Trades sent since the start. */
  trades = 0;

  constructor(private readonly options: BotsOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.log = options.log ?? (() => {});
    const make = (label: string, name: string, avatar: string, persona: Persona | null): Bot => {
      const wallet = botKey(options.seed, `${label}/wallet`);
      return {
        name,
        avatar,
        persona,
        wallet,
        session: botKey(options.seed, `${label}/trading`),
        // On Solana a wallet's address is its public key.
        address: wallet.publicKey,
        ready: false,
        pending: false,
        waitUntil: 0,
        grantedAt: 0,
        checkedAt: 0,
        tradedAt: 0,
      };
    };
    this.traders = PERSONAS.slice(0, Math.max(0, options.count)).map((persona, index) =>
      make(`trader/${index}`, persona.name, persona.avatar, persona),
    );
    this.liquidity =
      options.vaultTarget > 0n ? make("liquidity/0", LIQUIDITY_PERSONA.name, LIQUIDITY_PERSONA.avatar, null) : null;
  }

  /** Who the bots are, for the service to mark them as such. */
  profiles(): { owner: string; name: string; avatar: string }[] {
    const all = this.liquidity ? [...this.traders, this.liquidity] : this.traders;
    return all.map((bot) => ({ owner: bot.wallet.publicKey, name: bot.name, avatar: bot.avatar }));
  }

  /** One round: at most one bot gets ready, the vault is topped up, one trade is placed. */
  async step(): Promise<void> {
    if (this.stepping) return;
    this.stepping = true;
    const now = this.now();
    try {
      // A bot is looked at until it can trade, while funds are on their way,
      // and now and then after that.
      const needy = this.traders.find(
        (bot) =>
          now >= bot.waitUntil && (!bot.ready || bot.pending || now - bot.checkedAt > 20 * this.options.everyMs),
      );
      if (needy !== undefined) await this.guard(needy, () => this.prepare(needy, now));
      if (this.liquidity !== null && now >= this.liquidity.waitUntil) {
        const bot = this.liquidity;
        await this.guard(bot, () => this.provide(bot, now));
      }
      if (now >= this.nextTradeAt) {
        const placed = await this.trade(now);
        this.nextTradeAt = now + (placed ? this.gap() : Math.min(15_000, this.options.everyMs));
      }
    } finally {
      this.stepping = false;
    }
  }

  /** The time to the next trade: between half of `everyMs` and half as much again, so never a burst or a long silence. */
  private gap(): number {
    return this.options.everyMs * (0.5 + this.random());
  }

  /** Run a step of a bot's own; a failure costs it a pause, never the service. */
  private async guard(bot: Bot, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      bot.waitUntil = this.now() + this.options.waitMs * 2;
      this.log(`Bot ${bot.name}: ${describe(error)}`);
    }
  }

  private async walletTx(bot: Bot, action: string, params: Record<string, unknown>): Promise<void> {
    const { host } = this.options;
    const draft = await host.buildWalletTx({ action, params, wallet: { address: bot.address } });
    // A wallet signs the transaction's message, as the service built it.
    const message = Buffer.from(draft.message, "base64");
    await host.submitWalletTx({ id: draft.id, signatures: [signMessage(bot.wallet.secretKey, message)] });
  }

  /** Ask the operator for funds, unless some are on their way already. */
  private async ask(bot: Bot, tusd: bigint, now: number): Promise<void> {
    if (now - bot.grantedAt < this.options.waitMs * 6) return;
    await this.options.host.grant(bot.address, tusd);
    bot.grantedAt = now;
    this.log(`Bot ${bot.name}: given ${tusd / TUSD} tUSD`);
  }

  /** See that a trader has a funded trading account under its trading key. */
  private async prepare(bot: Bot, now: number): Promise<void> {
    const { host, waitMs } = this.options;
    const owner = bot.wallet.publicKey;
    const balance = await host.balance(owner, bot.address);
    const session = balance.account.session;
    const live = session !== null && session.key === bot.session.publicKey && session.expiry - now > DAY_MS;
    const most = BigInt(bot.persona!.stake[1]) * TUSD;
    const inAccount = BigInt(balance.account.tusd);
    bot.checkedAt = now;
    bot.ready = live && inAccount >= most;
    bot.pending = !(live && inAccount >= most * 3n);
    if (!bot.pending) return;

    const inWallet = BigInt(balance.wallet?.tusd ?? "0");
    // The operator pays every fee: a bot's wallet needs tUSD and nothing else.
    if (inWallet < GRANT / 2n) {
      await this.ask(bot, GRANT, now);
      bot.waitUntil = now + waitMs;
      return;
    }
    await this.walletTx(bot, "account.fund", {
      amount: inWallet.toString(),
      session: live ? session : { key: bot.session.publicKey, expiry: now + SESSION_MS },
    });
    this.log(`Bot ${bot.name}: trading account funded with ${inWallet / TUSD} tUSD`);
    bot.waitUntil = now + waitMs;
  }

  /** Put liquidity in the vault, a faucet's worth at a time, up to the target. */
  private async provide(bot: Bot, now: number): Promise<void> {
    const { host, waitMs } = this.options;
    const vault = await host.vault();
    const missing = this.options.vaultTarget - BigInt(vault.nav);
    if (missing < TUSD) {
      bot.waitUntil = now + 20 * waitMs;
      return;
    }
    const balance = await host.balance(bot.wallet.publicKey, bot.address);
    const inWallet = BigInt(balance.wallet?.tusd ?? "0");
    const chunk = missing < CHUNK ? missing : CHUNK;
    if (inWallet < chunk) {
      await this.ask(bot, chunk, now);
      bot.waitUntil = now + waitMs;
      return;
    }
    await this.walletTx(bot, "vault.deposit", { amount: chunk.toString() });
    this.log(`Bot ${bot.name}: ${chunk / TUSD} tUSD into the vault`);
    bot.waitUntil = now + waitMs * 2;
  }

  /** Place one trade, if a bot has an idea and there is room for it. */
  private async trade(now: number): Promise<boolean> {
    const { host } = this.options;
    const config = host.config();
    if (config.settings.paused) return false;
    const ready = this.traders.filter(
      (bot) => bot.ready && host.listPositions(bot.wallet.publicKey).open.length < MAX_OPEN,
    );
    if (ready.length === 0) return false;
    if ((await host.operatorLamports()) < this.options.minOperatorLamports) {
      if (now - this.saidLow > 3_600_000) {
        this.saidLow = now;
        this.log("Bots: the operator is low on SOL, standing still.");
      }
      return false;
    }

    const book = host.book();
    const markets: Market[] = config.feeds.map((feed) => ({
      feed: feed.id,
      points: host.prices(feed.id, LOOKBACK_SECONDS).points as Market["points"],
      higher: book[feed.id]?.higher ?? 0n,
      lower: book[feed.id]?.lower ?? 0n,
    }));
    const vault = await host.vault();
    // Bots take up at most half of what the vault may have at stake while it
    // still pays withdrawals by itself: they never hold up someone leaving.
    const budget = BigInt(Math.floor(config.params.autoPayMaxBps / 2)) * BigInt(vault.nav);

    // They take turns: whoever traded longest ago looks first (by lot among
    // those who have not yet), and the first with an idea trades. So every
    // bot shows up, and one with nothing to do holds nobody up.
    const lots = new Map(ready.map((bot) => [bot, this.random()]));
    const order = [...ready].sort((a, b) => a.tradedAt - b.tradedAt || lots.get(a)! - lots.get(b)!);
    for (const bot of order) {
      const persona = bot.persona!;
      const idea = decide(persona.style, markets, now, this.random);
      if (idea === null) continue;
      const feed = config.feeds.find((f) => f.id === idea.feed);
      if (feed === undefined) continue;
      const stake = pickStake(persona.stake, this.random);
      const reserve = (stake * BigInt(feed.payoutBps)) / 10_000n;
      if ((BigInt(vault.reserved) + reserve) * 10_000n > budget) return false;
      const durations = config.durations;
      const duration = (persona.rounds === "long" ? (durations[1] ?? durations[0]) : durations[0])?.seconds;
      if (duration === undefined) return false;
      try {
        const quote = await host.tradeOneTap({
          owner: bot.wallet.publicKey,
          feed: idea.feed,
          side: idea.side,
          stake: stake.toString(),
          duration,
        });
        await host.signOneTap({
          id: quote.id,
          ...signMessage(bot.session.secretKey, Buffer.from(quote.message, "base64")),
        });
        this.trades++;
        bot.tradedAt = now;
        this.log(`Bot ${bot.name}: ${idea.feed} ${idea.side} ${stake / TUSD}.00`);
        return true;
      } catch (error) {
        const code = error instanceof ApiError ? error.code : "";
        if (code === "NO_FUNDS") bot.ready = false;
        // A closing round, a busy bucket: nothing to say, the next round comes.
        if (code !== "TOO_LATE" && code !== "SLOW_DOWN") this.log(`Bot ${bot.name}: ${describe(error)}`);
        return false;
      }
    }
    return false;
  }
}
