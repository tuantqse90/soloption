// What a win pays, by how busy a market is.
//
// A win pays less than the stake, and that margin is what the vault lives on.
// How thin it can be depends on how much is traded. Over a few trades the
// vault's result is mostly luck, and a wide margin is what keeps its providers
// ahead. Over many, the same margin adds up faster than the luck does, and
// part of it can go back to the traders. So a market pays its lowest rate
// while it is quiet and steps up as the stakes of the last hour add up.
//
// This is the operator's quote and nothing more. The validator holds every
// reserve to the band in the Settings (`payout_min_bps`..`payout_max_bps`);
// where in the band a quote falls is decided here, off chain.

export type PayoutSchedule = {
  /** What a win pays on a quiet market, in basis points of the stake. */
  quietBps: number;
  /** What it pays on a busy one. */
  busyBps: number;
  /** One step up, in basis points. */
  stepBps: number;
  /** The stakes of the window at which a market pays `busyBps`, in base units. */
  fullVolume: bigint;
  /** How far back the stakes are counted. */
  windowMs: number;
};

const TUSD = 1_000_000n;

/** 90% while quiet, a point more for every 200 tUSD of the last hour, 95% from 1,000. */
export const DEFAULT_SCHEDULE: PayoutSchedule = {
  quietBps: 9_000,
  busyBps: 9_500,
  stepBps: 100,
  fullVolume: 1_000n * TUSD,
  windowMs: 3_600_000,
};

/** A market's rate now, and what would raise it. */
export type Payout = {
  payoutBps: number;
  /** The stakes of the window. */
  volume: bigint;
  /** The next step up and the volume it takes, or null at the top. */
  next: { payoutBps: number; volume: bigint } | null;
};

/** How many steps lie between quiet and busy. */
export function stepsOf(schedule: PayoutSchedule): number {
  if (schedule.stepBps <= 0 || schedule.busyBps <= schedule.quietBps) return 0;
  return Math.ceil((schedule.busyBps - schedule.quietBps) / schedule.stepBps);
}

/** The steps a volume has reached. */
function reached(schedule: PayoutSchedule, volume: bigint): number {
  const steps = stepsOf(schedule);
  if (steps === 0 || schedule.fullVolume <= 0n) return steps;
  if (volume <= 0n) return 0;
  const done = (volume * BigInt(steps)) / schedule.fullVolume;
  return done >= BigInt(steps) ? steps : Number(done);
}

/** What a win pays on a market that traded `volume` in the window. */
export function payoutAt(schedule: PayoutSchedule, volume: bigint): number {
  const steps = stepsOf(schedule);
  if (steps === 0) return Math.max(schedule.quietBps, schedule.busyBps);
  const at = reached(schedule, volume);
  return at >= steps ? schedule.busyBps : schedule.quietBps + at * schedule.stepBps;
}

/** The rate, the volume, and the next step. */
export function payoutOf(schedule: PayoutSchedule, volume: bigint): Payout {
  const steps = stepsOf(schedule);
  const at = reached(schedule, volume);
  const payoutBps = payoutAt(schedule, volume);
  if (at >= steps) return { payoutBps, volume, next: null };
  const upTo = at + 1;
  // The least volume whose step count is `upTo`: rounded up.
  const needed = (schedule.fullVolume * BigInt(upTo) + BigInt(steps) - 1n) / BigInt(steps);
  return {
    payoutBps,
    volume,
    next: {
      payoutBps: upTo >= steps ? schedule.busyBps : schedule.quietBps + upTo * schedule.stepBps,
      volume: needed,
    },
  };
}

/** Keep a rate inside the band the validator allows. */
export function withinBand(bps: number, minBps: number, maxBps: number): number {
  return Math.min(Math.max(bps, minBps), maxBps);
}

/** The states of a trade whose opening transaction is in a block. */
const ON_CHAIN = new Set(["open", "settling", "won", "lost", "tie", "refunded"]);

/**
 * The stakes of the window, by market. A trade counts once its transaction is
 * in a block: a quote nobody signed, or a transaction that never landed, moves
 * no rate.
 */
export function volumes(
  trades: Iterable<{ feed: string; stake: string; openedAt: number; state: string }>,
  now: number,
  windowMs: number,
): Map<string, bigint> {
  const total = new Map<string, bigint>();
  for (const trade of trades) {
    if (!ON_CHAIN.has(trade.state)) continue;
    if (trade.openedAt > now || trade.openedAt <= now - windowMs) continue;
    total.set(trade.feed, (total.get(trade.feed) ?? 0n) + BigInt(trade.stake));
  }
  return total;
}

/**
 * A schedule from the environment: `PAYOUT_QUIET_BPS`, `PAYOUT_BUSY_BPS` and
 * `PAYOUT_FULL_VOLUME` (in tUSD). What is not set keeps its default.
 */
export function scheduleFromEnv(env: NodeJS.ProcessEnv = process.env): PayoutSchedule {
  const number = (key: string, fallback: number): number => {
    const text = (env[key] ?? "").trim();
    if (text === "") return fallback;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} is a number, 0 or more`);
    return Math.floor(value);
  };
  const quietBps = number("PAYOUT_QUIET_BPS", DEFAULT_SCHEDULE.quietBps);
  const busyBps = number("PAYOUT_BUSY_BPS", DEFAULT_SCHEDULE.busyBps);
  if (busyBps < quietBps) throw new Error("PAYOUT_BUSY_BPS is at least PAYOUT_QUIET_BPS");
  return {
    ...DEFAULT_SCHEDULE,
    quietBps,
    busyBps,
    fullVolume: BigInt(number("PAYOUT_FULL_VOLUME", Number(DEFAULT_SCHEDULE.fullVolume / TUSD))) * TUSD,
  };
}
