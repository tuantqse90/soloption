import {
  ApiError,
  type ApiClient,
  type Balance,
  type BuildRequest,
  type BuildResponse,
  type Config,
  type Draft,
  type FaucetResponse,
  type Health,
  type Position,
  type PricePoint,
  type Profile,
  type ProfileRequest,
  type Social,
  type StreamHandlers,
  type SubmitRequest,
  type SubmitResponse,
  type TradeRequest,
  type TradeResponse,
  type TradeSignRequest,
  type Vault,
} from "./types";

/** The `draft` of a 409 `REBUILD` answer, when it is one. */
export function readDraft(value: unknown): Draft | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, tx, message, txHash, expiresAt } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof tx !== "string" || typeof message !== "string") return undefined;
  // What gets signed is the message: a draft without one cannot be signed.
  if (message.length === 0 || /[^A-Za-z0-9+/=]/.test(message)) return undefined;
  // The id is a base58 signature; it is shown and linked, never parsed.
  if (typeof txHash !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{1,128}$/.test(txHash)) return undefined;
  return { id, tx, message, txHash, expiresAt: typeof expiresAt === "number" ? expiresAt : 0 };
}

/** The real client: fetch for requests, EventSource for the stream. */
export class HttpClient implements ApiClient {
  readonly kind = "http" as const;
  private readonly base: string;

  /** `base` is the service's origin, or "" for same-origin (the dev proxy). */
  constructor(base: string) {
    this.base = base.replace(/\/+$/, "");
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new ApiError("UNREACHABLE", "The service did not answer. Check your connection and try again.", 0);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      const body = json as { error?: { code?: unknown; message?: unknown }; draft?: unknown } | null;
      const error = body?.error;
      throw new ApiError(
        typeof error?.code === "string" ? error.code : `HTTP_${res.status}`,
        typeof error?.message === "string" ? error.message : `The service answered with an error (${res.status}).`,
        res.status,
        readDraft(body?.draft),
      );
    }
    if (json === null) throw new ApiError("BAD_RESPONSE", "The service sent an answer that could not be read.", res.status);
    return json as T;
  }

  health(): Promise<Health> {
    return this.request("GET", "/v1/health", undefined, 2500);
  }

  config(): Promise<Config> {
    return this.request("GET", "/v1/config");
  }

  stream(owner: string | null, handlers: StreamHandlers): () => void {
    const url = `${this.base}/v1/stream${owner ? `?owner=${encodeURIComponent(owner)}` : ""}`;
    const source = new EventSource(url);
    const on = <T>(name: string, handler: ((value: T) => void) | undefined) => {
      if (!handler) return;
      source.addEventListener(name, (event) => {
        try {
          handler(JSON.parse((event as MessageEvent<string>).data) as T);
        } catch {
          // One unreadable event must not stop the stream.
        }
      });
    };
    on("price", handlers.price);
    on("position", handlers.position);
    on("balance", handlers.balance);
    on("vault", handlers.vault);
    on("withdrawal", handlers.withdrawal);
    on("feed", handlers.feed);
    on("profile", handlers.profile);
    on("payout", handlers.payout);
    source.onopen = () => handlers.status?.(true);
    // EventSource reconnects by itself; this only reports the gap.
    source.onerror = () => handlers.status?.(false);
    return () => source.close();
  }

  prices(feed: string, seconds: number): Promise<{ feed: string; points: PricePoint[] }> {
    return this.request("GET", `/v1/prices?feed=${encodeURIComponent(feed)}&seconds=${seconds}`);
  }

  balance(owner: string, address?: string): Promise<Balance> {
    const query = `owner=${encodeURIComponent(owner)}${address ? `&address=${encodeURIComponent(address)}` : ""}`;
    return this.request("GET", `/v1/balance?${query}`);
  }

  positions(owner: string): Promise<{ open: Position[]; closed: Position[] }> {
    return this.request("GET", `/v1/positions?owner=${encodeURIComponent(owner)}`);
  }

  vault(address?: string): Promise<Vault> {
    return this.request("GET", `/v1/vault${address ? `?address=${encodeURIComponent(address)}` : ""}`);
  }

  faucet(address: string): Promise<FaucetResponse> {
    return this.request("POST", "/v1/faucet", { address }, 120_000);
  }

  buildTx(request: BuildRequest): Promise<BuildResponse> {
    return this.request("POST", "/v1/tx/build", request);
  }

  submitTx(request: SubmitRequest): Promise<SubmitResponse> {
    return this.request("POST", "/v1/tx/submit", request);
  }

  trade(request: TradeRequest): Promise<TradeResponse> {
    return this.request("POST", "/v1/trade", request);
  }

  tradeSign(request: TradeSignRequest): Promise<{ position: Position }> {
    return this.request("POST", "/v1/trade/sign", request);
  }

  social(owner?: string): Promise<Social> {
    return this.request("GET", `/v1/social${owner ? `?owner=${encodeURIComponent(owner)}` : ""}`);
  }

  setProfile(request: ProfileRequest): Promise<{ profile: Profile }> {
    return this.request("POST", "/v1/profile", request);
  }
}
