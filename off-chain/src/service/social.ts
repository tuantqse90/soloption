import type { Side } from "../protocol/math.js";

// Who is trading and how they have done: a name and a picture for every
// owner, a feed of what is happening for everyone to see, and a leaderboard.
// Nothing here is on chain and nothing here decides anything: it is read off
// the positions the service tracks, and a name is only a label.

/** The pictures a profile can wear. A default one is picked with the name. */
export const AVATARS = [
  "🦊", "🦉", "🦦", "🐺", "🐯", "🐼", "🐨", "🦁", "🐸", "🐙", "🦄", "🐝",
  "🦅", "🐬", "🦈", "🐢", "🦜", "🐧", "🦋", "🐳", "🦔", "🐻", "🦖", "🐲",
] as const;

const ANIMALS = [
  "Fox", "Owl", "Otter", "Wolf", "Tiger", "Panda", "Koala", "Lion", "Frog", "Octopus", "Unicorn", "Bee",
  "Eagle", "Dolphin", "Shark", "Turtle", "Parrot", "Penguin", "Butterfly", "Whale", "Hedgehog", "Bear", "Rex", "Dragon",
] as const;

const ADJECTIVES = [
  "Swift", "Bold", "Calm", "Lucky", "Sharp", "Quiet", "Brave", "Clever", "Rapid", "Steady", "Sunny", "Misty",
  "Cosmic", "Golden", "Silver", "Crimson", "Jade", "Amber", "Neon", "Polar", "Solar", "Lunar", "Noble", "Witty",
] as const;

const HOUR_MS = 3_600_000;
/** How far back the leaderboard's hourly record goes. */
const KEEP_HOURS = 7 * 24;
const FEED_LIMIT = 60;
const NAME = /^[\p{L}\p{N} _.\-]{2,20}$/u;

export type Player = { owner: string; name: string; avatar: string; bot: boolean };
export type Profile = Player & {
  /** Whether the owner chose this name; false: the default for their key. */
  custom: boolean;
};

export type FeedKind = "open" | "won" | "lost" | "tie" | "deposit";

/** Something that just happened, as everybody sees it. */
export type FeedEvent = Player & {
  id: string;
  t: number;
  kind: FeedKind;
  feed: string | null;
  side: Side | null;
  /** What was staked, for a trade. */
  stake: string | null;
  /** A win: what the vault added to the stake. A deposit: what went in. */
  amount: string | null;
  txHash: string | null;
};

export type LeaderWindow = "day" | "week" | "all";
export const WINDOWS: readonly LeaderWindow[] = ["day", "week", "all"];

export type LeaderRow = Player & {
  rank: number;
  trades: number;
  wins: number;
  staked: string;
  /** Winnings less lost stakes, over the window. */
  pnl: string;
  /** Wins in a row, up to now. */
  streak: number;
};

/** [trades, wins, staked, pnl], the last two in base units. */
type Bucket = [number, number, number, number];
type Stats = { hours: Map<number, Bucket>; all: Bucket; streak: number };

type ClosedTrade = { owner: string; state: string; stake: string; reserve: string; expiry: number };

export class SocialError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The name and picture an owner has before choosing any: the same every time. */
export function defaultProfile(owner: string): { name: string; avatar: string } {
  const byte = (i: number) => parseInt(owner.slice(i * 2, i * 2 + 2), 16) || 0;
  const animal = byte(1) % ANIMALS.length;
  const tag = 10 + (byte(2) % 90);
  return { name: `${ADJECTIVES[byte(0) % ADJECTIVES.length]} ${ANIMALS[animal]} ${tag}`, avatar: AVATARS[animal]! };
}

/** A name as it is kept: trimmed, single spaces. Throws when it cannot be one. */
export function cleanName(input: unknown): string {
  const name = String(input ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (!NAME.test(name)) {
    throw new SocialError("BAD_NAME", "A name is 2 to 20 letters, digits, spaces, dots, dashes or underscores");
  }
  return name;
}

/** The text a profile change is signed over. */
export function profileMessage(owner: string, issuedAt: number, avatar: string, name: string): string {
  return `SOLOPTION profile\n${owner}\n${issuedAt}\n${avatar}\n${name}`;
}

const add = (bucket: Bucket, trade: Bucket): void => {
  for (let i = 0; i < 4; i++) bucket[i] = bucket[i]! + trade[i]!;
};

export class Social {
  private readonly chosen = new Map<string, { name: string; avatar: string; at: number }>();
  private readonly bots = new Map<string, { name: string; avatar: string }>();
  private readonly stats = new Map<string, Stats>();
  private events: FeedEvent[] = [];
  private counter = 0;

  // --------------------------------------------------------------- profiles

  /** The owners that are the service's own bots, with the names they go by. */
  setBots(list: { owner: string; name: string; avatar: string }[]): void {
    this.bots.clear();
    for (const bot of list) this.bots.set(bot.owner, { name: bot.name, avatar: bot.avatar });
  }

  get botCount(): number {
    return this.bots.size;
  }

  isBot(owner: string): boolean {
    return this.bots.has(owner);
  }

  profile(owner: string): Profile {
    const bot = this.bots.get(owner);
    if (bot !== undefined) return { owner, ...bot, bot: true, custom: true };
    const chosen = this.chosen.get(owner);
    if (chosen !== undefined) return { owner, name: chosen.name, avatar: chosen.avatar, bot: false, custom: true };
    return { owner, ...defaultProfile(owner), bot: false, custom: false };
  }

  private player(owner: string): Player {
    const { custom: _custom, ...player } = this.profile(owner);
    return player;
  }

  /** When the owner's profile was last changed (POSIX ms); 0: never. */
  profileAt(owner: string): number {
    return this.chosen.get(owner)?.at ?? 0;
  }

  /**
   * Give an owner the name and picture they chose. The caller has checked who
   * is asking. A bot's name cannot be taken, nor a bot renamed.
   */
  setProfile(owner: string, name: unknown, avatar: unknown, at: number): Profile {
    if (this.bots.has(owner)) throw new SocialError("BAD_NAME", "This profile cannot be changed");
    const clean = cleanName(name);
    const taken = [...this.bots.values()].some((bot) => bot.name.toLowerCase() === clean.toLowerCase());
    if (taken) throw new SocialError("BAD_NAME", "This name is taken");
    if (typeof avatar !== "string" || !(AVATARS as readonly string[]).includes(avatar)) {
      throw new SocialError("BAD_AVATAR", "Pick one of the pictures on offer");
    }
    this.chosen.set(owner, { name: clean, avatar, at });
    return this.profile(owner);
  }

  // ------------------------------------------------------------------- feed

  private push(event: Omit<FeedEvent, "id" | keyof Player>, owner: string): FeedEvent {
    const full: FeedEvent = { id: `${event.t}-${++this.counter}`, ...this.player(owner), ...event };
    this.events.push(full);
    if (this.events.length > FEED_LIMIT) this.events.splice(0, this.events.length - FEED_LIMIT);
    return full;
  }

  /** A trade was sent. */
  opened(p: { owner: string; feed: string; side: Side; stake: string; openTx: string }, now: number): FeedEvent {
    return this.push(
      { t: now, kind: "open", feed: p.feed, side: p.side, stake: p.stake, amount: null, txHash: p.openTx },
      p.owner,
    );
  }

  /** Liquidity went into the vault. */
  deposited(owner: string, amount: bigint, txHash: string, now: number): FeedEvent {
    return this.push(
      { t: now, kind: "deposit", feed: null, side: null, stake: null, amount: amount.toString(), txHash },
      owner,
    );
  }

  /**
   * A trade ended: it counts for the leaderboard, and everybody hears of it.
   * A refund is neither a win nor a loss and is left out.
   */
  closed(
    p: ClosedTrade & { feed: string; side: Side; closeTx: string | null },
    now: number,
  ): FeedEvent | null {
    if (!this.count(p)) return null;
    return this.push(
      {
        t: now,
        kind: p.state as FeedKind,
        feed: p.feed,
        side: p.side,
        stake: p.stake,
        amount: p.state === "won" ? p.reserve : null,
        txHash: p.closeTx,
      },
      p.owner,
    );
  }

  /** The latest events, newest first. */
  recent(limit = 40): FeedEvent[] {
    // Under the name each player has now: a new name shows in what is already listed.
    return this.events
      .slice(-limit)
      .reverse()
      .map((event) => ({ ...event, ...this.player(event.owner) }));
  }

  // ------------------------------------------------------------ leaderboard

  /** Add a trade that ended to its owner's record. False: not a result. */
  private count(p: ClosedTrade): boolean {
    if (p.state !== "won" && p.state !== "lost" && p.state !== "tie") return false;
    const stake = Number(p.stake);
    const pnl = p.state === "won" ? Number(p.reserve) : p.state === "lost" ? -stake : 0;
    const trade: Bucket = [1, p.state === "won" ? 1 : 0, stake, pnl];
    let stats = this.stats.get(p.owner);
    if (stats === undefined) {
      stats = { hours: new Map(), all: [0, 0, 0, 0], streak: 0 };
      this.stats.set(p.owner, stats);
    }
    const hour = Math.floor(p.expiry / HOUR_MS);
    const bucket = stats.hours.get(hour) ?? [0, 0, 0, 0];
    add(bucket, trade);
    stats.hours.set(hour, bucket);
    add(stats.all, trade);
    if (p.state === "won") stats.streak++;
    else if (p.state === "lost") stats.streak = 0;
    for (const key of stats.hours.keys()) {
      if (key < hour - KEEP_HOURS) stats.hours.delete(key);
    }
    return true;
  }

  /** Rebuild the record from trades that ended before there was one. */
  replay(positions: Iterable<ClosedTrade>): void {
    const ordered = [...positions].sort((a, b) => a.expiry - b.expiry);
    for (const position of ordered) this.count(position);
  }

  private bucketOf(stats: Stats, window: LeaderWindow, now: number): Bucket {
    if (window === "all") return stats.all;
    const from = Math.floor(now / HOUR_MS) - (window === "day" ? 24 : KEEP_HOURS) + 1;
    const sum: Bucket = [0, 0, 0, 0];
    for (const [hour, bucket] of stats.hours) {
      if (hour >= from) add(sum, bucket);
    }
    return sum;
  }

  /** Everyone with a trade in the window, the most profit first. */
  private ranking(window: LeaderWindow, now: number): LeaderRow[] {
    const rows: (LeaderRow & { order: [number, number] })[] = [];
    for (const [owner, stats] of this.stats) {
      const [trades, wins, staked, pnl] = this.bucketOf(stats, window, now);
      if (trades === 0) continue;
      rows.push({
        rank: 0,
        ...this.player(owner),
        trades,
        wins,
        staked: String(staked),
        pnl: String(pnl),
        streak: stats.streak,
        order: [pnl, staked],
      });
    }
    rows.sort((a, b) => b.order[0] - a.order[0] || b.order[1] - a.order[1] || (a.owner < b.owner ? -1 : 1));
    return rows.map(({ order: _order, ...row }, index) => ({ ...row, rank: index + 1 }));
  }

  leaders(window: LeaderWindow, now: number, limit = 20): LeaderRow[] {
    return this.ranking(window, now).slice(0, limit);
  }

  /** An owner's own row, with its place among everyone; null with no trade. */
  rowOf(owner: string, window: LeaderWindow, now: number): LeaderRow | null {
    return this.ranking(window, now).find((row) => row.owner === owner) ?? null;
  }

  /** How many owners have a trade on record. */
  get players(): number {
    return this.stats.size;
  }

  /** Trades of the bots among those that ended in the last 24 hours. */
  botTrades(now: number): number {
    let trades = 0;
    for (const [owner, stats] of this.stats) {
      if (this.bots.has(owner)) trades += this.bucketOf(stats, "day", now)[0];
    }
    return trades;
  }

  // ------------------------------------------------------------ persistence

  toJSON(): unknown {
    return {
      profiles: [...this.chosen].map(([owner, p]) => [owner, p.name, p.avatar, p.at]),
      stats: [...this.stats].map(([owner, s]) => [owner, s.all, s.streak, [...s.hours].map(([hour, b]) => [hour, ...b])]),
      feed: this.events,
    };
  }

  /** What `toJSON` wrote. Anything that does not read as it should is dropped. */
  static from(raw: unknown): Social {
    const social = new Social();
    if (raw === null || typeof raw !== "object") return social;
    const { profiles, stats, feed } = raw as { profiles?: unknown; stats?: unknown; feed?: unknown };
    const numbers = (list: unknown, length: number): list is number[] =>
      Array.isArray(list) && list.length === length && list.every((n) => typeof n === "number" && Number.isFinite(n));
    if (Array.isArray(profiles)) {
      for (const item of profiles) {
        if (!Array.isArray(item)) continue;
        const [owner, name, avatar, at] = item as unknown[];
        if (typeof owner !== "string" || typeof name !== "string" || typeof avatar !== "string") continue;
        social.chosen.set(owner, { name, avatar, at: typeof at === "number" ? at : 0 });
      }
    }
    if (Array.isArray(stats)) {
      for (const item of stats) {
        if (!Array.isArray(item)) continue;
        const [owner, all, streak, hours] = item as unknown[];
        if (typeof owner !== "string" || !numbers(all, 4) || !Array.isArray(hours)) continue;
        const kept = new Map<number, Bucket>();
        for (const hour of hours) {
          if (numbers(hour, 5)) kept.set(hour[0]!, hour.slice(1) as Bucket);
        }
        social.stats.set(owner, { hours: kept, all: all as Bucket, streak: typeof streak === "number" ? streak : 0 });
      }
    }
    if (Array.isArray(feed)) {
      social.events = feed
        .filter((e): e is FeedEvent => e !== null && typeof e === "object" && typeof (e as FeedEvent).id === "string")
        .slice(-FEED_LIMIT);
    }
    return social;
  }
}
