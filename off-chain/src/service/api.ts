import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gzip } from "node:zlib";

import { addressOf, ApiError, ownerOf, type Service } from "./service.js";

// The HTTP face of the operator service: JSON in, JSON out, and one
// server-sent event stream. The contract is in docs/init-prompt.md.

const MAX_BODY = 2_000_000;
/**
 * An answer longer than this is compressed for a client that takes gzip: six
 * hours of prices are half a megabyte as text, and a sixth of that packed.
 */
const GZIP_FROM = 4_096;

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  const plain = () => {
    response.writeHead(status, headers);
    response.end(text);
  };
  const accepted = String(response.req.headers["accept-encoding"] ?? "");
  if (text.length < GZIP_FROM || !/\bgzip\b/.test(accepted)) return plain();
  gzip(text, (error, packed) => {
    if (error) return plain();
    response.writeHead(status, { ...headers, "content-encoding": "gzip", vary: "accept-encoding" });
    response.end(packed);
  });
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ApiError(413, "TOO_LARGE", "The request is too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "BAD_JSON", "The request body is not a JSON object");
  }
}

/** The owner a request is about: a Solana address. */
const owner = (value: string | null): string => ownerOf(value);

/**
 * Who is asking, for the faucet's ration. Behind a reverse proxy or a tunnel
 * every request comes from the proxy, so with `trustProxy` the address the
 * proxy reports is used. Without a proxy those headers are the caller's own
 * words and are ignored.
 */
function clientOf(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = request.headers["cf-connecting-ip"] ?? request.headers["x-forwarded-for"];
    const first = (Array.isArray(header) ? header[0] : header)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.socket.remoteAddress ?? "unknown";
}

export function createApi(
  service: Service,
  log: (line: string) => void = () => {},
  options: { trustProxy?: boolean } = {},
): Server {
  return createServer((request, response) => {
    // The UI is served from another origin (the frontend's dev server).
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-headers", "content-type");
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const query = url.searchParams;
    const route = `${request.method} ${url.pathname}`;

    const handle = async (): Promise<unknown> => {
      switch (route) {
        case "GET /v1/health":
          return service.health();
        case "GET /v1/config":
          return service.config();
        case "GET /v1/prices":
          return service.prices(query.get("feed") ?? "", Number(query.get("seconds") ?? 600));
        case "GET /v1/balance":
          return service.balance(owner(query.get("owner")), query.get("address") ?? undefined);
        case "GET /v1/positions":
          return service.listPositions(owner(query.get("owner")));
        case "GET /v1/vault":
          return service.vault(query.get("address") ?? undefined);
        case "GET /v1/social": {
          const who = query.get("owner");
          return service.socialOf(who === null ? undefined : owner(who));
        }
        case "POST /v1/profile":
          return service.setProfile(await readJson(request));
        case "POST /v1/faucet":
          return service.faucet(await readJson(request), clientOf(request, options.trustProxy === true));
        case "POST /v1/tx/build":
          return service.buildWalletTx(await readJson(request));
        case "POST /v1/tx/submit":
          return service.submitWalletTx(await readJson(request));
        case "POST /v1/trade":
          return service.tradeOneTap(await readJson(request));
        case "POST /v1/trade/sign":
          return service.signOneTap(await readJson(request));
        default:
          throw new ApiError(404, "NOT_FOUND", `No route ${route}`);
      }
    };

    if (route === "GET /v1/stream") {
      const who = addressOf(query.get("owner"));
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      response.write(": connected\n\n");
      const unsubscribe = service.subscribe({
        owner: who,
        address: query.get("address"),
        send: (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      });
      const beat = setInterval(() => response.write(": beat\n\n"), 15_000);
      request.on("close", () => {
        clearInterval(beat);
        unsubscribe();
      });
      return;
    }

    handle().then(
      (body) => send(response, 200, body),
      (error: unknown) => {
        if (error instanceof ApiError) {
          send(response, error.status, {
            error: { code: error.code, message: error.message },
            ...error.extra,
          });
          return;
        }
        log(`${route} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        send(response, 500, { error: { code: "INTERNAL", message: "Something went wrong" } });
      },
    );
  });
}
