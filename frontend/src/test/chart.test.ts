import { describe, expect, it } from "vitest";

import type { PricePoint } from "../api/types";
import {
  MAX_FLAT_CANDLES,
  candles,
  candleSeconds,
  firstAt,
  intervalLabel,
  readChartPrefs,
  readDrawings,
  study,
  MAX_DRAWINGS,
} from "../lib/chart";
import {
  bollinger,
  ema,
  indicatorLabel,
  macd,
  readIndicators,
  rsi,
  sma,
  stochastic,
  INDICATOR_DEFAULTS,
} from "../lib/indicators";

// The numbers behind the chart: candles, the indicators over them, and what
// is read back from storage.

const near = (line: (number | null)[], digits = 6) => line.map((v) => (v === null ? null : Number(v.toFixed(digits))));

describe("indicators", () => {
  it("averages the last closes, and has nothing to say before there are enough", () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    expect(sma([1, 2], 3)).toEqual([null, null]);
  });

  it("starts an exponential average at the plain one and leans on what is new", () => {
    expect(ema([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    // A jump moves it half way with a period of 3 (k = 2 / 4).
    expect(ema([2, 2, 2, 10], 3)).toEqual([null, null, 2, 6]);
  });

  it("puts Bollinger Bands the given deviations either side of the average", () => {
    const { mid, upper, lower } = bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8, 2);
    expect(mid[7]).toBe(5);
    expect(upper[7]).toBe(9);
    expect(lower[7]).toBe(1);
    expect(upper[6]).toBeNull();
  });

  it("reads RSI as 100 when prices only rise, 0 when they only fall, 50 when they do not move", () => {
    expect(rsi([1, 2, 3, 4, 5, 6], 3).at(-1)).toBe(100);
    expect(rsi([6, 5, 4, 3, 2, 1], 3).at(-1)).toBe(0);
    expect(rsi([3, 3, 3, 3, 3], 3).at(-1)).toBe(50);
  });

  it("smooths RSI the way Wilder did", () => {
    // Changes +1, -1 seed both averages at 0.5; then +1 and -1 are folded in.
    expect(near(rsi([10, 11, 10, 11, 10], 2))).toEqual([null, null, 50, 75, 37.5]);
  });

  it("gives a steady MACD on a steady climb: the gap between the two lags, and no histogram", () => {
    const climb = Array.from({ length: 60 }, (_, i) => i);
    const lines = macd(climb, 12, 26, 9);
    expect(lines.macd[24]).toBeNull();
    expect(near(lines.macd)[25]).toBe(7);
    expect(lines.signal[32]).toBeNull();
    expect(near(lines.signal)[33]).toBe(7);
    expect(lines.hist[59]).toBeCloseTo(0, 9);
  });

  it("places the close within the recent range for the stochastic", () => {
    const { k, d } = stochastic([5, 6, 7, 8], [1, 2, 3, 4], [3, 4, 7, 4], 3, 2);
    expect(near(k, 2)).toEqual([null, null, 100, 33.33]);
    expect(near(d, 2)).toEqual([null, null, null, 66.67]);
    // A range of nothing is the middle, not a division by zero.
    expect(stochastic([2, 2], [2, 2], [2, 2], 2, 1).k[1]).toBe(50);
  });

  it("reads settings back within their limits, and falls back to the defaults", () => {
    expect(readIndicators(null)).toEqual(INDICATOR_DEFAULTS);
    expect(readIndicators("nonsense")).toEqual(INDICATOR_DEFAULTS);
    const read = readIndicators({
      sma: { on: false, period: 1000 },
      bb: { on: true, period: 0, width: 2.3 },
      macd: { fast: 30, slow: 10 },
      rsi: { on: "yes", period: "abc" },
    });
    expect(read.sma).toEqual({ on: false, period: 200 });
    expect(read.bb).toEqual({ on: true, period: 2, width: 2.5 });
    expect(read.macd).toEqual({ on: false, fast: 30, slow: 31, signal: 9 });
    expect(read.rsi).toEqual(INDICATOR_DEFAULTS.rsi);
    expect(read.ema).toEqual(INDICATOR_DEFAULTS.ema);
  });

  it("names an indicator with its numbers", () => {
    expect(indicatorLabel("sma", INDICATOR_DEFAULTS)).toBe("MA 9");
    expect(indicatorLabel("bb", INDICATOR_DEFAULTS)).toBe("BB 20, 2");
    expect(indicatorLabel("macd", INDICATOR_DEFAULTS)).toBe("MACD 12, 26, 9");
  });
});

describe("chart data", () => {
  const points: PricePoint[] = [
    [10_000, 5],
    [11_000, 7],
    [14_000, 4],
    [20_000, 6],
    [29_000, 9],
    [41_000, 8],
  ];

  it("builds candles that open where the last one closed", () => {
    expect(candles(points, 10)).toEqual([
      { t: 10_000, o: 5, h: 7, l: 4, c: 4 },
      { t: 20_000, o: 4, h: 9, l: 4, c: 9 },
      // No price between 30 and 40 seconds: flat at the last close, not a hole.
      { t: 30_000, o: 9, h: 9, l: 9, c: 9 },
      { t: 40_000, o: 9, h: 9, l: 8, c: 8 },
    ]);
    // From a time on: the candle before it is kept too, so the first one shown has its open.
    expect(candles(points, 10, 45_000).map((b) => b.t)).toEqual([40_000]);
    expect(candles(points, 10, 35_000).map((b) => b.t)).toEqual([20_000, 30_000, 40_000]);
  });

  it("draws a polled source's sparse prices without holes, up to now", () => {
    // CoinGecko, polled: a price every half minute or so, the same one twice.
    const sparse: PricePoint[] = [
      [0, 100],
      [31_000, 100],
      [62_000, 103],
    ];
    const bars = candles(sparse, 10, 0, 95_000);
    expect(bars.map((b) => b.t)).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 80_000, 90_000]);
    // Flat while nothing came, a step when the price moved, flat again until now.
    expect(bars.slice(0, 6).every((b) => b.o === 100 && b.c === 100 && b.h === 100 && b.l === 100)).toBe(true);
    expect(bars[6]).toEqual({ t: 60_000, o: 100, h: 103, l: 100, c: 103 });
    expect(bars.slice(7)).toEqual([70_000, 80_000, 90_000].map((t) => ({ t, o: 103, h: 103, l: 103, c: 103 })));
    // `until` inside the last candle adds nothing; no prices, no candles.
    expect(candles(sparse, 10, 0, 65_000)).toHaveLength(7);
    expect(candles([], 10, 0, 65_000)).toEqual([]);
  });

  it("leaves a long silence empty: the source was away", () => {
    const away = (MAX_FLAT_CANDLES + 5) * 10_000;
    const bars = candles(
      [
        [0, 5],
        [away, 6],
      ],
      10,
    );
    expect(bars.map((b) => b.t)).toEqual([0, away]);
    // The candle after it still opens where the last one closed.
    expect(bars[1]).toEqual({ t: away, o: 5, h: 6, l: 5, c: 6 });
    // The same for the stretch up to now.
    expect(candles([[0, 5]], 10, 0, away)).toHaveLength(1);
  });

  it("finds the first candle at or after a time", () => {
    const bars = candles(points, 10);
    expect(firstAt(bars, 0)).toBe(0);
    expect(firstAt(bars, 20_000)).toBe(1);
    expect(firstAt(bars, 20_001)).toBe(2);
    expect(firstAt(bars, 99_000)).toBe(4);
  });

  it("works out only the indicators that are switched on", () => {
    const bars = candles(points, 10);
    const lines = study(bars, { ...INDICATOR_DEFAULTS, sma: { on: true, period: 2 }, rsi: { on: true, period: 2 } });
    expect(lines.sma).toEqual([null, 6.5, 9, 8.5]);
    expect(lines.rsi).toHaveLength(4);
    expect(lines.ema).toBeNull();
    expect(lines.bb).toBeNull();
    expect(lines.macd).toBeNull();
    expect(lines.stoch).toBeNull();
  });

  it("picks a candle size for an option and names sizes", () => {
    expect(candleSeconds(180)).toBe(10);
    expect(candleSeconds(900)).toBe(30);
    expect(intervalLabel(10)).toBe("10s");
    expect(intervalLabel(300)).toBe("5m");
  });

  it("reads chart settings back, ignoring what it does not know", () => {
    expect(readChartPrefs(undefined)).toEqual({ mode: "candles", interval: null, indicators: INDICATOR_DEFAULTS });
    expect(readChartPrefs({ mode: "line", interval: 60 })).toMatchObject({ mode: "line", interval: 60 });
    expect(readChartPrefs({ mode: "bars", interval: 7 })).toMatchObject({ mode: "candles", interval: null });
  });

  it("reads drawings back per market, dropping what is malformed", () => {
    const read = readDrawings({
      "BTC/USD": [
        { kind: "level", price: 97_000 },
        { kind: "level", price: "high" },
        { kind: "trend", t1: 1, p1: 2, t2: 3, p2: 4 },
        { kind: "trend", t1: 1, p1: 2 },
        { kind: "circle", r: 3 },
      ],
      "ETH/USD": "nothing",
      "BONK/USD": Array.from({ length: MAX_DRAWINGS + 5 }, (_, i) => ({ kind: "level", price: i })),
    });
    expect(read["BTC/USD"]).toEqual([
      { kind: "level", price: 97_000 },
      { kind: "trend", t1: 1, p1: 2, t2: 3, p2: 4 },
    ]);
    expect(read["ETH/USD"]).toBeUndefined();
    expect(read["BONK/USD"]).toHaveLength(MAX_DRAWINGS);
    expect(readDrawings(null)).toEqual({});
  });
});
