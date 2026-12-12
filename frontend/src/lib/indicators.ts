// Technical indicators over candles. Every function returns one value per
// candle, null until enough candles lie behind it, so a line can be drawn
// against the same time axis as the candles it was computed from.

export type Line = (number | null)[];

function empty(length: number): Line {
  return new Array<number | null>(length).fill(null);
}

/** Simple moving average: the mean of the last `period` values. */
export function sma(values: number[], period: number): Line {
  const out = empty(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Exponential moving average, seeded with the mean of the first `period` values. */
export function ema(values: number[], period: number): Line {
  const out = empty(values.length);
  if (values.length < period) return out;
  let previous = 0;
  for (let i = 0; i < period; i++) previous += values[i]!;
  previous /= period;
  out[period - 1] = previous;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    previous = values[i]! * k + previous * (1 - k);
    out[i] = previous;
  }
  return out;
}

/** Bollinger Bands: a moving average and `width` standard deviations either side. */
export function bollinger(values: number[], period: number, width: number): { mid: Line; upper: Line; lower: Line } {
  const mid = sma(values, period);
  const upper = empty(values.length);
  const lower = empty(values.length);
  for (let i = period - 1; i < values.length; i++) {
    const mean = mid[i]!;
    let squares = 0;
    for (let j = i - period + 1; j <= i; j++) squares += (values[j]! - mean) ** 2;
    const deviation = Math.sqrt(squares / period);
    upper[i] = mean + width * deviation;
    lower[i] = mean - width * deviation;
  }
  return { mid, upper, lower };
}

/** Relative Strength Index (Wilder's smoothing), 0 to 100. */
export function rsi(values: number[], period: number): Line {
  const out = empty(values.length);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i]! - values[i - 1]!;
    if (change > 0) gain += change;
    else loss -= change;
  }
  gain /= period;
  loss /= period;
  const index = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = index();
  for (let i = period + 1; i < values.length; i++) {
    const change = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = index();
  }
  return out;
}

/** MACD: the gap between a fast and a slow EMA, its own EMA (the signal), and their difference. */
export function macd(values: number[], fast: number, slow: number, signal: number): { macd: Line; signal: Line; hist: Line } {
  const quick = ema(values, fast);
  const calm = ema(values, slow);
  const line = empty(values.length);
  const defined: number[] = [];
  let first = -1;
  for (let i = 0; i < values.length; i++) {
    const a = quick[i];
    const b = calm[i];
    if (a === null || a === undefined || b === null || b === undefined) continue;
    if (first < 0) first = i;
    line[i] = a - b;
    defined.push(a - b);
  }
  const smoothed = ema(defined, signal);
  const signalLine = empty(values.length);
  const hist = empty(values.length);
  for (let j = 0; j < smoothed.length; j++) {
    const s = smoothed[j];
    if (s === null || s === undefined) continue;
    signalLine[first + j] = s;
    hist[first + j] = defined[j]! - s;
  }
  return { macd: line, signal: signalLine, hist };
}

/** Stochastic oscillator: where the close sits in the range of the last `period` candles (%K), and its mean (%D). */
export function stochastic(
  high: number[],
  low: number[],
  close: number[],
  period: number,
  smooth: number,
): { k: Line; d: Line } {
  const k = empty(close.length);
  const defined: number[] = [];
  for (let i = period - 1; i < close.length; i++) {
    let top = -Infinity;
    let bottom = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (high[j]! > top) top = high[j]!;
      if (low[j]! < bottom) bottom = low[j]!;
    }
    const value = top === bottom ? 50 : ((close[i]! - bottom) / (top - bottom)) * 100;
    k[i] = value;
    defined.push(value);
  }
  const mean = sma(defined, smooth);
  const d = empty(close.length);
  for (let j = 0; j < mean.length; j++) {
    const value = mean[j];
    if (value !== null && value !== undefined) d[period - 1 + j] = value;
  }
  return { k, d };
}

// ------------------------------------------------------------- settings

/** What a trader has switched on, and with which numbers. */
export type IndicatorSettings = {
  sma: { on: boolean; period: number };
  ema: { on: boolean; period: number };
  bb: { on: boolean; period: number; width: number };
  rsi: { on: boolean; period: number };
  macd: { on: boolean; fast: number; slow: number; signal: number };
  stoch: { on: boolean; period: number; smooth: number };
};

export type IndicatorId = keyof IndicatorSettings;

export const INDICATOR_DEFAULTS: IndicatorSettings = {
  sma: { on: true, period: 9 },
  ema: { on: false, period: 21 },
  bb: { on: false, period: 20, width: 2 },
  rsi: { on: false, period: 14 },
  macd: { on: false, fast: 12, slow: 26, signal: 9 },
  stoch: { on: false, period: 14, smooth: 3 },
};

/** The parameters of each indicator a trader can change, with their limits. */
export const INDICATOR_FIELDS: {
  [K in IndicatorId]: { key: Exclude<keyof IndicatorSettings[K], "on">; label: string; min: number; max: number; step?: number }[];
} = {
  sma: [{ key: "period", label: "Period", min: 2, max: 200 }],
  ema: [{ key: "period", label: "Period", min: 2, max: 200 }],
  bb: [
    { key: "period", label: "Period", min: 2, max: 200 },
    { key: "width", label: "Deviations", min: 0.5, max: 5, step: 0.5 },
  ],
  rsi: [{ key: "period", label: "Period", min: 2, max: 100 }],
  macd: [
    { key: "fast", label: "Fast", min: 2, max: 100 },
    { key: "slow", label: "Slow", min: 3, max: 200 },
    { key: "signal", label: "Signal", min: 2, max: 100 },
  ],
  stoch: [
    { key: "period", label: "Period", min: 2, max: 100 },
    { key: "smooth", label: "Smoothing", min: 1, max: 50 },
  ],
};

export const INDICATOR_INFO: { id: IndicatorId; name: string; short: string; about: string; place: "chart" | "below" }[] = [
  { id: "sma", name: "Moving average", short: "MA", about: "The mean of the last closes", place: "chart" },
  { id: "ema", name: "Exponential moving average", short: "EMA", about: "A mean that leans on recent closes", place: "chart" },
  { id: "bb", name: "Bollinger Bands", short: "BB", about: "A moving average and a band of deviations around it", place: "chart" },
  { id: "rsi", name: "RSI", short: "RSI", about: "Strength of recent rises against falls, 0 to 100", place: "below" },
  { id: "macd", name: "MACD", short: "MACD", about: "A fast average minus a slow one, with its signal line", place: "below" },
  { id: "stoch", name: "Stochastic", short: "Stoch", about: "Where the close sits in the recent range, 0 to 100", place: "below" },
];

/** Settings read back from storage: unknown shapes fall back to the defaults, numbers stay within their limits. */
export function readIndicators(raw: unknown): IndicatorSettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = structuredClone(INDICATOR_DEFAULTS) as Record<string, Record<string, number | boolean>>;
  for (const id of Object.keys(INDICATOR_DEFAULTS) as IndicatorId[]) {
    const saved = source[id];
    if (!saved || typeof saved !== "object") continue;
    const values = saved as Record<string, unknown>;
    const target = out[id]!;
    if (typeof values.on === "boolean") target.on = values.on;
    for (const field of INDICATOR_FIELDS[id]) {
      const value = Number(values[field.key as string]);
      if (Number.isFinite(value)) target[field.key as string] = clampField(field, value);
    }
  }
  const settings = out as unknown as IndicatorSettings;
  // A slow average shorter than the fast one would turn MACD upside down.
  if (settings.macd.slow <= settings.macd.fast) settings.macd.slow = settings.macd.fast + 1;
  return settings;
}

export function clampField(field: { min: number; max: number; step?: number }, value: number): number {
  const stepped = field.step ? Math.round(value / field.step) * field.step : Math.round(value);
  return Math.min(field.max, Math.max(field.min, stepped));
}

/** `MA 9`, `BB 20, 2`, `MACD 12, 26, 9`. */
export function indicatorLabel(id: IndicatorId, settings: IndicatorSettings): string {
  const info = INDICATOR_INFO.find((i) => i.id === id)!;
  const values = settings[id] as Record<string, number | boolean>;
  return `${info.short} ${INDICATOR_FIELDS[id].map((f) => values[f.key as string]).join(", ")}`;
}
