// How the vault has done, for the people who put money in it: the share price
// over a window on a yearly scale (the APY), and what the last day's trades
// left it. Both are read off what happened; neither is a promise.

/** The share price at a moment (POSIX ms). */
export type Sample = [t: number, sharePrice: number];

/** The APY looks back this far, or to the first sample when the vault is younger. */
export const APY_WINDOW_MS = 7 * 86_400_000;
/** One sample is kept per this long. */
export const SAMPLE_EVERY_MS = 600_000;
/** Samples older than this are dropped. */
export const KEEP_SAMPLES_MS = 31 * 86_400_000;
/**
 * A window shorter than this says nothing on a yearly scale: a few hours of
 * small trades, compounded to a year, read as thousands of percent.
 */
export const MIN_WINDOW_MS = 86_400_000;
/** A yearly figure is not reported above this (999,900%). */
export const MAX_APY = 9_999;

const YEAR_MS = 365 * 86_400_000;
const DAY_MS = 86_400_000;

export type VaultPerformance = {
  /** Where the window starts (POSIX ms): seven days back, or the first sample. */
  since: number;
  /** The share price there. */
  sharePriceThen: number;
  /** The share price's change over the window, as a fraction. */
  change: number;
  /** That change compounded to a year. Null while the window is under a day. */
  apy: number | null;
};

/** What the trades that ended in the last 24 hours left the vault. */
export type VaultDay = {
  trades: number;
  /** Everything staked in them. */
  staked: string;
  /** Stakes of losing trades: the vault kept them. */
  kept: string;
  /** What the vault added to winning trades' stakes. */
  paid: string;
  /** What the vault set aside for the protocol on them: its fee on every stake. */
  fees: string;
};

/**
 * Note the share price. At most one sample per `SAMPLE_EVERY_MS` is kept and
 * old ones are dropped. Returns whether the list changed.
 */
export function addSample(samples: Sample[], t: number, price: number): boolean {
  if (!(price > 0) || !Number.isFinite(price)) return false;
  const last = samples[samples.length - 1];
  if (last !== undefined && t - last[0] < SAMPLE_EVERY_MS) return false;
  samples.push([t, price]);
  // Keep one sample from before the cut, so the oldest window still has a start.
  while (samples.length > 2 && samples[1]![0] < t - KEEP_SAMPLES_MS) samples.shift();
  return true;
}

/** Samples as read from a file: pairs of positive numbers, in time order. */
export function readSamples(raw: unknown): Sample[] {
  if (!Array.isArray(raw)) return [];
  const out: Sample[] = [];
  for (const item of raw) {
    if (!Array.isArray(item)) continue;
    const [t, price] = item as unknown[];
    if (typeof t !== "number" || typeof price !== "number") continue;
    if (!Number.isFinite(t) || !(price > 0) || !Number.isFinite(price)) continue;
    if (out.length > 0 && t <= out[out.length - 1]![0]) continue;
    out.push([t, price]);
  }
  return out;
}

/**
 * The share price now against where it was seven days ago, or at the first
 * sample when there are fewer days than that. Null with no sample to compare.
 */
export function performanceOf(samples: readonly Sample[], now: number, price: number): VaultPerformance | null {
  const first = samples[0];
  if (first === undefined || !(price > 0)) return null;
  const from = now - APY_WINDOW_MS;
  let start = first;
  for (const sample of samples) {
    if (sample[0] > from) break;
    start = sample;
  }
  const [since, then] = start;
  const span = now - since;
  if (span <= 0 || !(then > 0)) return null;
  const ratio = price / then;
  const apy = span >= MIN_WINDOW_MS ? Math.min(Math.pow(ratio, YEAR_MS / span) - 1, MAX_APY) : null;
  return { since, sharePriceThen: then, change: ratio - 1, apy };
}

/**
 * Add up the trades that ended in the 24 hours before `now`. `feeBps`: the
 * protocol's fee on a stake, at the rate in force now; the vault set that
 * much aside for the protocol on each of them, whatever its outcome.
 */
export function dayOf(
  positions: Iterable<{ state: string; stake: string; reserve: string; expiry: number }>,
  now: number,
  feeBps = 0,
): VaultDay {
  let trades = 0;
  let staked = 0n;
  let kept = 0n;
  let paid = 0n;
  let fees = 0n;
  for (const p of positions) {
    if (p.expiry > now || p.expiry <= now - DAY_MS) continue;
    if (p.state !== "won" && p.state !== "lost" && p.state !== "tie") continue;
    trades++;
    staked += BigInt(p.stake);
    if (p.state === "lost") kept += BigInt(p.stake);
    if (p.state === "won") paid += BigInt(p.reserve);
    fees += (BigInt(p.stake) * BigInt(feeBps)) / 10_000n;
  }
  return {
    trades,
    staked: staked.toString(),
    kept: kept.toString(),
    paid: paid.toString(),
    fees: fees.toString(),
  };
}
