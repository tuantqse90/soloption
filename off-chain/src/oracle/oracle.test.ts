import bs58 from "bs58";
import { describe, expect, it } from "vitest";

import { CoinGeckoSource } from "./coingecko.js";
import {
  fromChainPrice,
  generateKeyPair,
  keyPairFrom,
  priceMessage,
  signMessage,
  signPrice,
  toChainPrice,
  verifyMessage,
  verifyPrice,
} from "./sign.js";
import { FEEDS, KEEP_MS, Oracle, type PriceSource, roundTo, SimSource, sourceLabel } from "./source.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

const SEED = "07".repeat(32);
// The Ed25519 public key of that seed, as Solana writes a key: base58.
const PUBLIC_KEY = bs58.encode(Buffer.from("ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c", "hex"));
const EXPIRY = 1_800_000_180_000;

describe("the oracle's signatures", () => {
  it("builds the message the program builds", () => {
    // The same vector as `message_layout` in on-chain/programs/soloption/src/oracle.rs.
    expect(hex(priceMessage("SOL/USD", 1_700_000_000_000, 18_840_000_000n))).toBe(
      "534f4c4f" + "07" + "534f4c2f555344" + "0000018bcfe56800" + "0000000462f39600",
    );
  });

  it("derives a key Solana knows by its address", () => {
    const pair = keyPairFrom(SEED);
    expect(pair.publicKey).toBe(PUBLIC_KEY);
    expect(bs58.decode(pair.publicKey)).toHaveLength(32);
  });

  it("verifies its own prices and nothing else", () => {
    const signed = signPrice(SEED, "BTC/USD", EXPIRY, 9_725_000_000_000n);
    expect(signed.signature).toHaveLength(128);
    expect(verifyPrice(PUBLIC_KEY, signed)).toBe(true);
    expect(verifyPrice(PUBLIC_KEY, { ...signed, price: signed.price + 1n })).toBe(false);
    expect(verifyPrice(PUBLIC_KEY, { ...signed, time: signed.time + 1 })).toBe(false);
    expect(verifyPrice(PUBLIC_KEY, { ...signed, feed: "ETH/USD" })).toBe(false);
    expect(verifyPrice(generateKeyPair().publicKey, signed)).toBe(false);
  });

  it("refuses feed names the program refuses", () => {
    expect(() => priceMessage("", EXPIRY, 1n)).toThrow();
    expect(() => priceMessage("x".repeat(33), EXPIRY, 1n)).toThrow();
  });

  it("signs a transaction's message as a wallet does", () => {
    const message = new TextEncoder().encode("a transaction message");
    const signed = signMessage(SEED, message);
    expect(signed.vkey).toBe(PUBLIC_KEY);
    expect(signed.signature).toHaveLength(128);
    expect(verifyMessage(PUBLIC_KEY, message, signed.signature)).toBe(true);
    expect(verifyMessage(PUBLIC_KEY, new TextEncoder().encode("another"), signed.signature)).toBe(false);
    expect(verifyMessage("not a key", message, signed.signature)).toBe(false);
  });

  it("scales prices to twelve decimals, exactly, whatever the feed's own", () => {
    expect(toChainPrice(57.611, 3)).toBe(57_611_000_000_000n);
    expect(toChainPrice(97_250.12, 2)).toBe(97_250_120_000_000_000n);
    // A long-tail token far below a cent keeps every digit of its grid.
    expect(toChainPrice(0.0000018966, 10)).toBe(1_896_600n);
    expect(toChainPrice(1e-10, 10)).toBe(100n);
    expect(fromChainPrice(57_611_000_000_000n)).toBe(57.611);
  });
});

describe("price rounding", () => {
  it("rounds half up to the feed's decimals, without binary dust", () => {
    expect(roundTo(0.124649999999, 5)).toBe(0.12465);
    expect(roundTo(46695.085, 2)).toBe(46695.09);
    expect(roundTo(1443.2349999, 2)).toBe(1443.23);
    expect(roundTo(1.005, 2)).toBe(1.01);
    expect(toChainPrice(roundTo(0.12465000000000001, 5), 5)).toBe(124_650_000_000n);
  });

  it("keeps a simulated price on the feed's grid", async () => {
    const source = new SimSource(FEEDS, 3);
    for (let i = 0; i < 50; i++) {
      for (const feed of FEEDS) {
        const price = (await source.poll()).get(feed.id)!;
        expect(roundTo(price, feed.decimals)).toBe(price);
      }
    }
  });
});

describe("the simulated price source", () => {
  it("is the same walk for the same seed", async () => {
    const a = new SimSource(FEEDS, 7);
    const b = new SimSource(FEEDS, 7);
    for (let i = 0; i < 20; i++) expect(await a.poll()).toEqual(await b.poll());
  });

  it("moves every feed, and keeps prices positive", async () => {
    const source = new SimSource(FEEDS, 1);
    const first = await source.poll();
    let moved = 0;
    for (let i = 0; i < 200; i++) {
      const next = await source.poll();
      for (const feed of FEEDS) {
        expect(next.get(feed.id)!).toBeGreaterThan(0);
        if (next.get(feed.id) !== first.get(feed.id)) moved++;
      }
    }
    expect(moved).toBeGreaterThan(600);
  });
});

describe("prices from CoinGecko", () => {
  const SOL = FEEDS.find((f) => f.id === "SOL/USD")!;
  const BONK = FEEDS.find((f) => f.id === "BONK/USD")!;
  const TSLA = FEEDS.find((f) => f.id === "TSLAx/USD")!;
  const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const NOW = 1_800_000_000_000;

  type Call = { url: URL; headers: Record<string, string> };
  const fake = (answer: (url: URL) => unknown) => {
    const calls: Call[] = [];
    const fetcher = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
      const url = new URL(String(input));
      calls.push({ url, headers: init?.headers ?? {} });
      const body = answer(url);
      return body instanceof Response ? body : Response.json(body);
    }) as typeof fetch;
    return { calls, fetcher };
  };
  const answers = (url: URL) => {
    if (url.pathname.endsWith("/simple/price")) {
      return {
        solana: { usd: 57.61149, last_updated_at: NOW / 1000 - 30 },
        // Not touched for an hour: a market that is not trading.
        "tesla-xstock": { usd: 351.4, last_updated_at: NOW / 1000 - 3_600 },
      };
    }
    if (url.pathname.includes("/onchain/simple/networks/solana/token_price/")) {
      return { data: { attributes: { token_prices: { [BONK_MINT]: "0.00000189664999" } } } };
    }
    return new Response("no", { status: 404 });
  };

  it("reads coins by id and tokens by address, on each feed's grid, with the key in its header", async () => {
    const { calls, fetcher } = fake(answers);
    let now = NOW;
    const source = new CoinGeckoSource([SOL, BONK, TSLA], { apiKey: "CG-test", fetch: fetcher, now: () => now });
    const prices = await source.poll();
    expect(prices.get("SOL/USD")).toBe(57.611);
    expect(prices.get("BONK/USD")).toBe(0.0000018966);
    // A stale coin is not quoted at all.
    expect(prices.has("TSLAx/USD")).toBe(false);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url.origin).toBe("https://pro-api.coingecko.com");
      expect(call.headers["x-cg-pro-api-key"]).toBe("CG-test");
    }
    expect(calls[0]!.url.searchParams.get("ids")).toBe("solana,tesla-xstock");
    expect(calls[1]!.url.pathname).toContain(BONK_MINT);

    // Polled again at once: answered from what was read, at no further credit.
    now += 2_000;
    expect((await source.poll()).get("SOL/USD")).toBe(57.611);
    expect(calls).toHaveLength(2);
    // Coins are asked again after ten seconds, tokens after thirty.
    now += 9_000;
    await source.poll();
    expect(calls).toHaveLength(3);
    now += 20_000;
    await source.poll();
    expect(calls).toHaveLength(5);
    expect(source.requests).toBe(5);
  });

  it("uses the public API without a key, and asks it less often", async () => {
    const { calls, fetcher } = fake(answers);
    let now = NOW;
    const source = new CoinGeckoSource([SOL], { fetch: fetcher, now: () => now });
    await source.poll();
    expect(calls[0]!.url.origin).toBe("https://api.coingecko.com");
    expect(calls[0]!.headers["x-cg-pro-api-key"]).toBeUndefined();
    now += 30_000;
    await source.poll();
    expect(calls).toHaveLength(1);
    // A free Demo key goes to the same place, under its own header.
    const demo = fake(answers);
    await new CoinGeckoSource([SOL], { apiKey: "CG-demo", plan: "demo", fetch: demo.fetcher }).poll();
    expect(demo.calls[0]!.url.origin).toBe("https://api.coingecko.com");
    expect(demo.calls[0]!.headers["x-cg-demo-api-key"]).toBe("CG-demo");
  });

  it("stops quoting what it could not read again, and says why a key ran out", async () => {
    let down = false;
    const { fetcher } = fake((url) => (down ? new Response("slow down", { status: 429 }) : answers(url)));
    let now = NOW;
    const source = new CoinGeckoSource([SOL, BONK], { apiKey: "CG-test", fetch: fetcher, now: () => now });
    expect((await source.poll()).size).toBe(2);
    down = true;
    // One failed poll does not take a market down ...
    now += 11_000;
    expect((await source.poll()).get("SOL/USD")).toBe(57.611);
    // ... but nothing is quoted on a price that old.
    now += 60_000;
    await expect(source.poll()).rejects.toThrow(/429/);
  });

  it("takes a token's price from the stream the moment its pool trades", () => {
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      sent: string[] = [];
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(readonly url: string) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
      }
    }
    const options = { apiKey: "CG-test", WebSocket: FakeSocket as unknown as typeof WebSocket, now: () => NOW };
    const source = new CoinGeckoSource([SOL, BONK], options);
    const got: [string, number][] = [];
    const stop = source.start((feed, price) => got.push([feed, price]));
    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://stream.coingecko.com/v1?x_cg_pro_api_key=CG-test");

    socket.onopen!();
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({ command: "subscribe" });
    socket.onmessage!({ data: JSON.stringify({ type: "confirm_subscription" }) });
    const asked = JSON.parse(socket.sent[1]!);
    expect(asked.command).toBe("message");
    expect(JSON.parse(asked.data)).toEqual({
      "network_id:token_addresses": [`solana:${BONK_MINT}`],
      action: "set_tokens",
    });

    socket.onmessage!({ data: JSON.stringify({ type: "ping" }) });
    socket.onmessage!({ data: JSON.stringify({ c: "G1", n: "solana", ta: BONK_MINT, p: 0.00000190127, t: NOW / 1000 }) });
    // Another token, a broken price, not JSON: all ignored.
    socket.onmessage!({ data: JSON.stringify({ c: "G1", n: "solana", ta: "someone-else", p: 1 }) });
    socket.onmessage!({ data: JSON.stringify({ c: "G1", n: "solana", ta: BONK_MINT, p: "x" }) });
    socket.onmessage!({ data: "not json" });
    expect(got).toEqual([["BONK/USD", 0.0000019013]]);
    expect(source.streamed).toBe(1);

    stop();
    expect(socket.closed).toBe(true);
    // No stream without a paid key, or when it is switched off.
    expect(new CoinGeckoSource([BONK], { ...options, apiKey: "" }).start(() => {})).toBeTypeOf("function");
    new CoinGeckoSource([BONK], { ...options, stream: false }).start(() => {});
    new CoinGeckoSource([BONK], { ...options, plan: "demo" }).start(() => {});
    expect(sockets).toHaveLength(1);
  });

  it("reads the past for the chart: a coin's history, a token's minute closes", async () => {
    const { calls, fetcher } = fake((url) => {
      if (url.pathname.includes("/market_chart/range")) {
        return { prices: [[1_000_000, 57.1], [1_300_000, 57.25], [9_999_999, 60]] };
      }
      // Newest first, as CoinGecko lists them.
      return { data: { attributes: { ohlcv_list: [[1_260, 0, 0, 0, 0.0000019, 5], [1_200, 0, 0, 0, 0.0000018, 5]] } } };
    });
    const source = new CoinGeckoSource([SOL, BONK], { apiKey: "CG-test", fetch: fetcher });
    expect(await source.series(SOL, 1_000_000, 2_000_000)).toEqual([
      { t: 1_000_000, price: 57.1 },
      { t: 1_300_000, price: 57.25 },
    ]);
    expect(calls[0]!.url.pathname).toBe("/api/v3/coins/solana/market_chart/range");
    // A candle's close is the price at the end of its minute; oldest first.
    expect(await source.series(BONK, 1_000_000, 2_000_000)).toEqual([
      { t: 1_260_000, price: 0.0000018 },
      { t: 1_320_000, price: 0.0000019 },
    ]);
    expect(calls[1]!.url.pathname).toBe(`/api/v3/onchain/networks/solana/tokens/${BONK_MINT}/ohlcv/minute`);
  });

  it("says where each market's price comes from", () => {
    expect(sourceLabel(SOL)).toBe("CoinGecko · solana");
    expect(sourceLabel(BONK)).toBe("CoinGecko onchain · solana DEX trades");
    expect(sourceLabel(BONK, true)).toBe("Simulated");
  });
});

describe("the oracle's memory of prices", () => {
  const source: PriceSource = { label: "none", poll: async () => new Map() };
  const make = (history?: PriceSource["historical"]) =>
    new Oracle({ ...source, historical: history }, SEED, FEEDS);

  it("says nothing about a moment that is not behind it yet", async () => {
    const oracle = make();
    oracle.record("SOL/USD", { t: 1_000, price: 0.45 });
    // No later price seen: the price at 2,000 could still be another one.
    expect(await oracle.priceAt("SOL/USD", 2_000)).toBeNull();
    expect(await oracle.signedAt("SOL/USD", 2_000)).toBeNull();
  });

  it("gives the last price at or before the moment", async () => {
    const oracle = make();
    oracle.record("SOL/USD", { t: 1_000, price: 0.45 });
    oracle.record("SOL/USD", { t: 2_000, price: 0.46 });
    oracle.record("SOL/USD", { t: 3_000, price: 0.47 });
    expect(await oracle.priceAt("SOL/USD", 2_000)).toBe(0.46);
    expect(await oracle.priceAt("SOL/USD", 2_999)).toBe(0.46);
    expect(await oracle.priceAt("SOL/USD", 1_500)).toBe(0.45);
  });

  it("signs that price for that moment", async () => {
    const oracle = make();
    oracle.record("SOL/USD", { t: 1_000, price: 0.453 });
    oracle.record("SOL/USD", { t: 5_000, price: 0.46 });
    const signed = await oracle.signedAt("SOL/USD", 4_000);
    expect(signed).toMatchObject({ feed: "SOL/USD", time: 4_000, price: 453_000_000_000n });
    expect(verifyPrice(PUBLIC_KEY, signed!)).toBe(true);
  });

  it("asks the source's history across a gap, and gives up without one", async () => {
    const asked: number[] = [];
    const withHistory = make(async (_feed, time) => {
      asked.push(time);
      return 0.5;
    });
    for (const oracle of [withHistory, make()]) {
      oracle.record("SOL/USD", { t: 1_000, price: 0.45 });
      oracle.record("SOL/USD", { t: 100_000, price: 0.46 });
    }
    // 60 s after the last price before it: the service was not watching.
    expect(await withHistory.priceAt("SOL/USD", 61_000)).toBe(0.5);
    expect(asked).toEqual([61_000]);
    const without = make();
    without.record("SOL/USD", { t: 1_000, price: 0.45 });
    without.record("SOL/USD", { t: 100_000, price: 0.46 });
    expect(await without.priceAt("SOL/USD", 61_000)).toBeNull();
  });

  it("puts the source's history in front of what it saw, for the chart", async () => {
    const asked: [string, number, number][] = [];
    const oracle = new Oracle(
      {
        ...source,
        series: async (feed, from, to) => {
          asked.push([feed.id, from, to]);
          return feed.id === "SOL/USD"
            ? [
                { t: 400_000, price: 0.41 },
                { t: 700_000, price: 0.42 },
                { t: 990_000, price: 0.43 },
              ]
            : [];
        },
      },
      SEED,
      FEEDS,
    );
    oracle.record("SOL/USD", { t: 900_000, price: 0.45 });
    oracle.record("SOL/USD", { t: 1_000_000, price: 0.46 });
    expect(oracle.series("SOL/USD", 3_600, 1_000_000).map((p) => p.t)).toEqual([900_000, 1_000_000]);

    expect(await oracle.backfill(3_600, 1_000_000)).toBe(3);
    expect(asked).toHaveLength(FEEDS.length);
    expect(asked[0]).toEqual([FEEDS[0]!.id, 1_000_000 - 3_600_000, 1_000_000]);
    // Only what is older than the oracle's own first price is taken from the source.
    expect(oracle.series("SOL/USD", 3_600, 1_000_000)).toEqual([
      { t: 400_000, price: 0.41 },
      { t: 700_000, price: 0.42 },
      { t: 900_000, price: 0.45 },
      { t: 1_000_000, price: 0.46 },
    ]);
    expect(oracle.series("SOL/USD", 500, 1_000_000).map((p) => p.t)).toEqual([700_000, 900_000, 1_000_000]);
    // A trade is never settled on it: the oracle was not watching at 800,000.
    expect(await oracle.priceAt("SOL/USD", 800_000)).toBeNull();
    // Once it is older than anything kept, it is dropped, with the oracle's own prices of that age.
    oracle.record("SOL/USD", { t: 990_000 + KEEP_MS + 1, price: 0.47 });
    expect(oracle.series("SOL/USD", 1e9, 990_000 + KEEP_MS + 1).map((p) => p.price)).toEqual([0.46, 0.47]);
  });

  it("has no history to fetch from a source without one, and survives one that fails", async () => {
    expect(await make().backfill(3_600, 1_000_000)).toBe(0);
    const broken = new Oracle(
      {
        ...source,
        series: async () => {
          throw new Error("down");
        },
      },
      SEED,
      FEEDS,
    );
    expect(await broken.backfill(3_600, 1_000_000)).toBe(0);
    expect(broken.series("SOL/USD", 3_600, 1_000_000)).toEqual([]);
  });

  it("quotes only fresh prices, by the source's own idea of fresh", () => {
    const oracle = make();
    oracle.record("SOL/USD", { t: 1_000, price: 0.45 });
    expect(oracle.latest("SOL/USD", 5_000)?.price).toBe(0.45);
    expect(oracle.latest("SOL/USD", 20_000)).toBeNull();
    expect(oracle.latest("DOGE/USD", 1_000)).toBeNull();
    const patient = new Oracle({ ...source, freshMs: 25_000 }, SEED, FEEDS);
    patient.record("SOL/USD", { t: 1_000, price: 0.45 });
    expect(patient.latest("SOL/USD", 20_000)?.price).toBe(0.45);
    expect(patient.latest("SOL/USD", 30_000)).toBeNull();
  });

  it("takes what a source pushes between polls, and never goes back in time", async () => {
    let push: (feed: string, price: number) => void = () => {};
    let stopped = false;
    const oracle = new Oracle(
      {
        ...source,
        start: (emit) => {
          push = emit;
          return () => (stopped = true);
        },
      },
      SEED,
      FEEDS,
    );
    const seen: number[] = [];
    oracle.onPrice((_feed, point) => seen.push(point.price));
    oracle.start(60_000);
    push("BONK/USD", 0.0000019);
    push("NOPE/USD", 1);
    expect(seen).toEqual([0.0000019]);
    oracle.stop();
    expect(stopped).toBe(true);
    oracle.record("SOL/USD", { t: 5_000, price: 57 });
    oracle.record("SOL/USD", { t: 4_000, price: 58 });
    expect(oracle.series("SOL/USD", 1e9, 6_000).map((p) => p.price)).toEqual([57]);
  });
});
