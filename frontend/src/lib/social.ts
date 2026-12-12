import type { FeedEvent, LeaderRow } from "../api/types";
import { toBig, usd } from "./money";

// Names, the feed and the leaderboard, as they are put on screen. The service
// owns all of it; what is here is wording, and the simulation's own copy of
// how a default name is made.

/** The text a profile change is signed over, as the service checks it. */
export function profileMessage(owner: string, issuedAt: number, avatar: string, name: string): string {
  return `SOLOPTION profile\n${owner}\n${issuedAt}\n${avatar}\n${name}`;
}

/** What a name may be: 2 to 20 letters, digits, spaces, dots, dashes, underscores. */
export function nameProblem(input: string): string | null {
  const name = input.replace(/\s+/g, " ").trim();
  if (name.length < 2) return "At least 2 characters";
  if (name.length > 20) return "At most 20 characters";
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(name)) return "Letters, digits, spaces, dots, dashes and underscores only";
  return null;
}

/** "Higher on BTC/USD", "won on SOL/USD", "added liquidity". */
export function feedLine(event: FeedEvent): { verb: string; detail: string; tone: "up" | "down" | "flat" } {
  const market = event.feed ?? "";
  switch (event.kind) {
    case "open":
      return {
        verb: event.side === "higher" ? "Higher" : "Lower",
        detail: `${market} · ${usd(toBig(event.stake))}`,
        tone: event.side === "higher" ? "up" : "down",
      };
    case "won":
      return { verb: "won", detail: `${usd(toBig(event.amount), { signed: true })} on ${market}`, tone: "up" };
    case "lost":
      return { verb: "lost", detail: `${usd(-toBig(event.stake), { signed: true })} on ${market}`, tone: "down" };
    case "tie":
      return { verb: "tied", detail: `${market} · stake back`, tone: "flat" };
    case "deposit":
      return { verb: "added", detail: `${usd(toBig(event.amount))} to the vault`, tone: "flat" };
  }
}

/** "now", "42s", "5m", "3h", "2d": how long ago, short. */
export function ago(t: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - t) / 1000));
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** Wins as a share of trades, "58%"; a dash with none. */
export function winRate(row: Pick<LeaderRow, "trades" | "wins">): string {
  return row.trades === 0 ? "–" : `${Math.round((row.wins * 100) / row.trades)}%`;
}

// ---- the simulation's copy of the service's defaults ----

export const AVATARS = [
  "🦊", "🦉", "🦦", "🐺", "🐯", "🐼", "🐨", "🦁", "🐸", "🐙", "🦄", "🐝",
  "🦅", "🐬", "🦈", "🐢", "🦜", "🐧", "🦋", "🐳", "🦔", "🐻", "🦖", "🐲",
];

const ANIMALS = [
  "Fox", "Owl", "Otter", "Wolf", "Tiger", "Panda", "Koala", "Lion", "Frog", "Octopus", "Unicorn", "Bee",
  "Eagle", "Dolphin", "Shark", "Turtle", "Parrot", "Penguin", "Butterfly", "Whale", "Hedgehog", "Bear", "Rex", "Dragon",
];

const ADJECTIVES = [
  "Swift", "Bold", "Calm", "Lucky", "Sharp", "Quiet", "Brave", "Clever", "Rapid", "Steady", "Sunny", "Misty",
  "Cosmic", "Golden", "Silver", "Crimson", "Jade", "Amber", "Neon", "Polar", "Solar", "Lunar", "Noble", "Witty",
];

/** The name and picture a key has before its owner chooses any. */
export function defaultProfile(owner: string): { name: string; avatar: string } {
  const byte = (i: number) => parseInt(owner.slice(i * 2, i * 2 + 2), 16) || 0;
  const animal = byte(1) % ANIMALS.length;
  return {
    name: `${ADJECTIVES[byte(0) % ADJECTIVES.length]} ${ANIMALS[animal]} ${10 + (byte(2) % 90)}`,
    avatar: AVATARS[animal]!,
  };
}
