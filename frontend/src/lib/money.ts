// Money is bigint base units end to end: USDC has 6 decimals, SOL has 9
// (lamports). Numbers only appear in prices and in what is printed.

export const TUSD_DECIMALS = 6;

/**
 * Read an amount a person typed ("25", "12.5", "$1,250.00") into base units.
 * Null for anything else: empty, negative, not a number, or more decimals than
 * the unit has.
 */
export function parseAmount(text: string, decimals = TUSD_DECIMALS): bigint | null {
  const clean = text.trim().replace(/^\$/, "").replace(/,/g, "").trim();
  const match = /^(\d*)(?:\.(\d*))?$/.exec(clean);
  if (!match) return null;
  const whole = match[1] ?? "";
  const frac = match[2] ?? "";
  if (whole === "" && frac === "") return null;
  if (frac.length > decimals) return null;
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** Base units from the API's decimal string; 0 for anything malformed. */
export function toBig(value: string | bigint | null | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) return 0n;
  return BigInt(value);
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Print base units with thousands separators. `min` and `max` bound the
 * decimals shown; what is cut off is dropped (rounded toward zero), so a
 * balance is never shown larger than it is.
 */
export function formatUnits(base: bigint, decimals = TUSD_DECIMALS, min = 2, max = 2): string {
  const negative = base < 0n;
  const abs = negative ? -base : base;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  let frac = (abs % scale).toString().padStart(decimals, "0").slice(0, max);
  while (frac.length > min && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${negative ? "-" : ""}${group(whole.toString())}${frac.length > 0 ? `.${frac}` : ""}`;
}

/**
 * An amount as text for an amount field, to the last unit: `99.999999`,
 * `250.00`. What "All" puts in the field, so that all means all and no dust
 * below a cent stays behind.
 */
export function exactAmount(base: bigint | string): string {
  return formatUnits(toBig(base), TUSD_DECIMALS, 2, TUSD_DECIMALS).replace(/,/g, "");
}

/**
 * `$1,209.50`, `-$25.00`. `signed` adds a `+` to positive amounts; `cents:
 * false` drops `.00` from whole amounts.
 */
export function usd(base: bigint | string, opts: { signed?: boolean; cents?: boolean } = {}): string {
  const value = toBig(base);
  const abs = value < 0n ? -value : value;
  // Without cents: `$25` for a whole amount, `$12.50` for any other.
  const whole = abs % 10n ** BigInt(TUSD_DECIMALS) < 10n ** BigInt(TUSD_DECIMALS - 2);
  const text = formatUnits(abs, TUSD_DECIMALS, (opts.cents ?? true) || !whole ? 2 : 0, 2);
  const sign = value < 0n ? "-" : opts.signed && value > 0n ? "+" : "";
  return `${sign}$${text}`;
}

/** `$25` for whole amounts, `$12.50` otherwise: the short form on chart chips. */
export function usdShort(base: bigint | string): string {
  return usd(base, { cents: false });
}

/** `0.25 SOL`, `0.0021 SOL` from lamports: two decimals, up to four when it is small. */
export function sol(lamports: bigint | string): string {
  return `${formatUnits(toBig(lamports), 9, 2, 4)} SOL`;
}

/** `amount * bps / 10000`, rounded down, as the program does. */
export function mulBps(amount: bigint, bps: number): bigint {
  return (amount * BigInt(Math.trunc(bps))) / 10_000n;
}

/** Whole USDC as base units. */
export function tusd(whole: number): bigint {
  return BigInt(Math.trunc(whole)) * 10n ** BigInt(TUSD_DECIMALS);
}

/** A price with a fixed number of decimals and thousands separators. */
export function formatPrice(price: number, decimals: number): string {
  if (!Number.isFinite(price)) return "–";
  const fixed = price.toFixed(decimals);
  const [whole = "0", frac] = fixed.split(".");
  return frac === undefined ? group(whole) : `${group(whole)}.${frac}`;
}
