import type { Feed, PayoutSchedule } from "../api/types";
import { usdShort } from "./money";

// What a win pays follows a market's volume (the stakes of its last hour).
// The words the ticket, the Vault page and the welcome page put on that.

/** `92` for 9200 basis points, `92.5` for 9250. */
export function percent(bps: number): string {
  const value = bps / 100;
  return Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1);
}

/** The two lines under the ticket's profit: what was traded, and what more of it brings. */
export function volumeLines(feed: Pick<Feed, "volume" | "next"> | undefined): [string, string] | null {
  if (feed === undefined || feed.volume === undefined) return null;
  const traded = usdShort(feed.volume) + " traded this hour";
  if (feed.next === null || feed.next === undefined) return [traded, "the top rate"];
  return [traded, "+" + percent(feed.next.payoutBps) + "% from " + usdShort(feed.next.volume)];
}

/** The same in one line, for the phone. */
export function volumeLine(feed: Pick<Feed, "volume" | "next"> | undefined): string | null {
  const lines = volumeLines(feed);
  if (lines === null) return null;
  return feed?.next ? lines[1] + " traded this hour" : lines[0] + ": " + lines[1];
}

/**
 * The lowest and highest rate a win can pay: the schedule's two ends, or the
 * markets' own rates on a service that has no schedule.
 */
export function payoutEnds(feeds: { payoutBps: number }[], schedule?: PayoutSchedule): { lo: number; hi: number } | null {
  if (schedule !== undefined) return { lo: schedule.quietBps, hi: schedule.busyBps };
  if (feeds.length === 0) return null;
  const all = feeds.map((f) => f.payoutBps);
  return { lo: Math.min(...all), hi: Math.max(...all) };
}

/** `90 to 95%`: what a win pays, as a part of the stake. */
export function payoutRange(feeds: { payoutBps: number }[], schedule?: PayoutSchedule): string {
  const ends = payoutEnds(feeds, schedule);
  if (ends === null) return "less than 100%";
  return ends.lo === ends.hi ? percent(ends.lo) + "%" : percent(ends.lo) + " to " + percent(ends.hi) + "%";
}

/** `$2.50 to $5`: what the vault keeps on average of every $100 staked, at even odds. */
export function edgeRange(feeds: { payoutBps: number }[], schedule?: PayoutSchedule): string {
  const ends = payoutEnds(feeds, schedule);
  if (ends === null) return "a few dollars";
  // Half the trades are lost (+100), half are won (-payout): the mean of the two, per $100.
  const edge = (bps: number) => (10_000 - bps) / 200;
  const money = (v: number) => "$" + (Number.isInteger(v) ? v.toFixed(0) : v.toFixed(2));
  const lo = edge(ends.hi);
  const hi = edge(ends.lo);
  return lo === hi ? money(lo) : money(lo) + " to " + money(hi);
}

/** How the rate follows volume, in a sentence. Null when the service has no schedule. */
export function scheduleLine(schedule: PayoutSchedule | undefined): string | null {
  if (schedule === undefined || schedule.busyBps <= schedule.quietBps) return null;
  const hours = schedule.windowMs / 3_600_000;
  const window = hours === 1 ? "hour" : (Number.isInteger(hours) ? String(hours) : hours.toFixed(1)) + " hours";
  return (
    percent(schedule.quietBps) +
    "% on a quiet market, up to " +
    percent(schedule.busyBps) +
    "% once " +
    usdShort(schedule.fullVolume) +
    " was traded on it in the last " +
    window
  );
}

/** `$0.50`: the protocol's fee on $100 staked. */
export function feePer100(feeBps: number): string {
  const v = feeBps / 100;
  return "$" + (Number.isInteger(v) ? v.toFixed(0) : v.toFixed(2));
}

/**
 * `$2 to $4.50`: what is left for the vault's providers of every $100 staked
 * at even odds, once the protocol's fee is taken out of the margin.
 */
export function netEdgeRange(feeds: { payoutBps: number }[], schedule: PayoutSchedule | undefined, feeBps: number): string {
  const ends = payoutEnds(feeds, schedule);
  if (ends === null) return "the rest";
  const net = (bps: number) => (10_000 - bps) / 200 - feeBps / 100;
  const money = (v: number) => (v < 0 ? "-$" : "$") + (Number.isInteger(v) ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(2));
  const lo = net(ends.hi);
  const hi = net(ends.lo);
  return lo === hi ? money(lo) : money(lo) + " to " + money(hi);
}
