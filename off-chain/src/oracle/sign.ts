import { ed25519 } from "@noble/curves/ed25519";
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils";
import bs58 from "bs58";

// The oracle's signed price, as on-chain/programs/soloption/src/oracle.rs
// reads it: an Ed25519 signature over
//   "SOLO" ‖ len(feed) (1 byte) ‖ feed ‖ time (8 bytes BE) ‖ price (8 bytes BE)

const DOMAIN = new TextEncoder().encode("SOLO");

/**
 * A price on chain is an integer: the price times 10^12. Twelve decimals
 * leave seven significant digits to a token worth two millionths of a
 * dollar, and a price of a million dollars still fits in 64 bits.
 */
export const PRICE_DECIMALS = 12;

/** A price the oracle signed for a feed at a time (POSIX ms). */
export type SignedPrice = { feed: string; time: number; price: bigint; signature: string };

function bigEndian(value: bigint, size: number): Uint8Array {
  if (value < 0n || value >= 1n << BigInt(size * 8)) {
    throw new Error(`${value} does not fit in ${size} bytes`);
  }
  const out = new Uint8Array(size);
  let rest = value;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/** The bytes the oracle signs for a feed, a time (POSIX ms) and a price. */
export function priceMessage(feed: string, time: number, price: bigint): Uint8Array {
  const name = new TextEncoder().encode(feed);
  if (name.length === 0 || name.length > 32) throw new Error("A feed name is 1 to 32 bytes");
  const out = new Uint8Array(DOMAIN.length + 1 + name.length + 16);
  out.set(DOMAIN, 0);
  out[DOMAIN.length] = name.length;
  out.set(name, DOMAIN.length + 1);
  out.set(bigEndian(BigInt(time), 8), DOMAIN.length + 1 + name.length);
  out.set(bigEndian(price, 8), DOMAIN.length + 9 + name.length);
  return out;
}

/**
 * An Ed25519 key as the oracle, a trading key and a bot's wallet use it. The
 * secret is the 32-byte seed in hex; the public key is base58, as Solana
 * writes an address.
 */
export type KeyPair = { secretKey: string; publicKey: string };

/** The key pair of a 32-byte secret key (hex). */
export function keyPairFrom(secretKey: string): KeyPair {
  if (!/^[0-9a-fA-F]{64}$/.test(secretKey)) throw new Error("A secret key is 32 bytes in hex");
  return { secretKey: secretKey.toLowerCase(), publicKey: bs58.encode(ed25519.getPublicKey(hexToBytes(secretKey))) };
}

export function generateKeyPair(): KeyPair {
  return keyPairFrom(bytesToHex(randomBytes(32)));
}

/** Sign a price for a feed at a time. */
export function signPrice(secretKey: string, feed: string, time: number, price: bigint): SignedPrice {
  const signature = ed25519.sign(priceMessage(feed, time, price), hexToBytes(secretKey));
  return { feed, time, price, signature: bytesToHex(signature) };
}

export function verifyPrice(publicKey: string, signed: SignedPrice): boolean {
  try {
    return ed25519.verify(
      hexToBytes(signed.signature),
      priceMessage(signed.feed, signed.time, signed.price),
      bs58.decode(publicKey),
    );
  } catch {
    return false;
  }
}

/**
 * Sign bytes: a transaction's message, as a Solana signature is over the
 * message itself. Returns the key (base58) and the signature (hex), the form
 * the API takes them in.
 */
export function signMessage(secretKey: string, message: Uint8Array): { vkey: string; signature: string } {
  return {
    vkey: bs58.encode(ed25519.getPublicKey(hexToBytes(secretKey))),
    signature: bytesToHex(ed25519.sign(message, hexToBytes(secretKey))),
  };
}

/** Whether `signature` (hex) is `publicKey`'s (base58) over `message`. */
export function verifyMessage(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    return ed25519.verify(hexToBytes(signature), message, bs58.decode(publicKey));
  } catch {
    return false;
  }
}

/**
 * A price as the chain holds it. `decimals` is how many the price was
 * rounded to (its feed's), so the integer is exact: the digits are taken
 * from the decimal text, never from a product of floats.
 */
export function toChainPrice(price: number, decimals: number): bigint {
  if (!Number.isFinite(price) || price < 0) throw new Error("A price is a number, 0 or more");
  const places = Math.min(Math.max(Math.trunc(decimals), 0), PRICE_DECIMALS);
  const [whole, fraction = ""] = price.toFixed(places).split(".");
  return BigInt(whole + fraction.padEnd(PRICE_DECIMALS, "0"));
}

export function fromChainPrice(price: bigint): number {
  const text = price.toString().padStart(PRICE_DECIMALS + 1, "0");
  return Number(`${text.slice(0, -PRICE_DECIMALS)}.${text.slice(-PRICE_DECIMALS)}`);
}
