import { describe, expect, it } from "vitest";

import { AVATARS, cleanName, defaultProfile, profileMessage, Social, SocialError } from "./social.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 12, 12, 30, 0);
const owner = (n: number) => n.toString(16).padStart(2, "0").repeat(28);
const ALICE = owner(1);
const BOB = owner(2);
const BOT = owner(3);

const trade = (who: string, state: string, stake: number, at = NOW, reserve = Math.round(stake * 0.8)) => ({
  owner: who,
  state,
  stake: String(stake * 1e6),
  reserve: String(reserve * 1e6),
  expiry: at,
  feed: "BTC/USD",
  side: "higher" as const,
  closeTx: "ab".repeat(32),
});

describe("default profiles", () => {
  it("gives a key the same name and picture every time", () => {
    const first = defaultProfile(ALICE);
    expect(defaultProfile(ALICE)).toEqual(first);
    expect(first.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+ [1-9][0-9]$/);
    expect(AVATARS).toContain(first.avatar);
  });

  it("tells different keys apart", () => {
    const names = new Set(Array.from({ length: 60 }, (_, i) => defaultProfile(owner(i * 4 + 1)).name));
    expect(names.size).toBeGreaterThan(40);
  });
});

describe("names", () => {
  it("keeps letters of any alphabet, digits and a little punctuation", () => {
    expect(cleanName("  Tuấn   Trần ")).toBe("Tuấn Trần");
    expect(cleanName("moon_boy-2.0")).toBe("moon_boy-2.0");
    expect(cleanName("new\nline")).toBe("new line");
  });

  it("refuses what is too short, too long or not text", () => {
    for (const bad of ["a", "x".repeat(21), "<b>hi</b>", "a/b", "🦊🦊", "", " \n "]) {
      expect(() => cleanName(bad)).toThrow(SocialError);
    }
  });

  it("signs a change over the owner, the time and what is asked for", () => {
    expect(profileMessage(ALICE, 5, "🦊", "Ann")).toBe(`SOLOPTION profile\n${ALICE}\n5\n🦊\nAnn`);
  });
});

describe("profiles", () => {
  it("shows the chosen name once there is one", () => {
    const social = new Social();
    expect(social.profile(ALICE)).toMatchObject({ bot: false, custom: false });
    social.setProfile(ALICE, " Ann ", "🦉", 10);
    expect(social.profile(ALICE)).toEqual({ owner: ALICE, name: "Ann", avatar: "🦉", bot: false, custom: true });
    expect(social.profileAt(ALICE)).toBe(10);
  });

  it("marks the bots, and lets nobody take their names or rename them", () => {
    const social = new Social();
    social.setBots([{ owner: BOT, name: "Elon Tusk", avatar: "🚀" }]);
    expect(social.profile(BOT)).toMatchObject({ name: "Elon Tusk", bot: true });
    expect(() => social.setProfile(ALICE, "elon tusk", "🦉", 1)).toThrow(/taken/);
    expect(() => social.setProfile(BOT, "Me", "🦉", 1)).toThrow(SocialError);
  });

  it("takes only the pictures on offer", () => {
    expect(() => new Social().setProfile(ALICE, "Ann", "💩", 1)).toThrow(/pictures/);
  });
});

describe("the feed", () => {
  it("tells of a trade, a deposit and a result, newest first, under the name each player has now", () => {
    const social = new Social();
    social.setProfile(ALICE, "Ann", "🦉", 1);
    const opened = social.opened(
      { owner: ALICE, feed: "SOL/USD", side: "lower", stake: "5000000", openTx: "cd".repeat(32) },
      NOW,
    );
    expect(opened).toMatchObject({ kind: "open", name: "Ann", avatar: "🦉", bot: false, feed: "SOL/USD", stake: "5000000" });
    social.deposited(BOB, 200_000_000n, "ef".repeat(32), NOW + 1);
    const won = social.closed(trade(ALICE, "won", 5), NOW + 2);
    expect(won).toMatchObject({ kind: "won", stake: "5000000", amount: "4000000" });
    expect(social.recent().map((e) => e.kind)).toEqual(["won", "deposit", "open"]);
    expect(new Set(social.recent().map((e) => e.id)).size).toBe(3);
    // A new name shows in what is already listed, and nowhere else changes.
    social.setProfile(ALICE, "Annie", "🦊", 2);
    expect(social.recent().map((e) => [e.owner === ALICE, e.name === "Annie", e.avatar === "🦊"])).toEqual([
      [true, true, true],
      [false, false, false],
      [true, true, true],
    ]);
    expect(social.recent().map((e) => e.kind)).toEqual(["won", "deposit", "open"]);
  });

  it("keeps the last sixty", () => {
    const social = new Social();
    for (let i = 0; i < 80; i++) social.deposited(BOB, 1n, "ef".repeat(32), NOW + i);
    expect(social.recent(100)).toHaveLength(60);
    expect(social.recent(100)[0]!.t).toBe(NOW + 79);
  });

  it("says nothing of a refund", () => {
    const social = new Social();
    expect(social.closed(trade(ALICE, "refunded", 5), NOW)).toBeNull();
    expect(social.players).toBe(0);
  });
});

describe("the leaderboard", () => {
  it("ranks by what was won less what was lost", () => {
    const social = new Social();
    social.closed(trade(ALICE, "won", 10), NOW); // +8
    social.closed(trade(ALICE, "lost", 5), NOW); // -5
    social.closed(trade(BOB, "won", 100), NOW); // +80
    social.closed(trade(BOT, "lost", 50), NOW); // -50
    social.closed(trade(BOT, "tie", 50), NOW);
    social.setBots([{ owner: BOT, name: "Elon Tusk", avatar: "🚀" }]);
    const rows = social.leaders("day", NOW);
    expect(rows.map((r) => [r.rank, r.owner, r.pnl])).toEqual([
      [1, BOB, "80000000"],
      [2, ALICE, "3000000"],
      [3, BOT, "-50000000"],
    ]);
    expect(rows[1]).toMatchObject({ trades: 2, wins: 1, staked: "15000000", bot: false });
    expect(rows[2]).toMatchObject({ trades: 2, wins: 0, name: "Elon Tusk", bot: true });
    expect(social.botTrades(NOW)).toBe(2);
    expect(social.players).toBe(3);
  });

  it("looks back a day, a week, or all the way", () => {
    const social = new Social();
    social.closed(trade(ALICE, "won", 10, NOW - 30 * HOUR), NOW - 30 * HOUR);
    social.closed(trade(ALICE, "lost", 4, NOW - HOUR), NOW - HOUR);
    social.closed(trade(BOB, "won", 10, NOW - 9 * 24 * HOUR), NOW - 9 * 24 * HOUR);
    expect(social.rowOf(ALICE, "day", NOW)).toMatchObject({ trades: 1, pnl: "-4000000" });
    expect(social.rowOf(ALICE, "week", NOW)).toMatchObject({ trades: 2, pnl: "4000000" });
    expect(social.rowOf(BOB, "week", NOW)).toBeNull();
    expect(social.rowOf(BOB, "all", NOW)).toMatchObject({ rank: 1, pnl: "8000000" });
    expect(social.rowOf(owner(9), "all", NOW)).toBeNull();
  });

  it("counts wins in a row", () => {
    const social = new Social();
    for (const state of ["won", "won", "tie", "won"]) social.closed(trade(ALICE, state, 1), NOW);
    expect(social.rowOf(ALICE, "all", NOW)!.streak).toBe(3);
    social.closed(trade(ALICE, "lost", 1), NOW);
    expect(social.rowOf(ALICE, "all", NOW)!.streak).toBe(0);
  });

  it("lists the top twenty and still finds the rest", () => {
    const social = new Social();
    for (let i = 1; i <= 25; i++) social.closed(trade(owner(i), "won", i), NOW);
    expect(social.leaders("all", NOW)).toHaveLength(20);
    expect(social.rowOf(owner(1), "all", NOW)!.rank).toBe(25);
  });

  it("is rebuilt from trades that ended before it was kept", () => {
    const social = new Social();
    social.replay([trade(ALICE, "lost", 5, NOW), trade(ALICE, "won", 5, NOW - HOUR), trade(BOB, "refunded", 5)]);
    expect(social.rowOf(ALICE, "all", NOW)).toMatchObject({ trades: 2, wins: 1, streak: 0 });
    expect(social.recent()).toHaveLength(0);
  });
});

describe("what is kept between runs", () => {
  it("comes back as it was", () => {
    const social = new Social();
    social.setProfile(ALICE, "Ann", "🦉", 7);
    social.closed(trade(ALICE, "won", 10, NOW - 30 * HOUR), NOW - 30 * HOUR);
    social.closed(trade(BOB, "lost", 3), NOW);
    const back = Social.from(JSON.parse(JSON.stringify(social.toJSON())));
    expect(back.profile(ALICE)).toEqual(social.profile(ALICE));
    expect(back.profileAt(ALICE)).toBe(7);
    for (const window of ["day", "week", "all"] as const) {
      expect(back.leaders(window, NOW)).toEqual(social.leaders(window, NOW));
    }
    expect(back.recent()).toEqual(social.recent());
  });

  it("reads nothing out of a broken record", () => {
    for (const raw of [null, 5, "x", { profiles: 3, stats: [[1, 2]], feed: [null, 4] }]) {
      const social = Social.from(raw);
      expect(social.players).toBe(0);
      expect(social.recent()).toEqual([]);
    }
  });
});
