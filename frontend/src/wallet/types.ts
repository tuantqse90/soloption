import type { TxSignature, WalletSnapshot } from "../api/types";

/**
 * What signing a transaction gives back, in the two forms the service takes:
 * the bare signature, or the whole transaction as a wallet returned it.
 */
export type Signed = { signatures?: TxSignature[]; signedTx?: string };

/** A connected wallet: the owner key of the trader's funds. */
export interface WalletConnection {
  readonly kind: "browser" | "solana";
  /** "browser", or the wallet's name in the Wallet Standard registry, lower case. */
  readonly id: string;
  /** What to call it on screen. */
  readonly name: string;
  readonly icon?: string;
  /** The public key, base58. */
  readonly address: string;
  /** The same public key: the `owner` of everything the service keeps for it. */
  readonly owner: string;
  /** What `POST /v1/tx/build` needs to know about the wallet. */
  snapshot(): Promise<WalletSnapshot>;
  /**
   * Sign a transaction the service built: `tx` is the transaction and
   * `message` the bytes a signature is over, both base64.
   */
  sign(tx: string, message: string): Promise<Signed>;
  /**
   * Sign a line of text with the wallet's own key, where the wallet can do
   * that without a transaction: the wallet in this browser.
   */
  signText?(text: string): TxSignature;
}

/** A person said no in their wallet. */
export class WalletDeclined extends Error {
  constructor(message = "You declined in your wallet.") {
    super(message);
    this.name = "WalletDeclined";
  }
}
