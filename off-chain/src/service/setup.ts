import { createServer, type Server } from "node:http";

// Before an instance exists there is no API to serve: the operator wallet
// waits for funds, then the instance is created. This stands in
// the API's place meanwhile and answers one question, what the service is
// waiting for, so the web app can open at once and show it. The contract is
// in docs/init-prompt.md (GET /v1/health).

export type SetupPhase = "funding" | "deploying";

/** What `GET /v1/health` answers while the service sets up its instance. */
export type SetupHealth = {
  ok: false;
  network: string;
  setup: {
    /** "funding": the operator wallet waits for SOL. "deploying": the instance is going on chain. */
    phase: SetupPhase;
    /** The operator wallet's address: where the SOL is sent. */
    address: string;
    /** Lamports, as decimal strings: what a deployment needs, and what the wallet holds. */
    needed: string;
    held: string;
    /** Where test SOL comes from. null where the service funds itself (a local validator). */
    faucet: string | null;
    /** The steps the deployment has finished, oldest first. */
    log: string[];
    /** What the service is doing now. */
    doing: string;
  };
};

/** How many lines of the deployment's report are kept for the app. */
const LOG_LINES = 12;

/**
 * What a deployment does next, from the step it has just reported (the lines
 * `deployInstance` and `seedVault` log, in that order).
 */
export function stepAfter(reported: string): string {
  if (reported.startsWith("USDC created")) return "Creating the market and its vault";
  if (reported.startsWith("Test token named")) return "Creating the market and its vault";
  if (reported.startsWith("Market initialised") || reported.startsWith("Market already")) {
    return "Giving the vault its first liquidity";
  }
  if (reported.startsWith("Vault seeded")) return "Starting the service";
  return "Working on the next step";
}

/** Where a setup stands. The service moves it along; the stand-in API reads it. */
export class Setup {
  phase: SetupPhase;
  held = 0n;
  private doing: string;
  private readonly lines: string[] = [];

  constructor(
    private readonly facts: {
      network: string;
      address: string;
      needed: bigint;
      faucet: string | null;
      phase: SetupPhase;
    },
  ) {
    this.phase = facts.phase;
    this.doing = facts.phase === "funding" ? "Waiting for the funds" : "Creating the test stablecoin";
  }

  /** The funds are there: the deployment starts. */
  deploy(): void {
    this.phase = "deploying";
    this.doing = "Creating the test stablecoin";
  }

  /** Keep a step the deployment reports as finished. */
  note(line: string): void {
    this.lines.push(line.trim());
    if (this.lines.length > LOG_LINES) this.lines.shift();
    this.doing = stepAfter(line.trim());
  }

  health(): SetupHealth {
    return {
      ok: false,
      network: this.facts.network,
      setup: {
        phase: this.phase,
        address: this.facts.address,
        needed: this.facts.needed.toString(),
        held: this.held.toString(),
        faucet: this.facts.faucet,
        log: [...this.lines],
        doing: this.doing,
      },
    };
  }
}

/**
 * The stand-in API: `GET /v1/health` says where the setup stands, and every
 * other route is answered 503 `SETTING_UP`.
 */
export function createSetupApi(setup: Setup): Server {
  return createServer((request, response) => {
    // Same origins as the API itself: the UI is served from another one.
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-headers", "content-type");
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }
    // Whatever is sent along is not read.
    request.resume();
    const url = new URL(request.url ?? "/", "http://localhost");
    const health = request.method === "GET" && url.pathname === "/v1/health";
    const body = health
      ? setup.health()
      : {
          error: {
            code: "SETTING_UP",
            message: "The service is still setting up its instance. GET /v1/health says what it is waiting for.",
          },
        };
    response.writeHead(health ? 200 : 503, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(body));
  });
}
