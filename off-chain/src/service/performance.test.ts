import { describe, expect, it } from "vitest";

import {
  addSample,
  APY_WINDOW_MS,
  dayOf,
  KEEP_SAMPLES_MS,
  MAX_APY,
  performanceOf,
  readSamples,
  type Sample,
  SAMPLE_EVERY_MS,
} from "./performance.js";

const DAY = 86_400_000;
const T = Date.UTC(2026, 11, 12, 12, 0, 0);

describe("the vault's share price record", () => {
  it("keeps one sample per ten minutes", () => {
    const samples: Sample[] = [];
    expect(addSample(samples, T, 1)).toBe(true);
    expect(addSample(samples, T + SAMPLE_EVERY_MS - 1, 1.01)).toBe(false);
    expect(addSample(samples, T + SAMPLE_EVERY_MS, 1.02)).toBe(true);
    expect(samples).toEqual([
      [T, 1],
      [T + SAMPLE_EVERY_MS, 1.02],
    ]);
    // A price that is not one is not noted.
    expect(addSample(samples, T + DAY, 0)).toBe(false);
    expect(addSample(samples, T + DAY, Number.NaN)).toBe(false);
  });

  it("drops what is older than a month, and keeps one sample from before", () => {
    const samples: Sample[] = [];
    for (let day = 0; day <= 40; day++) addSample(samples, T + day * DAY, 1 + day / 1000);
    const end = T + 40 * DAY;
    expect(samples[samples.length - 1]).toEqual([end, 1.04]);
    // Exactly one sample is older than the cut.
    expect(samples.filter(([t]) => t < end - KEEP_SAMPLES_MS)).toHaveLength(1);
    expect(samples[1]![0]).toBeGreaterThanOrEqual(end - KEEP_SAMPLES_MS);
  });

  it("reads a saved record, leaving out what is not a sample", () => {
    expect(readSamples([[T, 1], "x", [T + 1, -1], [T - 5, 1], [T + 10, 1.5], [T + 20]])).toEqual([
      [T, 1],
      [T + 10, 1.5],
    ]);
    expect(readSamples(undefined)).toEqual([]);
  });
});

describe("the vault's APY", () => {
  it("is the share price's change over seven days, compounded to a year", () => {
    const samples: Sample[] = [
      [T - 20 * DAY, 1],
      [T - 7 * DAY - 60_000, 1.02],
      [T - 3 * DAY, 1.03],
    ];
    const p = performanceOf(samples, T, 1.0302)!;
    // The last sample at or before the start of the window.
    expect(p.since).toBe(T - 7 * DAY - 60_000);
    expect(p.sharePriceThen).toBe(1.02);
    expect(p.change).toBeCloseTo(0.01, 9);
    expect(p.apy).toBeCloseTo(Math.pow(1.01, (365 * DAY) / (7 * DAY + 60_000)) - 1, 9);
    expect(p.apy).toBeGreaterThan(0.67);
    expect(p.apy).toBeLessThan(0.69);
  });

  it("starts at the launch while the vault is younger than the window", () => {
    // Launched 35 hours ago at a share price of 1, now a little under it.
    const samples: Sample[] = [[T - 35 * 3_600_000, 1]];
    const p = performanceOf(samples, T, 0.9987)!;
    expect(p.since).toBe(T - 35 * 3_600_000);
    expect(p.change).toBeCloseTo(-0.0013, 9);
    // Negative when the traders have won more than they lost.
    expect(p.apy).toBeCloseTo(Math.pow(0.9987, (365 * 24) / 35) - 1, 9);
    expect(p.apy).toBeLessThan(-0.25);
    expect(p.apy).toBeGreaterThan(-0.3);
    expect(APY_WINDOW_MS).toBe(7 * DAY);
  });

  it("gives no yearly figure for less than a day, and none without a record", () => {
    expect(performanceOf([[T - 23 * 3_600_000, 1]], T, 1.001)).toMatchObject({ apy: null, change: expect.closeTo(0.001, 9) });
    expect(performanceOf([[T - 24 * 3_600_000, 1]], T, 1.001)?.apy).toBeCloseTo(Math.pow(1.001, 365) - 1, 9);
    expect(performanceOf([], T, 1)).toBeNull();
    expect(performanceOf([[T, 1]], T, 1)).toBeNull();
  });

  it("stops at a ceiling instead of running to infinity", () => {
    const p = performanceOf([[T - 2 * DAY, 1]], T, 1.5)!;
    expect(p.apy).toBe(MAX_APY);
  });
});

describe("what the last day's trades left the vault", () => {
  const position = (state: string, stake: number, reserve: number, agoMs: number) => ({
    state,
    stake: String(stake),
    reserve: String(reserve),
    expiry: T - agoMs,
  });

  it("keeps the stakes of losing trades and pays the winners' reserve", () => {
    const day = dayOf(
      [
        position("lost", 25_000_000, 21_000_000, 60_000),
        position("lost", 10_000_000, 8_000_000, 3_600_000),
        position("won", 25_000_000, 21_000_000, 7_200_000),
        position("tie", 5_000_000, 4_000_000, 7_200_000),
        // Not counted: still open, refunded, or more than a day old.
        position("open", 50_000_000, 40_000_000, -60_000),
        position("refunded", 50_000_000, 40_000_000, 60_000),
        position("lost", 99_000_000, 80_000_000, DAY + 1),
      ],
      T,
    );
    expect(day).toEqual({ trades: 4, staked: "65000000", kept: "35000000", paid: "21000000", fees: "0" });
  });

  it("counts the protocol's fee on every stake, whatever the outcome", () => {
    const day = dayOf(
      [
        position("lost", 25_000_000, 22_500_000, 60_000),
        position("won", 25_000_000, 22_500_000, 7_200_000),
        position("tie", 5_000_000, 4_500_000, 7_200_000),
        // Rounded down on each, as the validator does: 0.5% of 199 units is nothing.
        position("lost", 199, 180, 60_000),
        position("open", 50_000_000, 45_000_000, -60_000),
      ],
      T,
      50,
    );
    // 0.5% of 25, 25 and 5 tUSD.
    expect(day.fees).toBe("275000");
    expect(day.trades).toBe(4);
  });

  it("is all zero when nothing ended", () => {
    expect(dayOf([], T)).toEqual({ trades: 0, staked: "0", kept: "0", paid: "0", fees: "0" });
  });
});
