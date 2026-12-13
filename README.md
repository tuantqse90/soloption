# SOLOPTION

**Higher/Lower options on Solana for anything CoinGecko prices** — majors,
Solana's long tail, tokenized stocks.

Pick a market, a stake and an expiry a few minutes away, tap Higher or Lower.
Every trade is a real Solana transaction against an on-chain liquidity vault.
The trader pays no gas and signs no popup, and every price, the entry and the
settlement, is a **CoinGecko API** price signed by the oracle and verified by
the program.

**Try it:** [soloption.nerfdev.com](https://soloption.nerfdev.com) on Solana
Devnet. No SOL and no wallet extension needed: connect, take test funds, turn
on one tap.

**Watch it:** [demo video, 1 min 44 s](https://youtu.be/OpnPTF1PwFo): four
Higher/Lower trades settled on devnet, then where the vault comes from.

Built for *Long Tail: a CoinGecko API Hackathon on Solana*, Trading & Financial
Markets track. Test tokens only: see [Trust and limits](#trust-and-limits).

![The trading screen: BONK/USD, priced from its DEX pools through the CoinGecko API, with a Higher position open](docs/screens/trade.png)

| | |
|---|---|
| ![The vault on the other side of every trade: its size, what is set aside, a deposit](docs/screens/vault.png) | ![History: four one-tap trades settled on chain](docs/screens/history.png) |

## Contents

- [The idea](#the-idea)
- [What you can do](#what-you-can-do)
- [Architecture](#architecture)
- [The life of a trade](#the-life-of-a-trade)
- [How it uses the CoinGecko API](#how-it-uses-the-coingecko-api)
- [How it uses Solana](#how-it-uses-solana)
- [The vault](#the-vault)
- [Deployment](#deployment)
- [Run it](#run-it)
- [Tests](#tests)
- [Layout](#layout)
- [Trust and limits](#trust-and-limits)
- [Built during the hackathon](#built-during-the-hackathon)

## The idea

Options and perps exist for a few dozen assets. The long tail (a memecoin a
week old, a tokenized stock, a governance token) has spot pools and nothing
else, for two reasons:

1. **No price feed.** A derivative needs one, and nobody runs an oracle for
   token number 4 000.
2. **No counterparty.** An order book for a small token is empty, and no
   market maker quotes it.

SOLOPTION answers both:

| Problem | Answer |
|---------|--------|
| No price feed | CoinGecko already prices any token with a pool, by address, within seconds of a trade. The oracle signs that price; the program verifies the signature. |
| No counterparty | One shared vault takes the other side of every trade, on every market. Nobody has to make a market in BONK options: the vault does, with rules that keep it solvent. |

A market is one line of configuration, a CoinGecko coin id or a token address.
The program does not know or care what the asset is.

## What you can do

| As a trader | As a liquidity provider |
|-------------|-------------------------|
| Trade Higher/Lower on 10 markets, 3, 5 or 15 minutes ahead | Deposit USDC into the vault and receive shares |
| Stake 1 to 1 000 USDC, win about 90% on top of the stake | Earn the margin between a ~90% win and a 100% loss |
| One tap: sign once, then trade with no popup and no gas | Ask to withdraw; shares are paid out after a 30 minute notice |
| See every trade and settlement on the explorer | See where every dollar of the vault is, live |

Also in the app: candles and a line chart with indicators and drawing tools, a
live feed of everyone's trades, a leaderboard, profiles, a history with
receipts, and house bots (marked as bots) so the market is never empty.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    APP["Web app<br/>Vite + React"]
    KEY["Wallet key and<br/>one-tap session key"]
  end

  subgraph Service["Operator service (Node)"]
    API["HTTP API + SSE"]
    ORA["Oracle<br/>quotes and signs"]
    KEEP["Keeper<br/>settles, refunds,<br/>pays withdrawals"]
    BOTS["House bots"]
  end

  CG["CoinGecko API<br/>REST + WebSocket"]

  subgraph Solana
    PROG["soloption program<br/>Anchor"]
    ED["Ed25519 program"]
    VAULT[("Vault<br/>USDC, shares")]
  end

  APP -- "quotes, unsigned transactions,<br/>live prices" --> API
  KEY -- "signatures only" --> API
  CG -- "prices" --> ORA
  ORA --> API
  API -- "transactions,<br/>fee paid" --> PROG
  KEEP -- "signed price + settle" --> ED
  ED --> PROG
  PROG --- VAULT
  BOTS --> API
```

Three parts, each with one job:

| Part | Where | Job |
|------|-------|-----|
| **Program** | [`on-chain/`](on-chain/programs/soloption) | Holds all the money and enforces every rule: solvency, limits, who is paid. 16 instructions. Specified in [`spec/solo.md`](spec/solo.md). |
| **Operator service** | [`off-chain/`](off-chain/src) | Reads CoinGecko, quotes prices, builds transactions, pays their fees, co-signs entries as the oracle, settles at expiry. It never holds user funds. |
| **Web app** | [`frontend/`](frontend/src) | A thin client of the API. It signs; it does not talk to the chain itself. |

The seams between them are narrow: the program's IDL
([`idl/soloption.json`](idl/soloption.json)) between chain and service, and an
HTTP API ([`docs/init-prompt.md` §5](docs/init-prompt.md)) between service and
app.

## The life of a trade

```mermaid
sequenceDiagram
  autonumber
  participant U as Trader (browser)
  participant S as Operator service
  participant C as CoinGecko API
  participant P as Solana program
  participant V as Vault

  C-->>S: prices (REST every 10–30 s, WebSocket per trade)
  S-->>U: live price, payout, expiry (SSE)
  U->>S: tap Higher on BONK, 25 USDC
  S->>S: build open_from_account at the quoted strike
  U->>S: session key signs the transaction message
  S->>P: submit, co-signed by the oracle, fee paid by the operator
  P->>V: take the stake, set aside stake + winnings
  P-->>U: position open (about a second)
  Note over S,P: the round ends
  C-->>S: price at expiry
  S->>P: Ed25519 verify(oracle's signed price), then settle
  P->>V: release the position
  V-->>U: stake + winnings if right, nothing if wrong, stake back on a tie
```

What each step guarantees:

- **The price you tap is the price you get.** The strike travels inside the
  transaction, and the oracle's signature on that transaction fixes it. A quote
  older than 90 seconds is refused by the program.
- **The winnings exist before the round ends.** Opening a position moves the
  possible payout aside in the vault. A position that cannot be covered in full
  does not open.
- **Settlement does not depend on the operator.** Anyone can submit `settle`
  with the oracle's signed price. If no price ever comes, anyone can `refund`
  the stake after an hour.

## How it uses the CoinGecko API

The CoinGecko API is the only price source in the live path
([`off-chain/src/oracle/coingecko.ts`](off-chain/src/oracle/coingecko.ts)):

| What | Endpoint |
|------|----------|
| Majors and tokenized stocks, by coin id | `GET /simple/price` (with `last_updated_at`: a coin that stopped updating is not quoted) |
| Solana long-tail tokens, by mint address | `GET /onchain/simple/networks/solana/token_price/{addresses}` |
| The same tokens, trade by trade | WebSocket `wss://stream.coingecko.com/v1`, channel `OnchainSimpleTokenPrice` |
| The chart's past six hours | `GET /coins/{id}/market_chart/range`, `GET /onchain/networks/solana/tokens/{address}/ohlcv/minute` |
| Logos | `GET /coins/markets`, `GET /onchain/networks/solana/tokens/multi/{addresses}` |

Markets today (`FEEDS` in
[`off-chain/src/oracle/source.ts`](off-chain/src/oracle/source.ts)):

| Group | Markets | Read by |
|-------|---------|---------|
| Majors | SOL, BTC, ETH | coin id |
| Solana long tail | BONK, WIF, JUP, POPCAT | mint address: on-chain DEX data and the WebSocket |
| Tokenized stocks | TSLAx, NVDAx, SPYx (xStocks) | coin id |

How a CoinGecko price becomes a settlement:

1. The source polls and streams, and drops any price that is stale.
2. The oracle rounds the price to its market's grid and quotes it as the strike.
3. At expiry it signs `"SOLO" ‖ feed ‖ time ‖ price` with its Ed25519 key.
4. The Solana program settles on that signature and nothing else.

The service paces its requests to the plan's limits (Analyst, Demo or the
keyless public API) and caches what it can. The app credits CoinGecko next to
every chart and in its footer.

## How it uses Solana

One Anchor program, [`on-chain/programs/soloption`](on-chain/programs/soloption):

- **A vault as counterparty.** One token account holds liquidity, stakes and
  fees; the vault's books say whose is whose. See [The vault](#the-vault).
- **Prices verified on chain.** At the open the oracle co-signs the
  transaction. At expiry `settle` takes the oracle's signed price through
  Solana's **Ed25519 program**: the instruction before it verifies the
  signature, and the program reads the verified message from the instructions
  sysvar.
- **One tap, no gas.** A trader funds a **trading account** (a PDA) once and
  names a session key that lives in the browser. That key can open positions
  that pay back into the account, and nothing else: it cannot withdraw. The
  operator is the **fee payer** of every transaction, so a user needs no SOL.
- **Speed.** A tap is a confirmed transaction in about a second, which is what
  makes a 3-minute option on chain feel like an app.
- **No trust needed to get out.** A position nobody settles is refundable by
  anyone after a delay; a due withdrawal is claimable by its owner. The
  operator can stop serving; it cannot take funds.

Accounts, all program-derived:

| Account | Holds |
|---------|-------|
| `Config` | Admin, oracle key, treasury, parameters, the pause switch |
| `Vault` + its token account | Every USDC in the protocol, and the books: reserved, locked, fees |
| Share mint, share escrow | The providers' shares; shares waiting in a withdrawal request |
| `Position` (owner, nonce) | One open trade: market, side, strike, expiry, stake, reserved winnings, where it pays |
| `TradingAccount` (owner) + its token account | A trader's one-tap balance and session key |
| `Withdrawal` (owner, nonce) | Shares asked back, and when they are due |

Instructions:

| Group | Instructions |
|-------|--------------|
| Trading | `open`, `open_from_account`, `settle`, `refund` |
| Trading account | `fund_account`, `withdraw_account` |
| Vault | `deposit`, `request_withdraw`, `pay_withdrawal`, `cancel_withdrawal` |
| Administration | `initialize`, `set_config`, `collect_fees` |
| Test token | `init_faucet`, `faucet`, `name_faucet_token` |

## The vault

The vault is a pool of USDC that anyone can fund. It is the other side of
every trade.

```mermaid
flowchart LR
  LP["Liquidity providers"] -- "deposit USDC" --> V[("Vault")]
  V -- "shares" --> LP
  T["Traders"] -- "stake" --> V
  V -- "stake + ~90% if right" --> T
  V -- "0.5% of each stake" --> F["Protocol treasury"]
  V -. "after 30 min notice" .-> LP
```

**How it earns.** A trader who is right takes the stake back plus about 90% of
it. A trader who is wrong leaves the whole stake. When Higher and Lower are
equally likely, the vault keeps about 2.50 to 5 USDC of every 100 staked. Over
a few trades it can lose; the share price shows what actually happened.

**The payout follows volume.** A quiet market pays 90%. As more is traded on
it in the last hour the payout rises, up to 95%: the margin is widest when few
trades are made and luck counts most.

**It cannot promise more than it holds.** The books, checked after every
instruction:

```
balance  = everything in the vault's token account
locked   = Σ (stake + possible winnings) of open positions
fees     = protocol fees not yet collected
liquid   = balance − locked − fees      ≥ 0, always
```

| Rule | Value on devnet |
|------|-----------------|
| Winnings set aside for open trades, at most | 25% of the vault |
| Largest stake | 1 000 USDC |
| Payout band the program accepts | 70% to 95% of the stake |
| Protocol fee, paid by the vault out of its margin | 0.5% of each stake |
| Notice before a withdrawal is paid | 30 minutes, longer than the longest option |

**Entering and leaving are fair to those who stay.** A deposit is priced as if
the vault wins every open trade; a withdrawal as if it loses them all. With no
trade open both are the plain share price. So nobody can deposit just before
winnings arrive, or leave just before a loss.

## Deployment

| | |
|---|---|
| App | [soloption.nerfdev.com](https://soloption.nerfdev.com) |
| Network | Solana Devnet |
| Program | [`4ch9rJfPUkGNCbBhMdEybFGZrMy39MecShYnpzMfRLBa`](https://explorer.solana.com/address/4ch9rJfPUkGNCbBhMdEybFGZrMy39MecShYnpzMfRLBa?cluster=devnet) |
| Config | `Gqxkv5vqeteSmhzXwukcrCDL2vZ1kFVRS3yySfP8kujR` |
| Vault | [`813eWXWbtuuCAiKsJWhPBRqeppVsxW2ZirJGzYHSyVxy`](https://explorer.solana.com/address/813eWXWbtuuCAiKsJWhPBRqeppVsxW2ZirJGzYHSyVxy?cluster=devnet) |
| Test USDC | `D5zyhFvJMgHuzQPiS8EzxycmWkKfP7F8JewRBotnAnPN` |
| Oracle key | `6WJuSV54yU2ygzMjamcxG7oZeRheNknL9cdCBA4QjxwA` |
| Operator (fee payer, admin) | `BALbujv8osF7o3EA9m5qNjZnQPnmJMTyNrwxgTPemA5H` |

The test USDC is this market's own token with an open faucet, not Circle's
USDC. Wallets show it as "Test USDC (SOLOPTION)".

A settlement on devnet, two positions closed at CoinGecko's price, proven by
the Ed25519 program:
[`2LMyzvEn…Ns97t`](https://explorer.solana.com/tx/2LMyzvEnanULUR2cvvrYAcus1s5sj5RRr9gFV14DR4T8sg3nKVUJw3GGAUUZC9j2MFUCxoA7bnAYX6hzZUMNs97t?cluster=devnet).

On devnet the app offers the wallet in the browser only: a wallet extension set
to mainnet cannot read a devnet transaction. Installed wallets (Wallet
Standard: Phantom, Solflare, Backpack) are offered when the app runs on
mainnet.

## Run it

Needs [`just`](https://just.systems) and Node 22+. The Solana CLI is needed for
a local chain; Rust and Anchor 1.2 only to rebuild the program.

**1. Look at it, no chain** — the app on a built-in simulation:

```bash
just -f frontend/Justfile sim        # http://localhost:5173
```

**2. The real thing on your machine** — a local validator with the program
loaded, the operator service, live CoinGecko prices:

```bash
cp .env.example .env.local           # put your CoinGecko API key in it
just build-on-chain                  # once: builds the program (needs Anchor)
just localnet                        # terminal 1: a local chain
just frontend                        # terminal 2: service + app on http://localhost:5173
```

In the app: **Connect wallet → Wallet in this browser → Get test funds → Turn
on one tap**, then tap Higher or Lower. Without a CoinGecko key the service
uses the keyless public API, and falls back to simulated prices if that is out
of reach.

**3. Devnet** — the program on Solana Devnet under your own keys:

```bash
just -f off-chain/Justfile keygen    # operator + oracle keys, in off-chain/.env.local
# send ~4 devnet SOL to the operator address it prints (https://faucet.solana.com)
just -f on-chain/Justfile own-id     # only if you do not hold this repo's program key
just -f on-chain/Justfile deploy     # the program
just -f off-chain/Justfile deploy    # the market: test USDC, config, vault, 50 000 USDC of liquidity
just frontend
```

`just -f off-chain/Justfile smoke` plays a whole session against a running
service from the command line: faucet, one-tap trades, settlement, the vault.

Settings, all optional, are described in [`.env.example`](.env.example) and
[`off-chain/.env.example`](off-chain/.env.example). Two matter on a public
network:

| Setting | Why |
|---------|-----|
| `SOLANA_RPC_URL` | The public devnet RPC rations requests. Give the service an endpoint of its own. |
| `SOLANA_RPC_FALLBACK_URLS` | Endpoints the service turns to at once when the first answers "too many requests". |

Hosting the service and the built app behind one domain:
[`deploy/`](deploy/README.md).

## Tests

```bash
just test
```

| Where | What |
|-------|------|
| `on-chain/` | 15 unit tests of the maths and the oracle message; 43 tests of the built program on LiteSVM: every instruction, what each refuses, solvency after every step |
| `off-chain/` | 117 unit tests: the CoinGecko source (REST pacing, the stream, staleness), the oracle, quoting, payouts, bots, the API |
| `frontend/` | 176 unit tests: money and expiry maths, keys, the store, the simulation |
| `localnet/` | On a real local validator: the library against the program, and the whole service with a scripted player over HTTP |

## Layout

```
on-chain/      the Anchor program and its tests
idl/           the program's IDL: the contract between on-chain and off-chain
off-chain/     protocol library + operator service (API, oracle, keeper, bots)
frontend/      the web app (Vite + React), a thin client of the API
localnet/      a local validator with the program loaded
spec/solo.md   the protocol's specification
docs/          the build brief (init-prompt.md): product, architecture, the HTTP API
deploy/        hosting the service and the built app
```

## Trust and limits

This is hackathon software on test tokens, not audited. What a real-money
version would have to change:

- **The oracle is trusted.** It picks every strike and closing price. On chain
  nothing ties its signatures to CoinGecko. A production version would use
  several signers or a pull oracle.
- **Price latency.** CoinGecko's price follows the market by seconds to tens
  of seconds. Someone watching a faster venue knows more than the quote. Buying
  closes 30 to 60 s before a round ends and stakes are capped, which bounds the
  edge without removing it.
- **The admin can change parameters and the oracle key at once**; there is no
  timelock. Open positions keep their terms.
- **One market per program id**, and `initialize` belongs to its first caller.
- **The operator pays all fees**, so a public service rations the faucet and
  trades per caller, and stops serving when its SOL runs low.
- **The in-browser wallet keeps its key in the browser's storage.** It is for
  test funds.

The full list is in [`spec/solo.md` §7](spec/solo.md).

## Built during the hackathon

Everything in this repository was written on 12 and 13 December 2026, inside
the hackathon's build window: the Solana program and its tests, the operator
service, the CoinGecko price source and its markets, and the web app.

Price data by [CoinGecko](https://www.coingecko.com).
