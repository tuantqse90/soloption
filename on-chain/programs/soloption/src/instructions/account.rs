use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

use crate::{error::SoloError, state::*};

#[derive(Accounts)]
pub struct FundAccount<'info> {
    pub owner: Signer<'info>,
    /// Pays the rent of a new trading account.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = stable_mint @ SoloError::WrongAccount)]
    pub config: Account<'info, Config>,
    pub stable_mint: Account<'info, Mint>,
    #[account(
        init_if_needed, payer = payer, space = 8 + TradingAccount::INIT_SPACE,
        seeds = [ACCOUNT_SEED, owner.key().as_ref()], bump,
    )]
    pub trading_account: Account<'info, TradingAccount>,
    #[account(
        init_if_needed, payer = payer,
        seeds = [ACCOUNT_TOKENS_SEED, owner.key().as_ref()], bump,
        token::mint = stable_mint, token::authority = trading_account,
    )]
    pub account_tokens: Account<'info, TokenAccount>,
    /// The owner's stablecoin.
    #[account(mut, token::mint = stable_mint, token::authority = owner)]
    pub from: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Move funds into the trading account and name its trading key. The owner
/// signs this once; after that the trading key places trades on its own.
/// `amount` may be zero: that only renews or replaces the trading key.
pub fn handle_fund_account(
    ctx: Context<FundAccount>,
    amount: u64,
    session: Pubkey,
    session_expiry: i64,
) -> Result<()> {
    let account = &mut ctx.accounts.trading_account;
    account.owner = ctx.accounts.owner.key();
    account.session = session;
    account.session_expiry = session_expiry;
    account.bump = ctx.bumps.trading_account;
    if amount > 0 {
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.from.to_account_info(),
                    to: ctx.accounts.account_tokens.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
    }
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawAccount<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [ACCOUNT_SEED, owner.key().as_ref()], bump = trading_account.bump, has_one = owner @ SoloError::WrongAccount)]
    pub trading_account: Account<'info, TradingAccount>,
    #[account(mut, seeds = [ACCOUNT_TOKENS_SEED, owner.key().as_ref()], bump)]
    pub account_tokens: Account<'info, TokenAccount>,
    /// Where the funds go: the owner's choice.
    #[account(mut, token::mint = account_tokens.mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Take funds out of the trading account. Only the owner can: the trading
/// key has no way to this instruction.
pub fn handle_withdraw_account(ctx: Context<WithdrawAccount>, amount: u64) -> Result<()> {
    require!(amount > 0, SoloError::ZeroAmount);
    let owner = ctx.accounts.owner.key();
    let seeds: &[&[u8]] = &[ACCOUNT_SEED, owner.as_ref(), &[ctx.accounts.trading_account.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.account_tokens.to_account_info(),
                to: ctx.accounts.to.to_account_info(),
                authority: ctx.accounts.trading_account.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )
}
