import type { Network } from "../api/types";
import { fromBase64, toBase58, toBase64 } from "../lib/base58";
import { isAddress } from "../lib/keys";
import { WalletDeclined, type WalletConnection } from "./types";

// Solana wallets (Phantom, Solflare, Backpack and the rest), found through the
// Wallet Standard: a wallet announces itself with a window event, the app
// announces that it is listening with another, and either one arriving second
// still finds the first. No library is needed for that, and none is used.
//
// The app asks a wallet for its account, hands it a transaction the service
// built (the operator pays the fee and has signed already) and sends the
// signed transaction back. The service takes the owner's signature out of it
// and checks it against the message it built, so a wallet that changed the
// transaction is refused there.

type StandardAccount = {
  address: string;
  publicKey: Uint8Array;
  chains?: readonly string[];
  features?: readonly string[];
};

type ConnectFeature = {
  connect(input?: { silent?: boolean }): Promise<{ accounts: readonly StandardAccount[] }>;
};

type SignTransactionFeature = {
  signTransaction(
    ...inputs: { account: StandardAccount; transaction: Uint8Array; chain?: string }[]
  ): Promise<readonly { signedTransaction: Uint8Array }[]>;
};

export type StandardWallet = {
  name: string;
  icon?: string;
  chains?: readonly string[];
  features: Record<string, unknown>;
  accounts?: readonly StandardAccount[];
};

export type InstalledWallet = { id: string; name: string; icon?: string };

/** Wallets shown first, and offered (as not installed) when missing. */
export const FEATURED: readonly { id: string; name: string }[] = [
  { id: "phantom", name: "Phantom" },
  { id: "solflare", name: "Solflare" },
  { id: "backpack", name: "Backpack" },
];

/**
 * Are installed wallets offered? Only on mainnet. Off it, a wallet that knows
 * mainnet alone cannot read the transaction and will not confirm it (OKX), and
 * the others need a setting changed first: there the app offers the wallet in
 * this browser and nothing else.
 */
export function externalWallets(network: Network | undefined, sim = false): boolean {
  return !sim && network === "mainnet";
}

/** How a wallet is remembered and asked for: its name, lower case. */
export function walletId(name: string): string {
  return name.trim().toLowerCase();
}

/** The chain a transaction is for, as the Wallet Standard names it. */
export function chainOf(network: Network | undefined): string {
  return `solana:${network ?? "devnet"}`;
}

function usable(wallet: unknown): wallet is StandardWallet {
  if (typeof wallet !== "object" || wallet === null) return false;
  const w = wallet as Partial<StandardWallet>;
  if (typeof w.name !== "string" || typeof w.features !== "object" || w.features === null) return false;
  const connect = (w.features["standard:connect"] as Partial<ConnectFeature> | undefined)?.connect;
  const sign = (w.features["solana:signTransaction"] as Partial<SignTransactionFeature> | undefined)?.signTransaction;
  return typeof connect === "function" && typeof sign === "function";
}

type Events = Pick<EventTarget, "addEventListener" | "dispatchEvent">;

/**
 * The wallets that announced themselves on a window. Wallets of other chains,
 * and ones that cannot sign a Solana transaction, are left out.
 */
export class WalletRegistry {
  private readonly wallets: StandardWallet[] = [];
  private readonly listeners = new Set<() => void>();
  private list: InstalledWallet[] = [];

  constructor(target: Events | null) {
    if (target === null) return;
    const api = Object.freeze({ register: (...wallets: unknown[]) => this.register(...wallets) });
    try {
      // A wallet that loads after the app announces itself: answer it.
      target.addEventListener("wallet-standard:register-wallet", (event) => {
        const callback = (event as CustomEvent<unknown>).detail;
        if (typeof callback === "function") (callback as (api: unknown) => void)(api);
      });
      // Wallets that loaded before the app are waiting for this.
      target.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
    } catch {
      // No events here (a test, a very old browser): no injected wallets.
    }
  }

  /** What a wallet calls. Returns the function that takes them out again. */
  register(...wallets: unknown[]): () => void {
    const added: StandardWallet[] = [];
    for (const wallet of wallets) {
      if (!usable(wallet) || this.wallets.includes(wallet)) continue;
      this.wallets.push(wallet);
      added.push(wallet);
    }
    if (added.length > 0) this.changed();
    return () => {
      for (const wallet of added) {
        const at = this.wallets.indexOf(wallet);
        if (at >= 0) this.wallets.splice(at, 1);
      }
      if (added.length > 0) this.changed();
    };
  }

  private changed(): void {
    const rank = (id: string) => {
      const i = FEATURED.findIndex((f) => f.id === id);
      return i < 0 ? FEATURED.length : i;
    };
    const seen = new Set<string>();
    this.list = this.wallets
      .map((w) => ({ id: walletId(w.name), name: w.name, icon: typeof w.icon === "string" ? w.icon : undefined }))
      // Two wallets under one name: the first to announce itself is the one.
      .filter((w) => (seen.has(w.id) ? false : (seen.add(w.id), true)))
      .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
    for (const listener of this.listeners) listener();
  }

  /** The wallets this browser has, featured ones first. The same array until they change. */
  installed(): InstalledWallet[] {
    return this.list;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  find(id: string): StandardWallet | undefined {
    return this.wallets.find((w) => walletId(w.name) === id);
  }

  /**
   * A wallet by its id, waiting a moment for one that has not announced
   * itself yet: extensions load beside the page, not before it.
   */
  async wait(id: string, timeoutMs: number): Promise<StandardWallet | undefined> {
    const found = this.find(id);
    if (found !== undefined || timeoutMs <= 0) return found;
    return new Promise((resolve) => {
      const done = (wallet: StandardWallet | undefined) => {
        clearTimeout(timer);
        unsubscribe();
        resolve(wallet);
      };
      const unsubscribe = this.subscribe(() => {
        const wallet = this.find(id);
        if (wallet !== undefined) done(wallet);
      });
      const timer = setTimeout(() => done(this.find(id)), timeoutMs);
    });
  }
}

let shared: WalletRegistry | null = null;

/** The registry of this page's window, started on first use. */
export function walletRegistry(): WalletRegistry {
  if (shared === null) {
    const target = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
    shared = new WalletRegistry(target);
  }
  return shared;
}

export function installedWallets(): InstalledWallet[] {
  return walletRegistry().installed();
}

/** A wallet's refusal, in whichever of the shapes wallets use. */
function isRefusal(err: unknown): boolean {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  const text = `${typeof e?.name === "string" ? e.name : ""} ${typeof e?.message === "string" ? e.message : ""}`.toLowerCase();
  // EIP-1193's 4001 is what Phantom and others answer a "no" with.
  return e?.code === 4001 || /declin|reject|refus|cancel|denied|user abort/.test(text);
}

/**
 * Connect a wallet that is in the registry. `network` is the one the app runs
 * on; the wallet is asked to sign for that chain.
 */
export async function connectStandard(wallet: StandardWallet, network: Network | undefined): Promise<WalletConnection> {
  const connect = wallet.features["standard:connect"] as ConnectFeature;
  const signer = wallet.features["solana:signTransaction"] as SignTransactionFeature;
  let accounts: readonly StandardAccount[];
  try {
    accounts = (await connect.connect()).accounts;
  } catch (err) {
    if (isRefusal(err)) throw new WalletDeclined("You did not let the wallet connect.");
    throw new Error("The wallet could not be opened. Unlock it and try again.");
  }
  const chain = chainOf(network);
  const solana = (a: StandardAccount) => a.chains === undefined || a.chains.some((c) => c.startsWith("solana:"));
  const account = accounts.find((a) => solana(a) && a.chains?.includes(chain)) ?? accounts.find(solana);
  if (account === undefined) throw new Error("The wallet shared no Solana account.");
  const address = account.publicKey?.length === 32 ? toBase58(Uint8Array.from(account.publicKey)) : account.address;
  if (!isAddress(address)) throw new Error("The wallet gave an address that is not a Solana address.");
  const featured = FEATURED.find((f) => f.id === walletId(wallet.name));

  return {
    kind: "solana",
    id: walletId(wallet.name),
    name: featured?.name ?? wallet.name,
    icon: typeof wallet.icon === "string" ? wallet.icon : undefined,
    address,
    owner: address,
    snapshot: async () => ({ address }),
    sign: async (tx) => {
      let signed: readonly { signedTransaction: Uint8Array }[];
      try {
        // The operator has signed already; the wallet adds the owner's
        // signature and must leave the message as it is.
        signed = await signer.signTransaction({ account, transaction: fromBase64(tx), chain });
      } catch (err) {
        if (isRefusal(err)) throw new WalletDeclined();
        throw new Error("The wallet could not sign the transaction.");
      }
      const bytes = signed[0]?.signedTransaction;
      if (!bytes || bytes.length === 0) throw new Error("The wallet gave no signed transaction back.");
      return { signedTx: toBase64(Uint8Array.from(bytes)) };
    },
  };
}

/** Connect an injected wallet by its id, waiting a moment for it to announce itself. */
export async function connectSolana(
  id: string,
  network: Network | undefined,
  registry: WalletRegistry = walletRegistry(),
  waitMs = 1500,
): Promise<WalletConnection> {
  const wallet = await registry.wait(id, waitMs);
  if (wallet === undefined) throw new Error("That wallet is not installed in this browser.");
  return connectStandard(wallet, network);
}
