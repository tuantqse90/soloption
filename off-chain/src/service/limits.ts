// Limits for a service that strangers can reach. The operator pays for the
// faucet and for the fee of every one-tap trade, so both are rationed. A
// limit of 0 means "no limit": a local validator has nothing to protect.

/** At most `max` events per key in any stretch of `windowMs`. */
export class Window {
  private readonly events = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  private recent(key: string, now: number): number[] {
    const kept = (this.events.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (kept.length > 0) this.events.set(key, kept);
    else this.events.delete(key);
    return kept;
  }

  /** Is there room for one more event for `key`? Nothing is recorded. */
  allows(key: string, now = Date.now()): boolean {
    return this.max <= 0 || this.recent(key, now).length < this.max;
  }

  record(key: string, now = Date.now()): void {
    if (this.max <= 0) return;
    this.events.set(key, [...this.recent(key, now), now]);
  }
}

/** A token bucket per key: `burst` at once, then one more every `refillMs`. */
export class Buckets {
  private readonly state = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly refillMs: number,
  ) {}

  /** Take one token for `key`; false when the bucket is empty. */
  take(key: string, now = Date.now()): boolean {
    if (this.burst <= 0) return true;
    const held = this.state.get(key) ?? { tokens: this.burst, at: now };
    const tokens = Math.min(this.burst, held.tokens + (now - held.at) / this.refillMs);
    if (tokens < 1) {
      this.state.set(key, { tokens, at: now });
      return false;
    }
    this.state.set(key, { tokens: tokens - 1, at: now });
    return true;
  }
}

export type Limits = {
  /** Faucet grants an hour, for everyone together. */
  faucetPerHour: number;
  /** Faucet grants an hour for one client (one network address). */
  faucetPerClient: number;
  /** One-tap trades an owner may place at once, and how fast more are allowed. */
  tapBurst: number;
  tapRefillMs: number;
  /** SOL (in lamports) the operator keeps back for settlements and refunds. */
  reserve: bigint;
};

export const NO_LIMITS: Limits = { faucetPerHour: 0, faucetPerClient: 0, tapBurst: 0, tapRefillMs: 1_000, reserve: 0n };

/** What a service on a public network starts with. */
export const PUBLIC_LIMITS: Limits = {
  faucetPerHour: 30,
  faucetPerClient: 3,
  tapBurst: 10,
  tapRefillMs: 20_000,
  reserve: 100_000_000n,
};
