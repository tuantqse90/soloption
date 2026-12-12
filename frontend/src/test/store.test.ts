import { describe, expect, it } from "vitest";

import { SimService } from "../api/sim";
import { ApiError, type ApiClient } from "../api/types";
import { isAddress, isTxId, newKey, publicKey, signMessage } from "../lib/keys";
import { memoryStore } from "../lib/storage";
import { tusd } from "../lib/money";
import { MAX_REBUILDS, Store, depositSources, describeError, priceSourceText } from "../store/store";
import type { WalletConnection } from "../wallet/types";

// The store on the simulation, with a clock the test moves and no timers:
// what a trader's screen holds at each step of a trade.

const T = 1_765_540_800_000;

async function app(options: { failRate?: number } = {}) {
  let now = T;
  const sim = new SimService({ now: () => now, seed: 11, blockTimeMs: 4000, failRate: options.failRate ?? 0 });
  const storage = memoryStore();
  const store = new Store({ api: sim, storage, now: () => now, timers: false });
  const advance = (ms: number) => {
    now += ms;
    sim.step();
  };
  /** Let the promises of a tap (two requests) run to their end. */
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };
  await store.init();
  await store.connectBrowser();
  return { sim, store, storage, advance, settle, now: () => now };
}

/** Connected, funded from the faucet, one tap on with $100 in the trading account. */
async function ready(options: { failRate?: number } = {}) {
  const a = await app(options);
  await a.store.faucet();
  a.advance(4000);
  await a.store.refresh();
  await a.store.fundAccount(tusd(100), 86_400);
  a.advance(4000);
  await a.store.refresh();
  return a;
}

describe("store: starting up", () => {
  it("loads the configuration, prices and the vault", async () => {
    const { store } = await app();
    const state = store.getState();
    expect(state.phase).toBe("ready");
    expect(state.sim).toBe(true);
    expect(state.config?.feeds.map((f) => f.id)).toEqual([
      "SOL/USD",
      "BTC/USD",
      "ETH/USD",
      "BONK/USD",
      "WIF/USD",
      "JUP/USD",
      "TSLAx/USD",
      "NVDAx/USD",
    ]);
    expect(new Set(state.config?.feeds.map((f) => f.group))).toEqual(new Set(["Majors", "Solana long tail", "Tokenized stocks"]));
    expect(state.feed).toBe(state.config?.feeds[0]?.id);
    expect(store.live.history.get(state.feed)!.length).toBeGreaterThan(1000);
    expect(state.vault?.nav).toBe(tusd(250_000).toString());
  });

  it("fetches the long price history of the market in view, in front of what it has", async () => {
    const { store, settle } = await app();
    await settle();
    const feed = store.getState().feed;
    const points = store.live.history.get(feed)!;
    // Six hours, one price a second, oldest first and without a seam.
    expect(points.length).toBeGreaterThan(21_000);
    expect(points.every((p, i) => i === 0 || p[0] > points[i - 1]![0])).toBe(true);
    // The small charts and the "last 30 min" figures still read half an hour.
    const recent = store.recent(feed);
    expect(recent.length).toBeGreaterThan(1_700);
    expect(recent.length).toBeLessThanOrEqual(1_801);
    expect(recent.at(-1)).toEqual(points.at(-1));
    // Another market gets its own when it is chosen.
    const other = store.getState().config!.feeds[1]!.id;
    expect(store.live.history.get(other)!.length).toBeLessThan(2_000);
    store.setFeed(other);
    await settle();
    expect(store.live.history.get(other)!.length).toBeGreaterThan(21_000);
  });

  it("keeps the chart's settings and drawings across a reload", async () => {
    const a = await app();
    const feed = a.store.getState().feed;
    a.store.setChartMode("line");
    a.store.setChartInterval(60);
    a.store.setIndicator("rsi", { on: true, period: 7 });
    a.store.setIndicator("sma", { period: 5000 });
    a.store.setTool("trend");
    expect(a.store.addDrawing({ kind: "level", price: 1.5 })).toBe(0);
    expect(a.store.addDrawing({ kind: "trend", t1: 1, p1: 2, t2: 3, p2: 4 })).toBe(1);
    a.store.moveDrawing(0, { kind: "level", price: 2.5 });
    a.store.removeDrawing(1);

    const again = new Store({ api: a.sim, storage: a.storage, now: a.now, timers: false });
    await again.init();
    const state = again.getState();
    expect(state.chart.mode).toBe("line");
    expect(state.chart.interval).toBe(60);
    expect(state.chart.indicators.rsi).toEqual({ on: true, period: 7 });
    // A number out of range is kept within the indicator's limits.
    expect(state.chart.indicators.sma).toEqual({ on: true, period: 200 });
    expect(state.drawings).toEqual({ [feed]: [{ kind: "level", price: 2.5 }] });
    // The tool in hand is not something to come back to.
    expect(state.tool).toBeNull();

    again.clearDrawings();
    expect(again.getState().drawings).toEqual({});
    expect(a.storage.get("solo.drawings.v1")).toBe("{}");
  });

  it("puts the drawing tool down when another market is chosen", async () => {
    const { store } = await app();
    store.setTool("level");
    store.setFeed(store.getState().config!.feeds[1]!.id);
    expect(store.getState().tool).toBeNull();
  });

  it("connects the wallet in this browser and comes back as it after a reload", async () => {
    const a = await app();
    const wallet = a.store.getState().wallet!;
    expect(wallet.kind).toBe("browser");
    expect(isAddress(wallet.address)).toBe(true);
    expect(wallet.owner).toBe(wallet.address);
    expect(a.store.getState().balance?.wallet?.tusd).toBe("0");

    const again = new Store({ api: a.sim, storage: a.storage, now: a.now, timers: false });
    await again.init();
    expect(again.getState().wallet?.address).toBe(wallet.address);
    expect(again.getState().entered).toBe(true);
  });

  it("has one tap off until the account names this browser's trading key", async () => {
    const a = await app();
    expect(a.store.oneTapActive()).toBe(false);
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.fundAccount(tusd(100), 86_400);
    // Signed and sent, not in a block yet.
    expect(a.store.oneTapActive()).toBe(false);
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.oneTapActive()).toBe(true);
    expect(a.store.spendable()).toBe(tusd(100));
    expect(a.store.getState().activity[0]).toMatchObject({ label: "One tap on", amount: "$100.00" });
  });

  it("opens the confirm sheet for a tap while one tap is off", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    a.store.tap("higher");
    expect(a.store.getState().sheet).toEqual({ kind: "confirm", side: "higher" });
    expect(a.store.getState().positions).toHaveLength(0);
  });
});

describe("store: optimistic trade states", () => {
  it("shows a tap as sending at once, then open, then its result", async () => {
    const a = await ready();
    const { store } = a;

    store.tap("higher");
    expect(store.getState().inFlight).toBe(1);
    await a.settle();

    // Sending: on screen before any block, at the price locked at the tap.
    let state = store.getState();
    expect(state.inFlight).toBe(0);
    expect(state.sheet).toBeNull();
    expect(state.positions).toHaveLength(1);
    const sent = state.positions[0]!;
    expect(sent.state).toBe("sending");
    expect(sent.openedAt).toBe(a.now());
    expect(sent.strike).toBe(store.live.prices.get(sent.feed)?.price ?? sent.strike);
    expect(state.balance?.account.tusd).toBe(tusd(75).toString());

    // A block later: open, same entry price, marked as just landed.
    a.advance(6000);
    state = store.getState();
    expect(state.positions[0]).toMatchObject({ id: sent.id, state: "open", strike: sent.strike, openedAt: sent.openedAt });
    expect(store.landedAt.get(sent.id)).toBe(a.now());

    // At expiry: settling, still listed.
    a.advance(sent.expiry - a.now());
    expect(store.getState().positions[0]?.state).toBe("settling");

    // Settled: off the open list, in the history, announced once.
    a.advance(4000);
    state = store.getState();
    expect(state.positions).toHaveLength(0);
    expect(state.closed).toHaveLength(1);
    const final = state.closed[0]!;
    expect(final.id).toBe(sent.id);
    expect(["won", "lost", "tie"]).toContain(final.state);
    expect(store.closedAt.get(sent.id)).toBe(a.now());
    expect(state.notices).toHaveLength(1);
    const notice = state.notices[0]!;
    if (final.state === "won") {
      // 90% on a quiet market: $22.50 on a stake of $25.
      expect(notice).toMatchObject({ tone: "win", title: "+$22.50" });
      expect(state.balance?.account.tusd).toBe((tusd(122) + 500_000n).toString());
    } else if (final.state === "lost") {
      expect(notice).toMatchObject({ tone: "loss", title: "-$25.00" });
      expect(state.balance?.account.tusd).toBe(tusd(75).toString());
    }

    // Reading the lists again changes nothing and announces nothing twice.
    await store.refresh();
    expect(store.getState().closed).toHaveLength(1);
    expect(store.getState().notices).toHaveLength(1);
  });

  it("keeps a trade's result when lists read before it arrive after it", async () => {
    // Seen in the hosted app: the result showed, the trade came back as
    // settling a moment later, and the result was announced a second time.
    // A read of balance, positions and vault is applied when the slowest of
    // the three has answered, and the positions in it can be older than the
    // event that ended the trade meanwhile.
    const a = await ready();
    const { store, sim } = a;
    store.tap("higher");
    await a.settle();
    const sent = store.getState().positions[0]!;
    a.advance(6000);
    a.advance(sent.expiry - a.now());
    expect(store.getState().positions[0]?.state).toBe("settling");

    // The read starts while the trade is settling; its vault part is slow.
    const vault = sim.vault.bind(sim);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    sim.vault = async (address?: string) => {
      const answer = await vault(address);
      await held;
      return answer;
    };
    const reading = store.refresh();
    await a.settle();

    // The settlement lands: the event ends the trade and says so, once.
    a.advance(4000);
    expect(store.getState().positions).toHaveLength(0);
    expect(store.getState().closed.map((p) => p.id)).toEqual([sent.id]);
    expect(store.getState().notices).toHaveLength(1);

    // The older lists arrive. The trade stays ended.
    release();
    await reading;
    expect(store.getState().positions).toHaveLength(0);
    expect(store.getState().closed.map((p) => p.id)).toEqual([sent.id]);

    // And the next read has nothing to announce again.
    sim.vault = vault;
    await store.refresh();
    expect(store.getState().positions).toHaveLength(0);
    expect(store.getState().closed).toHaveLength(1);
    expect(store.getState().notices).toHaveLength(1);
  });

  it("follows a trade to a win", async () => {
    // Opposite sides of one price: unless it closes exactly there, one of them wins.
    const a = await ready();
    a.store.tap("higher");
    a.store.tap("lower");
    await a.settle();
    const [first] = a.store.getState().positions;
    a.advance(6000);
    a.advance(first!.expiry - a.now() + 4000);
    const closed = a.store.getState().closed;
    expect(closed).toHaveLength(2);
    const states = closed.map((p) => p.state).sort();
    if (!states.includes("tie")) {
      expect(states).toEqual(["lost", "won"]);
      const tones = a.store.getState().notices.map((n) => n.tone).sort();
      expect(tones).toEqual(["loss", "win"]);
      // $100 - $50 staked + $47.50 paid to the winner (a quiet market: 90%).
      expect(a.store.getState().balance?.account.tusd).toBe("97500000");
    }
  });

  it("removes a trade that does not land and says the stake was not used", async () => {
    const a = await ready({ failRate: 1 });
    a.store.tap("lower");
    await a.settle();
    expect(a.store.getState().positions.map((p) => p.state)).toEqual(["sending"]);
    expect(a.store.getState().balance?.account.tusd).toBe(tusd(75).toString());

    a.advance(7000);
    const state = a.store.getState();
    expect(state.positions).toHaveLength(0);
    expect(state.closed).toHaveLength(0);
    expect(state.notices).toEqual([expect.objectContaining({ tone: "error", title: "Not placed", text: "The network did not confirm it before the round closed. Your stake was not used." })]);
    expect(state.balance?.account.tusd).toBe(tusd(100).toString());

    // Nothing brings it back.
    await a.store.refresh();
    expect(a.store.getState().positions).toHaveLength(0);
    expect(a.store.getState().notices).toHaveLength(1);
  });

  it("takes several taps without waiting for the first", async () => {
    const a = await ready();
    a.store.tap("higher");
    a.store.tap("higher");
    a.store.tap("lower");
    expect(a.store.getState().inFlight).toBe(3);
    await a.settle();
    const state = a.store.getState();
    expect(state.inFlight).toBe(0);
    expect(state.positions.map((p) => p.state)).toEqual(["sending", "sending", "sending"]);
    expect(new Set(state.positions.map((p) => p.id)).size).toBe(3);
    expect(state.balance?.account.tusd).toBe(tusd(25).toString());
    a.advance(6000);
    expect(a.store.getState().positions.map((p) => p.state)).toEqual(["open", "open", "open"]);
  });

  it("refuses a tap the account cannot cover, without sending anything", async () => {
    const a = await ready();
    a.store.setStake(tusd(250));
    a.store.tap("higher");
    await a.settle();
    const state = a.store.getState();
    expect(state.positions).toHaveLength(0);
    expect(state.inFlight).toBe(0);
    expect(state.notices[0]).toMatchObject({ tone: "error", title: "Can't place this trade" });
  });

  it("keeps the stake within the protocol's limits", async () => {
    const { store } = await app();
    store.setStake(1n);
    expect(store.getState().stake).toBe(tusd(1));
    store.setStake(tusd(9000));
    expect(store.getState().stake).toBe(tusd(5000));
  });

  it("signs a one-tap trade again when the vault moved, without a word", async () => {
    const a = await ready();
    a.sim.rebuildNext(2);
    a.store.tap("higher");
    await a.settle();
    await a.settle();
    let state = a.store.getState();
    expect(state.positions).toHaveLength(1);
    expect(state.notices).toHaveLength(0);
    const sent = state.positions[0]!;
    a.advance(6000);
    state = a.store.getState();
    // One position, the id it had at the tap, the price it had at the tap.
    expect(state.positions).toHaveLength(1);
    expect(state.positions[0]).toMatchObject({ id: sent.id, state: "open", strike: sent.strike });
    expect(state.balance?.account.tusd).toBe(tusd(75).toString());
  });

  it("gives up after five rebuilds in a row and says the trade was not placed", async () => {
    const a = await ready();
    a.sim.rebuildNext(MAX_REBUILDS + 1);
    a.store.tap("higher");
    for (let i = 0; i < 4; i++) await a.settle();
    const state = a.store.getState();
    expect(state.positions).toHaveLength(0);
    expect(state.notices).toEqual([expect.objectContaining({ title: "Not placed", text: "Your stake was not used." })]);
    // The service gives the stake back once it stops waiting for the signature.
    a.advance(31_000);
    await a.store.refresh();
    expect(a.store.getState().balance?.account.tusd).toBe(tusd(100).toString());
    expect(a.store.getState().positions).toHaveLength(0);
  });

  it("asks for a wallet before anything else", async () => {
    const { store } = await app();
    store.disconnect();
    store.tap("higher");
    expect(store.getState().sheet).toEqual({ kind: "connect" });
  });
});

describe("store: wallet-signed transactions", () => {
  it("signs again by itself when the vault moved, with the wallet in this browser", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    a.sim.rebuildNext(3);
    const result = await a.store.vaultDeposit(tusd(200));
    expect(isTxId(result.txHash)).toBe(true);
    expect(a.store.getState().notices).toHaveLength(0);
    expect(a.store.getState().activity[0]).toMatchObject({ label: "Vault deposit", amount: "$200.00", txHash: result.txHash });
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.getState().balance?.wallet?.tusd).toBe(tusd(800).toString());
    expect(BigInt(a.store.getState().vault!.yourShares)).toBeGreaterThan(0n);
  });

  it("asks to withdraw from the vault, waits, and says when it was paid", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.vaultDeposit(tusd(200));
    a.advance(4000);
    await a.store.refresh();
    const mine = a.store.getState().vault!;
    expect(mine.yourValue).toBe(tusd(200).toString());

    const asked = await a.store.vaultWithdraw(BigInt(mine.yourShares), BigInt(mine.yourValue));
    expect(a.store.getState().activity[0]).toMatchObject({
      label: "Withdrawal requested",
      amount: "$200.00",
      txHash: asked.txHash,
    });
    a.advance(4000);
    await a.store.refresh();
    // Nothing is paid yet: the shares wait, and the screen says until when.
    const waiting = a.store.getState();
    expect(waiting.balance?.wallet?.tusd).toBe(tusd(800).toString());
    expect(waiting.vault?.yourShares).toBe("0");
    expect(waiting.vault?.requests).toMatchObject([{ shares: mine.yourShares, value: tusd(200).toString(), state: "waiting" }]);
    expect(waiting.vault!.requests[0]!.claimableAt).toBe(T + 8000 + waiting.config!.params.withdrawDelayMs);

    // The notice passes: the keeper pays, and the app says so without being asked.
    a.advance(waiting.config!.params.withdrawDelayMs);
    await a.settle();
    expect(a.store.getState().notices.map((n) => [n.title, n.text])).toEqual([
      ["$200.00 in your wallet", "Your vault withdrawal was paid"],
    ]);
    expect(a.store.getState().activity[0]).toMatchObject({ label: "Vault withdrawal paid", amount: "$200.00" });
    await a.store.refresh();
    expect(a.store.getState().balance?.wallet?.tusd).toBe(tusd(1000).toString());
    expect(a.store.getState().vault?.requests).toEqual([]);
  });

  it("cancels a withdrawal and has the shares back", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.vaultDeposit(tusd(200));
    a.advance(4000);
    await a.store.refresh();
    const mine = a.store.getState().vault!;
    await a.store.vaultWithdraw(BigInt(mine.yourShares) / 2n, tusd(100));
    a.advance(4000);
    await a.store.refresh();
    const request = a.store.getState().vault!.requests[0]!;
    expect(a.store.getState().vault!.yourValue).toBe(tusd(100).toString());
    // Too early to take it, and the service's reason is shown as it is.
    const early = await a.store.vaultClaim(request.id, BigInt(request.value)).catch((e: unknown) => e);
    expect(describeError(early)).toBe("This withdrawal is not due yet.");

    await a.store.vaultCancel(request.id, BigInt(request.value));
    expect(a.store.getState().activity[0]).toMatchObject({ label: "Withdrawal cancelled", amount: "$100.00" });
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.getState().vault).toMatchObject({ yourShares: mine.yourShares, requests: [] });
    a.advance(600_000);
    await a.store.refresh();
    expect(a.store.getState().balance?.wallet?.tusd).toBe(tusd(800).toString());
    expect(a.store.getState().notices).toHaveLength(0);
  });

  it("keeps the wallet's share when the vault is reported to everyone", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.vaultDeposit(tusd(200));
    a.advance(4000);
    await a.store.refresh();
    const mine = a.store.getState().vault!;
    // The vault as a listener without an address gets it: nobody's share, and
    // a tenth of the free funds gone into open trades.
    const liquid = (BigInt(mine.liquid) * 9n) / 10n;
    const everyone = {
      ...mine,
      address: null,
      liquid: liquid.toString(),
      reserved: (BigInt(mine.liquid) - liquid).toString(),
      yourShares: "0",
      yourValue: "0",
      requests: [],
    };
    (a.store as unknown as { onVault: (vault: typeof everyone) => void }).onVault(everyone);
    const kept = a.store.getState().vault!;
    expect(kept.address).toBe(mine.address);
    expect(kept.yourShares).toBe(mine.yourShares);
    expect(kept.liquid).toBe(liquid.toString());
    // Valued at the new exit price: a tenth less.
    expect(kept.yourValue).toBe(((BigInt(mine.yourShares) * liquid) / BigInt(mine.shares)).toString());
  });

  it("deposits into the vault from the trading account when the wallet is empty", async () => {
    // Everything from the faucet is in the trading account, as after "All".
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.fundAccount(tusd(1000), 86_400);
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.getState().balance).toMatchObject({ wallet: { tusd: "0" }, account: { tusd: tusd(1000).toString() } });

    const result = await a.store.vaultDeposit(tusd(300));
    expect(a.store.getState().activity[0]).toMatchObject({
      label: "Vault deposit",
      detail: "Trading account to vault",
      amount: "$300.00",
      txHash: result.txHash,
    });
    a.advance(4000);
    await a.store.refresh();
    const state = a.store.getState();
    expect(state.balance?.account.tusd).toBe(tusd(700).toString());
    expect(state.balance?.wallet?.tusd).toBe("0");
    expect(BigInt(state.vault!.yourValue)).toBeGreaterThan(tusd(299));
    // One tap still has its key and the rest of the money.
    expect(a.store.tradingKey()).not.toBeNull();
  });

  it("takes the wallet's part first and the rest from the trading account", async () => {
    const a = await ready();
    // $900 in the wallet, $100 in the trading account.
    expect(depositSources(tusd(950), a.store.getState().balance)).toEqual({
      fromWallet: tusd(900),
      fromAccount: tusd(50),
      available: tusd(1000),
    });
    expect(depositSources(tusd(200), a.store.getState().balance).fromAccount).toBe(0n);
    await a.store.vaultDeposit(tusd(950));
    expect(a.store.getState().activity[0]).toMatchObject({ detail: "Wallet and trading account to vault" });
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.getState().balance).toMatchObject({ wallet: { tusd: "0" }, account: { tusd: tusd(50).toString() } });
    // More than both hold is refused.
    const err = await a.store.vaultDeposit(tusd(60)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "NO_FUNDS" });
  });

  it("stops after five rebuilds in a row", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    a.sim.rebuildNext(MAX_REBUILDS + 1);
    const err = await a.store.vaultDeposit(tusd(200)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "REBUILD" });
    expect(describeError(err)).toBe("The vault kept changing while this was sent. Try again in a moment.");
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.getState().balance?.wallet?.tusd).toBe(tusd(1000).toString());
  });

  it("tells a person with another wallet why it opens again", async () => {
    const a = await app();
    // A wallet that is not this browser's: asked for every signature, as an extension is.
    const key = newKey();
    const owner = publicKey(key);
    const asked: string[] = [];
    const other: WalletConnection = {
      kind: "solana",
      id: "other",
      name: "Other wallet",
      address: owner,
      owner,
      snapshot: async () => ({ address: owner }),
      sign: async (_tx, message) => {
        asked.push(message);
        return { signatures: [{ vkey: publicKey(key), signature: signMessage(key, message) }] };
      },
    };
    await (a.store as unknown as { attach(w: WalletConnection, remember: string): Promise<void> }).attach(other, "solana:other");
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();

    a.sim.rebuildNext(1);
    await a.store.vaultDeposit(tusd(50));
    expect(asked).toHaveLength(2);
    expect(asked[0]).not.toBe(asked[1]);
    expect(a.store.getState().notices.map((n) => n.title)).toEqual(["The vault moved, please sign again"]);
  });

  it("builds again when the build ran out before it was sent", async () => {
    const a = await app();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    // The service answers 410 to the first submit, as if the wallet had taken too long.
    let refusals = 1;
    let builds = 0;
    const api: ApiClient = Object.assign(Object.create(a.sim) as ApiClient, {
      buildTx: (request: Parameters<ApiClient["buildTx"]>[0]) => {
        builds++;
        return a.sim.buildTx(request);
      },
      submitTx: (request: Parameters<ApiClient["submitTx"]>[0]) =>
        refusals-- > 0
          ? Promise.reject(new ApiError("QUOTE_EXPIRED", "Too late.", 410))
          : a.sim.submitTx(request),
    });
    const store = new Store({ api, storage: a.storage, now: a.now, timers: false });
    await store.init();
    await store.vaultDeposit(tusd(120));
    expect(builds).toBe(2);
    expect(store.getState().notices).toHaveLength(0);
    a.advance(4000);
    await store.refresh();
    expect(store.getState().balance?.wallet?.tusd).toBe(tusd(880).toString());
  });
});

describe("store: where prices come from", () => {
  it("shows the source the service names, and the oracle only where one signs", async () => {
    const { store } = await app();
    const config = store.getState().config!;
    expect(config.priceSource).toBe("Simulated");
    expect(priceSourceText(config, true)).toBe("Prices: Simulated");
    expect(priceSourceText({ ...config, priceSource: "CoinGecko API" }, false)).toBe(
      "Prices: CoinGecko API, signed by the SOLOPTION oracle",
    );
    // A service that does not say: no provider is made up.
    expect(priceSourceText({ ...config, priceSource: "" }, false)).toBe(
      "Prices: a public price feed, signed by the SOLOPTION oracle",
    );
  });
});
