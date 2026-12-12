import { type SignedPrice, signPrice, toChainPrice } from "./sign.js";

// Where prices come from, and the oracle that signs them. A price source is
// polled, and may also push; the oracle keeps what it saw, so it can say what
// the price was at any recent moment and sign it.

/**
 * Where a market's price is read on CoinGecko: by coin id (CoinGecko's own
 * aggregate over exchanges), or by token address on a network (on-chain DEX
 * data, which covers tokens long before they have a coin page).
 */
export type FeedSource =
  | { kind: "coin"; id: string }
  | { kind: "onchain"; network: string; address: string };

export type Feed = {
  /** The id on chain and in the API, e.g. "BONK/USD". */
  id: string;
  name: string;
  group: string;
  /**
   * Decimals of the feed's prices. A source rounds to them, so the price a
   * trader sees is exactly the one the oracle signs.
   */
  decimals: number;
  /** Where the price is read. */
  source: FeedSource;
  /** A logo, when the source has one. */
  image?: string;
  /** Start price and per-step volatility of the simulated feed. */
  sim: { start: number; volatility: number };
};

const coin = (id: string): FeedSource => ({ kind: "coin", id });
const solana = (address: string): FeedSource => ({ kind: "onchain", network: "solana", address });

/**
 * The markets: the majors everybody has, then the long tail. Tokens of the
 * Solana long tail are priced from on-chain trades by token address; the
 * tokenized stocks from CoinGecko's aggregate.
 */
export const FEEDS: Feed[] = [
  { id: "SOL/USD", name: "Solana", group: "Majors", decimals: 3, source: coin("solana"), sim: { start: 57.6, volatility: 0.0005 } },
  { id: "BTC/USD", name: "Bitcoin", group: "Majors", decimals: 2, source: coin("bitcoin"), sim: { start: 47_770, volatility: 0.0003 } },
  { id: "ETH/USD", name: "Ethereum", group: "Majors", decimals: 2, source: coin("ethereum"), sim: { start: 1_463, volatility: 0.0004 } },
  {
    id: "BONK/USD",
    name: "Bonk",
    group: "Solana long tail",
    decimals: 10,
    source: solana("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"),
    sim: { start: 0.00000189, volatility: 0.0009 },
  },
  {
    id: "WIF/USD",
    name: "dogwifhat",
    group: "Solana long tail",
    decimals: 6,
    source: solana("EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm"),
    sim: { start: 0.1127, volatility: 0.0009 },
  },
  {
    id: "JUP/USD",
    name: "Jupiter",
    group: "Solana long tail",
    decimals: 6,
    source: solana("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"),
    sim: { start: 0.2043, volatility: 0.0008 },
  },
  {
    id: "POPCAT/USD",
    name: "Popcat",
    group: "Solana long tail",
    decimals: 6,
    source: solana("7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr"),
    sim: { start: 0.0245, volatility: 0.001 },
  },
  { id: "TSLAx/USD", name: "Tesla xStock", group: "Tokenized stocks", decimals: 2, source: coin("tesla-xstock"), sim: { start: 351.4, volatility: 0.0004 } },
  { id: "NVDAx/USD", name: "NVIDIA xStock", group: "Tokenized stocks", decimals: 2, source: coin("nvidia-xstock"), sim: { start: 128.1, volatility: 0.0004 } },
  { id: "SPYx/USD", name: "S&P 500 xStock", group: "Tokenized stocks", decimals: 2, source: coin("sp500-xstock"), sim: { start: 709.1, volatility: 0.0002 } },
];

/** What the app shows as a market's price source. */
export function sourceLabel(feed: Feed, simulated = false): string {
  if (simulated) return "Simulated";
  return feed.source.kind === "coin"
    ? `CoinGecko · ${feed.source.id}`
    : `CoinGecko onchain · ${feed.source.network} DEX trades`;
}

/** Round a price to a number of decimals (half up), free of binary dust. */
export function roundTo(price: number, decimals: number): number {
  return Number(`${Math.round(Number(`${price}e${decimals}`))}e-${decimals}`);
}

export interface PriceSource {
  /** Shown in the UI: where the prices come from. */
  readonly label: string;
  /** How old the last price of a feed may be and still be quoted. Left out: 10 s. */
  readonly freshMs?: number;
  /**
   * Start whatever pushes prices between polls (a stream). `emit` takes each
   * price as it arrives; the returned function stops it.
   */
  start?(emit: (feed: string, price: number) => void, onError?: (error: unknown) => void): () => void;
  /** Logos of the feeds, by feed id, where the source has them. */
  images?(): Promise<Map<string, string>>;
  /** The current price of every feed it has one for. */
  poll(): Promise<Map<string, number>>;
  /** The price of a feed at a past time, when the source can look it up. */
  historical?(feed: Feed, time: number): Promise<number | null>;
  /**
   * The prices of a feed over a past stretch, oldest first, when the source
   * keeps them. The newest part comes first if not all of it can be had.
   */
  series?(feed: Feed, from: number, to: number): Promise<PricePoint[]>;
}

/** A random walk, for a devnet and for tests: no network, always available. */
export class SimSource implements PriceSource {
  readonly label = "Simulated";
  private readonly prices = new Map<string, number>();
  private state: number;

  constructor(
    private readonly feeds: Feed[] = FEEDS,
    seed = 0x5eed,
  ) {
    this.state = seed >>> 0;
    for (const feed of feeds) this.prices.set(feed.id, feed.sim.start);
  }

  /** A small deterministic generator (mulberry32): the same seed, the same walk. */
  private random(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  async poll(): Promise<Map<string, number>> {
    for (const feed of this.feeds) {
      const last = this.prices.get(feed.id)!;
      const step = (this.random() + this.random() + this.random() - 1.5) * 2 * feed.sim.volatility;
      this.prices.set(feed.id, roundTo(last * (1 + step), feed.decimals));
    }
    return new Map(this.prices);
  }
}

export type PricePoint = { t: number; price: number };

/**
 * How long prices are kept: well past the longest option and the refund
 * delay, and as far back as the chart can be dragged.
 */
export const KEEP_MS = 6 * 3_600_000 + 600_000;
/** A price older than this is not quoted, unless the source says otherwise. */
const FRESH_MS = 10_000;
/** The price "at" a time is the last one seen within this long before it. */
const GAP_MS = 20_000;

export class Oracle {
  private readonly history = new Map<string, PricePoint[]>();
  /** Prices from before this oracle was watching, asked from the source: for the chart only. */
  private readonly older = new Map<string, PricePoint[]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopStream: (() => void) | null = null;
  private readonly listeners = new Set<(feed: string, point: PricePoint) => void>();

  constructor(
    readonly source: PriceSource,
    private readonly secretKey: string,
    readonly feeds: Feed[] = FEEDS,
  ) {
    for (const feed of feeds) this.history.set(feed.id, []);
  }

  feed(id: string): Feed | undefined {
    return this.feeds.find((f) => f.id === id);
  }

  onPrice(listener: (feed: string, point: PricePoint) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Read the source once and record what it says. */
  async tick(now = Date.now()): Promise<void> {
    const prices = await this.source.poll();
    for (const [feed, price] of prices) this.record(feed, { t: now, price });
  }

  /** Record a price. Public so a test can script the market. */
  record(feed: string, point: PricePoint): void {
    const points = this.history.get(feed);
    if (points === undefined) return;
    // Time never runs backwards in the record: `priceAt` searches it in order.
    const newest = points[points.length - 1];
    if (newest !== undefined && point.t < newest.t) return;
    points.push(point);
    while (points.length > 0 && points[0]!.t < point.t - KEEP_MS) points.shift();
    const older = this.older.get(feed);
    if (older !== undefined && (older.length === 0 || older[older.length - 1]!.t < point.t - KEEP_MS)) {
      this.older.delete(feed);
    }
    for (const listener of this.listeners) listener(feed, point);
  }

  /**
   * Ask the source for the prices of the last `seconds`, for the chart: an
   * oracle that has just started has seen none itself. They are kept apart
   * from what it saw, and `priceAt` never reads them: a trade is settled on
   * a price the oracle recorded, or looks up for that very moment. Returns
   * how many prices came back.
   */
  async backfill(seconds: number, now = Date.now()): Promise<number> {
    const source = this.source;
    if (source.series === undefined) return 0;
    const from = now - Math.min(seconds * 1000, KEEP_MS);
    let total = 0;
    await Promise.all(
      this.feeds.map(async (feed) => {
        try {
          const points = await source.series!(feed, from, now);
          this.older.set(feed.id, points);
          total += points.length;
        } catch {
          // The chart of this feed starts where the oracle did.
        }
      }),
    );
    return total;
  }

  start(intervalMs: number, onError: (error: unknown) => void = () => {}): void {
    if (this.timer !== null) return;
    const run = () => void this.tick().catch(onError);
    run();
    this.timer = setInterval(run, intervalMs);
    // A source that streams tells us between polls.
    this.stopStream =
      this.source.start?.((feed, price) => this.record(feed, { t: Date.now(), price }), onError) ?? null;
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.stopStream?.();
    this.stopStream = null;
  }

  /** Ask the source for the feeds' logos, once. Nothing is lost if it cannot say. */
  async loadImages(): Promise<void> {
    if (this.source.images === undefined) return;
    try {
      const images = await this.source.images();
      for (const feed of this.feeds) {
        const image = images.get(feed.id);
        if (image !== undefined) feed.image = image;
      }
    } catch {
      // The app draws a lettered badge instead.
    }
  }

  /** The latest price of a feed, if it is fresh enough to quote. */
  latest(feed: string, now = Date.now()): PricePoint | null {
    const points = this.history.get(feed);
    const last = points?.[points.length - 1];
    return last !== undefined && now - last.t <= (this.source.freshMs ?? FRESH_MS) ? last : null;
  }

  /**
   * The prices of the last `seconds`, for the chart: what the oracle
   * recorded, with the source's own history in front of it where there is one.
   */
  series(feed: string, seconds: number, now = Date.now()): PricePoint[] {
    const from = now - seconds * 1000;
    const recorded = this.history.get(feed) ?? [];
    const first = recorded[0]?.t ?? Infinity;
    const older = (this.older.get(feed) ?? []).filter((p) => p.t >= from && p.t < first);
    const seen = recorded.filter((p) => p.t >= from);
    return older.length > 0 ? older.concat(seen) : seen;
  }

  /**
   * The price at a past moment: the last one recorded at or before it. Null
   * while the moment is not yet behind us (no later price seen), or when
   * nothing was recorded shortly before it; the source's own history is then
   * asked, if it has one.
   */
  async priceAt(feed: string, time: number): Promise<number | null> {
    const points = this.history.get(feed) ?? [];
    let found: PricePoint | undefined;
    let later = false;
    for (let i = points.length - 1; i >= 0; i--) {
      const point = points[i]!;
      if (point.t > time) {
        later = true;
      } else {
        found = point;
        break;
      }
    }
    if (!later) return null;
    if (found !== undefined && time - found.t <= Math.max(GAP_MS, this.source.freshMs ?? 0)) return found.price;
    const feedInfo = this.feed(feed);
    if (feedInfo === undefined || this.source.historical === undefined) return null;
    try {
      return await this.source.historical(feedInfo, time);
    } catch {
      return null;
    }
  }

  /** The signed price of a feed at a past moment, for settlement. */
  async signedAt(feed: string, time: number): Promise<SignedPrice | null> {
    const price = await this.priceAt(feed, time);
    const decimals = this.feed(feed)?.decimals;
    if (price === null || decimals === undefined) return null;
    return signPrice(this.secretKey, feed, time, toChainPrice(price, decimals));
  }
}
