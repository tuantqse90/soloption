use anchor_lang::prelude::*;

#[error_code]
pub enum SoloError {
    #[msg("Only the admin can do this")]
    NotAdmin,
    #[msg("A parameter is out of range")]
    BadParams,
    #[msg("Trading is paused")]
    Paused,
    #[msg("The amount must be more than zero")]
    ZeroAmount,
    #[msg("The first deposit is at least one whole unit")]
    FirstDepositTooSmall,
    #[msg("The deposit would mint fewer shares than asked for")]
    SlippageExceeded,
    #[msg("A withdrawal request is at least one share")]
    RequestTooSmall,
    #[msg("This withdrawal is not due yet")]
    NotDue,
    #[msg("Above the quiet threshold only the owner can take the exit price")]
    OwnerMustSign,
    #[msg("A payment must leave at least one share, or none with nothing at stake")]
    LastShares,
    #[msg("The stake is outside the allowed range")]
    StakeOutOfRange,
    #[msg("The reserve is outside the payout band")]
    ReserveOutOfBand,
    #[msg("The strike must be more than zero")]
    BadStrike,
    #[msg("A feed name is 1 to 32 bytes")]
    BadFeed,
    #[msg("The quote is too old or from the future")]
    StaleQuote,
    #[msg("The round has already ended")]
    AfterExpiry,
    #[msg("The expiry is too close to or too far from the quote")]
    BadDuration,
    #[msg("The fee is more than the vault's margin allows")]
    FeeTooHigh,
    #[msg("The vault cannot cover this trade")]
    VaultFull,
    #[msg("The vault's exposure limit is reached")]
    ExposureExceeded,
    #[msg("The trading key is not this account's, or has expired")]
    BadSession,
    #[msg("No oracle-signed price comes just before this instruction")]
    MissingPrice,
    #[msg("The signed price is not the oracle's, or not for this feed and expiry")]
    BadPrice,
    #[msg("The position cannot be refunded yet")]
    RefundTooEarly,
    #[msg("Only the treasury can collect fees")]
    NotTreasury,
    #[msg("That is more than the fees the vault holds")]
    NotEnoughFees,
    #[msg("The faucet gives at most 10,000 tUSD at a time")]
    FaucetLimit,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("An account does not match the one on record")]
    WrongAccount,
}
