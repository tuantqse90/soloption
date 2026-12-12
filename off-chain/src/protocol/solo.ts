import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  type Connection,
  Ed25519Program,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import { hexToBytes } from "@noble/hashes/utils";

import { priceMessage, type SignedPrice } from "../oracle/sign.js";
import { accountDiscriminator, decodeAccount, encodeInstruction, idl, instructionAccounts } from "./codec.js";
import type { Side } from "./math.js";

// The protocol library: where every account of the market lives, how to read
// it, and one function per instruction. It builds instructions and leaves
// transactions (who pays, who signs, when to send) to its caller.
//
// Amounts are bigint base units of the stablecoin (6 decimals), prices are
// bigint (the price times 10^12), times are POSIX milliseconds as numbers.

export type Params = {
  payoutMinBps: number;
  payoutMaxBps: number;
  minStake: bigint;
  maxStake: bigint;
  maxExposureBps: number;
  minLeadMs: number;
  maxDurationMs: number;
  maxQuoteAgeMs: number;
  refundDelayMs: number;
  withdrawDelayMs: number;
  autoPayMaxBps: number;
  protocolFeeBps: number;
};

/** The market's configuration, as the Config account holds it. Keys are base58. */
export type ConfigView = {
  admin: string;
  oracle: string;
  treasury: string;
  stableMint: string;
  paused: boolean;
  params: Params;
};

/** What `initialize` and `set_config` take. */
export type ConfigArgs = { oracle: string; treasury: string; paused: boolean; params: Params };

export type VaultView = {
  shares: bigint;
  reserved: bigint;
  /** Stake plus reserve of every open position: held, and not free. */
  locked: bigint;
  /** The protocol's fees waiting for the treasury. */
  fees: bigint;
  openPositions: number;
  /** Everything in the vault's token account. */
  balance: bigint;
  /** What is free: `balance - locked - fees`. */
  liquid: bigint;
};

export type PositionView = {
  /** The position account's address: its id. */
  address: string;
  owner: string;
  /** The token account the result is paid to. */
  payout: string;
  rentPayer: string;
  feed: string;
  side: Side;
  strike: bigint;
  openedAt: number;
  expiry: number;
  stake: bigint;
  reserve: bigint;
  nonce: bigint;
  fromAccount: boolean;
};

export type RequestView = {
  address: string;
  owner: string;
  rentPayer: string;
  shares: bigint;
  claimableAt: number;
  nonce: bigint;
};

export type AccountView = {
  address: string;
  owner: string;
  /** The trading key, base58. */
  session: string;
  sessionExpiry: number;
  /** The stablecoin the account holds. */
  tusd: bigint;
};

export type OpenArgs = {
  nonce: bigint;
  feed: string;
  side: Side;
  strike: bigint;
  openedAt: number;
  expiry: number;
  stake: bigint;
  reserve: bigint;
};

const seed = (text: string) => Buffer.from(text);
const u64le = (value: bigint) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
};
const key = (value: PublicKey | string) => (typeof value === "string" ? new PublicKey(value) : value);

/** The amount in an SPL token account's data; 0 for an account that is not there. */
export function tokenAmount(data: Uint8Array | undefined | null): bigint {
  if (!data || data.length < 72) return 0n;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readBigUInt64LE(64);
}

/** A fresh 64-bit nonce: what makes one owner's positions and requests distinct accounts. */
export function newNonce(): bigint {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes).readBigUInt64LE(0);
}

function params(raw: Record<string, unknown>): Params {
  return {
    payoutMinBps: raw.payoutMinBps as number,
    payoutMaxBps: raw.payoutMaxBps as number,
    minStake: raw.minStake as bigint,
    maxStake: raw.maxStake as bigint,
    maxExposureBps: raw.maxExposureBps as number,
    minLeadMs: Number(raw.minLeadMs),
    maxDurationMs: Number(raw.maxDurationMs),
    maxQuoteAgeMs: Number(raw.maxQuoteAgeMs),
    refundDelayMs: Number(raw.refundDelayMs),
    withdrawDelayMs: Number(raw.withdrawDelayMs),
    autoPayMaxBps: raw.autoPayMaxBps as number,
    protocolFeeBps: raw.protocolFeeBps as number,
  };
}

function configArgs(args: ConfigArgs): Record<string, unknown> {
  return {
    oracle: args.oracle,
    treasury: args.treasury,
    paused: args.paused,
    params: {
      ...args.params,
      minLeadMs: BigInt(args.params.minLeadMs),
      maxDurationMs: BigInt(args.params.maxDurationMs),
      maxQuoteAgeMs: BigInt(args.params.maxQuoteAgeMs),
      refundDelayMs: BigInt(args.params.refundDelayMs),
      withdrawDelayMs: BigInt(args.params.withdrawDelayMs),
    },
  };
}

/** Metaplex Token Metadata: the program wallets and explorers read a token's name from. */
export const TOKEN_METADATA_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

export class Solo {
  readonly programId: PublicKey;
  readonly config: PublicKey;
  readonly vault: PublicKey;
  readonly vaultTokens: PublicKey;
  readonly shareMint: PublicKey;
  readonly shareEscrow: PublicKey;
  /** The test stablecoin this program can mint, and its mint authority. */
  readonly tusdMint: PublicKey;
  readonly faucetAuthority: PublicKey;
  private stable: PublicKey | null = null;

  constructor(
    readonly connection: Connection,
    programId: PublicKey | string = idl().address,
  ) {
    this.programId = key(programId);
    this.config = this.pda(seed("config"));
    this.vault = this.pda(seed("vault"));
    this.vaultTokens = this.pda(seed("vault_tokens"));
    this.shareMint = this.pda(seed("share_mint"));
    this.shareEscrow = this.pda(seed("share_escrow"));
    this.tusdMint = this.pda(seed("tusd"));
    this.faucetAuthority = this.pda(seed("faucet"));
  }

  // ------------------------------------------------------------- addresses

  private pda(...seeds: Buffer[]): PublicKey {
    return PublicKey.findProgramAddressSync(seeds, this.programId)[0];
  }

  accountOf(owner: PublicKey | string): PublicKey {
    return this.pda(seed("account"), key(owner).toBuffer());
  }

  accountTokensOf(owner: PublicKey | string): PublicKey {
    return this.pda(seed("account_tokens"), key(owner).toBuffer());
  }

  positionOf(owner: PublicKey | string, nonce: bigint): PublicKey {
    return this.pda(seed("position"), key(owner).toBuffer(), u64le(nonce));
  }

  withdrawalOf(owner: PublicKey | string, nonce: bigint): PublicKey {
    return this.pda(seed("withdrawal"), key(owner).toBuffer(), u64le(nonce));
  }

  /** The stablecoin of this market: the mint in its Config. USDC until one is read. */
  get stableMint(): PublicKey {
    return this.stable ?? this.tusdMint;
  }

  /** An owner's associated token account of a mint. */
  ata(owner: PublicKey | string, mint: PublicKey = this.stableMint): PublicKey {
    return getAssociatedTokenAddressSync(mint, key(owner), true);
  }

  /** Create an owner's associated token account if it is not there. */
  createAta(payer: PublicKey | string, owner: PublicKey | string, mint: PublicKey = this.stableMint): TransactionInstruction {
    return createAssociatedTokenAccountIdempotentInstruction(key(payer), this.ata(owner, mint), key(owner), mint);
  }

  // ----------------------------------------------------------------- reads

  /** The market's configuration; null when the instance is not initialised. */
  async fetchConfig(): Promise<ConfigView | null> {
    const info = await this.connection.getAccountInfo(this.config);
    if (info === null) return null;
    const raw = decodeAccount<Record<string, unknown>>("Config", info.data);
    if (raw === null) return null;
    this.stable = raw.stableMint as PublicKey;
    return {
      admin: (raw.admin as PublicKey).toBase58(),
      oracle: (raw.oracle as PublicKey).toBase58(),
      treasury: (raw.treasury as PublicKey).toBase58(),
      stableMint: (raw.stableMint as PublicKey).toBase58(),
      paused: raw.paused as boolean,
      params: params(raw.params as Record<string, unknown>),
    };
  }

  /** The vault's books and what its token account holds, read together. */
  async fetchVault(): Promise<VaultView> {
    const [state, tokens] = await this.connection.getMultipleAccountsInfo([this.vault, this.vaultTokens]);
    const raw = state ? decodeAccount<Record<string, bigint>>("Vault", state.data) : null;
    if (raw === null) throw new Error("The market is not initialised on this chain");
    const balance = tokenAmount(tokens?.data);
    const locked = raw.locked!;
    const fees = raw.fees!;
    return {
      shares: raw.shares!,
      reserved: raw.reserved!,
      locked,
      fees,
      openPositions: Number(raw.openPositions),
      balance,
      liquid: balance - locked - fees,
    };
  }

  private static position(address: PublicKey, raw: Record<string, unknown>): PositionView {
    return {
      address: address.toBase58(),
      owner: (raw.owner as PublicKey).toBase58(),
      payout: (raw.payout as PublicKey).toBase58(),
      rentPayer: (raw.rentPayer as PublicKey).toBase58(),
      feed: raw.feed as string,
      side: raw.side as Side,
      strike: raw.strike as bigint,
      openedAt: Number(raw.openedAt),
      expiry: Number(raw.expiry),
      stake: raw.stake as bigint,
      reserve: raw.reserve as bigint,
      nonce: raw.nonce as bigint,
      fromAccount: raw.fromAccount as boolean,
    };
  }

  private async accountsOf(name: string): Promise<{ pubkey: PublicKey; data: Buffer }[]> {
    const found = await this.connection.getProgramAccounts(this.programId, {
      filters: [{ memcmp: { offset: 0, bytes: bs58Of(accountDiscriminator(name)) } }],
    });
    return found.map((f) => ({ pubkey: f.pubkey, data: f.account.data }));
  }

  /** Every open position. */
  async fetchPositions(): Promise<PositionView[]> {
    const out: PositionView[] = [];
    for (const { pubkey, data } of await this.accountsOf("Position")) {
      const raw = decodeAccount<Record<string, unknown>>("Position", data);
      if (raw !== null) out.push(Solo.position(pubkey, raw));
    }
    return out;
  }

  /** One position; null when it is closed (or never was). */
  async fetchPosition(address: PublicKey | string): Promise<PositionView | null> {
    const info = await this.connection.getAccountInfo(key(address));
    const raw = info ? decodeAccount<Record<string, unknown>>("Position", info.data) : null;
    return raw === null ? null : Solo.position(key(address), raw);
  }

  /** Every withdrawal request waiting. */
  async fetchRequests(): Promise<RequestView[]> {
    const out: RequestView[] = [];
    for (const { pubkey, data } of await this.accountsOf("Withdrawal")) {
      const raw = decodeAccount<Record<string, unknown>>("Withdrawal", data);
      if (raw === null) continue;
      out.push({
        address: pubkey.toBase58(),
        owner: (raw.owner as PublicKey).toBase58(),
        rentPayer: (raw.rentPayer as PublicKey).toBase58(),
        shares: raw.shares as bigint,
        claimableAt: Number(raw.claimableAt),
        nonce: raw.nonce as bigint,
      });
    }
    return out;
  }

  /** An owner's trading account; null when they have none. */
  async fetchAccount(owner: PublicKey | string): Promise<AccountView | null> {
    const address = this.accountOf(owner);
    const [state, tokens] = await this.connection.getMultipleAccountsInfo([address, this.accountTokensOf(owner)]);
    const raw = state ? decodeAccount<Record<string, unknown>>("TradingAccount", state.data) : null;
    if (raw === null) return null;
    return {
      address: address.toBase58(),
      owner: (raw.owner as PublicKey).toBase58(),
      session: (raw.session as PublicKey).toBase58(),
      sessionExpiry: Number(raw.sessionExpiry),
      tusd: tokenAmount(tokens?.data),
    };
  }

  /**
   * What an owner holds, in one request: the wallet's SOL, stablecoin and
   * shares, and the trading account with its key.
   */
  async fetchHoldings(owner: PublicKey | string): Promise<{
    lamports: bigint;
    tusd: bigint;
    shares: bigint;
    account: AccountView | null;
  }> {
    const account = this.accountOf(owner);
    const [wallet, tusd, shares, state, tokens] = await this.connection.getMultipleAccountsInfo([
      key(owner),
      this.ata(owner),
      this.ata(owner, this.shareMint),
      account,
      this.accountTokensOf(owner),
    ]);
    const raw = state ? decodeAccount<Record<string, unknown>>("TradingAccount", state.data) : null;
    return {
      lamports: BigInt(wallet?.lamports ?? 0),
      tusd: tokenAmount(tusd?.data),
      shares: tokenAmount(shares?.data),
      account:
        raw === null
          ? null
          : {
              address: account.toBase58(),
              owner: (raw.owner as PublicKey).toBase58(),
              session: (raw.session as PublicKey).toBase58(),
              sessionExpiry: Number(raw.sessionExpiry),
              tusd: tokenAmount(tokens?.data),
            },
    };
  }

  /** The chain's clock in POSIX milliseconds: what the program's time checks see. */
  async chainTime(): Promise<number> {
    const info = await this.connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
    if (info === null || info.data.length < 40) throw new Error("The chain's clock could not be read");
    return Number(info.data.readBigInt64LE(32)) * 1000;
  }

  // ---------------------------------------------------------- instructions

  private ix(name: string, accounts: Record<string, PublicKey>, args: Record<string, unknown> = {}) {
    return new TransactionInstruction({
      programId: this.programId,
      keys: instructionAccounts(name, accounts),
      data: encodeInstruction(name, args),
    });
  }

  /** Create the market: its configuration and an empty vault. The signer becomes the admin. */
  initialize(input: { admin: PublicKey | string; stableMint?: PublicKey | string; args: ConfigArgs }) {
    return this.ix(
      "initialize",
      {
        admin: key(input.admin),
        config: this.config,
        vault: this.vault,
        stableMint: key(input.stableMint ?? this.tusdMint),
        vaultTokens: this.vaultTokens,
        shareMint: this.shareMint,
        shareEscrow: this.shareEscrow,
      },
      { args: configArgs(input.args) },
    );
  }

  setConfig(input: { admin: PublicKey | string; args: ConfigArgs }) {
    return this.ix("set_config", { admin: key(input.admin), config: this.config }, { args: configArgs(input.args) });
  }

  /** Take fees out of the vault to a token account of the treasury's choosing. */
  collectFees(input: { treasury: PublicKey | string; to: PublicKey | string; amount: bigint }) {
    return this.ix(
      "collect_fees",
      {
        treasury: key(input.treasury),
        config: this.config,
        vault: this.vault,
        vaultTokens: this.vaultTokens,
        to: key(input.to),
      },
      { amount: input.amount },
    );
  }

  /** Create USDC, the test stablecoin. Once per program. */
  initFaucet(input: { payer: PublicKey | string }) {
    return this.ix("init_faucet", { payer: key(input.payer), tusdMint: this.tusdMint, faucet: this.faucetAuthority });
  }

  /** The Token Metadata account of the test stablecoin's mint: where wallets read its name. */
  get tusdMetadata(): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), TOKEN_METADATA_ID.toBuffer(), this.tusdMint.toBuffer()],
      TOKEN_METADATA_ID,
    )[0];
  }

  /** Name the test stablecoin for wallets and explorers. Once: the name is fixed in the program. */
  nameFaucetToken(input: { payer: PublicKey | string }) {
    return this.ix("name_faucet_token", {
      payer: key(input.payer),
      tusdMint: this.tusdMint,
      faucet: this.faucetAuthority,
      metadata: this.tusdMetadata,
      tokenMetadataProgram: TOKEN_METADATA_ID,
    });
  }

  /** Mint test USDC to a token account: at most 10,000 at a time. */
  faucet(input: { to: PublicKey | string; amount: bigint }) {
    return this.ix(
      "faucet",
      { tusdMint: this.tusdMint, faucet: this.faucetAuthority, to: key(input.to) },
      { amount: input.amount },
    );
  }

  /** Add liquidity from a token account of the depositor's; shares go to their associated account. */
  deposit(input: { depositor: PublicKey | string; amount: bigint; minShares?: bigint; from?: PublicKey | string }) {
    return this.ix(
      "deposit",
      {
        depositor: key(input.depositor),
        config: this.config,
        vault: this.vault,
        vaultTokens: this.vaultTokens,
        shareMint: this.shareMint,
        from: key(input.from ?? this.ata(input.depositor)),
        sharesTo: this.ata(input.depositor, this.shareMint),
      },
      { amount: input.amount, minShares: input.minShares ?? 0n },
    );
  }

  /** Lock shares in a withdrawal request, paid after the notice. */
  requestWithdraw(input: { owner: PublicKey | string; payer: PublicKey | string; nonce: bigint; shares: bigint }) {
    return this.ix(
      "request_withdraw",
      {
        owner: key(input.owner),
        payer: key(input.payer),
        config: this.config,
        vault: this.vault,
        shareMint: this.shareMint,
        shareEscrow: this.shareEscrow,
        ownerShares: this.ata(input.owner, this.shareMint),
        withdrawal: this.withdrawalOf(input.owner, input.nonce),
      },
      { nonce: input.nonce, shares: input.shares },
    );
  }

  /** Pay a request that is due into its owner's associated token account. */
  payWithdrawal(input: { authority: PublicKey | string; request: RequestView }) {
    return this.ix("pay_withdrawal", {
      authority: key(input.authority),
      config: this.config,
      vault: this.vault,
      vaultTokens: this.vaultTokens,
      shareMint: this.shareMint,
      shareEscrow: this.shareEscrow,
      withdrawal: key(input.request.address),
      ownerTokens: this.ata(input.request.owner),
      rentPayer: key(input.request.rentPayer),
    });
  }

  cancelWithdrawal(input: { request: RequestView }) {
    return this.ix("cancel_withdrawal", {
      owner: key(input.request.owner),
      vault: this.vault,
      shareMint: this.shareMint,
      shareEscrow: this.shareEscrow,
      withdrawal: key(input.request.address),
      sharesTo: this.ata(input.request.owner, this.shareMint),
      rentPayer: key(input.request.rentPayer),
    });
  }

  /** Move funds into the owner's trading account and name its trading key. */
  fundAccount(input: {
    owner: PublicKey | string;
    payer: PublicKey | string;
    amount: bigint;
    session: PublicKey | string;
    sessionExpiry: number;
  }) {
    return this.ix(
      "fund_account",
      {
        owner: key(input.owner),
        payer: key(input.payer),
        config: this.config,
        stableMint: this.stableMint,
        tradingAccount: this.accountOf(input.owner),
        accountTokens: this.accountTokensOf(input.owner),
        from: this.ata(input.owner),
      },
      { amount: input.amount, session: key(input.session), sessionExpiry: BigInt(input.sessionExpiry) },
    );
  }

  /** Take funds out of the trading account, to the owner's associated token account by default. */
  withdrawAccount(input: { owner: PublicKey | string; amount: bigint; to?: PublicKey | string }) {
    return this.ix(
      "withdraw_account",
      {
        owner: key(input.owner),
        tradingAccount: this.accountOf(input.owner),
        accountTokens: this.accountTokensOf(input.owner),
        to: key(input.to ?? this.ata(input.owner)),
      },
      { amount: input.amount },
    );
  }

  private static openArgs(args: OpenArgs): Record<string, unknown> {
    return { ...args, openedAt: BigInt(args.openedAt), expiry: BigInt(args.expiry) };
  }

  /** Open a position from the owner's wallet. Signed by the owner, the oracle and the payer. */
  open(input: { owner: PublicKey | string; oracle: PublicKey | string; payer: PublicKey | string; args: OpenArgs }) {
    return this.ix(
      "open",
      {
        owner: key(input.owner),
        oracle: key(input.oracle),
        payer: key(input.payer),
        config: this.config,
        vault: this.vault,
        vaultTokens: this.vaultTokens,
        position: this.positionOf(input.owner, input.args.nonce),
        ownerTokens: this.ata(input.owner),
      },
      { args: Solo.openArgs(input.args) },
    );
  }

  /** Open a position from a trading account. Signed by its trading key (or its owner), the oracle and the payer. */
  openFromAccount(input: {
    authority: PublicKey | string;
    owner: PublicKey | string;
    oracle: PublicKey | string;
    payer: PublicKey | string;
    args: OpenArgs;
  }) {
    return this.ix(
      "open_from_account",
      {
        authority: key(input.authority),
        oracle: key(input.oracle),
        payer: key(input.payer),
        config: this.config,
        vault: this.vault,
        vaultTokens: this.vaultTokens,
        tradingAccount: this.accountOf(input.owner),
        accountTokens: this.accountTokensOf(input.owner),
        position: this.positionOf(input.owner, input.args.nonce),
      },
      { args: Solo.openArgs(input.args) },
    );
  }

  private closeAccounts(position: PositionView): Record<string, PublicKey> {
    return {
      config: this.config,
      vault: this.vault,
      vaultTokens: this.vaultTokens,
      position: key(position.address),
      payout: key(position.payout),
      rentPayer: key(position.rentPayer),
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
    };
  }

  /**
   * Settle a position at a signed price: two instructions that must stay
   * next to each other, the Ed25519 program verifying the oracle's signature
   * and then the settlement, which reads what the first one verified.
   */
  settle(input: { position: PositionView; oracle: PublicKey | string; price: SignedPrice }): TransactionInstruction[] {
    const { position, price } = input;
    if (price.feed !== position.feed || price.time !== position.expiry) {
      throw new Error("The price is not for this position's feed and expiry");
    }
    const proof = Ed25519Program.createInstructionWithPublicKey({
      publicKey: key(input.oracle).toBytes(),
      message: priceMessage(price.feed, price.time, price.price),
      signature: hexToBytes(price.signature),
    });
    return [proof, this.ix("settle", this.closeAccounts(position), { price: price.price })];
  }

  /** Refund a position nobody closed at its price within the delay. */
  refund(input: { position: PositionView }) {
    return this.ix("refund", this.closeAccounts(input.position));
  }
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 of a few bytes, for an RPC filter. */
function bs58Of(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let out = "";
  while (value > 0n) {
    out = BASE58[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

export { ASSOCIATED_TOKEN_PROGRAM_ID, SystemProgram, TOKEN_PROGRAM_ID };
