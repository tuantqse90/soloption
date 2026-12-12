import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { request } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApi } from "./api.js";
import type { Service } from "./service.js";

// The HTTP layer on its own: a stand-in service, a real socket.

const points = Array.from({ length: 2_000 }, (_, i) => [1_797_000_000_000 + i * 1000, 47_500 + (i % 7)]);
const service = {
  health: () => ({ ok: true }),
  prices: (feed: string, seconds: number) => ({ feed, seconds, points }),
} as unknown as Service;

/** A plain request, so the answer's bytes are seen as they were sent. */
function get(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
    (resolve, reject) => {
      const call = request({ host: "127.0.0.1", port, path, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }),
        );
      });
      call.on("error", reject);
      call.end();
    },
  );
}

describe("the API's answers", () => {
  const server = createApi(service);
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

  it("compresses a long answer for a client that takes gzip", async () => {
    const path = "/v1/prices?feed=BTC/USD&seconds=21600";
    const packed = await get(port, path, { "accept-encoding": "gzip, deflate, br" });
    expect(packed.status).toBe(200);
    expect(packed.headers["content-encoding"]).toBe("gzip");
    expect(packed.headers["vary"]).toBe("accept-encoding");
    const plain = await get(port, path);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(packed.body.length).toBeLessThan(plain.body.length / 4);
    expect(gunzipSync(packed.body).toString("utf-8")).toBe(plain.body.toString("utf-8"));
    expect(JSON.parse(plain.body.toString("utf-8"))).toMatchObject({ feed: "BTC/USD", seconds: 21_600 });
  });

  it("sends a short answer as it is", async () => {
    const answer = await get(port, "/v1/health", { "accept-encoding": "gzip" });
    expect(answer.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(answer.body.toString("utf-8"))).toEqual({ ok: true });
    // The app may be served from another origin.
    expect(answer.headers["access-control-allow-origin"]).toBe("*");
  });
});
