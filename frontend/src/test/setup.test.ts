import { describe, expect, it } from "vitest";

import type { Health, Setup } from "../api/types";
import { fundedShare, networkLabel, setupOf, untilReady, wholeSol } from "../lib/setup";

// What the app makes of a service that answers but is still setting up its
// instance: the first run on a public network.

const ADDRESS = "FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z";

const funding = (held: string): Setup => ({
  phase: "funding",
  address: ADDRESS,
  needed: "2000000000",
  held,
  faucet: "https://faucet.solana.com",
  log: [],
  doing: "Waiting for the funds",
});
const waiting = (setup: Setup): Health => ({ ok: false, network: "devnet", setup });
const READY: Health = { ok: true, network: "devnet", tip: { slot: 1, time: 1 } };

describe("the setup in a health answer", () => {
  it("is read from a service that is setting up", () => {
    expect(setupOf(waiting(funding("0")))).toEqual(funding("0"));
  });

  it("is not there once the service is ready", () => {
    expect(setupOf(READY)).toBeNull();
  });

  it("is not read from an answer that is neither", () => {
    // An older service, or something else on the port: no setup to show.
    expect(setupOf({ ok: false } as unknown as Health)).toBeNull();
    expect(setupOf({ ok: false, network: "devnet", setup: { phase: "resting" } } as unknown as Health)).toBeNull();
    expect(setupOf({ ok: false, network: "devnet", setup: { phase: "funding" } } as unknown as Health)).toBeNull();
  });

  it("fills in what an answer leaves out", () => {
    const bare = { ok: false, network: "localnet", setup: { phase: "deploying", address: ADDRESS, log: ["a", 1] } };
    expect(setupOf(bare as unknown as Health)).toEqual({
      phase: "deploying",
      address: ADDRESS,
      needed: "0",
      held: "0",
      faucet: null,
      log: ["a"],
      doing: "",
    });
  });
});

describe("what has arrived", () => {
  it("is counted in SOL to two decimals, rounded down", () => {
    expect(wholeSol("2000000000")).toBe("2");
    expect(wholeSol("1999999999")).toBe("1.99");
    expect(wholeSol("1500000000")).toBe("1.5");
    expect(wholeSol("250000000")).toBe("0.25");
    expect(wholeSol("9999999")).toBe("0");
    expect(wholeSol("0")).toBe("0");
    expect(wholeSol("not a number")).toBe("0");
  });

  it("is a share of what the deployment needs", () => {
    expect(fundedShare(funding("0"))).toBe(0);
    expect(fundedShare(funding("1000000000"))).toBe(0.5);
    expect(fundedShare(funding("2000000000"))).toBe(1);
    expect(fundedShare(funding("100000000000"))).toBe(1);
  });

  it("is all of it where nothing is needed", () => {
    // A local validator funds its own operator.
    expect(fundedShare({ ...funding("0"), needed: "0" })).toBe(1);
  });
});

describe("the network's name", () => {
  it("is spelled out", () => {
    expect(networkLabel("devnet")).toBe("Solana Devnet");
    expect(networkLabel("mainnet")).toBe("Solana Mainnet");
    expect(networkLabel("localnet")).toBe("a local validator");
  });
});

describe("waiting for the service", () => {
  /** A service that gives these answers in turn; an Error is a request that failed. */
  function scripted(answers: (Health | Error)[]) {
    let asked = 0;
    return {
      api: {
        async health(): Promise<Health> {
          const answer = answers[Math.min(asked++, answers.length - 1)]!;
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
      asked: () => asked,
    };
  }
  const sleep = async () => {};

  it("follows the setup until the API is there", async () => {
    const deploying: Setup = {
      ...funding("150000000"),
      phase: "deploying",
      log: ["Settings launched in f7ac3dcc"],
      doing: "Creating the market",
    };
    const { api, asked } = scripted([
      waiting(funding("0")),
      waiting(funding("150000000")),
      waiting(deploying),
      // The API takes the stand-in's place: nobody answers for a moment.
      new Error("unreachable"),
      READY,
    ]);
    const seen: (Setup | null)[] = [];
    const ready = await untilReady(api, (setup) => seen.push(setup), { everyMs: 3000, sleep });
    expect(ready).toBe(true);
    expect(asked()).toBe(5);
    expect(seen).toEqual([funding("0"), funding("150000000"), deploying, null]);
  });

  it("waits as long as asked between two questions", async () => {
    const { api } = scripted([waiting(funding("0")), READY]);
    const waits: number[] = [];
    await untilReady(api, () => {}, { everyMs: 3000, sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([3000]);
  });

  it("stops when it is no longer wanted", async () => {
    const { api, asked } = scripted([waiting(funding("0"))]);
    const watch = { stopped: false };
    const seen: (Setup | null)[] = [];
    const ready = await untilReady(
      api,
      (setup) => {
        seen.push(setup);
        if (seen.length === 2) watch.stopped = true;
      },
      { everyMs: 3000, watch, sleep },
    );
    expect(ready).toBe(false);
    expect(asked()).toBe(2);
  });

  it("does not report an answer that came after it was stopped", async () => {
    const watch = { stopped: false };
    const api = {
      async health(): Promise<Health> {
        watch.stopped = true;
        return waiting(funding("0"));
      },
    };
    const seen: (Setup | null)[] = [];
    expect(await untilReady(api, (setup) => seen.push(setup), { everyMs: 3000, watch, sleep })).toBe(false);
    expect(seen).toEqual([]);
  });
});
