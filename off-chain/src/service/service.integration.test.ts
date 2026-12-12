import { describe, expect, it } from "vitest";

import { loadEnv, readEnvFiles } from "../node.js";
import { FEEDS, SimSource } from "../oracle/source.js";
import { smoke } from "../smoke.js";
import { serve } from "./run.js";

// The whole operator service against the real program, on a local validator:
// it creates the market when there is none, serves the API, and a player
// plays a full session over HTTP only (faucet, one-tap trades, settlement,
// the vault and its withdrawal notice). Runs when RPC_URL points at a local
// validator (`just -f ../localnet/Justfile test`), and is skipped otherwise.

readEnvFiles();
const RPC_URL = (process.env.RPC_URL ?? "").trim();

describe.skipIf(RPC_URL === "")("the operator service on a local validator", () => {
  it("serves a whole session: gasless one-tap trades, settlement by signed price, the vault", async () => {
    const env = loadEnv();
    if (!env.ok) throw new Error(`Environment: ${env.missing.join(", ")}`);
    const lines: string[] = [];
    const running = await serve(env.env, {
      port: 0,
      priceSource: new SimSource(FEEDS, 11),
      durations: [{ seconds: 60, cutoff: 25 }],
      log: (line) => lines.push(line),
    });
    try {
      const config = (await (await fetch(`${running.url}/v1/config`)).json()) as {
        network: string;
        feeds: unknown[];
        faucet: { sol: null };
      };
      expect(config.network).toBe("localnet");
      expect(config.feeds).toHaveLength(FEEDS.length);
      // Nobody but the operator pays fees: the faucet gives no SOL.
      expect(config.faucet.sol).toBeNull();

      const played: string[] = [];
      await smoke(running.url, { trades: 4, wait: true, log: (line) => played.push(line) });
      expect(played.at(-1)).toBe("OK");
      // Four positions, three to a settlement: the keeper sent at least two.
      expect(lines.filter((line) => line.startsWith("Settling")).length).toBeGreaterThanOrEqual(2);
      expect(lines.some((line) => line.startsWith("Paying 1 withdrawal"))).toBe(true);
      const health = (await (await fetch(`${running.url}/v1/health`)).json()) as { settlement: { late: number } };
      expect(health.settlement.late).toBe(0);
    } finally {
      await running.stop();
    }
  }, 300_000);
});
