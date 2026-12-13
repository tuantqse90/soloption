# SOLOPTION

**Higher/Lower options on Solana for anything CoinGecko prices** — majors,
Solana's long tail, tokenized stocks. Pick a market, a stake and an expiry a
few minutes away, tap Higher or Lower. Every trade is a real Solana
transaction against an on-chain liquidity vault, the trader pays no gas and
signs no popup, and every price (the entry and the settlement) is a
**CoinGecko API** price signed by the oracle and verified by the program.

**Try it:** [soloption.nerfdev.com](https://soloption.nerfdev.com), on Solana Devnet. No SOL needed:
connect, take test funds, turn on one tap.

Built for *Long Tail: a CoinGecko API Hackathon on Solana* (Trading &
Financial Markets). Test tokens only; see [Trust and limits](#trust-and-limits).

![The trading screen: BONK/USD, priced from its DEX pools through the CoinGecko API, with a Higher position open](docs/screens/trade.png)

| | |
|---|---|
| ![The vault on the other side of every trade: its size, what is set aside, a deposit](docs/screens/vault.png) | ![History: four one-tap trades settled on chain](docs/screens/history.png) |

## Why

Options and perps exist for a few dozen assets. The long tail (a memecoin a
week old, a tokenized stock, a governance token) has spot pools and nothing
else, because a derivative needs a price feed and nobody runs one for token
number 4 000. CoinGecko already does: its on-chain endpoints price any token
with a pool, by address, within seconds of a trade.

SOLOPTION turns that into a market with one line of configuration. A market is
a CoinGecko id or a token address; the vault is shared; the program does not
know or care what the asset is.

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

The oracle rounds each price to its market's grid, quotes it as the strike, and
at expiry signs `"SOLO" ‖ feed ‖ time ‖ price` with its Ed25519 key. That
signature is what the Solana program settles on. The app credits CoinGecko
wherever a price is shown.

Markets today (`FEEDS` in [`off-chain/src/oracle/source.ts`](off-chain/src/oracle/source.ts)):

| Group | Markets | Read by |
|-------|---------|---------|
| Majors | SOL, BTC, ETH | coin id |
| Solana long tail | BONK, WIF, JUP, POPCAT | mint address, on-chain DEX data + WebSocket |
| Tokenized stocks | TSLAx, NVDAx, SPYx (xStocks) | coin id |

## How it uses Solana

One Anchor program, [`on-chain/programs/soloption`](on-chain/programs/soloption)
(specification: [`spec/solo.md`](spec/solo.md)):

- **A vault as counterparty.** One token account holds liquidity, stakes and
  fees; the vault's books say whose is whose. When a position opens the vault
  locks the possible winnings next to the stake, so every open position can be
  paid in full whatever happens (`balance ≥ locked + fees`, checked by the
  tests after every step).
- **Prices verified on chain.** At the open the oracle co-signs the
  transaction, fixing the strike at the moment of the tap. At expiry `settle`
  takes the oracle's signed price through Solana's **Ed25519 program**: the
  instruction before it verifies the signature, and the program reads the
  verified message from the instructions sysvar. Anyone can submit a
  settlement; the signed price decides.
- **One tap, no gas.** A trader funds a **trading account** (a PDA) once and
  names a session key that lives in the browser. That key can open positions
  that pay back into the account, and nothing else: it cannot withdraw. The
  operator is the **fee payer** of every transaction, so a user needs no SOL.
- **Speed.** A tap is a confirmed transaction in about a second, which is what
  makes 3-minute options on chain feel like an app.
- **Liquidity with rules.** Deposits and withdrawals price open positions
  against whoever enters or leaves (two-price vault), withdrawals give notice,
  and a small protocol fee is set aside per stake.
- **No trust needed to get out.** A position nobody settles is refundable by
  anyone after a delay; a due withdrawal is claimable by its owner. The
  operator can stop serving; it cannot take funds.

```
 browser ──HTTP + SSE──▶ operator service ──RPC──▶ Solana: the soloption program
 (signs only)            │ quotes · builds · pays fees · co-signs as oracle
                         │ submits · settles · faucet · house bots
                         └──REST + WebSocket──▶ CoinGecko API
```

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

In the app: **Connect wallet → Wallet in this browser → Deposit → Get test
funds → Turn on one tap**, then tap Higher or Lower. Without a CoinGecko key
the service uses the keyless public API, and falls back to simulated prices if
that is out of reach.

**3. Devnet** — the program on Solana Devnet under your own keys:

```bash
just -f off-chain/Justfile keygen    # operator + oracle keys, in off-chain/.env.local
# send ~4 devnet SOL to the operator address it prints (https://faucet.solana.com)
just -f on-chain/Justfile own-id     # only if you do not hold this repo's program key
just -f on-chain/Justfile deploy     # the program
just -f off-chain/Justfile deploy    # the market: USDC, config, vault, 50 000 USDC of liquidity
just frontend
```

`just -f off-chain/Justfile smoke` plays a whole session against a running
service from the command line: faucet, one-tap trades, settlement, the vault.

### Deployment

| | |
|---|---|
| Network | Solana Devnet |
| Program | [`4ch9rJfPUkGNCbBhMdEybFGZrMy39MecShYnpzMfRLBa`](https://explorer.solana.com/address/4ch9rJfPUkGNCbBhMdEybFGZrMy39MecShYnpzMfRLBa?cluster=devnet) |
| Config | `Gqxkv5vqeteSmhzXwukcrCDL2vZ1kFVRS3yySfP8kujR` |
| Vault | [`813eWXWbtuuCAiKsJWhPBRqeppVsxW2ZirJGzYHSyVxy`](https://explorer.solana.com/address/813eWXWbtuuCAiKsJWhPBRqeppVsxW2ZirJGzYHSyVxy?cluster=devnet) |
| Test USDC (this market's own token, not Circle's; named "Test USDC (SOLOPTION)" in wallets) | `D5zyhFvJMgHuzQPiS8EzxycmWkKfP7F8JewRBotnAnPN` |
| Oracle key | `6WJuSV54yU2ygzMjamcxG7oZeRheNknL9cdCBA4QjxwA` |
| Operator (fee payer, admin) | `BALbujv8osF7o3EA9m5qNjZnQPnmJMTyNrwxgTPemA5H` |

A settlement on devnet, two positions closed at CoinGecko's price, proven by the
Ed25519 program:
[`2LMyzvEn…Ns97t`](https://explorer.solana.com/tx/2LMyzvEnanULUR2cvvrYAcus1s5sj5RRr9gFV14DR4T8sg3nKVUJw3GGAUUZC9j2MFUCxoA7bnAYX6hzZUMNs97t?cluster=devnet).

The public devnet RPC rations requests: for a service that stays up, set
`SOLANA_RPC_URL` (off-chain/.env.local) to an endpoint of your own. `SOLANA_RPC_FALLBACK_URLS`
names endpoints the service turns to at once when the first answers "too many
requests"; it logs a line a minute while that happens.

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

The full list is in [`spec/solo.md` §7](spec/solo.md).

## Built during the hackathon

Everything in this repository was written on 12 and 13 December 2026, inside
the hackathon's build window: the Solana program and its tests, the operator
service, the CoinGecko price source and its markets, and the web app.

Price data by [CoinGecko](https://www.coingecko.com).
