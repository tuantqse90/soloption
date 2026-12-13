# AGENTS.md — soloption

SOLOPTION is short-term Higher/Lower options on Solana, priced by the CoinGecko
API. It is a few
components wired together through a fixed **interface contract** (see *Golden
rules*). They compose through that contract, not through imports across
directories.

## Stack

| Role | Tool | Language | Directory |
|------|------|----------|-----------|
| On-chain | Anchor 1.2 | Rust | `on-chain/` |
| Off-chain | @solana/web3.js 1.x | TypeScript | `off-chain/` |
| Frontend | Vite + React | TypeScript | `frontend/` |
| Localnet | solana-test-validator | — | `localnet/` |

## Golden rules (do not break these)

1. **The IDL is the on-chain → off-chain contract.** The `on-chain/` build
   writes the program's Anchor IDL to **`idl/soloption.json`** (committed, so
   the rest builds without a Rust toolchain). The off-chain component encodes
   every instruction and decodes every account from that file
   (`off-chain/src/protocol/codec.ts`); it never copies layouts from the Rust
   source. Change the program → rebuild → the IDL changes → fix what no longer
   typechecks.
2. **The IDL may be absent.** Consumers degrade to guidance when it is missing,
   they do not crash (`hasIdl()`).
3. **`.env` is the connection seam — never hand-wire it.** The local validator
   writes `RPC_URL` into the root `.env` while it runs; the operator service
   writes `API_URL` / `API_PORT`. Consumers read those keys and fall back when
   they are blank (a public cluster; the built-in simulation). React to the
   presence of a key, never to which tool set it.
4. **Every component is standalone and composable.** Each `Justfile` exposes
   `build` (where there is something to build), `test`, `clean`. `dev` is
   per-component and never aggregated at the top level.
5. **The frontend talks HTTP only.** It never builds a transaction, never
   reads the chain and never imports from `off-chain/`. The contract is the
   API in `docs/init-prompt.md` §5, mirrored in `frontend/src/api/types.ts`.

## Layout

```
soloption/
├── Justfile                # build / test / clean, and `frontend`, `localnet`
├── .env                    # the shared connection seam (RPC_URL, API_URL, API_PORT); blank when nothing runs
├── .env.example            # what a user provides (a CoinGecko key): copied to .env.local, never to .env
├── on-chain/               # the Anchor program (programs/soloption) and its LiteSVM tests
├── idl/soloption.json      # the program's IDL: the on-chain → off-chain contract
├── off-chain/              # protocol library + operator service (API, oracle, keeper, bots)
├── frontend/               # the web app
├── localnet/               # a local validator with the program loaded
├── spec/solo.md            # the protocol's specification
├── docs/init-prompt.md     # the build brief: product, architecture, the HTTP API contract
└── deploy/                 # hosting the operator service and the built frontend
```

## Commands

Driven by [`just`](https://just.systems), from the root:

```bash
just build              # the program (and its IDL), the library, the web app
just test               # every component's tests, then the integration tests on a local validator
just frontend           # the web app on http://localhost:5173 (starts the operator service when none runs)
just localnet           # a local chain with the program loaded (long-running)
```

Per component: `just -f <dir>/Justfile --list`. The ones that matter:

```bash
just -f on-chain/Justfile test            # cargo test: unit tests + 43 LiteSVM tests of the program
just -f on-chain/Justfile deploy devnet   # put the program on a cluster (operator key pays)
just -f off-chain/Justfile dev            # the operator service
just -f off-chain/Justfile status         # what is configured and deployed
just -f off-chain/Justfile smoke          # play a whole session against a running service
just -f localnet/Justfile test            # library + service against the real program
```

Toolchain: Rust 1.89 (pinned in `on-chain/rust-toolchain.toml`), Solana CLI
(Agave) 3.x or 4.x, Anchor 1.2.2, Node 22+. The Justfiles add the usual install
locations to `PATH` themselves.

## Components

### On-chain (`on-chain/`)

One program, `soloption`: config, vault, trading accounts, positions,
withdrawal requests, and a faucet for the test stablecoin. Rules are in
`src/math.rs` (pure, unit-tested) and `src/instructions/`; the oracle's message
and the Ed25519 check in `src/oracle.rs`. Tests run the built `.so` in LiteSVM
(`tests/market.rs`, helpers in `tests/common/`): add a positive and a negative
test with every rule. The program id is the public key of
`keys/soloption-keypair.json`, which is **gitignored**: someone without it runs
`just -f on-chain/Justfile own-id` to deploy a copy under their own id.

### Off-chain (`off-chain/`)

- `src/protocol/`: `codec.ts` (IDL-driven Borsh), `solo.ts` (PDAs, account
  reads, one builder per instruction), `math.ts` (the vault's arithmetic,
  mirrored from the program for quoting).
- `src/oracle/`: `coingecko.ts` (the price source: REST + WebSocket),
  `source.ts` (the feeds, the simulated source, the oracle's memory of
  prices), `sign.ts` (the oracle's messages and signatures).
- `src/service/`: `service.ts` (quotes, builds, submits, the keeper), `api.ts`
  (HTTP + SSE), `run.ts` (start-up), `bots.ts`, `social.ts`, `payout.ts`,
  `limits.ts`, `performance.ts`, `setup.ts`.
- `src/node.ts` (environment, keys, deployment records), `src/deploy.ts`
  (creating the market), `src/cli.ts`, `src/smoke.ts`.

The operator is the **fee payer of every transaction**: it signs first when it
builds, so the transaction's id is known before the client signs; clients sign
the transaction's *message*; the oracle's signature is added at submit, and
only to a quote that is still young. Do not move fee payment to users without
changing the whole build/submit contract.

### Frontend (`frontend/`)

Thin client of the API. Signs with an in-browser wallet or the trading key
(`src/lib/keys.ts`); Wallet Standard wallets (Phantom, Solflare, Backpack) are
offered on mainnet only (`externalWallets` in `src/wallet/solana.ts`). With
no service it runs a built-in simulation (`src/api/sim.ts`) and says so.

### Localnet (`localnet/`)

`solana-test-validator --bpf-program <id> on-chain/target/deploy/soloption.so`.
Every start is a new chain; the operator service creates the market on it by
itself.

## Specification

Read `spec/solo.md` before changing the program or a transaction, and update it
in the same change. If the code and the spec disagree, say so; do not silently
pick one.

## Gotchas

- **Secrets live in `off-chain/.env.local`** (gitignored): `OPERATOR_KEY`,
  `ORACLE_KEY`, `COINGECKO_API_KEY`. Never print or commit them. A root
  `.env.local` is read too.
- **The CoinGecko key has a monthly credit budget.** The source paces itself
  (`coinsEveryMs`, `onchainEveryMs` in `coingecko.ts`); do not make the oracle
  poll CoinGecko every tick. Tests never call CoinGecko: they inject `fetch`.
- **Prices on chain are integers × 10^12** (`PRICE_DECIMALS`), converted from
  the feed's decimal string, never by float multiplication.
- **One market per program id.** `Config` and `Vault` have fixed seeds;
  `initialize` belongs to its first caller.
- **Changing the program changes nothing on a cluster until it is redeployed**
  (`solana program deploy` upgrades in place under the same id), and an account
  layout change makes existing accounts unreadable: on devnet, deploy under a
  new id instead.
- **Settlement needs the Ed25519 instruction immediately before `settle`.**
  Inserting anything between them (a compute-budget instruction, an ATA
  creation) breaks it: put those before the pair.
- **Don't hand-edit `.env`**; blank is a valid state.
