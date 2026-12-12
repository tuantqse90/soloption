import { ed25519 } from "@noble/curves/ed25519";
import { hexToBytes } from "@noble/hashes/utils";
import { describe, expect, it } from "vitest";

import { verifyMessage } from "../oracle/sign.js";
import { botKey, type BotHost, Bots, decide, type Market, move, PERSONAS, pickStake } from "./bots.js";
import { botsFromEnv } from "./run.js";
import { ApiError } from "./service.js";

const NOW = 1_800_000_000_000;
const TUSD = 1_000_000n;
const SOL = 1_000_000_000n;

/** A market whose price was `from` until a minute before `now` and is `to` at it. */
function market(feed: string, from: number, to: number, book: [bigint, bigint] = [0n, 0n], now = NOW): Market {
  const points: Market["points"] = [];
  for (let s = 300; s >= 0; s -= 5) points.push([now - s * 1000, s > 60 ? from : from + ((to - from) * (60 - s)) / 60]);
  return { feed, points, higher: book[0], lower: book[1] };
}

const seeded = (values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length]!;
};

describe("what a bot sees", () => {
  it("measures a move over the seconds asked for", () => {
    expect(move(market("BTC/USD", 100, 101), 60, NOW)).toBeCloseTo(0.01, 6);
    expect(move(market("BTC/USD", 100, 100), 60, NOW)).toBe(0);
    expect(move({ feed: "X", points: [], higher: 0n, lower: 0n }, 60, NOW)).toBe(0);
  });
});

describe("the styles", () => {
  const up = market("BTC/USD", 100, 100.5);
  const down = market("SOL/USD", 1, 0.99);
  const flat = market("ETH/USD", 50, 50);

  it("momentum follows the market that moved most, reversal fades it", () => {
    expect(decide("momentum", [up, down, flat], NOW, Math.random)).toEqual({ feed: "SOL/USD", side: "lower" });
    expect(decide("reversal", [up, down, flat], NOW, Math.random)).toEqual({ feed: "SOL/USD", side: "higher" });
    expect(decide("momentum", [up, flat], NOW, Math.random)).toEqual({ feed: "BTC/USD", side: "higher" });
  });

  it("trend and fader do the same over five minutes", () => {
    expect(decide("trend", [up, flat], NOW, Math.random)).toEqual({ feed: "BTC/USD", side: "higher" });
    expect(decide("fader", [up, flat], NOW, Math.random)).toEqual({ feed: "BTC/USD", side: "lower" });
  });

  it("the majors bot keeps to SOL, BTC and ETH, whatever the long tail does", () => {
    const wild = market("BONK/USD", 1, 0.9);
    expect(decide("majors", [up, wild], NOW, Math.random)).toEqual({ feed: "BTC/USD", side: "higher" });
    expect(decide("majors", [up, down, wild], NOW, Math.random)).toEqual({ feed: "SOL/USD", side: "lower" });
  });

  it("see nothing to do while nothing moves", () => {
    for (const style of ["momentum", "reversal", "trend", "fader", "majors", "breakout", "hedger"] as const) {
      expect(decide(style, [flat], NOW, Math.random)).toBeNull();
    }
    expect(decide("coin", [], NOW, Math.random)).toBeNull();
  });

  it("the coin flips", () => {
    expect(decide("coin", [up, down], NOW, seeded([0.7, 0.2]))).toEqual({ feed: "SOL/USD", side: "higher" });
    expect(decide("coin", [up, down], NOW, seeded([0.1, 0.9]))).toEqual({ feed: "BTC/USD", side: "lower" });
  });

  it("breakout wants a move that stands out against the minutes before", () => {
    // Quiet for four minutes, then a jump: a breakout.
    const jump = market("SOL/USD", 100, 101);
    jump.points = jump.points.map(([t, price]) => [t, price + (Math.floor((NOW - t) / 60_000) % 2) * 0.02]);
    expect(decide("breakout", [jump], NOW, Math.random)).toEqual({ feed: "SOL/USD", side: "higher" });
    // The same jump after minutes that moved as much: nothing special.
    const noisy = market("SOL/USD", 100, 101);
    noisy.points = noisy.points.map(([t, price]) => [t, price + (Math.floor((NOW - t) / 60_000) % 2) * 1]);
    expect(decide("breakout", [noisy], NOW, Math.random)).toBeNull();
  });

  it("the hedger takes the lighter side of the most lopsided market", () => {
    const heavy = market("BTC/USD", 100, 100, [300n * TUSD, 20n * TUSD]);
    const light = market("ETH/USD", 100, 100, [10n * TUSD, 30n * TUSD]);
    expect(decide("hedger", [light, heavy], NOW, Math.random)).toEqual({ feed: "BTC/USD", side: "lower" });
    expect(decide("hedger", [light], NOW, Math.random)).toEqual({ feed: "ETH/USD", side: "higher" });
  });
});

describe("stakes and keys", () => {
  it("stakes whole dollars inside the persona's range", () => {
    for (let i = 0; i <= 20; i++) {
      const stake = pickStake([3, 25], () => i / 20);
      expect(stake % TUSD).toBe(0n);
      expect(stake).toBeGreaterThanOrEqual(3n * TUSD);
      expect(stake).toBeLessThanOrEqual(25n * TUSD);
    }
    expect(pickStake([3, 25], () => 0)).toBe(3n * TUSD);
    expect(pickStake([3, 25], () => 0.999999)).toBe(25n * TUSD);
  });

  it("gives each bot its own key, the same after a restart", () => {
    const seed = "11".repeat(32);
    expect(botKey(seed, "trader/0/wallet")).toEqual(botKey(seed, "trader/0/wallet"));
    const keys = ["trader/0/wallet", "trader/0/trading", "trader/1/wallet"].map((label) => botKey(seed, label).publicKey);
    expect(new Set(keys).size).toBe(3);
    expect(botKey("22".repeat(32), "trader/0/wallet").publicKey).not.toBe(keys[0]);
  });

  it("pairs each style with its opposite", () => {
    expect(PERSONAS.map((p) => p.style).slice(0, 2)).toEqual(["momentum", "reversal"]);
    expect(PERSONAS.map((p) => p.style).slice(4, 6)).toEqual(["trend", "fader"]);
    expect(new Set(PERSONAS.map((p) => p.name)).size).toBe(PERSONAS.length);
  });
});

describe("the environment", () => {
  it("runs no bots unless asked", () => {
    expect(botsFromEnv({})).toBeUndefined();
    expect(botsFromEnv({ BOTS: "0", BOTS_VAULT_TARGET: "" })).toBeUndefined();
  });

  it("reads how many, how often, the vault's target and the operator's floor", () => {
    expect(botsFromEnv({ BOTS: "3" })).toEqual({
      count: 3,
      everyMs: 180_000,
      vaultTarget: 0n,
      minOperatorLamports: SOL / 5n,
    });
    expect(
      botsFromEnv({ BOTS: "99", BOTS_EVERY_SECONDS: "60", BOTS_VAULT_TARGET: "500000", BOTS_MIN_OPERATOR_SOL: "1.5" }),
    ).toEqual({ count: 8, everyMs: 60_000, vaultTarget: 500_000n * TUSD, minOperatorLamports: (3n * SOL) / 2n });
    expect(botsFromEnv({ BOTS_VAULT_TARGET: "1000" })?.count).toBe(0);
    expect(() => botsFromEnv({ BOTS: "many" })).toThrow(/BOTS/);
  });
});

/** A service in a few lines: balances, a vault, and the calls a bot makes. */
function fakeHost(options: { paused?: boolean; operator?: bigint; nav?: bigint; } = {}) {
  type Purse = { tusd: bigint; account: bigint; session: { key: string; expiry: number } | null };
  const purses = new Map<string, Purse>();
  const owners = new Map<string, string>();
  const drafts = new Map<string, { owner: string; action: string; params: Record<string, unknown>; message: string }>();
  const open: { owner: string; feed: string; side: string; stake: bigint }[] = [];
  const state = {
    paused: options.paused ?? false,
    operator: options.operator ?? 5n * SOL,
    nav: options.nav ?? 100_000n * TUSD,
    reserved: 0n,
    grants: [] as { address: string; tusd: bigint }[],
    deposits: [] as bigint[],
    signers: [] as string[],
    counter: 0,
    /** The fake's clock: prices are always the last five minutes before it. */
    now: NOW,
  };
  const purse = (owner: string): Purse => {
    let found = purses.get(owner);
    if (found === undefined) purses.set(owner, (found = { tusd: 0n, account: 0n, session: null }));
    return found;
  };
  /** A draft's message, as the service hands it out: base64. */
  const messageOf = (counter: number) => Buffer.from(`message ${counter}`).toString("base64");
  const checked = (message: string, s: { vkey: string; signature: string }): string => {
    if (!verifyMessage(s.vkey, Buffer.from(message, "base64"), s.signature)) throw new Error("bad signature");
    return s.vkey;
  };
  const host = {
    config: () => ({
      settings: { paused: state.paused },
      params: { autoPayMaxBps: 100 },
      feeds: [
        { id: "BTC/USD", payoutBps: 8400 },
        { id: "SOL/USD", payoutBps: 8000 },
      ],
      durations: [
        { seconds: 180, cutoff: 90 },
        { seconds: 300, cutoff: 90 },
      ],
    }),
    // SOL falls 2% in every last minute, BTC rises 1%.
    prices: (feed: string) => ({
      feed,
      points: market(feed, 100, feed === "BTC/USD" ? 101 : 98, [0n, 0n], state.now).points,
    }),
    balance: async (owner: string, address: string) => {
      owners.set(address, owner);
      const p = purse(owner);
      return {
        wallet: { tusd: p.tusd.toString(), lamports: "0" },
        account: { tusd: p.account.toString(), session: p.session },
        shares: "0",
      };
    },
    vault: async () => ({ nav: state.nav.toString(), reserved: state.reserved.toString() }),
    listPositions: (owner: string) => ({ open: open.filter((p) => p.owner === owner), closed: [] }),
    book: () => ({}),
    grant: async (address: string, tusd: bigint) => {
      state.grants.push({ address, tusd });
      const p = purse(owners.get(address)!);
      p.tusd += tusd;
      return { txHash: "1".repeat(64) };
    },
    operatorLamports: async () => state.operator,
    buildWalletTx: async (body: { action: string; params: Record<string, unknown>; wallet: { address: string } }) => {
      const id = `draft-${++state.counter}`;
      const message = messageOf(state.counter);
      drafts.set(id, { owner: owners.get(body.wallet.address)!, action: body.action, params: body.params, message });
      return { id, txHash: `tx${state.counter}`, message };
    },
    submitWalletTx: async (body: { id: string; signatures: { vkey: string; signature: string }[] }) => {
      const draft = drafts.get(body.id)!;
      if (checked(draft.message, body.signatures[0]!) !== draft.owner) throw new Error("not the wallet's key");
      const p = purse(draft.owner);
      const amount = BigInt(String(draft.params.amount));
      if (amount > p.tusd) throw new ApiError(409, "NO_FUNDS", "not enough");
      p.tusd -= amount;
      if (draft.action === "account.fund") {
        p.account += amount;
        p.session = draft.params.session as Purse["session"];
      } else {
        state.nav += amount;
        state.deposits.push(amount);
      }
      return { txHash: body.id };
    },
    tradeOneTap: async (body: { owner: string; feed: string; side: string; stake: string }) => {
      const id = `tap-${++state.counter}`;
      const message = messageOf(state.counter);
      drafts.set(id, { owner: body.owner, action: "onetap", params: body, message });
      return { id, txHash: `tx${state.counter}`, message };
    },
    signOneTap: async (body: { id: string; vkey: string; signature: string }) => {
      const draft = drafts.get(body.id)!;
      const signer = checked(draft.message, body);
      const p = purse(draft.owner);
      if (p.session?.key !== signer) throw new Error("not the trading key");
      const stake = BigInt(String(draft.params.stake));
      if (stake > p.account) throw new ApiError(409, "NO_FUNDS", "not enough");
      p.account -= stake;
      state.reserved += (stake * 8n) / 10n;
      state.signers.push(signer);
      open.push({ owner: draft.owner, feed: String(draft.params.feed), side: String(draft.params.side), stake });
      return { position: {} };
    },
  };
  return { host: host as unknown as BotHost, state, open, purse, settle: () => ((state.reserved = 0n), open.splice(0)) };
}

function bots(fake: ReturnType<typeof fakeHost>, extra: Partial<ConstructorParameters<typeof Bots>[0]> = {}) {
  const clock = { now: NOW };
  const made = new Bots({
    host: fake.host,
    seed: "ab".repeat(32),
    count: 2,
    everyMs: 60_000,
    vaultTarget: 0n,
    minOperatorLamports: SOL,
    waitMs: 1_000,
    now: () => clock.now,
    random: seeded([0.42, 0.13, 0.77, 0.58]),
    ...extra,
  });
  /** Run `count` rounds, `ms` apart. */
  const run = async (count: number, ms = 1_000) => {
    for (let i = 0; i < count; i++) {
      fake.state.now = clock.now;
      await made.step();
      clock.now += ms;
    }
  };
  return { bots: made, run, clock };
}

describe("the bots", () => {
  it("are named, with a wallet each", () => {
    const { bots: made } = bots(fakeHost(), { count: 3, vaultTarget: 1n });
    const profiles = made.profiles();
    expect(profiles.map((p) => p.name)).toEqual(["Charles Hodlskinson", "Bill Bytes", "Elon Tusk", "Jerome Printer"]);
    expect(new Set(profiles.map((p) => p.owner)).size).toBe(4);
  });

  it("ask for funds, fund a trading account under their own trading key, and trade", async () => {
    const fake = fakeHost();
    const { bots: made, run } = bots(fake);
    await run(40);
    // One grant each, all of it in the trading account, less what is staked.
    expect(fake.state.grants.map((g) => g.tusd)).toEqual([1_000n * TUSD, 1_000n * TUSD]);
    const [first, second] = made.profiles();
    for (const profile of [first!, second!]) {
      const purse = fake.purse(profile.owner);
      expect(purse.tusd).toBe(0n);
      expect(purse.session!.expiry).toBeGreaterThan(NOW + 29 * 86_400_000);
      expect(purse.session!.key).not.toBe(profile.owner);
    }
    expect(made.trades).toBeGreaterThanOrEqual(1);
    expect(fake.open).toHaveLength(made.trades);
    // Momentum follows SOL's fall (the larger move), reversal fades it.
    for (const position of fake.open) {
      expect(position.feed).toBe("SOL/USD");
      expect(position.side).toBe(position.owner === first!.owner ? "lower" : "higher");
      expect(position.stake).toBeGreaterThanOrEqual(3n * TUSD);
      expect(position.stake).toBeLessThanOrEqual(25n * TUSD);
    }
  });

  it("trade about as often as asked, and hold at most two trades each", async () => {
    const fake = fakeHost();
    const { bots: made, run } = bots(fake);
    await run(600); // ten minutes at one trade a minute
    expect(made.trades).toBe(4);
    fake.settle();
    await run(1_200);
    expect(made.trades).toBeGreaterThan(4);
    expect(fake.open.length).toBeLessThanOrEqual(4);
  });

  it("take turns, so every one of them shows up", async () => {
    const fake = fakeHost();
    const { bots: made, run } = bots(fake, { count: 8, everyMs: 20_000 });
    const owners = made.profiles().map((p) => p.owner);
    // Rounds end as fast as they are joined, so nobody is held back by open trades.
    const traded: string[] = [];
    for (let i = 0; i < 900 && traded.length < 14; i++) {
      await run(1);
      for (const position of fake.settle()) traded.push(position.owner);
    }
    expect(traded.length).toBeGreaterThanOrEqual(14);
    // The hedger sees an empty book and the breakout bot no breakout here:
    // they pass, and hold nobody up. The other six trade in turn.
    const active = new Set(traded);
    expect(active.size).toBe(6);
    expect(owners.filter((owner) => !active.has(owner))).toEqual([owners[3], owners[6]]);
    expect(new Set(traded.slice(0, 6)).size).toBe(6);
    expect(new Set(traded.slice(6, 12)).size).toBe(6);
    // The same order the second time round: whoever traded longest ago goes first.
    expect(traded.slice(6, 12)).toEqual(traded.slice(0, 6));
  });

  it("space their trades between half the pace and half as much again", async () => {
    const fake = fakeHost();
    const { bots: made, run, clock } = bots(fake, { count: 8, everyMs: 60_000, random: Math.random });
    const at: number[] = [];
    let seen = 0;
    for (let i = 0; i < 3_600; i++) {
      await run(1);
      if (made.trades > seen) {
        seen = made.trades;
        at.push(clock.now);
      }
      fake.settle();
    }
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(gaps.length).toBeGreaterThan(30);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(30_000);
    // A second is the loop's step here.
    expect(Math.max(...gaps)).toBeLessThanOrEqual(91_000);
  });

  it("stand still while trading is paused", async () => {
    const fake = fakeHost({ paused: true });
    const { bots: made, run } = bots(fake);
    await run(120);
    expect(made.trades).toBe(0);
  });

  it("stand still while the operator is low on SOL", async () => {
    const fake = fakeHost({ operator: SOL - 1n });
    const { bots: made, run } = bots(fake);
    await run(120);
    expect(made.trades).toBe(0);
    fake.state.operator = SOL;
    await run(60);
    expect(made.trades).toBeGreaterThan(0);
  });

  it("leave room for withdrawals: half of what the vault may have at stake and still pay by itself", async () => {
    // 0.5% of 2,000 is 10: a stake of 3 to 25 fits only while little is open.
    const fake = fakeHost({ nav: 2_000n * TUSD });
    const { bots: made, run } = bots(fake);
    await run(300);
    expect(fake.state.reserved * 10_000n).toBeLessThanOrEqual(50n * fake.state.nav);
    const before = made.trades;
    fake.state.reserved = 10n * TUSD;
    await run(300);
    expect(made.trades).toBe(before);
  });

  it("the liquidity bot fills the vault to its target, a faucet's worth at a time, and stops", async () => {
    const fake = fakeHost({ nav: 50_000n * TUSD });
    const { run } = bots(fake, { count: 0, vaultTarget: 75_000n * TUSD });
    await run(200);
    expect(fake.state.nav).toBe(75_000n * TUSD);
    expect(fake.state.deposits).toEqual([10_000n * TUSD, 10_000n * TUSD, 5_000n * TUSD]);
    await run(200);
    expect(fake.state.deposits).toHaveLength(3);
  });

  it("a failing service costs a bot a pause, not the loop", async () => {
    const fake = fakeHost();
    const broken = { ...fake.host, balance: async () => Promise.reject(new Error("provider down")) } as BotHost;
    const lines: string[] = [];
    const { bots: made, run } = bots(fake, { host: broken, log: (line) => lines.push(line) });
    await run(20);
    expect(made.trades).toBe(0);
    expect(lines.some((line) => line.includes("provider down"))).toBe(true);
  });
});
