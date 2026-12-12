import { createPublicKey, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import { countdown, countdownPadded, durationLabel, expiryFor, purchaseEnd } from "../lib/grid";
import { fromHex, shorten, toHex } from "../lib/hex";
import { fromBase58, fromBase64, isBase58, toBase58, toBase64 } from "../lib/base58";
import {
  addressBytes,
  isAddress,
  isTxId,
  publicKey,
  signMessage,
  signText,
  verifyMessage,
  verifyText,
} from "../lib/keys";
import { exactAmount, formatPrice, formatUnits, mulBps, parseAmount, sol, toBig, tusd, usd, usdShort } from "../lib/money";
import { edgeRange, payoutRange } from "../lib/payout";
import { sharesForDeposit, sharesToWithdraw, signedPct } from "../lib/vault";

describe("expiry grid", () => {
  // Times in seconds since the epoch, as multiples of the round length.
  const at = (seconds: number) => seconds * 1000;

  it("puts a 3 minute trade on the next 3 minute boundary", () => {
    expect(expiryFor(at(1800), 180, 45)).toBe(at(1980));
    expect(expiryFor(at(1800 + 60), 180, 45)).toBe(at(1980));
  });

  it("keeps the round open until the cutoff, then moves to the next one", () => {
    // 46 s before the boundary: still this round.
    expect(expiryFor(at(1980 - 46), 180, 45)).toBe(at(1980));
    // Exactly 45 s before: the purchase time is over, the trade joins the next round.
    expect(expiryFor(at(1980 - 45), 180, 45)).toBe(at(2160));
    expect(expiryFor(at(1980 - 1), 180, 45)).toBe(at(2160));
  });

  it("always leaves more than the cutoff and at most cutoff plus one round", () => {
    for (const [duration, cutoff] of [[180, 45], [300, 60], [900, 120]] as const) {
      for (let now = 10_000; now < 10_000 + duration * 2; now += 7) {
        const left = expiryFor(at(now), duration, cutoff) / 1000 - now;
        expect(left).toBeGreaterThan(cutoff);
        expect(left).toBeLessThanOrEqual(cutoff + duration);
        expect((now + left) % duration).toBe(0);
      }
    }
  });

  it("ignores the milliseconds of the clock", () => {
    expect(expiryFor(at(1800) + 999, 180, 45)).toBe(at(1980));
  });

  it("places the purchase time one cutoff before the expiry", () => {
    expect(purchaseEnd(at(1980), 45)).toBe(at(1935));
  });

  it("formats what is left", () => {
    expect(countdown(148_000)).toBe("2:28");
    expect(countdown(147_001)).toBe("2:28");
    expect(countdown(-5)).toBe("0:00");
    expect(countdown(3_723_000)).toBe("1:02:03");
    expect(countdownPadded(43_000)).toBe("00:43");
    expect(durationLabel(180)).toBe("3 min");
    expect(durationLabel(3600)).toBe("1 hour");
    expect(durationLabel(604_800)).toBe("7 days");
  });
});

describe("amounts", () => {
  it("parses what a person types into base units", () => {
    expect(parseAmount("25")).toBe(25_000_000n);
    expect(parseAmount("12.5")).toBe(12_500_000n);
    expect(parseAmount("$1,250.00")).toBe(1_250_000_000n);
    expect(parseAmount(" 0.000001 ")).toBe(1n);
    expect(parseAmount(".5")).toBe(500_000n);
    expect(parseAmount("7.")).toBe(7_000_000n);
  });

  it("writes an exact amount that parses back to the same units", () => {
    // What the "All" shortcuts put in a field: every unit, not the cents on screen.
    expect(exactAmount(99_999_999n)).toBe("99.999999");
    expect(exactAmount(250_000_000n)).toBe("250.00");
    expect(exactAmount("1899989999")).toBe("1899.989999");
    for (const units of [1n, 9_994n, 99_999_999n, 1_250_000_000n, 899_989_999n]) {
      expect(parseAmount(exactAmount(units))).toBe(units);
    }
  });

  it("refuses what is not an amount", () => {
    for (const text of ["", " ", ".", "-5", "1e3", "abc", "1.2.3", "0.0000001", "12,5.x"]) {
      expect(parseAmount(text), text).toBeNull();
    }
  });

  it("does not lose precision where a float would", () => {
    expect(parseAmount("0.1")! + parseAmount("0.2")!).toBe(300_000n);
    expect(parseAmount("9007199254740993")).toBe(9_007_199_254_740_993_000_000n);
  });

  it("prints base units as dollars", () => {
    expect(usd(1_209_500_000n)).toBe("$1,209.50");
    expect(usd("25000000")).toBe("$25.00");
    expect(usd(-25_000_000n)).toBe("-$25.00");
    expect(usd(21_000_000n, { signed: true })).toBe("+$21.00");
    expect(usd(0n, { signed: true })).toBe("$0.00");
    expect(usdShort(75_000_000n)).toBe("$75");
    expect(usdShort(12_500_000n)).toBe("$12.50");
    expect(usd(5_000_000_000n, { cents: false })).toBe("$5,000");
  });

  it("never rounds a balance up", () => {
    expect(usd(1_999_999n)).toBe("$1.99");
    expect(formatUnits(999_999n, 6, 2, 2)).toBe("0.99");
  });

  it("reads the API's decimal strings, and nothing else", () => {
    expect(toBig("1000000")).toBe(1_000_000n);
    expect(toBig("-3")).toBe(-3n);
    expect(toBig("1.5")).toBe(0n);
    expect(toBig(undefined)).toBe(0n);
    expect(toBig(null)).toBe(0n);
  });

  it("computes a payout as the validators do: floor(stake * bps / 10000)", () => {
    expect(mulBps(tusd(25), 8400)).toBe(21_000_000n);
    expect(mulBps(1n, 8400)).toBe(0n);
    expect(mulBps(3n, 5000)).toBe(1n);
  });

  it("prints SOL and prices", () => {
    // Lamports: nine decimals. Two are shown, up to four for small amounts, cut and not rounded.
    expect(sol("2500000000")).toBe("2.50 SOL");
    expect(sol("50000000")).toBe("0.05 SOL");
    expect(sol("2039280")).toBe("0.002 SOL");
    expect(sol("0")).toBe("0.00 SOL");
    expect(formatPrice(46883.994, 2)).toBe("46,883.99");
    expect(formatPrice(0.45213, 4)).toBe("0.4521");
  });

  it("prints the price of a long-tail token with the decimals of its market", () => {
    // BONK: nothing is left of it at two decimals.
    expect(formatPrice(0.00002184, 9)).toBe("0.000021840");
    expect(formatPrice(0.000021843219, 10)).toBe("0.0000218432");
    expect(formatPrice(1.83421, 5)).toBe("1.83421");
    expect(formatPrice(412.6, 2)).toBe("412.60");
  });
});

describe("base58 and base64", () => {
  // Reference values worked out outside this code base, with the textbook
  // big-integer encoder in Python.
  it("encodes as Bitcoin and Solana do", () => {
    expect(toBase58(new TextEncoder().encode("Hello World!"))).toBe("2NEpo7TZRRrLZSi2U");
    expect(toBase58(fromHex("0000287fb4cd"))).toBe("11233QC4");
    // The system program's address: 32 zero bytes.
    expect(toBase58(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    expect(toBase58(new Uint8Array(0))).toBe("");
  });

  it("decodes what it encodes, leading zeros included", () => {
    expect(toHex(fromBase58("11233QC4"))).toBe("0000287fb4cd");
    expect(fromBase58("11111111111111111111111111111111")).toEqual(new Uint8Array(32));
    const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 37 + 11) & 0xff);
    expect(fromBase58(toBase58(bytes))).toEqual(bytes);
  });

  it("refuses characters outside the alphabet", () => {
    // 0, O, I and l are left out of base58 so that they cannot be mistaken.
    for (const text of ["0abc", "Oabc", "Iabc", "labc", "ab c", "ab+c"]) {
      expect(() => fromBase58(text)).toThrow();
      expect(isBase58(text)).toBe(false);
    }
    expect(isBase58("")).toBe(false);
    expect(isBase58("11233QC4")).toBe(true);
    expect(isBase58("11233QC4", 6)).toBe(true);
    expect(isBase58("11233QC4", 32)).toBe(false);
  });

  it("round-trips base64, as the service sends transactions and messages", () => {
    const bytes = Uint8Array.from({ length: 200 }, (_, i) => (i * 7) & 0xff);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(() => fromBase64("not base64!")).toThrow();
  });
});

describe("keys and addresses", () => {
  // RFC 8032 section 7.1, TEST 1: the Ed25519 secret key and its public key.
  const secret = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
  const pub = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  // That public key in base58, worked out in Python: on Solana it is the address.
  const address = "FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z";
  // SubjectPublicKeyInfo of an Ed25519 key: a fixed 12-byte prefix, then the key.
  const nodeKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pub, "hex")]),
    format: "der",
    type: "spki",
  });

  it("derives the public key of RFC 8032 test 1, as an address", () => {
    expect(publicKey(secret)).toBe(address);
    expect(toHex(addressBytes(address))).toBe(pub);
  });

  it("tells an address and a transaction id from anything else", () => {
    expect(isAddress(address)).toBe(true);
    expect(isAddress("11111111111111111111111111111111")).toBe(true);
    // A hex key hash, a hex public key, a shorter key: none is an address.
    expect(isAddress("35dedd2982a03cf39e7dce03c839994ffdec2ec6b04f1cf2d40e61a3")).toBe(false);
    expect(isAddress(pub)).toBe(false);
    expect(isAddress(address.slice(0, -4))).toBe(false);
    expect(isAddress("")).toBe(false);
    expect(() => addressBytes("11233QC4")).toThrow();
    const signature = toBase58(Uint8Array.from({ length: 64 }, (_, i) => i + 1));
    expect(isTxId(signature)).toBe(true);
    expect(isTxId(address)).toBe(false);
    expect(isAddress(signature)).toBe(false);
  });

  it("signs the bytes of a transaction's message, verified by Node's own Ed25519", () => {
    const bytes = Uint8Array.from({ length: 180 }, (_, i) => (i * 13 + 5) & 0xff);
    const message = toBase64(bytes);
    const signature = signMessage(secret, message);
    expect(signature).toHaveLength(128);
    expect(verify(null, Buffer.from(bytes), nodeKey, Buffer.from(signature, "hex"))).toBe(true);
    // Signed as the bytes, not as the base64 text.
    expect(verify(null, Buffer.from(message, "utf-8"), nodeKey, Buffer.from(signature, "hex"))).toBe(false);
    expect(verifyMessage(address, message, signature)).toBe(true);
    expect(verifyMessage(address, toBase64(bytes.slice(1)), signature)).toBe(false);
    expect(verifyMessage("11111111111111111111111111111111", message, signature)).toBe(false);
    expect(verifyMessage(address, message, "zz")).toBe(false);
  });

  it("refuses to sign nothing, or something that is not a message", () => {
    expect(() => signMessage(secret, "")).toThrow();
    expect(() => signMessage(secret, "not base64!")).toThrow();
  });

  it("signs a line of text, verified by Node's own Ed25519", () => {
    const text = "SOLOPTION profile\nline";
    const signature = signText(secret, text);
    expect(verify(null, Buffer.from(text, "utf-8"), nodeKey, Buffer.from(signature, "hex"))).toBe(true);
    expect(verifyText(address, text, signature)).toBe(true);
    expect(verifyText(address, `${text}!`, signature)).toBe(false);
  });

  it("round-trips hex", () => {
    expect(toHex(fromHex("00ff10"))).toBe("00ff10");
    expect(() => fromHex("abc")).toThrow();
    expect(() => fromHex("zz")).toThrow();
    expect(shorten("c7d2aaaaaaaaaaaaaaaa51be")).toBe("c7d2…51be");
  });
});

describe("the vault screen's arithmetic", () => {
  it("writes a yearly figure with its sign, coarser as it grows", () => {
    expect(signedPct(0.238)).toBe("+23.8%");
    expect(signedPct(-0.0421)).toBe("-4.2%");
    expect(signedPct(0.0004)).toBe("+0.04%");
    expect(signedPct(0)).toBe("+0.00%");
    expect(signedPct(2.5)).toBe("+250%");
    expect(signedPct(12.5)).toBe("+1,250%");
  });

  it("locks every share for a withdrawal within a cent of the whole", () => {
    const vault = { liquid: tusd(1_100), shares: tusd(1_000) };
    const yours = { shares: tusd(100), value: tusd(110) };
    expect(sharesToWithdraw(tusd(110), vault, yours)).toEqual({ shares: tusd(100), whole: true });
    expect(sharesToWithdraw(tusd(110) - 9_999n, vault, yours)).toEqual({ shares: tusd(100), whole: true });
    // $55 at an exit price of $1.10 is 50 shares.
    expect(sharesToWithdraw(tusd(55), vault, yours)).toEqual({ shares: tusd(50), whole: false });
    expect(sharesToWithdraw(tusd(55), { liquid: 0n, shares: tusd(1_000) }, yours).shares).toBe(0n);
  });

  it("buys shares at the entry price, one for one in an empty vault", () => {
    expect(sharesForDeposit(tusd(127), 1.27, tusd(1_000))).toBe(tusd(100));
    expect(sharesForDeposit(tusd(500), 1, 0n)).toBe(tusd(500));
    expect(sharesForDeposit(tusd(500), 0, tusd(1_000))).toBe(0n);
  });

  it("says what a win pays and what the vault keeps on average", () => {
    const feeds = [{ payoutBps: 8400 }, { payoutBps: 8200 }, { payoutBps: 8000 }];
    expect(payoutRange(feeds)).toBe("80 to 84%");
    expect(edgeRange(feeds)).toBe("$8 to $10");
    expect(payoutRange([{ payoutBps: 8500 }])).toBe("85%");
    expect(edgeRange([{ payoutBps: 8500 }])).toBe("$7.50");
  });
});
