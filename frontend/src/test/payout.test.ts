import { afterEach, describe, expect, it, vi } from "vitest";

import { HttpClient } from "../api/http";
import { SimService } from "../api/sim";
import { ApiError, type PayoutEvent, type PayoutSchedule } from "../api/types";
import { isAddress, newKey, publicKey, signMessage } from "../lib/keys";
import { tusd } from "../lib/money";
import { edgeRange, feePer100, netEdgeRange, payoutRange, percent, scheduleLine, volumeLine, volumeLines } from "../lib/payout";
import { memoryStore } from "../lib/storage";
import { Store } from "../store/store";

// What a win pays follows a market's volume: what the simulation serves, what
// the store keeps of it, what goes over HTTP, and the wording on screen.

const T = 1_765_540_800_000;

function world(options: { crowd?: boolean } = {}) {
  let now = T;
  const sim = new SimService({ now: () => now, seed: 7, blockTimeMs: 4000, failRate: 0, crowd: options.crowd });
  const walletKey = newKey();
  const owner = publicKey(walletKey);
  const address = owner;
  const tradingKey = newKey();
  const session = { key: publicKey(tradingKey), expiry: T + 86_400_000 };
  const rates: PayoutEvent[] = [];
  // Somebody else's screen: no wallet at all.
  sim.stream(null, { payout: (e) => rates.push(e) });
  const advance = (ms: number) => {
    now += ms;
    sim.step();
  };
  const sign = (key: string, message: string) => ({ vkey: publicKey(key), signature: signMessage(key, message) });
  const fund = async (dollars: number) => {
    // The faucet gives $1,000 at a time.
    for (let given = 0; given < dollars; given += 1000) {
      await sim.faucet(address);
      advance(4000);
    }
    const built = await sim.buildTx({
      action: "account.fund",
      params: { amount: tusd(dollars).toString(), session },
      wallet: { address: address },
    });
    await sim.submitTx({ id: built.id, signatures: [sign(walletKey, built.message)] });
    advance(4000);
  };
  const tap = async (dollars: number, feed = "BTC/USD", minPayoutBps?: number) => {
    const quoted = await sim.trade({ owner, feed, side: "higher", stake: tusd(dollars).toString(), duration: 180, minPayoutBps });
    const signed = await sim.tradeSign({ id: quoted.id, ...sign(tradingKey, quoted.message) });
    return signed.position;
  };
  const feedNow = async (id: string) => (await sim.config()).feeds.find((f) => f.id === id)!;
  return { sim, owner, rates, advance, fund, tap, feedNow, now: () => now };
}

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (err) {
    return err instanceof ApiError ? err.code : String(err);
  }
  return "accepted";
};

describe("simulation: what a win pays", () => {
  it("is the least on a market nobody traded, and says what would raise it", async () => {
    const w = world();
    const config = await w.sim.config();
    expect(config.payout).toEqual({ quietBps: 9000, busyBps: 9500, stepBps: 100, fullVolume: tusd(1000).toString(), windowMs: 3_600_000 });
    for (const feed of config.feeds) {
      expect(feed).toMatchObject({ payoutBps: 9000, volume: "0", next: { payoutBps: 9100, volume: tusd(200).toString() } });
    }
    // The band on chain has room for the top rate.
    expect(config.params.payoutMaxBps).toBeGreaterThanOrEqual(config.payout!.busyBps);
  });

  it("steps up as stakes land on a market, and tells every open page", async () => {
    const w = world();
    await w.fund(1000);
    // $150: still under the first step.
    const first = await w.tap(150);
    expect(BigInt(first.payout) - BigInt(first.stake)).toBe(tusd(135));
    expect(await w.feedNow("BTC/USD")).toMatchObject({ payoutBps: 9000, volume: tusd(150).toString() });
    // $60 more makes $210: a point up, for the trades after it.
    const second = await w.tap(60);
    expect(BigInt(second.payout) - BigInt(second.stake)).toBe(tusd(54));
    expect(await w.feedNow("BTC/USD")).toEqual(
      expect.objectContaining({ payoutBps: 9100, volume: tusd(210).toString(), next: { payoutBps: 9200, volume: tusd(400).toString() } }),
    );
    const third = await w.tap(100);
    expect(BigInt(third.payout) - BigInt(third.stake)).toBe(tusd(91));
    // Only that market moved.
    expect(await w.feedNow("ETH/USD")).toMatchObject({ payoutBps: 9000, volume: "0" });
    // The open pages hear of it at the simulation's next beat: one event, for
    // the one market that moved.
    w.advance(1000);
    expect(w.rates).toEqual([
      { feed: "BTC/USD", payoutBps: 9100, volume: tusd(310).toString(), next: { payoutBps: 9200, volume: tusd(400).toString() } },
    ]);
  });

  it("reaches the top rate at the full volume and stays there", async () => {
    const w = world();
    await w.fund(3000);
    for (let i = 0; i < 5; i++) await w.tap(200);
    expect(await w.feedNow("BTC/USD")).toMatchObject({ payoutBps: 9500, volume: tusd(1000).toString(), next: null });
    const top = await w.tap(100);
    expect(BigInt(top.payout) - BigInt(top.stake)).toBe(tusd(95));
    for (let i = 0; i < 4; i++) await w.tap(300);
    expect((await w.feedNow("BTC/USD")).payoutBps).toBe(9500);
  });

  it("steps back down when the stakes are an hour old", async () => {
    const w = world();
    await w.fund(1000);
    await w.tap(450);
    expect((await w.feedNow("BTC/USD")).payoutBps).toBe(9200);
    w.advance(59 * 60_000);
    expect((await w.feedNow("BTC/USD")).payoutBps).toBe(9200);
    w.advance(61_000);
    expect(await w.feedNow("BTC/USD")).toMatchObject({ payoutBps: 9000, volume: "0" });
    expect(w.rates[w.rates.length - 1]).toMatchObject({ feed: "BTC/USD", payoutBps: 9000, volume: "0" });
  });

  it("refuses a trade whose page showed more than the market pays now", async () => {
    const w = world();
    await w.fund(1000);
    expect(await code(w.tap(25, "BTC/USD", 9100))).toBe("PAYOUT_MOVED");
    // Nothing was opened, nothing counts.
    expect((await w.feedNow("BTC/USD")).volume).toBe("0");
    // What the market pays, or less, is fine.
    expect(await code(w.tap(25, "BTC/USD", 9000))).toBe("accepted");
    expect(await code(w.tap(25, "BTC/USD", 8500))).toBe("accepted");
  });

  it("refuses the same for a trade the wallet signs", async () => {
    const w = world();
    const address = w.owner;
    await w.sim.faucet(address);
    w.advance(4000);
    const build = (minPayoutBps: number) =>
      w.sim.buildTx({
        action: "trade",
        params: { feed: "SOL/USD", side: "lower", stake: tusd(40).toString(), duration: 180, minPayoutBps },
        wallet: { address: address },
      });
    expect(await code(build(9100))).toBe("PAYOUT_MOVED");
    const built = await build(9000);
    expect(built.position?.payout).toBe(tusd(76).toString());
  });

  it("opens on markets that already differ when other players are about", async () => {
    const w = world({ crowd: true });
    const rate = async (id: string) => (await w.feedNow(id)).payoutBps;
    expect([await rate("BTC/USD"), await rate("ETH/USD"), await rate("SOL/USD"), await rate("BONK/USD")]).toEqual([9300, 9200, 9100, 9000]);
    // Their trades count as anybody's: after a while some market moved.
    for (let i = 0; i < 1500; i++) w.advance(1000);
    expect(w.rates.length).toBeGreaterThan(0);
    for (const event of w.rates) {
      expect(event.payoutBps).toBeGreaterThanOrEqual(9000);
      expect(event.payoutBps).toBeLessThanOrEqual(9500);
    }
  });
});

describe("simulation: the protocol's fee", () => {
  it("says what the protocol takes and who may collect it", async () => {
    const w = world();
    const config = await w.sim.config();
    expect(config.params.protocolFeeBps).toBe(50);
    expect(isAddress(config.params.treasury!)).toBe(true);
    expect(await w.sim.vault()).toMatchObject({ fees: "0", feesCollected: "0", protocolFeeBps: 50 });
  });

  it("sets 0.5% of a stake aside when the trade lands, out of the vault and not out of the trade", async () => {
    const w = world();
    await w.fund(1000);
    const before = await w.sim.vault();
    const position = await w.tap(100);
    // The trader stakes $100 and is promised $190 on a win: the fee is not theirs to pay.
    expect(position.payout).toBe(tusd(190).toString());
    // Nothing is taken for a trade that is not in a block yet.
    expect((await w.sim.vault()).fees).toBe("0");
    w.advance(6000);
    const open = await w.sim.vault();
    expect(open.fees).toBe("500000");
    expect(open.reserved).toBe(tusd(90).toString());
    // The providers' free money is down by the reserve and by the fee; the fee is in none of their figures.
    expect(BigInt(before.liquid) - BigInt(open.liquid)).toBe(tusd(90) + 500_000n);
    expect(BigInt(before.nav) - BigInt(open.nav)).toBe(500_000n);
  });

  it("hands the fees to the treasury once they are worth a transaction, and keeps count", async () => {
    const w = world();
    await w.fund(3000);
    // $900 staked: $4.50 of fees, under the $5 the treasury waits for.
    for (let i = 0; i < 3; i++) {
      await w.tap(300, i === 0 ? "BTC/USD" : i === 1 ? "ETH/USD" : "SOL/USD");
      w.advance(6000);
    }
    expect(await w.sim.vault()).toMatchObject({ fees: "4500000", feesCollected: "0" });
    const before = await w.sim.vault();
    // $200 more: $5.50, collected. Nothing of the providers' moves with it.
    await w.tap(200, "BONK/USD");
    w.advance(6000);
    const after = await w.sim.vault();
    expect(after).toMatchObject({ fees: "0", feesCollected: "5500000" });
    expect(BigInt(before.nav) - BigInt(after.nav)).toBe(tusd(1));
  });

  it("counts the fee in the day's record, on every settled stake", async () => {
    const w = world();
    await w.fund(1000);
    const position = await w.tap(100);
    w.advance(position.expiry - w.now() + 8000);
    const day = (await w.sim.vault()).day;
    expect(day).toMatchObject({ trades: 1, staked: tusd(100).toString(), fees: "500000" });
  });
});

async function app(options: { crowd?: boolean } = {}) {
  let now = T;
  const sim = new SimService({ now: () => now, seed: 11, blockTimeMs: 4000, failRate: 0, crowd: options.crowd });
  const store = new Store({ api: sim, storage: memoryStore(), now: () => now, timers: false });
  const advance = (ms: number) => {
    now += ms;
    sim.step();
  };
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };
  await store.init();
  await settle();
  return { sim, store, advance, settle, now: () => now };
}

describe("store: what a win pays", () => {
  it("keeps the ticket at the market's rate as it moves", async () => {
    const a = await app();
    expect(a.store.feedOf("BTC/USD")).toMatchObject({ payoutBps: 9000, volume: "0" });
    // Somebody else trades $400 on Bitcoin.
    const key = newKey();
    const trading = newKey();
    const owner = publicKey(key);
    const address = owner;
    await a.sim.faucet(address);
    a.advance(4000);
    const built = await a.sim.buildTx({
      action: "account.fund",
      params: { amount: tusd(800).toString(), session: { key: publicKey(trading), expiry: T + 86_400_000 } },
      wallet: { address: address },
    });
    await a.sim.submitTx({ id: built.id, signatures: [{ vkey: publicKey(key), signature: signMessage(key, built.message) }] });
    a.advance(4000);
    const quoted = await a.sim.trade({ owner, feed: "BTC/USD", side: "lower", stake: tusd(400).toString(), duration: 180 });
    await a.sim.tradeSign({ id: quoted.id, vkey: publicKey(trading), signature: signMessage(trading, quoted.message) });
    a.advance(1000);
    await a.settle();
    expect(a.store.feedOf("BTC/USD")).toEqual(
      expect.objectContaining({ payoutBps: 9200, volume: tusd(400).toString(), next: { payoutBps: 9300, volume: tusd(600).toString() } }),
    );
    // The other markets are as they were.
    expect(a.store.feedOf("ETH/USD")).toMatchObject({ payoutBps: 9000 });
  });

  it("sends the rate on the ticket with a one-tap trade, and takes the new one when it moved", async () => {
    const a = await app();
    await a.store.connectBrowser();
    await a.settle();
    const sent: (number | undefined)[] = [];
    const trade = a.sim.trade.bind(a.sim);
    a.sim.trade = async (request) => {
      sent.push(request.minPayoutBps);
      // The page is one step behind: the service refuses rather than pay less.
      if (sent.length === 1) throw new ApiError("PAYOUT_MOVED", "This market now pays 90% on a win. Tap again to trade at it.", 409);
      return trade(request);
    };
    const key = { vkey: "aa".repeat(32), sign: () => "bb".repeat(64) };
    await (a.store as unknown as { oneTap(side: "higher", key: unknown): Promise<void> }).oneTap("higher", key);
    await a.settle();
    expect(sent).toEqual([9000]);
    const notice = a.store.getState().notices.at(-1)!;
    expect(notice).toMatchObject({ tone: "error", title: "Can't place this trade" });
    expect(notice.text).toContain("now pays 90%");
    // Nothing was staked.
    expect(a.store.getState().positions).toEqual([]);
  });
});

describe("the wording of what a win pays", () => {
  const schedule: PayoutSchedule = { quietBps: 9000, busyBps: 9500, stepBps: 100, fullVolume: tusd(1000).toString(), windowMs: 3_600_000 };

  it("prints a rate without a needless decimal", () => {
    expect(percent(9200)).toBe("92");
    expect(percent(9250)).toBe("92.5");
    expect(percent(9500)).toBe("95");
  });

  it("says what was traded this hour and what more of it brings", () => {
    const stepping = { volume: tusd(430).toString(), next: { payoutBps: 9300, volume: tusd(600).toString() } };
    expect(volumeLines(stepping)).toEqual(["$430 traded this hour", "+93% from $600"]);
    expect(volumeLine(stepping)).toBe("+93% from $600 traded this hour");
    const top = { volume: tusd(1240).toString(), next: null };
    expect(volumeLines(top)).toEqual(["$1,240 traded this hour", "the top rate"]);
    expect(volumeLine(top)).toBe("$1,240 traded this hour: the top rate");
  });

  it("says nothing for a service that has no volume to show", () => {
    expect(volumeLines({})).toBeNull();
    expect(volumeLine(undefined)).toBeNull();
  });

  it("gives the range of a win and of the vault's margin from the schedule", () => {
    const feeds = [{ payoutBps: 9200 }, { payoutBps: 9000 }];
    // The rates of the moment say less than the schedule does.
    expect(payoutRange(feeds)).toBe("90 to 92%");
    expect(payoutRange(feeds, schedule)).toBe("90 to 95%");
    // Half the trades lost, half won: $5 of every $100 at 90%, $2.50 at 95%.
    expect(edgeRange(feeds, schedule)).toBe("$2.50 to $5");
    expect(edgeRange([{ payoutBps: 8400 }, { payoutBps: 8000 }])).toBe("$8 to $10");
    expect(payoutRange([])).toBe("less than 100%");
    expect(edgeRange([])).toBe("a few dollars");
  });

  it("says what the protocol takes of $100, and what that leaves the providers", () => {
    expect(feePer100(50)).toBe("$0.50");
    expect(feePer100(200)).toBe("$2");
    // The vault's margin is $2.50 to $5: less the protocol's 50 cents.
    expect(netEdgeRange([], schedule, 50)).toBe("$2 to $4.50");
    expect(netEdgeRange([{ payoutBps: 9000 }], undefined, 50)).toBe("$4.50");
    // The validator never lets it go below nothing; the wording does not break if a setting is at its bound.
    expect(netEdgeRange([{ payoutBps: 9500 }], undefined, 250)).toBe("$0");
    expect(netEdgeRange([], undefined, 50)).toBe("the rest");
  });

  it("puts the schedule in a sentence", () => {
    expect(scheduleLine(schedule)).toBe("90% on a quiet market, up to 95% once $1,000 was traded on it in the last hour");
    expect(scheduleLine({ ...schedule, windowMs: 7_200_000 })).toContain("in the last 2 hours");
    // One rate is no schedule.
    expect(scheduleLine({ ...schedule, busyBps: 9000 })).toBeNull();
    expect(scheduleLine(undefined)).toBeNull();
  });
});

describe("http client: what a win pays", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the least rate with a trade, where the contract says", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ id: "d1", txHash: "ab".repeat(32), position: {} }), { status: 200 });
    });
    const request = { owner: "1f".repeat(28), feed: "BTC/USD", side: "higher" as const, stake: "25000000", duration: 180, minPayoutBps: 9200 };
    await new HttpClient("http://localhost:8787").trade(request);
    expect(calls).toEqual([{ url: "http://localhost:8787/v1/trade", body: request }]);
  });

  it("turns the service's refusal into an error with its code", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code: "PAYOUT_MOVED", message: "This market now pays 91% on a win. Tap again to trade at it." } }), {
          status: 409,
        }),
    );
    const failed = await new HttpClient("")
      .trade({ owner: "1f".repeat(28), feed: "BTC/USD", side: "higher", stake: "25000000", duration: 180, minPayoutBps: 9200 })
      .catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed).toMatchObject({ code: "PAYOUT_MOVED", status: 409 });
  });

  it("hands the stream's payout events to their handler", () => {
    const listeners = new Map<string, (event: { data: string }) => void>();
    vi.stubGlobal(
      "EventSource",
      class {
        onopen: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(readonly url: string) {}
        addEventListener(name: string, listener: (event: { data: string }) => void) {
          listeners.set(name, listener);
        }
        close() {}
      },
    );
    const rates: PayoutEvent[] = [];
    new HttpClient("").stream(null, { payout: (e) => rates.push(e) });
    listeners.get("payout")!({ data: JSON.stringify({ feed: "BTC/USD", payoutBps: 9300, volume: "640000000", next: null }) });
    expect(rates).toEqual([{ feed: "BTC/USD", payoutBps: 9300, volume: "640000000", next: null }]);
  });
});
