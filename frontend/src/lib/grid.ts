// Expiries sit on a fixed grid: a 3 minute trade ends at a multiple of 3
// minutes. Buying into a round closes `cutoff` seconds before it ends (the
// purchase time); a tap after that goes to the next round. The service decides
// the real expiry of a trade; this is the same rule, for what the screen shows
// before the tap.

/** The expiry (POSIX ms) a trade placed at `nowMs` gets. */
export function expiryFor(nowMs: number, durationSec: number, cutoffSec: number): number {
  const now = Math.floor(nowMs / 1000);
  return (Math.floor((now + cutoffSec) / durationSec) * durationSec + durationSec) * 1000;
}

/** When buying into the round that ends at `expiryMs` closes. */
export function purchaseEnd(expiryMs: number, cutoffSec: number): number {
  return expiryMs - cutoffSec * 1000;
}

/** `2:28`, `12:05`, `1:02:03`. Never negative. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s.toString().padStart(2, "0");
  return h > 0 ? `${h}:${m.toString().padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** `00:43`: minutes and seconds, both two digits. */
export function countdownPadded(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60).toString().padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`;
}

/** Local wall clock `14:24`. */
export function clock(ms: number, seconds = false): string {
  const d = new Date(ms);
  const hm = `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
  return seconds ? `${hm}:${d.getSeconds().toString().padStart(2, "0")}` : hm;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Dec 19, 14:02`. */
export function dayTime(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${clock(ms)}`;
}

/** `3 min`, `1 hour`, `7 days`. */
export function durationLabel(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86_400) {
    const h = Math.round(seconds / 3600);
    return h === 1 ? "1 hour" : `${h} hours`;
  }
  const d = Math.round(seconds / 86_400);
  return d === 1 ? "1 day" : `${d} days`;
}
