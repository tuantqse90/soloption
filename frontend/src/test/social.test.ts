import { afterEach, describe, expect, it, vi } from "vitest";

import { HttpClient } from "../api/http";
import { SimService } from "../api/sim";
import { ApiError, type FeedEvent, type Profile, type ProfileRequest } from "../api/types";
import { newKey, publicKey, signMessage, signText, verifyText } from "../lib/keys";
import { tusd } from "../lib/money";
import { ago, AVATARS, defaultProfile, feedLine, nameProblem, profileMessage, winRate } from "../lib/social";
import { memoryStore } from "../lib/storage";
import { Store } from "../store/store";
import type { WalletConnection } from "../wallet/types";

// Names, the feed and the leaderboard: what the simulation serves, what the
// store keeps of it, and the wording on screen.

const T = 1_765_540_800_000;

function world(options: { crowd?: boolean } = {}) {
  let now = T;
  const sim = new SimService({ now: () => now, seed: 7, blockTimeMs: 4000, failRate: 0, crowd: options.crowd });
  const walletKey = newKey();
  const owner = publicKey(walletKey);
  const address = owner;
  const tradingKey = newKey();
  const session = { key: publicKey(tradingKey), expiry: T + 86_400_000 };
  const feed: FeedEvent[] = [];
  const profiles: Profile[] = [];
  // Somebody else's screen: no wallet at all.
  sim.stream(null, { feed: (e) => feed.push(e), profile: (p) => profiles.push(p) });
  const advance = (ms: number) => {
    now += ms;
    sim.step();
  };
  const sign = (key: string, message: string) => ({ vkey: publicKey(key), signature: signMessage(key, message) });
  const send = async (action: Parameters<SimService["buildTx"]>[0]) => {
    const built = await sim.buildTx(action);
    await sim.submitTx({ id: built.id, signatures: [sign(walletKey, built.message)] });
  };
  const fund = async (dollars: number) => {
    await sim.faucet(address);
    advance(4000);
    await send({
      action: "account.fund",
      params: { amount: tusd(dollars).toString(), session },
      wallet: { address: address },
    });
    advance(4000);
  };
  const tap = async (side: "higher" | "lower", dollars = 25) => {
    const quoted = await sim.trade({ owner, feed: "BTC/USD", side, stake: tusd(dollars).toString(), duration: 180 });
    await sim.tradeSign({ id: quoted.id, ...sign(tradingKey, quoted.message) });
  };
  /** A profile change of this wallet, signed by `key`. */
  const change = (key: string, name: string, avatar = AVATARS[0]!, issuedAt = now): ProfileRequest => ({
    owner,
    name,
    avatar,
    issuedAt,
    vkey: publicKey(key),
    signature: signText(key, profileMessage(owner, issuedAt, avatar, name)),
  });
  return { sim, owner, address, walletKey, tradingKey, feed, profiles, advance, send, fund, tap, change, now: () => now };
}

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (err) {
    return err instanceof ApiError ? err.code : String(err);
  }
  return "accepted";
};

describe("simulation: the feed and the leaderboard", () => {
  it("tells everybody of a trade when it is sent and when it ends, and counts it", async () => {
    const w = world();
    await w.fund(100);
    expect(w.feed).toEqual([]);
    const before = await w.sim.social(w.owner);
    expect(before.leaders.day).toEqual([]);
    expect(before.you).toMatchObject({ owner: w.owner, bot: false, custom: false, ...defaultProfile(w.owner) });
    expect(before.you?.rows.day).toBeNull();

    await w.tap("higher");
    expect(w.feed).toHaveLength(1);
    expect(w.feed[0]).toMatchObject({
      kind: "open",
      owner: w.owner,
      name: defaultProfile(w.owner).name,
      bot: false,
      feed: "BTC/USD",
      side: "higher",
      stake: tusd(25).toString(),
    });

    w.advance(6000);
    const open = (await w.sim.positions(w.owner)).open[0]!;
    w.advance(open.expiry - w.now() + 4000);
    const final = (await w.sim.positions(w.owner)).closed[0]!;
    expect(w.feed).toHaveLength(2);
    expect(w.feed[1]).toMatchObject({ kind: final.state, owner: w.owner, feed: "BTC/USD", txHash: final.closeTx });

    const after = await w.sim.social(w.owner);
    // Newest first.
    expect(after.feed.map((e) => e.id)).toEqual([w.feed[1]!.id, w.feed[0]!.id]);
    const pnl = final.state === "won" ? (tusd(25) * 9000n) / 10_000n : final.state === "lost" ? -tusd(25) : 0n;
    expect(after.leaders.day).toMatchObject([
      { rank: 1, owner: w.owner, trades: 1, wins: final.state === "won" ? 1 : 0, staked: tusd(25).toString(), pnl: pnl.toString() },
    ]);
    expect(after.you?.rows.all).toEqual(after.leaders.all[0]);
    expect(after.players).toBe(1);
    expect(after.bots).toBe(0);
    if (final.state === "won") expect(w.feed[1]!.amount).toBe("22500000");
  });

  it("tells of liquidity added to the vault", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    await w.send({ action: "vault.deposit", params: { amount: tusd(500).toString() }, wallet: { address: w.address } });
    w.advance(4000);
    expect(w.feed).toMatchObject([{ kind: "deposit", owner: w.owner, amount: tusd(500).toString(), feed: null }]);
    // A deposit is not a trade: it puts nobody on the board.
    expect((await w.sim.social()).leaders.all).toEqual([]);
  });

  it("serves nobody's own row to a screen without a wallet", async () => {
    const w = world();
    const social = await w.sim.social();
    expect(social.you).toBeNull();
    expect(social.online).toBe(1);
  });
});

describe("simulation: profiles", () => {
  it("takes a name signed by the wallet's own key, and tells everybody", async () => {
    const w = world();
    const { profile } = await w.sim.setProfile(w.change(w.walletKey, "  Tuan   Bro ", "🦊"));
    expect(profile).toEqual({ owner: w.owner, name: "Tuan Bro", avatar: "🦊", bot: false, custom: true });
    expect(w.profiles).toEqual([profile]);
    expect((await w.sim.social(w.owner)).you).toMatchObject({ name: "Tuan Bro", avatar: "🦊", custom: true });
  });

  it("takes the trading key the account names, and no other key", async () => {
    const w = world();
    // Before the account names it, the trading key is a stranger's.
    expect(await code(w.sim.setProfile(w.change(w.tradingKey, "Early")))).toBe("NOT_YOURS");
    await w.fund(100);
    expect(await code(w.sim.setProfile(w.change(w.tradingKey, "One Tap")))).toBe("accepted");
    expect(await code(w.sim.setProfile(w.change(newKey(), "Thief")))).toBe("NOT_YOURS");
    expect((await w.sim.social(w.owner)).you?.name).toBe("One Tap");
    // The name follows the wallet into the feed.
    await w.tap("lower");
    expect(w.feed.at(-1)).toMatchObject({ kind: "open", name: "One Tap" });
  });

  it("refuses what was not signed as sent, what is old, and what was sent before", async () => {
    const w = world();
    const good = w.change(w.walletKey, "Signed Name");
    expect(await code(w.sim.setProfile({ ...good, name: "Other Name" }))).toBe("BAD_SIGNATURE");
    expect(await code(w.sim.setProfile({ ...good, avatar: "🦉" }))).toBe("BAD_SIGNATURE");
    expect(await code(w.sim.setProfile({ ...good, vkey: "zz" }))).toBe("BAD_SIGNATURE");
    expect(await code(w.sim.setProfile(w.change(w.walletKey, "Old Name", "🦊", w.now() - 601_000)))).toBe("STALE");
    expect(await code(w.sim.setProfile(good))).toBe("accepted");
    // The same signed change a second time, as somebody listening could send it.
    expect(await code(w.sim.setProfile(good))).toBe("STALE");
    w.advance(1000);
    expect(await code(w.sim.setProfile(w.change(w.walletKey, "Newer Name")))).toBe("accepted");
  });

  it("refuses a name that is not one, and a picture that is not on offer", async () => {
    const w = world();
    expect(await code(w.sim.setProfile(w.change(w.walletKey, "x")))).toBe("BAD_NAME");
    expect(await code(w.sim.setProfile(w.change(w.walletKey, "a".repeat(21))))).toBe("BAD_NAME");
    expect(await code(w.sim.setProfile(w.change(w.walletKey, "<b>bold</b>")))).toBe("BAD_NAME");
    expect(await code(w.sim.setProfile(w.change(w.walletKey, "Fine Name", "💩")))).toBe("BAD_AVATAR");
    expect(w.profiles).toEqual([]);
  });
});

describe("simulation: the other players", () => {
  it("has none unless asked for", async () => {
    const w = world();
    w.advance(120_000);
    expect(w.feed).toEqual([]);
    expect((await w.sim.social()).bots).toBe(0);
  });

  it("fills the board with marked players who trade, without touching the vault", async () => {
    const w = world({ crowd: true });
    const vault = await w.sim.vault();
    const start = await w.sim.social(w.owner);
    expect(start.bots).toBe(8);
    expect(start.leaders.all).toHaveLength(8);
    expect(start.leaders.all.every((row) => row.bot && row.trades > 0)).toBe(true);
    expect(start.leaders.all.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Ranked by profit, best first.
    const pnls = start.leaders.all.map((row) => BigInt(row.pnl));
    expect(pnls).toEqual([...pnls].sort((a, b) => (b > a ? 1 : b < a ? -1 : 0)));

    // Ten minutes of it: they open trades and the trades end.
    for (let i = 0; i < 600; i++) w.advance(1000);
    const kinds = new Set(w.feed.map((e) => e.kind));
    expect(kinds.has("open")).toBe(true);
    expect(kinds.has("won") || kinds.has("lost")).toBe(true);
    expect(w.feed.every((e) => e.bot)).toBe(true);
    expect(w.feed.length).toBeGreaterThan(20);
    // Not one cent of it is in the simulated vault.
    const after = await w.sim.vault();
    expect(after.nav).toBe(vault.nav);
    expect(after.reserved).toBe("0");
    expect(after.day.bots).toBe(0);
    // And nobody takes one of their names.
    const taken = start.leaders.all[0]!.name;
    expect(await code(w.sim.setProfile(w.change(w.walletKey, taken.toUpperCase())))).toBe("BAD_NAME");
  });
});

// ------------------------------------------------------------------ store

async function app(options: { crowd?: boolean } = {}) {
  let now = T;
  const sim = new SimService({ now: () => now, seed: 11, blockTimeMs: 4000, failRate: 0, crowd: options.crowd });
  const storage = memoryStore();
  const store = new Store({ api: sim, storage, now: () => now, timers: false });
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

describe("store: social", () => {
  it("shows the board before any wallet, and this wallet's name once there is one", async () => {
    const a = await app({ crowd: true });
    expect(a.store.getState().social?.leaders.day).toHaveLength(8);
    expect(a.store.getState().social?.you).toBeNull();
    expect(a.store.canSetProfile()).toBe(false);

    await a.store.connectBrowser();
    await a.settle();
    const { wallet, social } = a.store.getState();
    expect(social?.you).toMatchObject({ owner: wallet!.owner, custom: false, ...defaultProfile(wallet!.owner) });
    // The wallet in this browser signs a name itself.
    expect(a.store.canSetProfile()).toBe(true);
  });

  it("puts what others do on screen as it happens", async () => {
    const a = await app({ crowd: true });
    expect(a.store.getState().social?.feed).toEqual([]);
    for (let i = 0; i < 60; i++) a.advance(1000);
    const feed = a.store.getState().social!.feed;
    expect(feed.length).toBeGreaterThan(0);
    expect(feed[0]!.bot).toBe(true);
    // Newest first, each once.
    expect(feed.every((e, i) => i === 0 || e.t <= feed[i - 1]!.t)).toBe(true);
    expect(new Set(feed.map((e) => e.id)).size).toBe(feed.length);
    // The feed is kept short however long the page stays open.
    for (let i = 0; i < 1800; i++) a.advance(1000);
    expect(a.store.getState().social!.feed.length).toBeLessThanOrEqual(40);
  });

  it("takes a name and shows it in the trades already on screen", async () => {
    const a = await app();
    await a.store.connectBrowser();
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.fundAccount(tusd(100), 86_400);
    a.advance(4000);
    await a.store.refresh();
    a.store.tap("higher");
    await a.settle();
    const owner = a.store.getState().wallet!.owner;
    expect(a.store.getState().social!.feed[0]).toMatchObject({ kind: "open", owner, name: defaultProfile(owner).name });

    // With one tap on, the trading key signs: no wallet is asked.
    await a.store.saveProfile("  Tuan Bro ", "🦊");
    await a.settle();
    const state = a.store.getState();
    expect(state.social!.you).toMatchObject({ name: "Tuan Bro", avatar: "🦊", custom: true });
    expect(state.social!.feed[0]).toMatchObject({ owner, name: "Tuan Bro", avatar: "🦊" });
    expect(state.notices.at(-1)?.title).toBe("You are 🦊 Tuan Bro");

    // The trade ends: the wallet is on the board under its new name.
    const open = a.store.getState().positions[0]!;
    a.advance(6000);
    a.advance(open.expiry - a.now() + 4000);
    await a.store.refreshSocial();
    expect(a.store.getState().social!.leaders.day).toMatchObject([{ rank: 1, owner, name: "Tuan Bro", trades: 1 }]);
    expect(a.store.getState().social!.you?.rows.day?.rank).toBe(1);
  });

  it("refuses a bad name before anything is signed", async () => {
    const a = await app();
    await a.store.connectBrowser();
    await expect(a.store.saveProfile("x", "🦊")).rejects.toThrow("At least 2 characters");
    expect(a.store.getState().social?.you?.custom).toBe(false);
  });

  it("asks a wallet that signs only transactions to turn one tap on", async () => {
    const a = await app();
    const key = newKey();
    const owner = publicKey(key);
    const other: WalletConnection = {
      kind: "solana",
      id: "other",
      name: "Other wallet",
      address: owner,
      owner,
      snapshot: async () => ({ address: owner }),
      sign: async (_tx, message) => ({ signatures: [{ vkey: publicKey(key), signature: signMessage(key, message) }] }),
    };
    await (a.store as unknown as { attach(w: WalletConnection, remember: string): Promise<void> }).attach(other, "solana:other");
    await a.settle();
    expect(a.store.getState().social?.you?.owner).toBe(owner);
    expect(a.store.canSetProfile()).toBe(false);
    await expect(a.store.saveProfile("Some Name", "🦊")).rejects.toThrow("Turn on one tap first");

    // One tap on: its trading key signs the name.
    await a.store.faucet();
    a.advance(4000);
    await a.store.refresh();
    await a.store.fundAccount(tusd(50), 86_400);
    a.advance(4000);
    await a.store.refresh();
    expect(a.store.canSetProfile()).toBe(true);
    await a.store.saveProfile("Some Name", "🦊");
    expect(a.store.getState().social?.you).toMatchObject({ owner, name: "Some Name", custom: true });
  });

  it("opens the leaderboard with fresh figures", async () => {
    const a = await app({ crowd: true });
    for (let i = 0; i < 600; i++) a.advance(1000);
    const stale = a.store.getState().social!.leaders.day.reduce((sum, row) => sum + row.trades, 0);
    a.store.go("leaders");
    await a.settle();
    expect(a.store.getState().route).toBe("leaders");
    const fresh = a.store.getState().social!.leaders.day.reduce((sum, row) => sum + row.trades, 0);
    expect(fresh).toBeGreaterThan(stale);
  });
});

// ---------------------------------------------------------------- wording

describe("social wording", () => {
  const event = (over: Partial<FeedEvent>): FeedEvent => ({
    id: "e1",
    t: T,
    owner: "ab".repeat(28),
    name: "Swift Fox 10",
    avatar: "🦊",
    bot: false,
    kind: "open",
    feed: "BTC/USD",
    side: "higher",
    stake: tusd(25).toString(),
    amount: null,
    txHash: null,
    ...over,
  });

  it("says what happened in a line", () => {
    expect(feedLine(event({}))).toEqual({ verb: "Higher", detail: "BTC/USD · $25.00", tone: "up" });
    expect(feedLine(event({ side: "lower" }))).toMatchObject({ verb: "Lower", tone: "down" });
    expect(feedLine(event({ kind: "won", amount: tusd(21).toString() }))).toEqual({ verb: "won", detail: "+$21.00 on BTC/USD", tone: "up" });
    expect(feedLine(event({ kind: "lost" }))).toEqual({ verb: "lost", detail: "-$25.00 on BTC/USD", tone: "down" });
    expect(feedLine(event({ kind: "tie" }))).toEqual({ verb: "tied", detail: "BTC/USD · stake back", tone: "flat" });
    expect(feedLine(event({ kind: "deposit", feed: null, side: null, stake: null, amount: tusd(10_000).toString() }))).toEqual({
      verb: "added",
      detail: "$10,000.00 to the vault",
      tone: "flat",
    });
  });

  it("says how long ago, short", () => {
    expect(ago(T, T + 2_000)).toBe("now");
    expect(ago(T, T + 42_000)).toBe("42s");
    expect(ago(T, T + 5 * 60_000 + 30_000)).toBe("5m");
    expect(ago(T, T + 3 * 3_600_000)).toBe("3h");
    expect(ago(T, T + 2 * 86_400_000)).toBe("2d");
    // A clock a little behind the service's does not print a negative time.
    expect(ago(T + 3_000, T)).toBe("now");
  });

  it("prints a win rate, and a dash with no trade", () => {
    expect(winRate({ trades: 12, wins: 7 })).toBe("58%");
    expect(winRate({ trades: 3, wins: 3 })).toBe("100%");
    expect(winRate({ trades: 0, wins: 0 })).toBe("–");
  });

  it("checks a name as the service does", () => {
    expect(nameProblem("Tuan Bro")).toBeNull();
    expect(nameProblem("Trần Tuấn 90")).toBeNull();
    expect(nameProblem("a.b-c_d")).toBeNull();
    expect(nameProblem(" a ")).toBe("At least 2 characters");
    expect(nameProblem("a".repeat(21))).toBe("At most 20 characters");
    expect(nameProblem("drop;table")).toMatch(/^Letters/);
    expect(nameProblem("🚀 moon")).toMatch(/^Letters/);
  });

  it("makes the same default name for the same key, from the pictures on offer", () => {
    const a = defaultProfile("00".repeat(28));
    expect(a).toEqual({ name: "Swift Fox 10", avatar: "🦊" });
    expect(defaultProfile("00".repeat(28))).toEqual(a);
    const b = defaultProfile("0b0c0d" + "00".repeat(25));
    expect(b.name).toBe("Misty Eagle 23");
    expect(AVATARS).toContain(b.avatar);
    expect(nameProblem(b.name)).toBeNull();
    expect(new Set(AVATARS).size).toBe(24);
  });

  it("signs a text so that it cannot pass for a transaction", () => {
    const key = newKey();
    const text = profileMessage("ab".repeat(28), T, "🦊", "Tuan Bro");
    expect(text).toBe(`SOLOPTION profile\n${"ab".repeat(28)}\n${T}\n🦊\nTuan Bro`);
    const signature = signText(key, text);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyText(publicKey(key), text, signature)).toBe(true);
    expect(verifyText(publicKey(key), text + " ", signature)).toBe(false);
    expect(verifyText(publicKey(newKey()), text, signature)).toBe(false);
    expect(verifyText("not hex", text, signature)).toBe(false);
    // A transaction hash is 32 bytes; this text never is.
    expect(new TextEncoder().encode(text).length).not.toBe(32);
  });
});

// ------------------------------------------------------------ http client

describe("http client: social", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for the board and sends a signed profile where the contract says", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify(url.includes("/v1/profile") ? { profile: { name: "Tuan Bro" } } : { feed: [] }), { status: 200 });
    });
    const api = new HttpClient("http://localhost:8787");
    const owner = "1f".repeat(28);
    await api.social();
    await api.social(owner);
    const request: ProfileRequest = { owner, name: "Tuan Bro", avatar: "🦊", issuedAt: T, vkey: "aa".repeat(32), signature: "bb".repeat(64) };
    expect((await api.setProfile(request)).profile.name).toBe("Tuan Bro");
    expect(calls).toEqual([
      { url: "http://localhost:8787/v1/social", method: "GET", body: undefined },
      { url: `http://localhost:8787/v1/social?owner=${owner}`, method: "GET", body: undefined },
      { url: "http://localhost:8787/v1/profile", method: "POST", body: request },
    ]);
  });

  it("hands the stream's feed and profile events to their handlers", () => {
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
    const feed: FeedEvent[] = [];
    const profiles: Profile[] = [];
    new HttpClient("").stream(null, { feed: (e) => feed.push(e), profile: (p) => profiles.push(p) });
    listeners.get("feed")!({ data: JSON.stringify({ id: "e9", kind: "open" }) });
    listeners.get("profile")!({ data: JSON.stringify({ owner: "ab", name: "Tuan Bro" }) });
    // One unreadable event does not stop the rest.
    listeners.get("feed")!({ data: "not json" });
    listeners.get("feed")!({ data: JSON.stringify({ id: "e10", kind: "won" }) });
    expect(feed.map((e) => e.id)).toEqual(["e9", "e10"]);
    expect(profiles).toMatchObject([{ name: "Tuan Bro" }]);
  });
});
