// The arithmetic of the vault and of a position's outcome: the same formulas
// as on-chain/lib/tick/math.ak, on bigint. Off-chain code picks the amounts;
// the validator checks them.

/** The smallest share supply the vault may have, other than none. */
export const MIN_SHARES = 1_000_000n;

/** Shares issued for `amount` paid into a vault worth `nav` with `shares` out. */
export function sharesForDeposit(nav: bigint, shares: bigint, amount: bigint): bigint {
  if (shares === 0n) return amount;
  if (nav <= 0n) return 0n;
  return (amount * shares) / nav;
}

/** What `burnt` shares are worth in a vault worth `nav`, rounded down. */
export function amountForShares(nav: bigint, shares: bigint, burnt: bigint): bigint {
  if (shares === 0n) return 0n;
  return (burnt * nav) / shares;
}

/**
 * The vault's worth with every open position counted as won: what is free,
 * what is set aside, and the stakes that would come with it (at most the
 * reserves over the lowest payout, rounded up). A deposit buys shares at this.
 */
export function entryNav(liquid: bigint, reserved: bigint, payoutMinBps: number): bigint {
  const bps = BigInt(payoutMinBps);
  return liquid + reserved + (reserved * 10_000n + bps - 1n) / bps;
}

/**
 * What `burnt` shares redeem: their part of what is free, with every open
 * position counted as lost. A withdrawal is paid this.
 */
export function claimAmount(liquid: bigint, shares: bigint, burnt: bigint): bigint {
  return amountForShares(liquid, shares, burnt);
}

/**
 * Is at most `maxBps` of the vault set aside for open positions? Then a due
 * withdrawal request may be paid without its owner's signature.
 */
export function quiet(liquid: bigint, reserved: bigint, maxBps: number): boolean {
  return reserved * 10_000n <= BigInt(maxBps) * (liquid + reserved);
}

/** The vault's reserve for a stake at a payout in basis points. */
export function reserveFor(stake: bigint, payoutBps: number): bigint {
  return (stake * BigInt(payoutBps)) / 10_000n;
}

/** Is `reserve` within the payout band for `stake`? */
export function reserveOk(stake: bigint, reserve: bigint, minBps: number, maxBps: number): boolean {
  return reserve * 10_000n >= stake * BigInt(minBps) && reserve * 10_000n <= stake * BigInt(maxBps);
}

/** The most the protocol's fee may be set to: 2% of a stake. */
export const MAX_PROTOCOL_FEE_BPS = 200;

/** The protocol's fee on a stake, rounded down. */
export function protocolFee(stake: bigint, feeBps: number): bigint {
  return (stake * BigInt(feeBps)) / 10_000n;
}

/**
 * May the protocol take `fee` of a position of `stake` and `reserve`? The rate
 * is within its cap, and the fee is at most the vault's margin on the position
 * at even odds, `(stake - reserve) / 2`.
 */
export function feeOk(stake: bigint, reserve: bigint, fee: bigint, feeBps: number): boolean {
  return feeBps >= 0 && feeBps <= MAX_PROTOCOL_FEE_BPS && (fee === 0n || fee * 2n <= stake - reserve);
}

/** Is the vault's exposure within its cap? */
export function exposureOk(reserved: bigint, nav: bigint, maxBps: number): boolean {
  return reserved * 10_000n <= nav * BigInt(maxBps);
}

export type Side = "higher" | "lower";
export type Result = "won" | "lost" | "tie";

/** How a position ends at `price`. */
export function resultAt(side: Side, strike: bigint, price: bigint): Result {
  if (price === strike) return "tie";
  const wins = side === "higher" ? price > strike : price < strike;
  return wins ? "won" : "lost";
}

/** What a position pays: to the trader and to the vault. */
export function outcome(
  result: Result | "refund",
  stake: bigint,
  reserve: bigint,
): { toTrader: bigint; toVault: bigint } {
  if (result === "won") return { toTrader: stake + reserve, toVault: 0n };
  if (result === "lost") return { toTrader: 0n, toVault: stake + reserve };
  return { toTrader: stake, toVault: reserve };
}

/** The share price as a number, for display only. */
export function sharePrice(nav: bigint, shares: bigint): number {
  return shares === 0n ? 1 : Number(nav) / Number(shares);
}
