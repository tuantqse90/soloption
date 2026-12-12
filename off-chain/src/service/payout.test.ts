import { describe, expect, it } from "vitest";

import {
  DEFAULT_SCHEDULE,
  payoutAt,
  payoutOf,
  type PayoutSchedule,
  scheduleFromEnv,
  stepsOf,
  volumes,
  withinBand,
} from "./payout.js";

const TUSD = 1_000_000n;
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

describe("what a win pays", () => {
  it("is 90% on a quiet market and 95% on a busy one", () => {
    expect(payoutAt(DEFAULT_SCHEDULE, 0n)).toBe(9_000);
    expect(payoutAt(DEFAULT_SCHEDULE, 1_000n * TUSD)).toBe(9_500);
    expect(payoutAt(DEFAULT_SCHEDULE, 250_000n * TUSD)).toBe(9_500);
  });

  it("steps up a point for every fifth of the full volume", () => {
    expect(stepsOf(DEFAULT_SCHEDULE)).toBe(5);
    const at = (tusd: bigint) => payoutAt(DEFAULT_SCHEDULE, tusd * TUSD);
    expect([0n, 199n, 200n, 399n, 400n, 600n, 800n, 999n, 1_000n].map(at)).toEqual([
      9_000, 9_000, 9_100, 9_100, 9_200, 9_300, 9_400, 9_400, 9_500,
    ]);
    // One base unit short of a step is still the step below.
    expect(payoutAt(DEFAULT_SCHEDULE, 200n * TUSD - 1n)).toBe(9_000);
  });

  it("never falls as the volume grows, and never leaves its two ends", () => {
    let last = 0;
    for (let tusd = 0n; tusd <= 1_500n; tusd += 7n) {
      const bps = payoutAt(DEFAULT_SCHEDULE, tusd * TUSD);
      expect(bps).toBeGreaterThanOrEqual(last);
      expect(bps).toBeGreaterThanOrEqual(9_000);
      expect(bps).toBeLessThanOrEqual(9_500);
      last = bps;
    }
  });

  it("says what the next step is and the volume it takes", () => {
    expect(payoutOf(DEFAULT_SCHEDULE, 0n)).toEqual({
      payoutBps: 9_000,
      volume: 0n,
      next: { payoutBps: 9_100, volume: 200n * TUSD },
    });
    expect(payoutOf(DEFAULT_SCHEDULE, 430n * TUSD).next).toEqual({ payoutBps: 9_300, volume: 600n * TUSD });
    expect(payoutOf(DEFAULT_SCHEDULE, 800n * TUSD).next).toEqual({ payoutBps: 9_500, volume: 1_000n * TUSD });
    expect(payoutOf(DEFAULT_SCHEDULE, 1_000n * TUSD).next).toBeNull();
    // The volume it names is the least that reaches the step.
    for (const tusd of [0n, 250n, 430n, 799n]) {
      const { next } = payoutOf(DEFAULT_SCHEDULE, tusd * TUSD);
      expect(payoutAt(DEFAULT_SCHEDULE, next!.volume)).toBe(next!.payoutBps);
      expect(payoutAt(DEFAULT_SCHEDULE, next!.volume - 1n)).toBeLessThan(next!.payoutBps);
    }
  });

  it("ends on the busy rate when the steps do not divide the range", () => {
    const odd: PayoutSchedule = { ...DEFAULT_SCHEDULE, busyBps: 9_250, fullVolume: 300n * TUSD };
    expect(stepsOf(odd)).toBe(3);
    expect([0n, 100n, 200n, 300n].map((tusd) => payoutAt(odd, tusd * TUSD))).toEqual([9_000, 9_100, 9_200, 9_250]);
    expect(payoutOf(odd, 250n * TUSD).next).toEqual({ payoutBps: 9_250, volume: 300n * TUSD });
  });

  it("is one rate when quiet and busy are the same, or no volume is asked for", () => {
    const flat: PayoutSchedule = { ...DEFAULT_SCHEDULE, quietBps: 9_200, busyBps: 9_200 };
    expect(payoutOf(flat, 0n)).toEqual({ payoutBps: 9_200, volume: 0n, next: null });
    const free: PayoutSchedule = { ...DEFAULT_SCHEDULE, fullVolume: 0n };
    expect(payoutOf(free, 0n)).toEqual({ payoutBps: 9_500, volume: 0n, next: null });
  });

  it("stays inside the band the validator allows", () => {
    expect(withinBand(9_500, 7_000, 9_000)).toBe(9_000);
    expect(withinBand(6_000, 7_000, 9_000)).toBe(7_000);
    expect(withinBand(8_200, 7_000, 9_000)).toBe(8_200);
  });
});

describe("a market's volume", () => {
  const trade = (feed: string, tusd: bigint, minutesAgo: number, state = "open") => ({
    feed,
    stake: (tusd * TUSD).toString(),
    openedAt: NOW - minutesAgo * 60_000,
    state,
  });

  it("adds up the stakes of the last hour, market by market", () => {
    const all = [trade("BTC/USD", 40n, 5), trade("BTC/USD", 60n, 59), trade("SOL/USD", 7n, 1)];
    const volume = volumes(all, NOW, HOUR);
    expect(volume.get("BTC/USD")).toBe(100n * TUSD);
    expect(volume.get("SOL/USD")).toBe(7n * TUSD);
    expect(volume.get("ETH/USD")).toBeUndefined();
  });

  it("lets a trade go once it is an hour old", () => {
    const all = [trade("BTC/USD", 40n, 60), trade("BTC/USD", 60n, 61), trade("BTC/USD", 1n, 59.99)];
    expect(volumes(all, NOW, HOUR).get("BTC/USD")).toBe(1n * TUSD);
  });

  it("counts a trade whatever its result, once it is on chain", () => {
    const counted = ["open", "settling", "won", "lost", "tie", "refunded"].map((state) => trade("SOL/USD", 10n, 2, state));
    expect(volumes(counted, NOW, HOUR).get("SOL/USD")).toBe(60n * TUSD);
  });

  it("does not count a quote nobody signed or a transaction that never landed", () => {
    // Asking for quotes costs nothing: they must not raise a rate.
    const all = [trade("SOL/USD", 900n, 0, "sending"), trade("SOL/USD", 900n, 1, "failed"), trade("SOL/USD", 5n, 1)];
    expect(volumes(all, NOW, HOUR).get("SOL/USD")).toBe(5n * TUSD);
  });
});

describe("the schedule from the environment", () => {
  it("is the default with nothing set", () => {
    expect(scheduleFromEnv({})).toEqual(DEFAULT_SCHEDULE);
  });

  it("takes the two ends in basis points and the full volume in USDC", () => {
    expect(scheduleFromEnv({ PAYOUT_QUIET_BPS: "8500", PAYOUT_BUSY_BPS: "9200", PAYOUT_FULL_VOLUME: "400" })).toEqual({
      ...DEFAULT_SCHEDULE,
      quietBps: 8_500,
      busyBps: 9_200,
      fullVolume: 400n * TUSD,
    });
  });

  it("refuses a busy rate under the quiet one, and what is not a number", () => {
    expect(() => scheduleFromEnv({ PAYOUT_QUIET_BPS: "9400", PAYOUT_BUSY_BPS: "9000" })).toThrow(/at least/);
    expect(() => scheduleFromEnv({ PAYOUT_FULL_VOLUME: "lots" })).toThrow(/PAYOUT_FULL_VOLUME/);
    expect(() => scheduleFromEnv({ PAYOUT_BUSY_BPS: "-1" })).toThrow(/PAYOUT_BUSY_BPS/);
  });
});
