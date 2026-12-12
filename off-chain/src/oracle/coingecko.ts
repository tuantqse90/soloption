import { type Feed, type PricePoint, type PriceSource, roundTo } from "./source.js";

// Prices from the CoinGecko API. Two kinds of market, read two ways:
//
// - a coin (SOL, BTC, a tokenized stock) by its CoinGecko id, from
//   `/simple/price`: CoinGecko's aggregate over the exchanges that list it;
// - a token of the long tail by its address on a network, from the on-chain
//   endpoints (`/onchain/...`): the price of its most liquid DEX pool. With a
//   paid key these also arrive over CoinGecko's WebSocket (channel
//   OnchainSimpleTokenPrice), trade by trade, so a market moves the second
//   its pool does.
//
// The oracle signs what it reads here; the chain trusts the oracle key, not
// this endpoint.

export type CoinGeckoPlan = "pro" | "demo" | "none";

export type CoinGeckoOptions = {
  apiKey?: string;
  /** "pro": a paid key (Analyst and up). "demo": a free Demo key. "none": the keyless public API. */
  plan?: CoinGeckoPlan;
  /** How often coin prices are asked for. CoinGecko itself moves them every 20 to 60 s. */
  coinsEveryMs?: number;
  /** How often the on-chain prices are asked for over REST (the stream fills in between). */
  onchainEveryMs?: number;
  /** Use the WebSocket for on-chain prices. Paid keys only; default true with one. */
  stream?: boolean;
  /** A coin whose price CoinGecko last updated longer ago than this is not quoted. */
  staleMs?: number;
  fetch?: typeof fetch;
  /** For tests: a WebSocket constructor in place of the global one. */
  WebSocket?: typeof WebSocket;
  now?: () => number;
};

const PRO_URL = "https://pro-api.coingecko.com/api/v3";
const PUBLIC_URL = "https://api.coingecko.com/api/v3";
const STREAM_URL = "wss://stream.coingecko.com/v1";
const CHANNEL = JSON.stringify({ channel: "OnchainSimpleTokenPrice" });

type Known = { price: number; at: number };

export class CoinGeckoSource implements PriceSource {
  readonly label = "CoinGecko API";
  /** A poll that fails now and then must not take the markets down: what was read stands this long. */
  readonly freshMs = 25_000;
  private readonly plan: CoinGeckoPlan;
  private readonly base: string;
  private readonly headers: Record<string, string>;
  private readonly coinsEveryMs: number;
  private readonly onchainEveryMs: number;
  private readonly staleMs: number;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  /** The last on-chain price of each feed, from REST or from the stream. */
  private readonly onchain = new Map<string, Known>();
  private onchainAsked = 0;
  /** The last price of each coin feed. */
  private readonly coinPrices = new Map<string, Known>();
  private coinsAsked = 0;
  /** Requests made, for the log: every one costs a credit of the key's plan. */
  requests = 0;
  /** How many prices the stream has delivered: for the log and the tests. */
  streamed = 0;

  constructor(
    private readonly feeds: Feed[],
    private readonly options: CoinGeckoOptions = {},
  ) {
    const key = options.apiKey?.trim() ?? "";
    this.plan = key === "" ? "none" : (options.plan ?? "pro");
    this.base = this.plan === "pro" ? PRO_URL : PUBLIC_URL;
    this.headers =
      this.plan === "pro" ? { "x-cg-pro-api-key": key } : this.plan === "demo" ? { "x-cg-demo-api-key": key } : {};
    // Paced by what the plan allows: a paid key has 500 requests a minute and
    // credits by the month, the free ones a few requests a minute.
    const slow = this.plan === "pro" ? 1 : this.plan === "demo" ? 3 : 6;
    this.coinsEveryMs = options.coinsEveryMs ?? 10_000 * slow;
    this.onchainEveryMs = options.onchainEveryMs ?? 30_000 * slow;
    this.staleMs = options.staleMs ?? 900_000;
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private get coins(): (Feed & { source: { kind: "coin"; id: string } })[] {
    return this.feeds.filter((f) => f.source.kind === "coin") as never;
  }

  private get tokens(): (Feed & { source: { kind: "onchain"; network: string; address: string } })[] {
    return this.feeds.filter((f) => f.source.kind === "onchain") as never;
  }

  private async get(path: string, timeoutMs = 6_000): Promise<unknown> {
    this.requests += 1;
    const response = await this.fetcher(`${this.base}${path}`, {
      headers: { accept: "application/json", ...this.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(
        response.status === 429
          ? "CoinGecko answered 429: the key's rate limit or credits are used up"
          : `CoinGecko answered HTTP ${response.status}`,
      );
    }
    return response.json();
  }

  /** The tokens' addresses by network: one request serves a whole network. */
  private byNetwork(): Map<string, { feed: Feed; address: string }[]> {
    const out = new Map<string, { feed: Feed; address: string }[]>();
    for (const feed of this.tokens) {
      const { network, address } = feed.source;
      out.set(network, [...(out.get(network) ?? []), { feed, address }]);
    }
    return out;
  }

  private async askOnchain(now: number): Promise<void> {
    for (const [network, tokens] of this.byNetwork()) {
      const addresses = tokens.map((t) => t.address).join(",");
      const body = (await this.get(`/onchain/simple/networks/${network}/token_price/${addresses}`)) as {
        data?: { attributes?: { token_prices?: Record<string, string | null> } };
      };
      const prices = body.data?.attributes?.token_prices ?? {};
      for (const { feed, address } of tokens) {
        // Addresses come back as they were sent, or lower-cased on EVM networks.
        const price = Number(prices[address] ?? prices[address.toLowerCase()]);
        if (Number.isFinite(price) && price > 0) {
          this.onchain.set(feed.id, { price: roundTo(price, feed.decimals), at: now });
        }
      }
    }
  }

  async poll(): Promise<Map<string, number>> {
    const now = this.now();
    const out = new Map<string, number>();
    const coins = this.coins;
    const jobs: Promise<void>[] = [];
    if (coins.length > 0 && now - this.coinsAsked >= this.coinsEveryMs) {
      this.coinsAsked = now;
      jobs.push(
        (async () => {
          const ids = coins.map((f) => f.source.id).join(",");
          const body = (await this.get(
            `/simple/price?ids=${ids}&vs_currencies=usd&include_last_updated_at=true&precision=full`,
          )) as Record<string, { usd?: number; last_updated_at?: number }>;
          for (const feed of coins) {
            const row = body[feed.source.id];
            const price = Number(row?.usd);
            if (!Number.isFinite(price) || price <= 0) continue;
            // A price CoinGecko itself has not touched for a long while is a
            // market that is not trading: no quote is better than an old one.
            const updated = Number(row?.last_updated_at) * 1000;
            if (Number.isFinite(updated) && now - updated > this.staleMs) continue;
            this.coinPrices.set(feed.id, { price: roundTo(price, feed.decimals), at: now });
          }
        })(),
      );
    }
    if (this.tokens.length > 0 && now - this.onchainAsked >= this.onchainEveryMs) {
      this.onchainAsked = now;
      jobs.push(this.askOnchain(now));
    }
    const results = await Promise.allSettled(jobs);
    // A token's price holds until its pool trades again: what was last read
    // (or streamed) stands, for as long as REST keeps confirming it.
    for (const feed of this.tokens) {
      const known = this.onchain.get(feed.id);
      if (known !== undefined && now - known.at <= this.onchainEveryMs * 2 + 5_000) out.set(feed.id, known.price);
    }
    for (const feed of coins) {
      const known = this.coinPrices.get(feed.id);
      if (known !== undefined && now - known.at <= this.coinsEveryMs * 2 + 5_000) out.set(feed.id, known.price);
    }
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed !== undefined && out.size === 0) throw failed.reason;
    return out;
  }

  /**
   * On-chain prices as they trade, over CoinGecko's WebSocket. It reconnects
   * by itself, slower each time it fails; REST keeps the prices coming
   * meanwhile.
   */
  start(emit: (feed: string, price: number) => void, onError: (error: unknown) => void = () => {}): () => void {
    const Socket = this.options.WebSocket ?? globalThis.WebSocket;
    const wanted = this.options.stream ?? true;
    if (!wanted || this.plan !== "pro" || this.tokens.length === 0 || Socket === undefined) return () => {};
    const byAddress = new Map(this.tokens.map((f) => [`${f.source.network}:${f.source.address}`, f]));
    let socket: WebSocket | null = null;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let wait = 1_000;

    const connect = () => {
      if (stopped) return;
      const ws = new Socket(`${STREAM_URL}?x_cg_pro_api_key=${this.options.apiKey}`);
      socket = ws;
      ws.onopen = () => ws.send(JSON.stringify({ command: "subscribe", identifier: CHANNEL }));
      ws.onmessage = (event) => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (message.type === "confirm_subscription") {
          wait = 1_000;
          ws.send(
            JSON.stringify({
              command: "message",
              identifier: CHANNEL,
              data: JSON.stringify({ "network_id:token_addresses": [...byAddress.keys()], action: "set_tokens" }),
            }),
          );
          return;
        }
        if (message.c !== "G1") return;
        const feed = byAddress.get(`${String(message.n)}:${String(message.ta)}`);
        const price = Number(message.p);
        if (feed === undefined || !Number.isFinite(price) || price <= 0) return;
        const rounded = roundTo(price, feed.decimals);
        this.onchain.set(feed.id, { price: rounded, at: this.now() });
        this.streamed += 1;
        emit(feed.id, rounded);
      };
      ws.onerror = () => onError(new Error("CoinGecko stream: connection error"));
      ws.onclose = () => {
        if (socket === ws) socket = null;
        if (stopped) return;
        retry = setTimeout(connect, wait);
        wait = Math.min(wait * 2, 60_000);
      };
    };
    connect();
    return () => {
      stopped = true;
      if (retry !== null) clearTimeout(retry);
      socket?.close();
    };
  }

  /**
   * The prices of a feed over a past stretch, oldest first, for the chart: a
   * coin's five-minute history, or the one-minute closes of a token's pools.
   */
  async series(feed: Feed, from: number, to: number): Promise<PricePoint[]> {
    const points: PricePoint[] = [];
    if (feed.source.kind === "coin") {
      const body = (await this.get(
        `/coins/${feed.source.id}/market_chart/range?vs_currency=usd&from=${Math.floor(from / 1000)}&to=${Math.ceil(to / 1000)}`,
        10_000,
      )) as { prices?: [number, number][] };
      for (const [t, price] of body.prices ?? []) {
        if (t >= from && t <= to && price > 0) points.push({ t, price: roundTo(price, feed.decimals) });
      }
    } else {
      const { network, address } = feed.source;
      const minutes = Math.min(1000, Math.ceil((to - from) / 60_000));
      const body = (await this.get(
        `/onchain/networks/${network}/tokens/${address}/ohlcv/minute?aggregate=1&limit=${minutes}&currency=usd` +
          `&before_timestamp=${Math.ceil(to / 1000)}`,
        10_000,
      )) as { data?: { attributes?: { ohlcv_list?: number[][] } } };
      // Newest first, each [start (s), open, high, low, close, volume]: the
      // close stands for the end of its minute.
      for (const row of [...(body.data?.attributes?.ohlcv_list ?? [])].reverse()) {
        const t = (Number(row[0]) + 60) * 1000;
        const close = Number(row[4]);
        if (t >= from && t <= to && close > 0) points.push({ t, price: roundTo(close, feed.decimals) });
      }
    }
    return points;
  }

  /** The feeds' logos, as CoinGecko serves them. */
  async images(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const coins = this.coins;
    if (coins.length > 0) {
      const rows = (await this.get(
        `/coins/markets?vs_currency=usd&ids=${coins.map((f) => f.source.id).join(",")}`,
        10_000,
      )) as { id: string; image?: string }[];
      for (const feed of coins) {
        const image = rows.find((r) => r.id === feed.source.id)?.image;
        if (typeof image === "string" && image.startsWith("https://")) out.set(feed.id, image);
      }
    }
    for (const [network, tokens] of this.byNetwork()) {
      const body = (await this.get(
        `/onchain/networks/${network}/tokens/multi/${tokens.map((t) => t.address).join(",")}`,
        10_000,
      )) as { data?: { attributes?: { address?: string; image_url?: string } }[] };
      for (const { feed, address } of tokens) {
        const image = body.data?.find((d) => d.attributes?.address === address)?.attributes?.image_url;
        if (typeof image === "string" && image.startsWith("https://")) out.set(feed.id, image);
      }
    }
    return out;
  }
}
