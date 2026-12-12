import type { ApiClient, Health, Setup } from "../api/types";
import { toBig } from "./money";

// The first run of a service on a public network: its operator wallet waits
// for test SOL, then the instance is deployed. The service says
// where that stands in its health answer; this is what the app makes of it.

/** The setup a health answer reports. null from a service that is ready, or from an answer that is neither. */
export function setupOf(health: Health): Setup | null {
  if (health.ok !== false) return null;
  const setup = health.setup as Partial<Setup> | null | undefined;
  if (typeof setup !== "object" || setup === null) return null;
  if (setup.phase !== "funding" && setup.phase !== "deploying") return null;
  if (typeof setup.address !== "string") return null;
  return {
    phase: setup.phase,
    address: setup.address,
    needed: typeof setup.needed === "string" ? setup.needed : "0",
    held: typeof setup.held === "string" ? setup.held : "0",
    faucet: typeof setup.faucet === "string" ? setup.faucet : null,
    log: Array.isArray(setup.log) ? setup.log.filter((line): line is string => typeof line === "string") : [],
    doing: typeof setup.doing === "string" ? setup.doing : "",
  };
}

/**
 * SOL of a lamports amount, to two decimals, rounded down: never more than is
 * there. `2`, `1.5`, `0.25`.
 */
export function wholeSol(lamports: string): string {
  const hundredths = toBig(lamports) / 10_000_000n;
  const frac = (hundredths % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return `${hundredths / 100n}${frac ? `.${frac}` : ""}`;
}

/** How much of what the deployment needs has arrived, from 0 to 1. */
export function fundedShare(setup: Setup): number {
  const needed = toBig(setup.needed);
  const held = toBig(setup.held);
  if (needed <= 0n || held >= needed) return 1;
  return held <= 0n ? 0 : Number((held * 1000n) / needed) / 1000;
}

/** "Solana Devnet", or "a local validator". */
export function networkLabel(network: string): string {
  return network === "localnet" ? "a local validator" : `Solana ${network.slice(0, 1).toUpperCase()}${network.slice(1)}`;
}

/** Set `stopped` to end a watch that is no longer wanted. */
export type Watch = { stopped: boolean };

/**
 * Ask the service where its setup stands until its API is there. `onChange`
 * gets every answer before that: the setup, or null when the service did not
 * answer that time (it is away for a moment when the API takes the place of
 * the setup's stand-in). Resolves true once the service is ready, false when
 * the watch was stopped first.
 */
export async function untilReady(
  api: Pick<ApiClient, "health">,
  onChange: (setup: Setup | null) => void,
  options: { everyMs: number; watch?: Watch; sleep?: (ms: number) => Promise<void> },
): Promise<boolean> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (;;) {
    let health: Health | null;
    try {
      health = await api.health();
    } catch {
      health = null;
    }
    if (options.watch?.stopped) return false;
    if (health?.ok === true) return true;
    onChange(health === null ? null : setupOf(health));
    await sleep(options.everyMs);
    if (options.watch?.stopped) return false;
  }
}
