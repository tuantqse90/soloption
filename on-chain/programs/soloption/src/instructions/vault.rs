use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

use crate::{error::SoloError, math, state::*};

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub depositor: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [VAULT_TOKENS_SEED], bump)]
    pub vault_tokens: Account<'info, TokenAccount>,
    #[account(mut, seeds = [SHARE_MINT_SEED], bump)]
    pub share_mint: Account<'info, Mint>,
    /// The depositor's stablecoin.
    #[account(mut, token::mint = config.stable_mint, token::authority = depositor)]
    pub from: Account<'info, TokenAccount>,
    /// Where the shares go: the depositor's choice.
    #[account(mut, token::mint = share_mint)]
    pub shares_to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Add liquidity. Shares are bought at the entry value: every open position
/// counted as won by the vault, so a deposit made around a result that can
/// already be seen takes no part of it.
pub fn handle_deposit(ctx: Context<Deposit>, amount: u64, min_shares: u64) -> Result<()> {
    require!(amount > 0, SoloError::ZeroAmount);
    let vault = &mut ctx.accounts.vault;
    let liquid = math::liquid(ctx.accounts.vault_tokens.amount, vault.locked, vault.fees)
        .ok_or(error!(SoloError::Overflow))?;
    if vault.shares == 0 {
        require!(amount >= MIN_SHARES, SoloError::FirstDepositTooSmall);
    }
    let issued = math::shares_for_deposit(
        amount,
        vault.shares,
        liquid,
        vault.reserved,
        ctx.accounts.config.params.payout_min_bps,
    )
    .ok_or(error!(SoloError::Overflow))?;
    require!(issued > 0, SoloError::ZeroAmount);
    require!(issued >= min_shares, SoloError::SlippageExceeded);
    vault.shares = vault.shares.checked_add(issued).ok_or(error!(SoloError::Overflow))?;

    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.from.to_account_info(),
                to: ctx.accounts.vault_tokens.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        amount,
    )?;
    let seeds: &[&[u8]] = &[VAULT_SEED, &[vault.bump]];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.share_mint.to_account_info(),
                to: ctx.accounts.shares_to.to_account_info(),
                authority: vault.to_account_info(),
            },
            &[seeds],
        ),
        issued,
    )?;
    emit!(Deposited { depositor: ctx.accounts.depositor.key(), amount, shares: issued });
    Ok(())
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct RequestWithdraw<'info> {
    pub owner: Signer<'info>,
    /// Pays the request's rent, and gets it back when the request ends.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [SHARE_MINT_SEED], bump)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, seeds = [SHARE_ESCROW_SEED], bump)]
    pub share_escrow: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint, token::authority = owner)]
    pub owner_shares: Account<'info, TokenAccount>,
    #[account(
        init, payer = payer, space = 8 + Withdrawal::INIT_SPACE,
        seeds = [WITHDRAWAL_SEED, owner.key().as_ref(), &nonce.to_le_bytes()], bump,
    )]
    pub withdrawal: Account<'info, Withdrawal>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Ask to leave: lock shares for the notice period. Nothing is paid now.
pub fn handle_request_withdraw(ctx: Context<RequestWithdraw>, nonce: u64, shares: u64) -> Result<()> {
    require!(shares >= MIN_SHARES, SoloError::RequestTooSmall);
    let claimable_at = now_ms()?
        .checked_add(ctx.accounts.config.params.withdraw_delay_ms as i64)
        .ok_or(error!(SoloError::Overflow))?;
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.owner_shares.to_account_info(),
                to: ctx.accounts.share_escrow.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        shares,
    )?;
    let withdrawal = &mut ctx.accounts.withdrawal;
    withdrawal.owner = ctx.accounts.owner.key();
    withdrawal.rent_payer = ctx.accounts.payer.key();
    withdrawal.shares = shares;
    withdrawal.claimable_at = claimable_at;
    withdrawal.nonce = nonce;
    withdrawal.bump = ctx.bumps.withdrawal;
    emit!(WithdrawalRequested {
        withdrawal: withdrawal.key(),
        owner: withdrawal.owner,
        shares,
        claimable_at,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct PayWithdrawal<'info> {
    /// Anyone while little is at stake; above that, the request's owner.
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [VAULT_TOKENS_SEED], bump)]
    pub vault_tokens: Account<'info, TokenAccount>,
    #[account(mut, seeds = [SHARE_MINT_SEED], bump)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, seeds = [SHARE_ESCROW_SEED], bump)]
    pub share_escrow: Account<'info, TokenAccount>,
    #[account(
        mut, close = rent_payer,
        seeds = [WITHDRAWAL_SEED, withdrawal.owner.as_ref(), &withdrawal.nonce.to_le_bytes()],
        bump = withdrawal.bump,
        has_one = rent_payer @ SoloError::WrongAccount,
    )]
    pub withdrawal: Account<'info, Withdrawal>,
    /// A stablecoin account of the request's owner: the payment goes nowhere else.
    #[account(mut, token::mint = config.stable_mint, token::authority = withdrawal.owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
    /// CHECK: checked against the request; only receives the rent back.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// Pay a request that is due, at the exit value: its part of what is free,
/// every open position counted as lost. It never touches the reserves.
pub fn handle_pay_withdrawal(ctx: Context<PayWithdrawal>) -> Result<()> {
    let params = &ctx.accounts.config.params;
    let withdrawal = &ctx.accounts.withdrawal;
    let vault = &mut ctx.accounts.vault;
    require!(now_ms()? >= withdrawal.claimable_at, SoloError::NotDue);
    let liquid = math::liquid(ctx.accounts.vault_tokens.amount, vault.locked, vault.fees)
        .ok_or(error!(SoloError::Overflow))?;
    if !math::quiet(liquid, vault.reserved, params.auto_pay_max_bps) {
        require_keys_eq!(ctx.accounts.authority.key(), withdrawal.owner, SoloError::OwnerMustSign);
    }
    let shares = withdrawal.shares;
    let amount =
        math::claim_amount(shares, liquid, vault.shares).ok_or(error!(SoloError::Overflow))?;
    require!(amount > 0, SoloError::ZeroAmount);
    let left = vault.shares.checked_sub(shares).ok_or(error!(SoloError::Overflow))?;
    // The last shares only leave when nothing is at stake.
    require!(left >= MIN_SHARES || (left == 0 && vault.reserved == 0), SoloError::LastShares);
    vault.shares = left;

    let seeds: &[&[u8]] = &[VAULT_SEED, &[vault.bump]];
    token::burn(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Burn {
                mint: ctx.accounts.share_mint.to_account_info(),
                from: ctx.accounts.share_escrow.to_account_info(),
                authority: vault.to_account_info(),
            },
            &[seeds],
        ),
        shares,
    )?;
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.vault_tokens.to_account_info(),
                to: ctx.accounts.owner_tokens.to_account_info(),
                authority: vault.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    emit!(WithdrawalPaid {
        withdrawal: withdrawal.key(),
        owner: withdrawal.owner,
        shares,
        amount,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelWithdrawal<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [SHARE_MINT_SEED], bump)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, seeds = [SHARE_ESCROW_SEED], bump)]
    pub share_escrow: Account<'info, TokenAccount>,
    #[account(
        mut, close = rent_payer,
        seeds = [WITHDRAWAL_SEED, owner.key().as_ref(), &withdrawal.nonce.to_le_bytes()],
        bump = withdrawal.bump,
        has_one = owner @ SoloError::WrongAccount,
        has_one = rent_payer @ SoloError::WrongAccount,
    )]
    pub withdrawal: Account<'info, Withdrawal>,
    /// Where the shares go back: the owner's choice.
    #[account(mut, token::mint = share_mint)]
    pub shares_to: Account<'info, TokenAccount>,
    /// CHECK: checked against the request; only receives the rent back.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// Take a request back: the shares return, the vault does not change.
pub fn handle_cancel_withdrawal(ctx: Context<CancelWithdrawal>) -> Result<()> {
    let seeds: &[&[u8]] = &[VAULT_SEED, &[ctx.accounts.vault.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.share_escrow.to_account_info(),
                to: ctx.accounts.shares_to.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            &[seeds],
        ),
        ctx.accounts.withdrawal.shares,
    )
}
