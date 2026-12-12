// base58 (the Bitcoin alphabet, as Solana uses it for public keys and
// transaction ids) and base64, with no dependency.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX: Record<string, number> = {};
for (let i = 0; i < ALPHABET.length; i++) INDEX[ALPHABET[i]!] = i;

/** Bytes to base58. Leading zero bytes become leading `1`s. */
export function toBase58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  // Base conversion, 256 to 58, on a little-endian digit array.
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]!];
  return out;
}

/** base58 to bytes. Throws on a character outside the alphabet. */
export function fromBase58(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  const bytes: number[] = [];
  for (let i = zeros; i < text.length; i++) {
    let carry = INDEX[text[i]!];
    if (carry === undefined) throw new Error("Not a base58 string");
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[zeros + i] = bytes[bytes.length - 1 - i]!;
  return out;
}

/** Whether a text is base58 of exactly `bytes` bytes (any length when left out). */
export function isBase58(text: string, bytes?: number): boolean {
  if (text.length === 0 || /[^1-9A-HJ-NP-Za-km-z]/.test(text)) return false;
  if (bytes === undefined) return true;
  // 32 bytes are 32 to 44 characters, 64 bytes 64 to 88: skip the work otherwise.
  if (text.length < bytes || text.length > Math.ceil(bytes * 1.38)) return false;
  try {
    return fromBase58(text).length === bytes;
  } catch {
    return false;
  }
}

/** Bytes to base64. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** base64 to bytes. Throws on anything else. */
export function fromBase64(text: string): Uint8Array {
  if (/[^A-Za-z0-9+/=]/.test(text)) throw new Error("Not a base64 string");
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < out.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
