import { createPublicKey, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import { fromBase58, fromBase64, toBase64 } from "../lib/base58";
import { COINGECKO_URL, explorerUrl, fromCoinGecko } from "../lib/links";
import { isAddress, newKey, publicKey, verifyMessage, verifyText } from "../lib/keys";
import { memoryStore } from "../lib/storage";
import { browserWallet, createTradingKey, hasBrowserWallet, loadTradingKey, usableTradingKey } from "../wallet/browser";
import { chainOf, connectSolana, connectStandard, FEATURED, walletId, WalletRegistry, type StandardWallet } from "../wallet/solana";
import { WalletDeclined } from "../wallet/types";

// The wallets of the app: the one in this browser, the trading key, and the
// injected ones that announce themselves through the Wallet Standard.

const nodeKey = (address: string) =>
  createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(fromBase58(address))]),
    format: "der",
    type: "spki",
  });

/** A transaction's message as the service sends it: any bytes will do here. */
const MESSAGE = toBase64(Uint8Array.from({ length: 150 }, (_, i) => (i * 11 + 3) & 0xff));

describe("the wallet in this browser", () => {
  it("is made on first use, and is the same one afterwards", async () => {
    const storage = memoryStore();
    expect(hasBrowserWallet(storage)).toBe(false);
    const wallet = browserWallet(storage);
    expect(hasBrowserWallet(storage)).toBe(true);
    expect(wallet.kind).toBe("browser");
    // On Solana the address is the public key, and the owner is the address.
    expect(isAddress(wallet.address)).toBe(true);
    expect(wallet.owner).toBe(wallet.address);
    expect(await wallet.snapshot()).toEqual({ address: wallet.address });
    expect(browserWallet(storage).address).toBe(wallet.address);
    // Kept under this app's own name.
    expect(storage.get("solo.wallet.v1")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("signs the message of a transaction, not its id and not the transaction", async () => {
    const wallet = browserWallet(memoryStore());
    const signed = await wallet.sign("AQID", MESSAGE);
    expect(signed.signedTx).toBeUndefined();
    expect(signed.signatures).toHaveLength(1);
    const { vkey, signature } = signed.signatures![0]!;
    expect(vkey).toBe(wallet.address);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyMessage(vkey, MESSAGE, signature)).toBe(true);
    // As a Solana validator checks it: Ed25519 over the message bytes.
    expect(verify(null, Buffer.from(fromBase64(MESSAGE)), nodeKey(vkey), Buffer.from(signature, "hex"))).toBe(true);
  });

  it("signs a line of text with the same key", () => {
    const wallet = browserWallet(memoryStore());
    const { vkey, signature } = wallet.signText!("SOLOPTION profile\nme");
    expect(vkey).toBe(wallet.address);
    expect(verifyText(vkey, "SOLOPTION profile\nme", signature)).toBe(true);
  });
});

describe("the trading key", () => {
  const NOW = 1_765_540_800_000;

  it("is one per owner, named by its public key, and signs messages", () => {
    const storage = memoryStore();
    const owner = publicKey(newKey());
    const key = createTradingKey(storage, owner, NOW + 1000);
    expect(isAddress(key.vkey)).toBe(true);
    expect(key.vkey).not.toBe(owner);
    expect(verifyMessage(key.vkey, MESSAGE, key.sign(MESSAGE))).toBe(true);
    expect(loadTradingKey(storage, owner)?.vkey).toBe(key.vkey);
    expect(loadTradingKey(storage, publicKey(newKey()))).toBeNull();
    expect(storage.get(`solo.trading.v1.${owner}`)).not.toBeNull();
  });

  it("is usable only while the account names it and it has not expired", () => {
    const storage = memoryStore();
    const key = createTradingKey(storage, publicKey(newKey()), NOW + 1000);
    expect(usableTradingKey(key, { key: key.vkey, expiry: NOW + 1000 }, NOW)).toBe(key);
    expect(usableTradingKey(key, { key: key.vkey, expiry: NOW + 1000 }, NOW + 1000)).toBeNull();
    expect(usableTradingKey(key, { key: publicKey(newKey()), expiry: NOW + 1000 }, NOW)).toBeNull();
    expect(usableTradingKey(key, null, NOW)).toBeNull();
    expect(usableTradingKey(null, { key: key.vkey, expiry: NOW + 1000 }, NOW)).toBeNull();
  });
});

/** A wallet as an extension announces it, signing with a key of its own. */
function fakeWallet(name: string, options: { refuse?: "connect" | "sign"; chains?: string[]; features?: string[] } = {}) {
  const address = publicKey(newKey());
  const asked: { transaction: Uint8Array; chain?: string }[] = [];
  const account = { address, publicKey: fromBase58(address), chains: options.chains ?? ["solana:devnet", "solana:mainnet"] };
  const features: Record<string, unknown> = {
    "standard:connect": {
      connect: async () => {
        if (options.refuse === "connect") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
        return { accounts: [account] };
      },
    },
    "solana:signTransaction": {
      signTransaction: async (input: { transaction: Uint8Array; chain?: string }) => {
        if (options.refuse === "sign") throw new Error("Transaction cancelled");
        asked.push({ transaction: input.transaction, chain: input.chain });
        // What comes back is the transaction with one more signature in it.
        return [{ signedTransaction: Uint8Array.from([...input.transaction, 0xff]) }];
      },
    },
  };
  for (const feature of options.features ?? []) delete features[feature];
  const wallet: StandardWallet = { name, icon: "data:image/svg+xml;base64,AAAA", features };
  return { wallet, address, asked };
}

describe("injected wallets", () => {
  it("lists the wallets that announce themselves, featured ones first", () => {
    const registry = new WalletRegistry(null);
    expect(registry.installed()).toEqual([]);
    let changes = 0;
    registry.subscribe(() => changes++);
    registry.register(fakeWallet("Zeta").wallet, fakeWallet("Backpack").wallet);
    registry.register(fakeWallet("Phantom").wallet);
    expect(registry.installed().map((w) => w.id)).toEqual(["phantom", "backpack", "zeta"]);
    expect(registry.installed()[0]).toMatchObject({ name: "Phantom", icon: "data:image/svg+xml;base64,AAAA" });
    expect(changes).toBe(2);
    // The same list until something changes: React reads it on every render.
    expect(registry.installed()).toBe(registry.installed());
    expect(FEATURED.map((f) => f.id)).toEqual(["phantom", "solflare", "backpack"]);
    expect(walletId(" Phantom ")).toBe("phantom");
  });

  it("leaves out what cannot sign a Solana transaction, and what is no wallet", () => {
    const registry = new WalletRegistry(null);
    // A wallet of another chain has no solana:signTransaction.
    registry.register(fakeWallet("EvmOnly", { features: ["solana:signTransaction"] }).wallet);
    registry.register(fakeWallet("NoConnect", { features: ["standard:connect"] }).wallet);
    registry.register(null, "phantom", { name: "Bare" }, { features: {} });
    expect(registry.installed()).toEqual([]);
    // The same wallet twice is one wallet; taking it out again works.
    const { wallet } = fakeWallet("Solflare");
    const remove = registry.register(wallet);
    registry.register(wallet);
    expect(registry.installed()).toHaveLength(1);
    remove();
    expect(registry.installed()).toEqual([]);
  });

  it("finds wallets on the window's events, whichever side is ready first", () => {
    const target = new EventTarget();
    // A wallet that loaded before the app: it waits for app-ready.
    const early = fakeWallet("Phantom").wallet;
    target.addEventListener("wallet-standard:app-ready", (event) => {
      (event as CustomEvent<{ register(wallet: unknown): void }>).detail.register(early);
    });
    const registry = new WalletRegistry(target);
    expect(registry.installed().map((w) => w.id)).toEqual(["phantom"]);
    // One that loads after it: it announces itself with a callback.
    const late = fakeWallet("Backpack").wallet;
    target.dispatchEvent(
      new CustomEvent("wallet-standard:register-wallet", {
        detail: (api: { register(wallet: unknown): void }) => api.register(late),
      }),
    );
    expect(registry.installed().map((w) => w.id)).toEqual(["phantom", "backpack"]);
  });

  it("connects, and hands a transaction to the wallet as bytes for the app's chain", async () => {
    const { wallet, address, asked } = fakeWallet("Phantom");
    const connection = await connectStandard(wallet, "devnet");
    expect(connection).toMatchObject({ kind: "solana", id: "phantom", name: "Phantom", address, owner: address });
    expect(await connection.snapshot()).toEqual({ address });
    // No text can be signed without a transaction: the trading key does that.
    expect(connection.signText).toBeUndefined();

    const tx = toBase64(Uint8Array.from([1, 2, 3, 4]));
    const signed = await connection.sign(tx, MESSAGE);
    expect(asked).toEqual([{ transaction: Uint8Array.from([1, 2, 3, 4]), chain: "solana:devnet" }]);
    // The whole transaction goes back: the service takes the signature out of it.
    expect(signed).toEqual({ signedTx: toBase64(Uint8Array.from([1, 2, 3, 4, 0xff])) });
    expect(chainOf("localnet")).toBe("solana:localnet");
    expect(chainOf("mainnet")).toBe("solana:mainnet");
    expect(chainOf(undefined)).toBe("solana:devnet");
  });

  it("tells a refusal from a failure", async () => {
    await expect(connectStandard(fakeWallet("Phantom", { refuse: "connect" }).wallet, "devnet")).rejects.toBeInstanceOf(WalletDeclined);
    const connection = await connectStandard(fakeWallet("Phantom", { refuse: "sign" }).wallet, "devnet");
    await expect(connection.sign("AQID", MESSAGE)).rejects.toBeInstanceOf(WalletDeclined);
    // A wallet with no Solana account to share.
    await expect(connectStandard(fakeWallet("Phantom", { chains: ["eip155:1"] }).wallet, "devnet")).rejects.toThrow(/no Solana account/);
  });

  it("waits a moment for a wallet that has not announced itself yet", async () => {
    const registry = new WalletRegistry(null);
    const { wallet, address } = fakeWallet("Solflare");
    const pending = connectSolana("solflare", "devnet", registry, 500);
    setTimeout(() => registry.register(wallet), 10);
    expect((await pending).address).toBe(address);
    await expect(connectSolana("backpack", "devnet", registry, 20)).rejects.toThrow(/not installed/);
    await expect(connectSolana("backpack", "devnet", registry, 0)).rejects.toThrow(/not installed/);
  });
});

describe("links and credits", () => {
  it("puts a transaction's id into the explorer's template", () => {
    const tx = "5AGhsGMMthbAUi4QG6U7GUMZaSvG7ac38isfPXZ4D2cjCoUE465ioJjmk1Kizu72XYSnPtuR8VxjX1JFVJm4Gum5";
    expect(explorerUrl("https://explorer.solana.com/tx/{tx}?cluster=devnet", tx)).toBe(
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`,
    );
    // A template without the mark is a prefix.
    expect(explorerUrl("https://solscan.io/tx/", tx)).toBe(`https://solscan.io/tx/${tx}`);
  });

  it("credits CoinGecko where the prices are its own, and nowhere else", () => {
    expect(fromCoinGecko("CoinGecko API")).toBe(true);
    expect(fromCoinGecko("coingecko onchain")).toBe(true);
    expect(fromCoinGecko("Simulated")).toBe(false);
    expect(fromCoinGecko("")).toBe(false);
    expect(fromCoinGecko(undefined)).toBe(false);
    expect(COINGECKO_URL).toBe("https://www.coingecko.com?utm_source=soloption&utm_medium=referral");
  });
});
