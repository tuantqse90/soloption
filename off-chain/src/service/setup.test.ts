import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { createSetupApi, Setup, stepAfter } from "./setup.js";

const ADDRESS = "Ax7gsACnXADHAexXFeRmJFgKdbAtreZoFcZurkXJyUzZ";

function funding(): Setup {
  return new Setup({
    network: "devnet",
    address: ADDRESS,
    needed: 150_000_000n,
    faucet: "https://faucet.solana.com",
    phase: "funding",
  });
}

describe("a setup", () => {
  it("says what the operator wallet waits for", () => {
    const setup = funding();
    setup.held = 20_000_000n;
    expect(setup.health()).toEqual({
      ok: false,
      network: "devnet",
      setup: {
        phase: "funding",
        address: ADDRESS,
        needed: "150000000",
        held: "20000000",
        faucet: "https://faucet.solana.com",
        log: [],
        doing: "Waiting for the funds",
      },
    });
  });

  it("says what it is doing after each step the deployment reports", () => {
    const setup = funding();
    setup.deploy();
    const seen = [setup.health().setup.doing];
    for (const line of [
      "USDC created: D5zyhFvJ (2QbrES5X)",
      "Market initialised: config Gqxkv5vq, vault 813eWXWb (337uvCNE)",
      "Vault seeded with 50000 USDC in 2Ca974HN",
    ]) {
      setup.note(line);
      seen.push(setup.health().setup.doing);
    }
    expect(seen).toEqual([
      "Creating the test stablecoin",
      "Creating the market and its vault",
      "Giving the vault its first liquidity",
      "Starting the service",
    ]);
    expect(setup.health().setup.phase).toBe("deploying");
    expect(setup.health().setup.log).toHaveLength(3);
  });

  it("does not guess at a step it does not know", () => {
    expect(stepAfter("Something new in 1234")).toBe("Working on the next step");
  });

  it("is never taken for a service that is ready", () => {
    // Every client waits for `ok === true` before it calls anything else.
    expect(funding().health().ok).toBe(false);
  });

  it("keeps the last lines of the deployment's report", () => {
    const setup = funding();
    setup.deploy();
    for (let n = 1; n <= 15; n++) setup.note(`  step ${n}  `);
    const { log, phase } = setup.health().setup;
    expect(phase).toBe("deploying");
    expect(log).toHaveLength(12);
    expect(log[0]).toBe("step 4");
    expect(log[11]).toBe("step 15");
  });

  it("has no faucet to name on a local validator, which funds itself", () => {
    const setup = new Setup({ network: "localnet", address: ADDRESS, needed: 0n, faucet: null, phase: "deploying" });
    expect(setup.health().setup).toMatchObject({ phase: "deploying", needed: "0", faucet: null });
  });
});

describe("the stand-in API", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(setup: Setup): Promise<string> {
    const server = createSetupApi(setup);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    close = () => new Promise<void>((done) => server.close(() => done()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("answers /v1/health with where the setup stands, as it moves", async () => {
    const setup = funding();
    const url = await start(setup);

    const first = await fetch(`${url}/v1/health`);
    expect(first.status).toBe(200);
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    expect(await first.json()).toMatchObject({ ok: false, setup: { phase: "funding", held: "0" } });

    setup.held = 150_000_000n;
    setup.deploy();
    setup.note("USDC created: D5zyhFvJ (2QbrES5X)");
    expect(await (await fetch(`${url}/v1/health`)).json()).toMatchObject({
      ok: false,
      setup: {
        phase: "deploying",
        held: "150000000",
        log: ["USDC created: D5zyhFvJ (2QbrES5X)"],
        doing: "Creating the market and its vault",
      },
    });
  });

  it("answers every other route 503 SETTING_UP", async () => {
    const url = await start(funding());
    for (const [method, path] of [
      ["GET", "/v1/config"],
      ["POST", "/v1/trade"],
      ["POST", "/v1/health"],
      ["GET", "/"],
    ] as const) {
      const answer = await fetch(`${url}${path}`, method === "POST" ? { method, body: "{}" } : { method });
      expect(answer.status, `${method} ${path}`).toBe(503);
      expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("SETTING_UP");
    }
  });

  it("answers a preflight like the API does", async () => {
    const url = await start(funding());
    const answer = await fetch(`${url}/v1/health`, { method: "OPTIONS" });
    expect(answer.status).toBe(204);
    expect(answer.headers.get("access-control-allow-methods")).toContain("GET");
  });
});
