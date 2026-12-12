import { ed25519 } from "@noble/curves/ed25519";

import { fromBase58, fromBase64, isBase58, toBase58 } from "./base58";
import { fromHex, isHex, toHex } from "./hex";

// Keys and addresses, with no wasm: Ed25519 from @noble/curves. On Solana an
// address is the 32-byte public key itself, in base58, and a transaction is
// signed over the bytes of its message. A private key is kept as 32 bytes in
// hex and never leaves the browser; public keys are base58, signatures hex.

/** A fresh 32-byte Ed25519 private key (seed), as hex. */
export function newKey(): string {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  return toHex(seed);
}

/** The public key of a private key, in base58: its address. */
export function publicKey(privateKey: string): string {
  return toBase58(ed25519.getPublicKey(fromHex(privateKey)));
}

/** Whether a text is a Solana address: base58 of 32 bytes. */
export function isAddress(text: string): boolean {
  return isBase58(text, 32);
}

/** Whether a text is a transaction id: base58 of a 64-byte signature. */
export function isTxId(text: string): boolean {
  return isBase58(text, 64);
}

/** The 32 bytes of an address. Throws for anything else. */
export function addressBytes(address: string): Uint8Array {
  const bytes = fromBase58(address);
  if (bytes.length !== 32) throw new Error("An address is a 32-byte public key");
  return bytes;
}

/**
 * Ed25519 signature, as hex, of a transaction's message: the bytes the
 * service sends in base64.
 */
export function signMessage(privateKey: string, message: string): string {
  const bytes = fromBase64(message);
  if (bytes.length === 0) throw new Error("There is nothing to sign");
  return toHex(ed25519.sign(bytes, fromHex(privateKey)));
}

export function verifyMessage(publicKeyBase58: string, message: string, signature: string): boolean {
  try {
    if (!isHex(signature, 64)) return false;
    return ed25519.verify(fromHex(signature), fromBase64(message), addressBytes(publicKeyBase58));
  } catch {
    return false;
  }
}

/**
 * Ed25519 signature of a text (its UTF-8 bytes), as hex. Never of a bare
 * transaction message: what is signed here is a readable line that starts
 * with what it is for, so it cannot pass for a transaction.
 */
export function signText(privateKey: string, text: string): string {
  return toHex(ed25519.sign(new TextEncoder().encode(text), fromHex(privateKey)));
}

export function verifyText(publicKeyBase58: string, text: string, signature: string): boolean {
  try {
    if (!isHex(signature, 64)) return false;
    return ed25519.verify(fromHex(signature), new TextEncoder().encode(text), addressBytes(publicKeyBase58));
  } catch {
    return false;
  }
}
