# SOLOPTION: protocol specification

Short-term **Higher/Lower** options on Solana, against a liquidity vault. A
trader stakes a stablecoin on whether a market's price will be above or below
its price now (the *strike*) at an expiry a few minutes away. The vault is the
counterparty: when a position opens it sets the possible winnings (the
*reserve*) aside next to the stake. At expiry the position is closed at a price
signed by the oracle: a winner takes stake + reserve, a loser's stake stays in
the vault, a tie returns the stake.

One Anchor program implements it: `on-chain/programs/soloption`. Its IDL
(`idl/soloption.json`) is the contract the off-chain component binds to.

Amounts are in the stablecoin's base units (6 decimals). Times are POSIX
milliseconds; the program reads the cluster clock (`Clock::unix_timestamp`,
whole seconds, × 1000). Prices are integers: the USD price × 10^12. Rates are
basis points (`BPS = 10 000`).

## 1. Actors

| Actor | What it holds | What it can do |
|-------|---------------|----------------|
| **Trader** | A wallet; optionally a trading account with a session key | Open positions; fund and empty the trading account |
| **Liquidity provider** | Share tokens | Deposit; ask to withdraw; cancel; take a due payment |
| **Oracle** | An Ed25519 key, named in `Config` | Co-sign the opening of a position (fixing its strike); sign the price a position closes at |
| **Operator** | Any funded key | Pay transaction fees and rent, submit settlements, refunds and due payments. It has no authority of its own: every one of those instructions is open to anyone |
| **Admin** | The key that initialised the program | Change `Config`: oracle, treasury, parameters, the pause switch |
| **Treasury** | A key named in `Config` | Take the protocol's fees out of the vault |

In the reference deployment the operator service holds the operator, admin,
treasury and oracle keys. The program does not assume that.

## 2. Assets

- **Stablecoin**: any SPL token mint, fixed at `initialize`. The reference
  deployment uses a **test USDC**: a token of the program's own, minted through
  an open faucet (§5.6) and shown in the app as USDC. It is not Circle's USDC
  and has no value.
- **Shares**: an SPL mint owned by the vault PDA (`share_mint`, with the stablecoin's decimals).
  One instance, one share token.

## 3. Accounts

All are program-derived. Seeds are byte strings; `owner` is a 32-byte key;
nonces are `u64` little-endian.

| Account | Seeds | Contents |
|---------|-------|----------|
| `Config` | `"config"` | `admin`, `oracle`, `treasury`, `stable_mint`, `paused`, `params` |
| `Vault` | `"vault"` | `shares` (supply), `reserved`, `locked`, `fees`, `open_positions` |
| vault token account | `"vault_tokens"` | Every stablecoin the protocol holds: liquidity, stakes, fees. Authority: `Vault` |
| share mint | `"share_mint"` | Authority: `Vault` |
| share escrow | `"share_escrow"` | Shares locked in withdrawal requests. Authority: `Vault` |
| `Position` | `"position"`, owner, nonce | `owner`, `payout` (token account), `rent_payer`, `feed`, `side`, `strike`, `opened_at`, `expiry`, `stake`, `reserve`, `from_account` |
| `Withdrawal` | `"withdrawal"`, owner, nonce | `owner`, `rent_payer`, `shares`, `claimable_at` |
| `TradingAccount` | `"account"`, owner | `owner`, `session`, `session_expiry` |
| trading account tokens | `"account_tokens"`, owner | The account's stablecoin. Authority: `TradingAccount` |
| USDC mint | `"tusd"` | Authority: the faucet PDA (`"faucet"`) |

There is **one instance per program id**: `Config` and `Vault` have fixed seeds.

### 3.1 The vault's books

The vault token account holds everything; the `Vault` account says whose it is:

```
balance  = the vault token account's amount
locked   = Σ (stake + reserve) over open positions
reserved = Σ reserve over open positions
fees     = the protocol's fees not yet collected
liquid   = balance − locked − fees        what belongs to the providers, free
```

Three values of the vault are used, and they differ only while positions are open:

| Value | Formula | Used for |
|-------|---------|----------|
| exit value | `liquid` | paying a withdrawal: every open position counted as **lost by the vault** |
| net asset value | `liquid + reserved` | reporting and the exposure cap: every open position counted as a draw |
| entry value | `liquid + reserved + ⌈reserved × BPS / payout_min_bps⌉` | pricing a deposit: every open position counted as **won by the vault** |

A deposit therefore never buys a share of winnings that are about to arrive,
and a withdrawal never takes money a trader may still win. Whoever enters or
leaves while positions are open gives the difference to those who stay.

### 3.2 Parameters (`Config.params`)

| Parameter | Meaning | Reference value (devnet) |
|-----------|---------|--------------------------|
| `payout_min_bps`, `payout_max_bps` | The band `reserve / stake` must be in | 7000, 9500 |
| `min_stake`, `max_stake` | Stake limits | 1 USDC, 1000 USDC |
| `max_exposure_bps` | `reserved` may be at most this part of the net asset value | 2500 |
| `min_lead_ms`, `max_duration_ms` | Limits of `expiry − opened_at` | 20 s, 20 min |
| `max_quote_age_ms` | How far `opened_at` may be from the cluster clock when the trade lands | 90 s |
| `refund_delay_ms` | After expiry, when an unpriced position may be refunded | 1 h |
| `withdraw_delay_ms` | The notice a withdrawal gives | 30 min |
| `auto_pay_max_bps` | A due withdrawal is paid by anyone while `reserved` is at most this part of the net asset value; above it the owner must sign | 100 |
| `protocol_fee_bps` | The protocol's part of every stake; at most 200 | 50 |

`initialize` and `set_config` refuse inconsistent values (`BadParams`).

## 4. The oracle

The oracle is one Ed25519 key. It speaks in two ways.

**At the open** it signs the transaction: `open` and `open_from_account`
require `Config.oracle` as a signer. The transaction's arguments carry the
strike and `opened_at`, so the oracle's signature fixes the entry price at the
moment of the quote; the clock check (`max_quote_age_ms`) keeps a signed quote
from being held and used later.

**At the close** it signs a message, verified by Solana's Ed25519 program:

```
"SOLO" ‖ len(feed) as one byte ‖ feed (UTF-8, 1..32 bytes) ‖ time, 8 bytes big-endian ‖ price, 8 bytes big-endian
```

`settle` requires the instruction immediately before it in the same transaction
to be an Ed25519 verification of exactly one signature, whose public key is
`Config.oracle` and whose message is the one above for the position's `feed`,
its `expiry` as `time`, and the `price` argument, with key, signature and
message all inside that instruction's own data. The Ed25519 program has already
rejected the transaction if the signature does not verify.

The oracle signs a price for a time only once that time has passed. The program
cannot check that; see §7.

## 5. Instructions

Every instruction that creates an account takes a separate `payer` for its
rent. The payer is recorded (`rent_payer`) and gets the rent back when the
account closes, so an operator can pay rent for users without losing it.

### 5.1 Administration

- **`initialize(args)`** — creates `Config`, `Vault`, the vault token account,
  the share mint and the share escrow. The signer becomes `admin`. Fixes
  `stable_mint`. Checks the parameters.
- **`set_config(args)`** — admin only. Replaces oracle, treasury, `paused` and
  the parameters, at once.
- **`collect_fees(amount)`** — treasury only. Moves `amount ≤ fees` from the
  vault to a token account of the treasury's choosing.

### 5.2 The vault

- **`deposit(amount, min_shares)`** — moves `amount` into the vault and mints
  shares at the entry value: `amount × shares / entry_value`, rounded down; the
  first deposit mints one for one and must be at least 1 share token
  (`MIN_SHARES = 10^6`). Fails if fewer than `min_shares` would be minted.
- **`request_withdraw(nonce, shares)`** — owner signs. Moves `shares ≥
  MIN_SHARES` into the share escrow and records a `Withdrawal` with
  `claimable_at = now + withdraw_delay_ms`. Nothing is paid.
- **`pay_withdrawal()`** — from `claimable_at` on. Burns the request's shares
  and pays `shares × liquid / supply`, rounded down, to a stablecoin account
  owned by the request's owner: the payment can go nowhere else. Anyone may submit it while the vault is quiet
  (`reserved × BPS ≤ auto_pay_max_bps × nav`); otherwise the owner must sign.
  It must leave at least `MIN_SHARES` of supply, or none with nothing reserved.
- **`cancel_withdrawal()`** — owner signs. Returns the shares, closes the request.

The notice is longer than the longest option (`withdraw_delay_ms >
max_duration_ms` on a public network), so every position that was open when a
provider asked to leave has ended before they are paid. The quiet rule covers
the rest: with much at stake, the exit value is low, and only the owner may
choose to be paid at it.

### 5.3 The trading account

- **`fund_account(amount, session, session_expiry)`** — owner signs. Creates
  the account if needed, moves `amount` (which may be 0) into it and sets the
  session key and its expiry.
- **`withdraw_account(amount)`** — owner signs. Moves `amount` out, to any
  token account the owner names.

The session key can sign exactly one thing: `open_from_account`. The position
it opens records the account's own token account as `payout`, so winnings and
refunds return to the account. A session key can lose the account's money in
trades; it cannot move it anywhere else.

### 5.4 Opening a position

**`open(args)`** — the owner signs; the stake comes from the owner's token
account; `payout` is the owner's associated token account.
**`open_from_account(args)`** — the owner or the unexpired session key signs;
the stake comes from the trading account; `payout` is the trading account's
token account.

Both require the oracle's signature (§4) and check, with
`args = (nonce, feed, side, strike, opened_at, expiry, stake, reserve)`:

1. not `paused`;
2. `min_stake ≤ stake ≤ max_stake`;
3. `payout_min_bps × stake ≤ reserve × BPS ≤ payout_max_bps × stake`;
4. `strike > 0`; `feed` is 1 to 32 bytes;
5. `|now − opened_at| ≤ max_quote_age_ms`, and `now < expiry`;
6. `min_lead_ms ≤ expiry − opened_at ≤ max_duration_ms`;
7. the fee `⌊stake × protocol_fee_bps / BPS⌋` is at most half the vault's
   margin: `2 × fee ≤ stake − reserve`;
8. `reserve + fee ≤ liquid`;
9. `(reserved + reserve) × BPS ≤ max_exposure_bps × (liquid + reserved)`.

Effects: the stake moves into the vault; `reserved += reserve`;
`locked += stake + reserve`; `fees += fee`. The fee is paid by the vault, out
of the providers' money, not added to the trader's stake.

### 5.5 Closing a position

- **`settle(price)`** — anyone. Requires the oracle's signed price (§4) for the
  position's feed at its expiry. `price > strike`: Higher wins;
  `price < strike`: Lower wins; equal: a tie. Pays `stake + reserve`, `0` or
  `stake` to `payout`; releases the position from `reserved` and `locked`;
  closes it.
- **`refund()`** — anyone, from `expiry + refund_delay_ms`. No price, no
  signature. Pays the stake back; releases the reserve.

Each position closes in an instruction of its own that touches only that
position and the vault. Solana serialises writes to the vault account inside
the block, so nobody can hold up a result by using the vault first.

### 5.6 The faucet

- **`init_faucet()`** — creates the USDC mint. Once per program.
- **`name_faucet_token()`** — anyone, once. Creates the mint's Metaplex Token
  Metadata account, so wallets and explorers show it as "Test USDC
  (SOLOPTION)", symbol USDC. The text is fixed in the program and the metadata
  is immutable; its update authority is the faucet PDA, which nobody holds.
- **`faucet(amount)`** — anyone. Mints up to 10 000 USDC per instruction to any
  USDC token account.

USDC is a test token: the faucet is open on purpose. An instance initialised
with another stablecoin has nothing to do with it.

## 6. Invariants

1. **Solvency.** `balance ≥ locked + fees` after every instruction, so
   `liquid ≥ 0`: every open position can be paid its full winnings, and the
   fees are there, whatever the outcomes.
2. **The books match the positions.** `locked` and `reserved` are the sums over
   open `Position` accounts; `open_positions` is their count.
3. **Rounding favours those who stay.** Shares minted round down; payments to
   leavers round down.
4. **A position's fate is fixed at its open** up to the price: who is paid,
   where, how much, and when it expires cannot change afterwards. Nobody, admin
   included, can redirect a payout.
5. **A session key cannot withdraw.** It signs only `open_from_account`, whose
   payout is the account itself.
6. **Pausing stops opens only.** Settlement, refunds, withdrawals and fee
   collection work while paused.
7. **Fees are bounded**: `protocol_fee_bps ≤ 200`, and no fee above half the
   vault's margin on the position.
8. **Supply never dwindles to dust**: at least `MIN_SHARES` of shares stay, or
   none.

The program's tests (`on-chain/programs/soloption/tests/market.rs`, on LiteSVM)
exercise every instruction, what each refuses, and check solvency after every
step.

## 7. Trust and known limits

This is hackathon software on test tokens. It is not audited.

- **The oracle is trusted.** It chooses every strike and every closing price.
  A dishonest or compromised oracle key can drain the vault or the traders.
  Nothing on chain ties its prices to CoinGecko's.
- **Price latency.** The oracle signs CoinGecko's price, which follows the
  market by seconds to tens of seconds (more for a coin's aggregate price than
  for a token's on-chain trades). Someone watching a faster venue knows more
  than the quote. The cutoff before each round's end (30 to 60 s) and the stake
  cap bound what that is worth; they do not remove it. A real-money version
  needs a faster or a pull oracle, or a spread.
- **The admin is trusted, without notice.** `set_config` can change the oracle
  or the parameters at once. Open positions keep their terms (invariant 4), but
  a new oracle key decides how they close.
- **`initialize` belongs to whoever calls it first.** Deploy and initialise in
  one sitting, or check `Config.admin` afterwards.
- **Oracle messages are not bound to a deployment.** Two instances sharing an
  oracle key and a feed name accept each other's prices. They would be true
  prices; a deployment that wants separation uses its own key.
- **The clock is the cluster's**, in whole seconds, and may run a little behind
  wall time. `max_quote_age_ms` is sized for that, not for precision.
- **The operator can refuse service** (not build a trade, not settle), never
  take funds: an unsettled position is refundable by anyone after
  `refund_delay_ms`, and a due withdrawal is claimable by its owner.
