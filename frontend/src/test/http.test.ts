import { afterEach, describe, expect, it, vi } from "vitest";

import { HttpClient, readDraft } from "../api/http";
import { ApiError } from "../api/types";

// The real client against a stubbed `fetch`: what it sends, and how it reads
// the service's errors. No service is started here.

type Call = { url: string; method: string; body: unknown; contentType: string | null };

function serve(answer: (call: Call) => { status: number; body: string }) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      contentType: init?.headers ? new Headers(init.headers).get("content-type") : null,
    };
    calls.push(call);
    const { status, body } = answer(call);
    return new Response(body, { status });
  });
  return calls;
}

/** A transaction id as Solana has them: a signature in base58. */
const TX = "5AGhsGMMthbAUi4QG6U7GUMZaSvG7ac38isfPXZ4D2cjCoUE465ioJjmk1Kizu72XYSnPtuR8VxjX1JFVJm4Gum5";

const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value) });

afterEach(() => vi.unstubAllGlobals());

describe("http client", () => {
  it("sends what the contract says, where it says", async () => {
    const calls = serve((call) =>
      call.url.endsWith("/v1/tx/build")
        ? json(200, { id: "b1", tx: "AQID", message: "AgM=", txHash: TX, expiresAt: 5, summary: {} })
        : json(200, { open: [], closed: [] }),
    );
    const api = new HttpClient("http://localhost:8787/");
    const owner = "FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z";
    await api.positions(owner);
    const built = await api.buildTx({
      action: "account.withdraw",
      params: { amount: "all" },
      wallet: { address: owner },
    });
    expect(built).toMatchObject({ id: "b1", message: "AgM=", txHash: TX });
    expect(calls[0]).toMatchObject({ url: `http://localhost:8787/v1/positions?owner=${owner}`, method: "GET", body: undefined });
    expect(calls[1]).toEqual({
      url: "http://localhost:8787/v1/tx/build",
      method: "POST",
      contentType: "application/json",
      body: { action: "account.withdraw", params: { amount: "all" }, wallet: { address: owner } },
    });
  });

  it("uses its own origin when given none, for the dev proxy", async () => {
    const calls = serve(() => json(200, { ok: true, network: "devnet", tip: { slot: 1, time: 2 } }));
    await new HttpClient("").health();
    expect(calls[0]?.url).toBe("/v1/health");
  });

  it("escapes what goes into a query", async () => {
    const calls = serve(() => json(200, { feed: "SOL/USD", points: [] }));
    await new HttpClient("").prices("SOL/USD", 600);
    expect(calls[0]?.url).toBe("/v1/prices?feed=SOL%2FUSD&seconds=600");
  });

  it("reads a 409 REBUILD with the draft to sign again", async () => {
    const draft = { id: "b7", tx: "AQID", message: "AgM=", txHash: TX, expiresAt: 1_765_540_900_000 };
    serve(() => json(409, { error: { code: "REBUILD", message: "The vault moved." }, draft }));
    const err = (await new HttpClient("").submitTx({ id: "b7", signatures: [] }).catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect([err.code, err.status, err.message]).toEqual(["REBUILD", 409, "The vault moved."]);
    // A transaction id is base58: its case is part of it and is kept.
    expect(err.draft).toEqual(draft);
  });

  it("reads the same answer from /v1/trade/sign", async () => {
    serve(() => json(409, { error: { code: "REBUILD", message: "m" }, draft: { id: "t3", tx: "AQID", message: "AgM=", txHash: TX, expiresAt: 9 } }));
    const err = (await new HttpClient("").tradeSign({ id: "t3", vkey: "00", signature: "00" }).catch((e: unknown) => e)) as ApiError;
    expect(err.draft?.id).toBe("t3");
  });

  it("reads a 410 QUOTE_EXPIRED, which carries no draft", async () => {
    serve(() => json(410, { error: { code: "QUOTE_EXPIRED", message: "Ask for a new quote." } }));
    const err = (await new HttpClient("").submitTx({ id: "b7", signatures: [] }).catch((e: unknown) => e)) as ApiError;
    expect([err.code, err.status, err.draft]).toEqual(["QUOTE_EXPIRED", 410, undefined]);
  });

  it("does not take a draft it cannot sign", () => {
    expect(readDraft(undefined)).toBeUndefined();
    // No message: nothing to sign.
    expect(readDraft({ id: "b1", tx: "AQID", txHash: TX, expiresAt: 1 })).toBeUndefined();
    expect(readDraft({ id: "b1", tx: "AQID", message: "", txHash: TX, expiresAt: 1 })).toBeUndefined();
    expect(readDraft({ id: "b1", tx: "AQID", message: "not base64!", txHash: TX })).toBeUndefined();
    // An id that is not base58 (0, O, I and l are not in it).
    expect(readDraft({ id: "b1", tx: "AQID", message: "AgM=", txHash: "0OIl" })).toBeUndefined();
    expect(readDraft({ id: 1, tx: "AQID", message: "AgM=", txHash: TX })).toBeUndefined();
    expect(readDraft({ id: "b1", tx: "AQID", message: "AgM=", txHash: TX })).toEqual({
      id: "b1",
      tx: "AQID",
      message: "AgM=",
      txHash: TX,
      expiresAt: 0,
    });
  });

  it("names an error that is not the service's own", async () => {
    serve(() => ({ status: 502, body: "<html>Bad gateway</html>" }));
    const err = (await new HttpClient("").config().catch((e: unknown) => e)) as ApiError;
    expect([err.code, err.status]).toEqual(["HTTP_502", 502]);
  });

  it("says so when nothing answers", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const err = (await new HttpClient("http://localhost:1").health().catch((e: unknown) => e)) as ApiError;
    expect([err.code, err.status]).toEqual(["UNREACHABLE", 0]);
  });
});
