// The operator service's HTTP API, as docs/init-prompt.md section 5.5 states
// it. Amounts are decimal strings in base units (tUSD 6 decimals, lamports),
// prices are numbers in USD, times are POSIX milliseconds. Public keys (and so
// owners and addresses) are base58, Ed25519 signatures are hex, transactions
// and their messages are base64, transaction ids are base58 signatures.

/** "localnet": a solana-test-validator on this machine. "devnet": Solana's public Devnet. */
export type Network = "localnet" | "devnet" | "testnet" | "mainnet";
export type Side = "higher" | "lower";

/**
 * Priced positions the keeper has still to close: `due` of them, `late` of
 * them longer than it should take, the oldest `oldestMs` past its expiry.
 * `late` above 0 means settlements are not landing.
 */
export type Settlement = { due: number; late: number; oldestMs: number };

/**
 * What a service that is still setting up its instance is waiting for. On its
 * first run on a public network the operator wallet has to be funded, and the
 * deployment then takes a moment. Amounts are lamports, as decimal strings.
 */
export type Setup = {
  /** "funding": the operator wallet waits for SOL. "deploying": the instance is going on chain. */
  phase: "funding" | "deploying";
  /** The operator wallet's address: where the SOL is sent. */
  address: string;
  needed: string;
  held: string;
  /** Where test SOL comes from. null where the service funds itself (a local validator). */
  faucet: string | null;
  /** The steps the deployment has finished, oldest first. */
  log: string[];
  /** What the service is doing now. */
  doing: string;
};

/**
 * `ok: true`: the API is there. `ok: false`: the service is up but still
 * setting up its instance, and every other route answers 503 `SETTING_UP`.
 */
export type Health =
  | { ok: true; network: Network; tip: { slot: number; time: number }; settlement?: Settlement }
  | { ok: false; network: Network; setup: Setup };

export type Feed = {
  /** "SOL/USD" */
  id: string;
  /** "Solana" */
  name: string;
  /** "Majors", "Solana long tail", "Tokenized stocks". */
  group: string;
  /** The token's logo, from CoinGecko. Absent: the app draws a mark of its own. */
  image?: string;
  /** Where this market's price comes from, to show as it is: "CoinGecko · bonk". */
  source?: string;
  /** Decimals a price of this market is shown with. */
  decimals: number;
  /**
   * What a win adds to the stake right now, in basis points of it. It follows
   * the market's volume: see `Config.payout`.
   */
  payoutBps: number;
  /** The stakes that landed on this market in the last hour, in base units. */
  volume?: string;
  /** The next step up and the volume it takes; null at the top. */
  next?: { payoutBps: number; volume: string } | null;
};

/** A market's rate, or the volume behind it, changed. */
export type PayoutEvent = { feed: string; payoutBps: number; volume: string; next: { payoutBps: number; volume: string } | null };

/** How a market's rate follows its volume: `quietBps` with nothing traded in the window, `busyBps` from `fullVolume` on. */
export type PayoutSchedule = { quietBps: number; busyBps: number; stepBps: number; fullVolume: string; windowMs: number };

export type Duration = { seconds: number; cutoff: number };

export type Config = {
  network: Network;
  /**
   * A transaction's URL on a block explorer, with `{tx}` where its id goes:
   * "https://explorer.solana.com/tx/{tx}?cluster=devnet". null: none.
   */
  explorer: string | null;
  /** The test stablecoin: an SPL mint. */
  tusd: { mint: string; decimals: 6 };
  /** The program and its accounts: the settings, the vault, the mint of the vault's shares. */
  program: { id: string; config: string; vault: string; shareMint: string };
  settings: { paused: boolean };
  params: {
    payoutMinBps: number;
    payoutMaxBps: number;
    minStake: string;
    maxStake: string;
    maxExposureBps: number;
    minLeadMs: number;
    maxDurationMs: number;
    maxQuoteAgeMs: number;
    refundDelayMs: number;
    /** The least time between asking to withdraw from the vault and being paid. */
    withdrawDelayMs: number;
    /**
     * A due withdrawal is paid by itself only while at most this part of the
     * vault is set aside for open trades.
     */
    autoPayMaxBps: number;
    /** The protocol's part of every stake, in basis points; the vault pays it. */
    protocolFeeBps?: number;
    /** The public key that may collect the fees. */
    treasury?: string;
  };
  feeds: Feed[];
  durations: Duration[];
  /**
   * From signing a withdrawal request to its payment being due, at most: the
   * time the request has to land, then the vault's notice period.
   */
  withdrawWaitMs: number;
  /** Where the prices come from, to show as it is: "CoinGecko API", "Simulated". */
  priceSource: string;
  /** How a market's rate follows its volume. Absent on a service that pays one fixed rate per market. */
  payout?: PayoutSchedule;
  /** How long the price of a wallet-signed trade is held. */
  quoteHoldMs: number;
  /** What the faucet gives: tUSD, and lamports of test SOL where it has some. */
  faucet: { tusd: string; sol: string | null };
  /** Expected time to a confirmation. */
  blockTimeMs: number;
  /** The pictures a profile can wear. */
  avatars: string[];
};

export type PositionState =
  | "sending"
  | "open"
  | "settling"
  | "won"
  | "lost"
  | "tie"
  | "refunded"
  | "failed";

export type Position = {
  /** Opaque and stable for the life of the position. Never parsed: the transactions are `openTx` and `closeTx`. */
  id: string;
  owner: string;
  feed: string;
  side: Side;
  stake: string;
  reserve: string;
  /** stake + reserve: what a win pays. */
  payout: string;
  strike: number;
  openedAt: number;
  expiry: number;
  state: PositionState;
  openTx: string;
  closeTx: string | null;
  closePrice: number | null;
  oneTap: boolean;
};

/** The trading key an account names (its public key), and until when it works. */
export type Session = { key: string; expiry: number };

export type Balance = {
  /** Of the address asked about; null when none was given. */
  wallet: { tusd: string; lamports: string } | null;
  account: { tusd: string; session: Session | null };
  /** LP shares the address holds. */
  shares: string;
};

/** How the share price moved over a window: the vault's record, not a forecast. */
export type VaultPerformance = {
  /** Where the window starts (POSIX ms): seven days back, or the vault's launch. */
  since: number;
  sharePriceThen: number;
  /** The share price's change over the window, as a fraction. */
  change: number;
  /** That change compounded to a year. Null while the window is under a day. */
  apy: number | null;
};

/** What the trades that ended in the last 24 hours left the vault. */
export type VaultDay = {
  trades: number;
  staked: string;
  /** Stakes of losing trades: the vault kept them. */
  kept: string;
  /** What the vault added to winning trades' stakes. */
  paid: string;
  /** What the vault set aside for the protocol on them: its fee on every stake. */
  fees?: string;
  /** How many of those trades were the service's own bots'. */
  bots: number;
};

/** Shares on their way out of the vault: locked until `claimableAt`, then paid. */
export type WithdrawalRequest = {
  id: string;
  shares: string;
  /** What it would be paid now, at the exit price. */
  value: string;
  claimableAt: number;
  state: "waiting" | "due";
};

export type Vault = {
  /** Whose `yourShares`, `yourValue` and `requests` these are; null: nobody's. */
  address: string | null;
  /** Free: not set aside for an open trade. */
  liquid: string;
  /** Set aside to pay open trades if they win. */
  reserved: string;
  nav: string;
  shares: string;
  /** (free + set aside) / shares: what the vault reports. Nothing is paid at it. */
  sharePrice: number;
  /** What a deposit pays per share: every open trade counted as won by the vault. */
  entryPrice: number;
  /** What a withdrawal is paid per share: every open trade counted as lost. */
  exitPrice: number;
  /** Whether a due withdrawal is paid by itself right now. */
  autoPay: boolean;
  /**
   * The protocol's fees waiting in the vault for the treasury. They are not
   * the providers': `liquid`, `nav` and the prices leave them out.
   */
  fees?: string;
  /** What the treasury has taken out so far. */
  feesCollected?: string;
  /** The protocol's part of every stake, in basis points. */
  protocolFeeBps?: number;
  performance: VaultPerformance | null;
  day: VaultDay;
  openPositions: number;
  exposureBps: number;
  yourShares: string;
  /** At the exit price. */
  yourValue: string;
  requests: WithdrawalRequest[];
};

/** A withdrawal request was paid. */
export type WithdrawalPaid = { id: string; shares: string; amount: string; txHash: string };

/** Who somebody is on screen. A name is a label: only `owner` identifies. */
export type Player = {
  /** The wallet's public key. */
  owner: string;
  name: string;
  /** One character: an emoji. */
  avatar: string;
  /** One of the service's own bots. */
  bot: boolean;
};

export type Profile = Player & {
  /** Whether the owner chose this name; false: the default for their key. */
  custom: boolean;
};

/** Something that just happened, as everybody sees it. */
export type FeedEvent = Player & {
  id: string;
  t: number;
  kind: "open" | "won" | "lost" | "tie" | "deposit";
  feed: string | null;
  side: Side | null;
  /** What was staked, for a trade. */
  stake: string | null;
  /** A win: what the vault added to the stake. A deposit: what went in. */
  amount: string | null;
  txHash: string | null;
};

export type LeaderWindow = "day" | "week" | "all";

export type LeaderRow = Player & {
  rank: number;
  trades: number;
  wins: number;
  staked: string;
  /** Winnings less lost stakes over the window; can be negative. */
  pnl: string;
  /** Wins in a row, up to now. */
  streak: number;
};

export type Social = {
  /** Newest first. */
  feed: FeedEvent[];
  /** The top of each window, the most profit first. */
  leaders: Record<LeaderWindow, LeaderRow[]>;
  /** The owner asked about: their profile and their own rows; null: nobody. */
  you: (Profile & { rows: Record<LeaderWindow, LeaderRow | null> }) | null;
  /** Apps listening right now. */
  online: number;
  /** Owners with a trade on record. */
  players: number;
  /** How many of the names are the service's own bots. */
  bots: number;
};

/**
 * A change of name and picture, signed over `profileMessage` by the owner's
 * key or by the trading key the owner's account names.
 */
export type ProfileRequest = {
  owner: string;
  name: string;
  avatar: string;
  issuedAt: number;
  vkey: string;
  signature: string;
};

export type PricePoint = [t: number, price: number];
export type PriceEvent = { feed: string; price: number; t: number };

/** What the service needs to know of a wallet to build for it: its address. */
export type WalletSnapshot = { address: string };

export type BuildAction =
  | { action: "account.fund"; params: { amount: string; session: Session } }
  /** `amount`: a decimal string in base units, or "all". */
  | { action: "account.withdraw"; params: { amount: string } }
  /** `fromAccount` of `amount` comes out of the trading account, the rest from the wallet. */
  | { action: "vault.deposit"; params: { amount: string; fromAccount?: string } }
  /** Not paid at once: the shares are locked in a request, paid after the delay. */
  | { action: "vault.withdraw"; params: { shares: string } }
  /** Take a request back. `request` is its id. */
  | { action: "vault.cancel"; params: { request: string } }
  /** Take a due request's payment now, at the exit price. */
  | { action: "vault.claim"; params: { request: string } }
  | { action: "trade"; params: { feed: string; side: Side; stake: string; duration: number; minPayoutBps?: number } };

export type BuildRequest = BuildAction & { wallet: WalletSnapshot };

export type BuildResponse = {
  id: string;
  /**
   * The transaction, base64: the operator pays its fee and has signed it; the
   * owner's signature is still missing.
   */
  tx: string;
  /** The bytes to sign: the transaction's message, base64. */
  message: string;
  /** The transaction's id: the fee payer's signature, known before the owner signs. */
  txHash: string;
  /** After this the service no longer accepts the signature. */
  expiresAt: number;
  summary: unknown;
  /** For `trade`: the position as it will open, with the held entry price. */
  position?: Position;
};

/** An Ed25519 signature (hex) and the public key it is of (base58). */
export type TxSignature = { vkey: string; signature: string };

/**
 * The same request, built again: what an answer of 409 `REBUILD` carries when
 * the transaction had to be made again between build and submit. The new
 * `message` (or `tx`) is signed and submitted under the same `id`.
 */
export type Draft = { id: string; tx: string; message: string; txHash: string; expiresAt: number };

/**
 * `signatures`: the owner's signature over the message. `signedTx`: the whole
 * transaction as an injected wallet gave it back, base64; the service takes
 * the owner's signature out of it and checks it against what it built.
 */
export type SubmitRequest = { id: string; signatures?: TxSignature[]; signedTx?: string };
export type SubmitResponse = { txHash: string; position?: Position };

export type TradeRequest = {
  owner: string;
  feed: string;
  side: Side;
  stake: string;
  duration: number;
  /** The rate the screen showed: the trade is refused (`PAYOUT_MOVED`) if the market pays less now. */
  minPayoutBps?: number;
};
/** `message`: the bytes the trading key signs, base64. */
export type TradeResponse = { id: string; txHash: string; message: string; position: Position };
/** The trading key (base58) and its signature over the trade's message (hex). */
export type TradeSignRequest = { id: string; vkey: string; signature: string };

export type FaucetResponse = { txHash: string; tusd: string; sol: string | null };

export type StreamHandlers = {
  price?: (event: PriceEvent) => void;
  position?: (position: Position) => void;
  balance?: (balance: Balance) => void;
  vault?: (vault: Vault) => void;
  withdrawal?: (paid: WithdrawalPaid) => void;
  /** Somebody traded, a trade ended, liquidity went in: everybody hears it. */
  feed?: (event: FeedEvent) => void;
  /** Somebody changed their name or picture. */
  profile?: (profile: Profile) => void;
  /** A market pays more or less than a moment ago. */
  payout?: (event: PayoutEvent) => void;
  /** The connection opened (true) or dropped (false). */
  status?: (connected: boolean) => void;
};

/**
 * An error the service answered with: `{ error: { code, message } }`.
 *
 * Two codes ask for something other than giving up:
 * - 409 `REBUILD`, with a `draft`: sign the draft and submit again.
 * - 410 `QUOTE_EXPIRED`: the build is gone, ask for a new one.
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly draft?: Draft;
  constructor(code: string, message: string, status = 400, draft?: Draft) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.draft = draft;
  }
}

/** The draft to sign again, when the service asked for exactly that. */
export function rebuildOf(err: unknown): Draft | null {
  return err instanceof ApiError && err.code === "REBUILD" && err.draft ? err.draft : null;
}

export function isQuoteExpired(err: unknown): boolean {
  return err instanceof ApiError && err.code === "QUOTE_EXPIRED";
}

/** Everything the app asks of the operator service. */
export interface ApiClient {
  /** "http": a real service. "sim": the built-in simulation, no chain. */
  readonly kind: "http" | "sim";
  health(): Promise<Health>;
  config(): Promise<Config>;
  /** Open the event stream; the returned function closes it. */
  stream(owner: string | null, handlers: StreamHandlers): () => void;
  prices(feed: string, seconds: number): Promise<{ feed: string; points: PricePoint[] }>;
  balance(owner: string, address?: string): Promise<Balance>;
  positions(owner: string): Promise<{ open: Position[]; closed: Position[] }>;
  vault(address?: string): Promise<Vault>;
  faucet(address: string): Promise<FaucetResponse>;
  buildTx(request: BuildRequest): Promise<BuildResponse>;
  submitTx(request: SubmitRequest): Promise<SubmitResponse>;
  trade(request: TradeRequest): Promise<TradeResponse>;
  tradeSign(request: TradeSignRequest): Promise<{ position: Position }>;
  /** The feed and the leaderboard; with an owner, their profile and rows too. */
  social(owner?: string): Promise<Social>;
  setProfile(request: ProfileRequest): Promise<{ profile: Profile }>;
}
