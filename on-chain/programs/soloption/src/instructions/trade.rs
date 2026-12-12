use anchor_lang::prelude::*;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::{error::SoloError, math, oracle, state::*};

/// What every opening checks and records, wherever the stake comes from.
/// Returns the protocol's fee. The stake itself is moved by the caller.
fn open_checks(
    config: &Config,
    vault: &mut Vault,
    vault_balance: u64,
    args: &OpenArgs,
) -> Result<u64> {
    let p = &config.params;
    require!(!config.paused, SoloError::Paused);
    require!(args.stake >= p.min_stake && args.stake <= p.max_stake, SoloError::StakeOutOfRange);
    require!(
        math::reserve_in_band(args.stake, args.reserve, p.payout_min_bps, p.payout_max_bps),
        SoloError::ReserveOutOfBand
    );
    require!(args.strike > 0, SoloError::BadStrike);
    require!(!args.feed.is_empty() && args.feed.len() <= MAX_FEED_LEN, SoloError::BadFeed);

    // The oracle co-signs the transaction, which fixes the strike at its
    // price at `opened_at`. The clock keeps that quote from being held: it
    // must be close to now, and the round must not have ended.
    let now = now_ms()?;
    require!(args.opened_at > 0 && args.expiry > args.opened_at, SoloError::BadDuration);
    require!(
        now.abs_diff(args.opened_at) <= p.max_quote_age_ms,
        SoloError::StaleQuote
    );
    require!(now < args.expiry, SoloError::AfterExpiry);
    let lead = (args.expiry - args.opened_at) as u64;
    require!(lead >= p.min_lead_ms && lead <= p.max_duration_ms, SoloError::BadDuration);

    // The vault pays the fee out of its own money: at most its margin on the
    // position at even odds, so no setting makes it pay the protocol more
    // than a trade is expected to bring it.
    let fee = math::protocol_fee(args.stake, p.protocol_fee_bps);
    require!(p.protocol_fee_bps <= MAX_FEE_BPS, SoloError::FeeTooHigh);
    if fee > 0 {
        let margin = args.stake.checked_sub(args.reserve).ok_or(error!(SoloError::FeeTooHigh))?;
        require!(2 * (fee as u128) <= margin as u128, SoloError::FeeTooHigh);
    }

    let liquid = math::liquid(vault_balance, vault.locked, vault.fees)
        .ok_or(error!(SoloError::Overflow))?;
    let needed = args.reserve.checked_add(fee).ok_or(error!(SoloError::Overflow))?;
    require!(needed <= liquid, SoloError::VaultFull);
    let reserved = vault.reserved.checked_add(args.reserve).ok_or(error!(SoloError::Overflow))?;
    require!(
        math::exposure_ok(reserved, math::nav(liquid, vault.reserved), p.max_exposure_bps),
        SoloError::ExposureExceeded
    );

    vault.reserved = reserved;
    vault.locked = vault
        .locked
        .checked_add(args.stake)
        .and_then(|v| v.checked_add(args.reserve))
        .ok_or(error!(SoloError::Overflow))?;
    vault.fees = vault.fees.checked_add(fee).ok_or(error!(SoloError::Overflow))?;
    vault.open_positions += 1;
    Ok(fee)
}

#[allow(clippy::too_many_arguments)]
fn record(
    position: &mut Account<Position>,
    owner: Pubkey,
    payout: Pubkey,
    rent_payer: Pubkey,
    args: &OpenArgs,
    from_account: bool,
    bump: u8,
    fee: u64,
) {
    position.owner = owner;
    position.payout = payout;
    position.rent_payer = rent_payer;
    position.feed = args.feed.clone();
    position.side = args.side;
    position.strike = args.strike;
    position.opened_at = args.opened_at;
    position.expiry = args.expiry;
    position.stake = args.stake;
    position.reserve = args.reserve;
    position.nonce = args.nonce;
    position.from_account = from_account;
    position.bump = bump;
    emit!(PositionOpened {
        position: position.key(),
        owner,
        feed: args.feed.clone(),
        side: args.side,
        strike: args.strike,
        opened_at: args.opened_at,
        expiry: args.expiry,
        stake: args.stake,
        reserve: args.reserve,
        fee,
        from_account,
    });
}

#[derive(Accounts)]
#[instruction(args: OpenArgs)]
pub struct Open<'info> {
    pub owner: Signer<'info>,
    /// The oracle's signature on the transaction fixes the entry price.
    pub oracle: Signer<'info>,
    /// Pays the position's rent, and gets it back when the position closes.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = oracle @ SoloError::BadPrice)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [VAULT_TOKENS_SEED], bump)]
    pub vault_tokens: Account<'info, TokenAccount>,
    #[account(
        init, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, owner.key().as_ref(), &args.nonce.to_le_bytes()], bump,
    )]
    pub position: Account<'info, Position>,
    /// The owner's associated token account: the stake leaves it and the
    /// result is paid back into it. Being the associated account, anyone can
    /// create it again should the owner close it, so a result can always land.
    #[account(
        mut,
        address = get_associated_token_address(&owner.key(), &config.stable_mint) @ SoloError::WrongAccount,
        token::mint = config.stable_mint, token::authority = owner,
    )]
    pub owner_tokens: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Open a position from a wallet: signed by the owner and by the oracle.
pub fn handle_open(ctx: Context<Open>, args: OpenArgs) -> Result<()> {
    let fee = open_checks(
        &ctx.accounts.config,
        &mut ctx.accounts.vault,
        ctx.accounts.vault_tokens.amount,
        &args,
    )?;
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.owner_tokens.to_account_info(),
                to: ctx.accounts.vault_tokens.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        args.stake,
    )?;
    let (owner, payout, payer, bump) = (
        ctx.accounts.owner.key(),
        ctx.accounts.owner_tokens.key(),
        ctx.accounts.payer.key(),
        ctx.bumps.position,
    );
    record(&mut ctx.accounts.position, owner, payout, payer, &args, false, bump, fee);
    Ok(())
}

#[derive(Accounts)]
#[instruction(args: OpenArgs)]
pub struct OpenFromAccount<'info> {
    /// The account's trading key, until it expires; or its owner.
    pub authority: Signer<'info>,
    /// The oracle's signature on the transaction fixes the entry price.
    pub oracle: Signer<'info>,
    /// Pays the position's rent, and gets it back when the position closes.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = oracle @ SoloError::BadPrice)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [VAULT_TOKENS_SEED], bump)]
    pub vault_tokens: Account<'info, TokenAccount>,
    #[account(seeds = [ACCOUNT_SEED, trading_account.owner.as_ref()], bump = trading_account.bump)]
    pub trading_account: Account<'info, TradingAccount>,
    #[account(
        mut, seeds = [ACCOUNT_TOKENS_SEED, trading_account.owner.as_ref()], bump,
        token::mint = config.stable_mint,
    )]
    pub account_tokens: Account<'info, TokenAccount>,
    #[account(
        init, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, trading_account.owner.as_ref(), &args.nonce.to_le_bytes()], bump,
    )]
    pub position: Account<'info, Position>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Open a position from a trading account: one tap, no wallet. This is the
/// only thing the trading key can do with the account's funds: turn them
/// into a position the oracle co-signed, that pays back into the account.
pub fn handle_open_from_account(ctx: Context<OpenFromAccount>, args: OpenArgs) -> Result<()> {
    let account = &ctx.accounts.trading_account;
    let signer = ctx.accounts.authority.key();
    let by_owner = signer == account.owner;
    let by_session = signer == account.session && now_ms()? < account.session_expiry;
    require!(by_owner || by_session, SoloError::BadSession);

    let fee = open_checks(
        &ctx.accounts.config,
        &mut ctx.accounts.vault,
        ctx.accounts.vault_tokens.amount,
        &args,
    )?;
    let owner = account.owner;
    let seeds: &[&[u8]] = &[ACCOUNT_SEED, owner.as_ref(), &[account.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.account_tokens.to_account_info(),
                to: ctx.accounts.vault_tokens.to_account_info(),
                authority: ctx.accounts.trading_account.to_account_info(),
            },
            &[seeds],
        ),
        args.stake,
    )?;
    let (payout, payer, bump) = (
        ctx.accounts.account_tokens.key(),
        ctx.accounts.payer.key(),
        ctx.bumps.position,
    );
    record(&mut ctx.accounts.position, owner, payout, payer, &args, true, bump, fee);
    Ok(())
}

#[derive(Accounts)]
pub struct Close<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [VAULT_TOKENS_SEED], bump)]
    pub vault_tokens: Account<'info, TokenAccount>,
    #[account(
        mut, close = rent_payer,
        seeds = [POSITION_SEED, position.owner.as_ref(), &position.nonce.to_le_bytes()],
        bump = position.bump,
        has_one = payout @ SoloError::WrongAccount,
        has_one = rent_payer @ SoloError::WrongAccount,
    )]
    pub position: Account<'info, Position>,
    /// The token account the position named when it opened.
    #[account(mut)]
    pub payout: Account<'info, TokenAccount>,
    /// CHECK: checked against the position; only receives the rent back.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
    /// CHECK: the instructions sysvar, checked by address where it is read.
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// Release a closing position from the vault's books and pay its trader.
fn close_out(ctx: &mut Context<Close>, outcome: Outcome, price: u64, paid: u64) -> Result<()> {
    let position = &ctx.accounts.position;
    let vault = &mut ctx.accounts.vault;
    let held = position.stake + position.reserve;
    vault.reserved = vault.reserved.checked_sub(position.reserve).ok_or(error!(SoloError::Overflow))?;
    vault.locked = vault.locked.checked_sub(held).ok_or(error!(SoloError::Overflow))?;
    vault.open_positions = vault.open_positions.saturating_sub(1);
    if paid > 0 {
        let seeds: &[&[u8]] = &[VAULT_SEED, &[vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault_tokens.to_account_info(),
                    to: ctx.accounts.payout.to_account_info(),
                    authority: vault.to_account_info(),
                },
                &[seeds],
            ),
            paid,
        )?;
    }
    emit!(PositionClosed {
        position: position.key(),
        owner: position.owner,
        outcome,
        price,
        paid,
    });
    Ok(())
}

/// Close a position at the oracle's price for its feed at its expiry. Anyone
/// may submit it: the signed price decides, not the submitter. The price is
/// proven by an Ed25519 instruction just before this one (see oracle.rs).
pub fn handle_settle(mut ctx: Context<Close>, price: u64) -> Result<()> {
    let position = &ctx.accounts.position;
    oracle::verify_price(
        &ctx.accounts.instructions.to_account_info(),
        &ctx.accounts.config.oracle,
        &position.feed,
        position.expiry,
        price,
    )?;
    let verdict = math::verdict(position.side, position.strike, price);
    let paid = math::trader_payout(verdict, position.stake, position.reserve);
    let outcome = match verdict {
        math::Verdict::Won => Outcome::Won,
        math::Verdict::Lost => Outcome::Lost,
        math::Verdict::Tie => Outcome::Tie,
    };
    close_out(&mut ctx, outcome, price, paid)
}

/// Give a position back when nobody closed it at its price in time: the
/// trader gets the stake, the vault its reserve. It asks for no signature and
/// no price, only for the delay to have passed.
pub fn handle_refund(mut ctx: Context<Close>) -> Result<()> {
    let position = &ctx.accounts.position;
    let from = position
        .expiry
        .checked_add(ctx.accounts.config.params.refund_delay_ms as i64)
        .ok_or(error!(SoloError::Overflow))?;
    require!(now_ms()? >= from, SoloError::RefundTooEarly);
    let stake = position.stake;
    close_out(&mut ctx, Outcome::Refunded, 0, stake)
}
