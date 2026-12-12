use anchor_lang::prelude::*;

// Units, as in spec/solo.md: amounts are base units of the stablecoin (6
// decimals), prices are the price times 10^8, times are POSIX milliseconds,
// rates are basis points.

pub const CONFIG_SEED: &[u8] = b"config";
pub const VAULT_SEED: &[u8] = b"vault";
pub const VAULT_TOKENS_SEED: &[u8] = b"vault_tokens";
pub const SHARE_MINT_SEED: &[u8] = b"share_mint";
pub const SHARE_ESCROW_SEED: &[u8] = b"share_escrow";
pub const POSITION_SEED: &[u8] = b"position";
pub const WITHDRAWAL_SEED: &[u8] = b"withdrawal";
pub const ACCOUNT_SEED: &[u8] = b"account";
pub const ACCOUNT_TOKENS_SEED: &[u8] = b"account_tokens";
pub const TUSD_MINT_SEED: &[u8] = b"tusd";
pub const FAUCET_SEED: &[u8] = b"faucet";

/// The first deposit, a withdrawal request, and what a payment leaves in the
/// vault are at least this many shares: one whole share.
pub const MIN_SHARES: u64 = 1_000_000;
/// The most the test stablecoin's faucet mints in one instruction: 10,000 tUSD.
pub const FAUCET_MAX: u64 = 10_000_000_000;
/// The protocol's fee is at most 2% of a stake.
pub const MAX_FEE_BPS: u16 = 200;
pub const BPS: u128 = 10_000;
pub const MAX_FEED_LEN: usize = 32;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct Params {
    /// The band the reserve must be in, relative to the stake.
    pub payout_min_bps: u16,
    pub payout_max_bps: u16,
    /// The band the stake must be in.
    pub min_stake: u64,
    pub max_stake: u64,
    /// The most the vault may have reserved, relative to its net asset value.
    pub max_exposure_bps: u16,
    /// The shortest and longest time from the quote to the expiry.
    pub min_lead_ms: u64,
    pub max_duration_ms: u64,
    /// How far the quote's time may be from the chain's clock when a trade opens.
    pub max_quote_age_ms: u64,
    /// How long after expiry a position may be refunded without a price.
    pub refund_delay_ms: u64,
    /// The notice a withdrawal gives.
    pub withdraw_delay_ms: u64,
    /// A due request is paid without its owner's signature only while at most
    /// this part of the vault is reserved.
    pub auto_pay_max_bps: u16,
    /// What the protocol takes of every stake when a position opens.
    pub protocol_fee_bps: u16,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    /// The operator: changes the parameters, the oracle, the treasury, the pause.
    pub admin: Pubkey,
    /// The key that co-signs every trade and signs expiry prices.
    pub oracle: Pubkey,
    /// The key that may collect the protocol's fees.
    pub treasury: Pubkey,
    /// The stablecoin every amount is in.
    pub stable_mint: Pubkey,
    /// While true no trade can open. Nothing else is affected.
    pub paused: bool,
    pub params: Params,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    /// LP shares in existence, the ones locked in withdrawal requests included.
    pub shares: u64,
    /// The sum of the reserves of the open positions.
    pub reserved: u64,
    /// The sum of `stake + reserve` of the open positions: what the vault's
    /// token account holds for them and is no part of the free liquidity.
    pub locked: u64,
    /// The protocol's fees not collected yet. Not the providers'.
    pub fees: u64,
    /// How many positions are open.
    pub open_positions: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub enum Side {
    Higher,
    Lower,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    /// The token account a win, a draw or a refund is paid to.
    pub payout: Pubkey,
    /// Who paid this account's rent, and gets it back when the position closes.
    pub rent_payer: Pubkey,
    #[max_len(32)]
    pub feed: String,
    pub side: Side,
    pub strike: u64,
    pub opened_at: i64,
    pub expiry: i64,
    pub stake: u64,
    pub reserve: u64,
    pub nonce: u64,
    /// Opened from a trading account (and paid back into it).
    pub from_account: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Withdrawal {
    pub owner: Pubkey,
    pub rent_payer: Pubkey,
    pub shares: u64,
    pub claimable_at: i64,
    pub nonce: u64,
    pub bump: u8,
}

/// A trader's account: funds a key in their browser can place trades with,
/// and do nothing else with.
#[account]
#[derive(InitSpace)]
pub struct TradingAccount {
    pub owner: Pubkey,
    /// The trading key.
    pub session: Pubkey,
    /// When the trading key stops working (POSIX ms).
    pub session_expiry: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct OpenArgs {
    pub nonce: u64,
    pub feed: String,
    pub side: Side,
    pub strike: u64,
    pub opened_at: i64,
    pub expiry: i64,
    pub stake: u64,
    pub reserve: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Won,
    Lost,
    Tie,
    Refunded,
}

#[event]
pub struct PositionOpened {
    pub position: Pubkey,
    pub owner: Pubkey,
    pub feed: String,
    pub side: Side,
    pub strike: u64,
    pub opened_at: i64,
    pub expiry: i64,
    pub stake: u64,
    pub reserve: u64,
    pub fee: u64,
    pub from_account: bool,
}

#[event]
pub struct PositionClosed {
    pub position: Pubkey,
    pub owner: Pubkey,
    pub outcome: Outcome,
    /// The oracle's price at expiry; 0 for a refund.
    pub price: u64,
    /// What the trader was paid.
    pub paid: u64,
}

#[event]
pub struct Deposited {
    pub depositor: Pubkey,
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct WithdrawalRequested {
    pub withdrawal: Pubkey,
    pub owner: Pubkey,
    pub shares: u64,
    pub claimable_at: i64,
}

#[event]
pub struct WithdrawalPaid {
    pub withdrawal: Pubkey,
    pub owner: Pubkey,
    pub shares: u64,
    pub amount: u64,
}

#[event]
pub struct FeesCollected {
    pub amount: u64,
}

/// The chain's clock in POSIX milliseconds.
pub fn now_ms() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp.saturating_mul(1000))
}
