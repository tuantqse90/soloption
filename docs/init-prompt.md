# SOLOPTION: init prompt

This is the build brief for the project. Hand it, together with `AGENTS.md`, to
whoever (person or coding agent) builds or extends the system. It states what
the product is, how it is split, the contracts between the parts, and what
"done" means. The protocol rules themselves are specified in
[`spec/solo.md`](../spec/solo.md); when the two disagree, the spec wins and this
file is corrected.

## 1. Product

SOLOPTION is short-term **Higher/Lower** options on Solana, on prices from the
**CoinGecko API**. A trader picks a market, a stake in **USDC** and an expiry
3, 5 or 15 minutes away, then taps Higher or Lower. A **liquidity vault** is
the counterparty: it locks the possible winnings next to the stake when the
trade opens, and the trade settles itself at expiry from a signed price.

The markets are the point. CoinGecko prices tokens no trading venue lists as a
perpetual or an option, so the same product covers three shelves:

| Group | Markets | Where the price is read |
|-------|---------|-------------------------|
| Majors | SOL, BTC, ETH | `/simple/price` by coin id: CoinGecko's aggregate over exchanges |
| Solana long tail | BONK, WIF, JUP, POPCAT | the **onchain** endpoints by token address: the price its DEX pools trade at, streamed over CoinGecko's WebSocket |
| Tokenized stocks | TSLAx, NVDAx, SPYx | `/simple/price` by coin id |

Adding a market is one line in `FEEDS` (`off-chain/src/oracle/source.ts`): an
id, a name, its decimals, and a coin id or a token address. Anything CoinGecko
prices can be a market, minutes after it has a pool.

The experience has to feel like a centralised app while every trade is a real
transaction:

1. **One tap.** The trader signs once to move funds into a trading account and
   to name a trading key that lives in the browser. After that a tap places a
   trade with no wallet popup. The trading key can place trades with the
   account's funds until it expires. It can never withdraw.
2. **No SOL.** The operator is the fee payer of every transaction. A new user
   needs a wallet and test dollars, nothing else.
3. **Price locked at the tap.** The entry price is the price at the moment of
   the tap, not the price when the block lands: the oracle co-signs the
   transaction at that moment and the operator submits it at once.
4. **Fast.** A trade is in a block in about a second. The UI draws it at once
   as "Confirming" and it turns "On chain" when confirmed; one that cannot land
   is removed and the stake is untouched.

Target network: **Solana Devnet**. Local development and the end-to-end tests
run on `solana-test-validator`.

## 2. Hard constraints

- Keep the interface contract in `AGENTS.md`: components meet only through
  `idl/soloption.json`, the root `.env` and the HTTP API; every component has
  `build`, `test`, `clean`; long-running modes are per component.
- **CoinGecko data is the core**, not a decoration: every strike and every
  settlement price is a CoinGecko price, signed by the oracle. No other price
  source in the live path. The simulated source exists for tests and for
  running without a key, and the UI says so when it is on.
- Stay inside the key's budget: an Analyst key has 500 requests a minute and
  500 000 credits a month. The price source paces itself; the tests never call
  CoinGecko.
- Show CoinGecko's attribution ("Price data by CoinGecko", linking to
  coingecko.com/en/api) wherever its prices are shown.
- The program has its own tests, positive and negative, and checks solvency
  after every step.
- `just build` and `just test` pass from a clean checkout, including the
  integration tests on a local validator.
- Test tokens only. Say plainly what is trusted (README, *Trust and limits*).

## 3. Architecture

```
 browser ──HTTP + SSE──▶ operator service ──RPC──▶ Solana (the soloption program)
 (signs only)            │  quotes, builds, pays fees, co-signs as oracle,
                         │  submits, settles (keeper), faucet, bots
                         └──REST + WebSocket──▶ CoinGecko API
```

- **`on-chain/`** — one Anchor program. Accounts: `Config`, `Vault` (one token
  account holds everything; the vault's books say whose it is), `Position`,
  `Withdrawal`, `TradingAccount`. Instructions: `initialize`, `set_config`,
  `collect_fees`, `init_faucet`, `name_faucet_token`, `faucet`, `deposit`, `request_withdraw`,
  `pay_withdrawal`, `cancel_withdrawal`, `fund_account`, `withdraw_account`,
  `open`, `open_from_account`, `settle`, `refund`.
- **`off-chain/`** — the protocol library (an IDL-driven client: one builder
  per instruction) and the operator service.
- **`frontend/`** — the web app; signs what the service built.
- **`localnet/`** — a local validator with the program loaded.

### 3.1 How a trade travels

1. The app posts `POST /v1/trade` (one tap) with feed, side, stake, duration.
2. The service takes CoinGecko's latest price for the feed as the strike,
   checks the vault can cover the trade, builds a transaction with one
   `open_from_account` instruction, sets itself as fee payer and signs. It
   answers with the transaction's message and its id.
3. The app signs the message with the trading key and posts the signature.
4. The service verifies it, adds the oracle's signature, and sends the
   transaction. The program checks both signatures, the clock, the payout band
   and the vault's limits, moves the stake into the vault and records the
   position.
5. At expiry the keeper asks the oracle for the price at that moment: the last
   CoinGecko price at or before the expiry, signed as
   `"SOLO" ‖ feed ‖ time ‖ price`. It sends a transaction with an Ed25519
   verification of that signature and `settle` right after it. The program
   reads the verified message from the instructions sysvar and pays.
6. If no price is ever signed, anyone can `refund` the position after
   `refund_delay_ms`.

### 3.2 Prices

`off-chain/src/oracle/coingecko.ts`:

- coins: `GET /simple/price?ids=…&vs_currencies=usd&include_last_updated_at=true&precision=full`,
  every 10 s; a coin CoinGecko has not updated for 15 minutes is not quoted;
- tokens: `GET /onchain/simple/networks/{network}/token_price/{addresses}` every
  30 s, and between polls the WebSocket `wss://stream.coingecko.com/v1`, channel
  `OnchainSimpleTokenPrice` (paid plans), which pushes a price as its pool
  trades;
- the chart's past: `GET /coins/{id}/market_chart/range` and
  `GET /onchain/networks/{network}/tokens/{address}/ohlcv/minute`;
- logos: `GET /coins/markets` and `GET /onchain/networks/{network}/tokens/multi/{addresses}`.

A price is rounded to its feed's decimals when read, so the number a trader
sees is exactly the number the oracle signs. On chain a price is that decimal
× 10^12, as an integer.

## 4. Contracts between the parts

### 4.1 The IDL: `idl/soloption.json`

Written by the on-chain build, committed. The off-chain codec encodes
instructions and decodes accounts from it, and maps the program's error codes
to their messages.

### 4.2 The `.env` seam

| Key | Written by | Read by |
|-----|-----------|---------|
| `RPC_URL` | the local validator, while it runs | the operator service: set → that chain, as "localnet"; blank → a public cluster |
| `API_URL`, `API_PORT` | the operator service, while it runs | the frontend's dev server |

Secrets and settings are in `off-chain/.env.local` (gitignored); every key is
described in `off-chain/.env.example`.

## 5. HTTP API (`API_URL`, default `http://127.0.0.1:8787`)

All bodies are JSON. Amounts are decimal strings in base units (USDC has 6
decimals; SOL is in lamports). Prices are numbers (USD). Times are POSIX
milliseconds. Addresses and public keys are base58; signatures are hex (64
bytes); transactions and messages are base64. Errors: HTTP 4xx/5xx with
`{ "error": { "code": string, "message": string } }`.

```
GET  /v1/health            -> { ok: true, network, tip: { slot, time },
                                settlement: { due, late, oldestMs } }
                              // priced positions the keeper has still to close;
                              // late > 0 means settlements do not land
                           // Before the market exists (a first run on a public cluster: the
                           // operator waits for SOL, then creates it) the service already
                           // answers here, and 503 SETTING_UP elsewhere:
                           -> { ok: false, network, setup: {
                                phase: "funding" | "deploying",
                                address: string,              // the operator
                                needed: string, held: string, // lamports
                                faucet: string | null,        // null on a local validator
                                log: string[], doing: string } }

GET  /v1/config            -> {
  network: "localnet" | "devnet" | "testnet" | "mainnet",
  explorer: string | null,            // a transaction's URL, "{tx}" where its id goes
  priceSource: string,                // "CoinGecko API" | "Simulated"
  oracle: string,                     // the oracle's public key
  feePayer: string,                   // the operator: pays every fee
  tusd:    { mint, decimals: 6 },
  program: { id, config, vault, shareMint },
  settings:{ paused: boolean },
  params:  { payoutMinBps, payoutMaxBps, minStake, maxStake, maxExposureBps,
             minLeadMs, maxDurationMs, maxQuoteAgeMs, refundDelayMs,
             withdrawDelayMs, autoPayMaxBps, protocolFeeBps, treasury },
  withdrawWaitMs: number,             // from asking to leave the vault to being paid, at most
  feeds:   [{ id: "BONK/USD", name, group, decimals,
              image?: string,         // the logo CoinGecko serves
              source: string,         // where this market's price is read
              payoutBps,              // what a win adds to the stake right now
              volume,                 // the stakes that landed on this market in the last hour
              next: { payoutBps, volume } | null }],   // feeds come ordered by group
  payout:  { quietBps, busyBps, stepBps, fullVolume, windowMs },
  durations: [{ seconds: 180, cutoff: 30 }, ...],
  quoteHoldMs: number,
  faucet:  { tusd: string, sol: string | null },   // sol is null: nobody needs any
  blockTimeMs: number,
  avatars: string[]
}

GET  /v1/stream?owner=<address>       (text/event-stream)
  event: price      data: { feed, price, t }
  event: position   data: Position
  event: balance    data: Balance
  event: vault      data: Vault
  event: withdrawal data: { id, shares, amount, txHash }
  event: feed       data: FeedEvent
  event: profile    data: Profile
  event: payout     data: { feed, payoutBps, volume, next }

GET  /v1/prices?feed=<id>&seconds=<n> -> { feed, points: [[t, price], ...] }   // n up to 21 600

GET  /v1/balance?owner=<address>&address=<address> -> Balance
  Balance = {
    wallet:  { tusd, lamports } | null,          // when `address` is the owner's
    account: { tusd, session: { key, expiry } | null },
    shares:  string
  }

GET  /v1/positions?owner=<address>    -> { open: Position[], closed: Position[] }
  Position = {
    id: string,                 // the position account's address
    owner, feed, side: "higher" | "lower",
    stake, reserve, payout,     // payout = stake + reserve
    strike: number, openedAt, expiry,
    state: "sending" | "open" | "settling" | "won" | "lost" | "tie" | "refunded" | "failed",
    openTx, closeTx: string | null, closePrice: number | null,
    oneTap: boolean
  }

GET  /v1/vault?address=<address>      -> Vault
  Vault = { address: string | null, liquid, reserved, nav, shares,
            sharePrice, entryPrice, exitPrice: number,
            autoPay: boolean, fees, feesCollected, protocolFeeBps,
            openPositions, exposureBps: number,
            performance: { since, sharePriceThen, change, apy: number | null } | null,
            day: { trades, staked, kept, paid, fees, bots },
            yourShares, yourValue: string,
            requests: [{ id, shares, value, claimableAt, state: "waiting" | "due" }] }

POST /v1/faucet   { address }         -> { txHash, tusd, sol: null }
  Operator-paid: creates the address's USDC account and mints test USDC to it.

Wallet-signed transactions (owner actions, and trades without one tap):

POST /v1/tx/build {
  action: "account.fund" | "account.withdraw" | "vault.deposit" | "vault.withdraw"
        | "vault.cancel" | "vault.claim" | "trade",
  params: { ... },
  wallet: { address }
}                                     -> { id, tx, message, txHash, expiresAt, summary, position? }
  // tx: the whole transaction, already signed by the fee payer, for a wallet's
  //     signTransaction. message: what a bare key signs. txHash: its id.
POST /v1/tx/submit { id, signedTx?: string, signatures?: [{ vkey, signature }] }
                                      -> { txHash, position?: Position }
  // Answered when the transaction is confirmed (a trade: at once, as "sending").
  // A wallet that changed the transaction is refused: BAD_SIGNATURE.

  account.fund     { amount, session: { key, expiry } }   // amount "0" renews the key
  account.withdraw { amount }                              // "all" allowed
  vault.deposit    { amount, fromAccount? }
  vault.withdraw   { shares }                              // a request; paid from summary.claimableAt on
  vault.cancel     { request }
  vault.claim      { request }                             // 409 NOT_DUE before its time
  trade            { feed, side, stake, duration, minPayoutBps? }

One-tap trades (signed by the trading key, no wallet):

POST /v1/trade      { owner, feed, side, stake, duration, minPayoutBps? }
                                      -> { id, txHash, message, position: Position }
  // 409 PAYOUT_MOVED when the market pays less than minPayoutBps now.
POST /v1/trade/sign { id, vkey, signature }   // Ed25519 signature of the message bytes
                                      -> { position: Position }

Names, the feed, the leaderboard:

GET  /v1/social?owner=<address>       -> { feed, leaders: { day, week, all }, you, online, players, bots }
POST /v1/profile  { owner, name, avatar, issuedAt, vkey, signature }   -> { profile }
  // signature over "SOLOPTION profile\n<owner>\n<issuedAt>\n<avatar>\n<name>",
  // by the owner's key or the trading key its account names on chain
```

Error codes a client handles by name: `QUOTE_EXPIRED` (410: ask again),
`PAYOUT_MOVED`, `TOO_LATE` (the round is closing), `NO_PRICE`, `VAULT_FULL`,
`STAKE_LIMIT`, `PAUSED`, `NO_SESSION`, `NO_FUNDS`, `SLOW_DOWN`, `FAUCET_WAIT`,
`FAUCET_BUSY`, `OPERATOR_LOW`, `NOT_DUE`, `SETTING_UP`.

## 6. What "done" means

1. `just test` passes: the program's tests, the library's and the service's
   unit tests, the frontend's, and on a local validator the library and the
   whole service against the real program (a scripted player takes from the
   faucet, trades with one tap, is settled, provides liquidity and leaves).
2. `just localnet` + `just frontend` gives a working app on
   http://localhost:5173 with live CoinGecko prices when a key is set.
3. The program is deployed on devnet, the market is created, and the operator
   service runs against it; its addresses are in the README.
4. In the app, on devnet, with a wallet that holds no SOL: get test dollars,
   turn on one tap, trade a long-tail token, see it settle and the balance
   move, and find each transaction in the explorer.
5. The README says how CoinGecko is used, how Solana is used, what is trusted,
   and what is not solved.

## 7. Order of work for a change

1. Read `spec/solo.md`; change it first if the rules change.
2. Program: rule in `math.rs` or the instruction, a positive and a negative
   test, `just -f on-chain/Justfile test` (rebuilds the IDL).
3. Library: `solo.ts` follows the IDL; `npm run typecheck` says what moved.
4. Service, then the API contract above and `frontend/src/api/types.ts`
   together.
5. `just test`. Then a session in the browser: tests do not see a layout.
