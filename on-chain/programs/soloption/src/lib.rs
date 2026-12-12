//! SOLOPTION: short-term Higher/Lower options on Solana, against a liquidity
//! vault. The rules are specified in spec/solo.md; this program enforces them.

pub mod error;
pub mod instructions;
pub mod math;
pub mod oracle;
pub mod state;

use anchor_lang::prelude::*;

pub use error::*;
pub use instructions::*;
pub use state::*;

declare_id!("4ch9rJfPUkGNCbBhMdEybFGZrMy39MecShYnpzMfRLBa");

#[program]
pub mod soloption {
    use super::*;

    // ------------------------------------------------------------- operator

    pub fn initialize(ctx: Context<Initialize>, args: ConfigArgs) -> Result<()> {
        instructions::admin::handle_initialize(ctx, args)
    }

    pub fn set_config(ctx: Context<SetConfig>, args: ConfigArgs) -> Result<()> {
        instructions::admin::handle_set_config(ctx, args)
    }

    pub fn collect_fees(ctx: Context<CollectFees>, amount: u64) -> Result<()> {
        instructions::admin::handle_collect_fees(ctx, amount)
    }

    // ----------------------------------------------------------------- tUSD

    pub fn init_faucet(ctx: Context<InitFaucet>) -> Result<()> {
        instructions::admin::handle_init_faucet(ctx)
    }

    pub fn faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
        instructions::admin::handle_faucet(ctx, amount)
    }

    /// Name the test stablecoin for wallets and explorers ("Test USDC
    /// (SOLOPTION)", symbol USDC), through the Token Metadata program.
    pub fn name_faucet_token(ctx: Context<NameFaucetToken>) -> Result<()> {
        instructions::admin::handle_name_faucet_token(ctx)
    }

    // ---------------------------------------------------------------- vault

    pub fn deposit(ctx: Context<Deposit>, amount: u64, min_shares: u64) -> Result<()> {
        instructions::vault::handle_deposit(ctx, amount, min_shares)
    }

    pub fn request_withdraw(ctx: Context<RequestWithdraw>, nonce: u64, shares: u64) -> Result<()> {
        instructions::vault::handle_request_withdraw(ctx, nonce, shares)
    }

    pub fn pay_withdrawal(ctx: Context<PayWithdrawal>) -> Result<()> {
        instructions::vault::handle_pay_withdrawal(ctx)
    }

    pub fn cancel_withdrawal(ctx: Context<CancelWithdrawal>) -> Result<()> {
        instructions::vault::handle_cancel_withdrawal(ctx)
    }

    // ------------------------------------------------------ trading account

    pub fn fund_account(
        ctx: Context<FundAccount>,
        amount: u64,
        session: Pubkey,
        session_expiry: i64,
    ) -> Result<()> {
        instructions::account::handle_fund_account(ctx, amount, session, session_expiry)
    }

    pub fn withdraw_account(ctx: Context<WithdrawAccount>, amount: u64) -> Result<()> {
        instructions::account::handle_withdraw_account(ctx, amount)
    }

    // ---------------------------------------------------------------- trade

    pub fn open(ctx: Context<Open>, args: OpenArgs) -> Result<()> {
        instructions::trade::handle_open(ctx, args)
    }

    pub fn open_from_account(ctx: Context<OpenFromAccount>, args: OpenArgs) -> Result<()> {
        instructions::trade::handle_open_from_account(ctx, args)
    }

    pub fn settle(ctx: Context<Close>, price: u64) -> Result<()> {
        instructions::trade::handle_settle(ctx, price)
    }

    pub fn refund(ctx: Context<Close>) -> Result<()> {
        instructions::trade::handle_refund(ctx)
    }
}
