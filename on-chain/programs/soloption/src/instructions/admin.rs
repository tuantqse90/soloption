use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount, Transfer};

use crate::{error::SoloError, state::*};

pub fn check_params(p: &Params) -> Result<()> {
    require!(
        p.payout_min_bps > 0
            && p.payout_min_bps <= p.payout_max_bps
            && p.payout_max_bps as u128 <= BPS
            && p.min_stake > 0
            && p.min_stake <= p.max_stake
            && p.max_exposure_bps as u128 <= BPS
            && p.auto_pay_max_bps as u128 <= BPS
            && p.protocol_fee_bps <= MAX_FEE_BPS
            && p.min_lead_ms <= p.max_duration_ms
            && p.max_duration_ms > 0
            && p.max_quote_age_ms > 0
            && p.max_quote_age_ms <= i64::MAX as u64
            && p.max_duration_ms <= i64::MAX as u64
            && p.refund_delay_ms <= i64::MAX as u64
            && p.withdraw_delay_ms <= i64::MAX as u64,
        SoloError::BadParams
    );
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ConfigArgs {
    pub oracle: Pubkey,
    pub treasury: Pubkey,
    pub paused: bool,
    pub params: Params,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = admin, space = 8 + Vault::INIT_SPACE, seeds = [VAULT_SEED], bump)]
    pub vault: Account<'info, Vault>,
    pub stable_mint: Account<'info, Mint>,
    #[account(
        init, payer = admin, seeds = [VAULT_TOKENS_SEED], bump,
        token::mint = stable_mint, token::authority = vault,
    )]
    pub vault_tokens: Account<'info, TokenAccount>,
    #[account(
        init, payer = admin, seeds = [SHARE_MINT_SEED], bump,
        mint::decimals = stable_mint.decimals, mint::authority = vault,
    )]
    pub share_mint: Account<'info, Mint>,
    #[account(
        init, payer = admin, seeds = [SHARE_ESCROW_SEED], bump,
        token::mint = share_mint, token::authority = vault,
    )]
    pub share_escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize(ctx: Context<Initialize>, args: ConfigArgs) -> Result<()> {
    check_params(&args.params)?;
    let config = &mut ctx.accounts.config;
    config.admin = ctx.accounts.admin.key();
    config.oracle = args.oracle;
    config.treasury = args.treasury;
    config.stable_mint = ctx.accounts.stable_mint.key();
    config.paused = args.paused;
    config.params = args.params;
    config.bump = ctx.bumps.config;
    let vault = &mut ctx.accounts.vault;
    vault.shares = 0;
    vault.reserved = 0;
    vault.locked = 0;
    vault.fees = 0;
    vault.open_positions = 0;
    vault.bump = ctx.bumps.vault;
    Ok(())
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ SoloError::NotAdmin)]
    pub config: Account<'info, Config>,
}

/// Replace the parameters, the oracle, the treasury and the pause. It takes
/// effect at once, for positions opened from then on.
pub fn handle_set_config(ctx: Context<SetConfig>, args: ConfigArgs) -> Result<()> {
    check_params(&args.params)?;
    let config = &mut ctx.accounts.config;
    config.oracle = args.oracle;
    config.treasury = args.treasury;
    config.paused = args.paused;
    config.params = args.params;
    Ok(())
}

#[derive(Accounts)]
pub struct CollectFees<'info> {
    pub treasury: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = treasury @ SoloError::NotTreasury)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [VAULT_TOKENS_SEED], bump)]
    pub vault_tokens: Account<'info, TokenAccount>,
    /// Where the fees go: the treasury's choice.
    #[account(mut, token::mint = config.stable_mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Take fees out of the vault. The treasury's signature moves nothing else.
pub fn handle_collect_fees(ctx: Context<CollectFees>, amount: u64) -> Result<()> {
    require!(amount > 0, SoloError::ZeroAmount);
    let vault = &mut ctx.accounts.vault;
    require!(amount <= vault.fees, SoloError::NotEnoughFees);
    vault.fees -= amount;
    let seeds: &[&[u8]] = &[VAULT_SEED, &[vault.bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.vault_tokens.to_account_info(),
                to: ctx.accounts.to.to_account_info(),
                authority: vault.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    emit!(FeesCollected { amount });
    Ok(())
}

// --------------------------------------------------------------------- tUSD

#[derive(Accounts)]
pub struct InitFaucet<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init, payer = payer, seeds = [TUSD_MINT_SEED], bump,
        mint::decimals = 6, mint::authority = faucet,
    )]
    pub tusd_mint: Account<'info, Mint>,
    /// CHECK: a PDA that holds nothing: the mint authority of the test stablecoin.
    #[account(seeds = [FAUCET_SEED], bump)]
    pub faucet: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Create tUSD: a test stablecoin anyone can mint. It has no value and no
/// owner by design.
pub fn handle_init_faucet(_ctx: Context<InitFaucet>) -> Result<()> {
    Ok(())
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    #[account(mut, seeds = [TUSD_MINT_SEED], bump)]
    pub tusd_mint: Account<'info, Mint>,
    /// CHECK: the mint authority PDA.
    #[account(seeds = [FAUCET_SEED], bump)]
    pub faucet: UncheckedAccount<'info>,
    #[account(mut, token::mint = tusd_mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
    require!(amount > 0, SoloError::ZeroAmount);
    require!(amount <= FAUCET_MAX, SoloError::FaucetLimit);
    let seeds: &[&[u8]] = &[FAUCET_SEED, &[ctx.bumps.faucet]];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.tusd_mint.to_account_info(),
                to: ctx.accounts.to.to_account_info(),
                authority: ctx.accounts.faucet.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )
}

/// Metaplex Token Metadata: the program wallets and explorers read a token's
/// name from.
pub const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// What the test stablecoin is called in a wallet. It says what it is: a test
/// token of this market's own, not Circle's USDC.
pub const FAUCET_TOKEN_NAME: &str = "Test USDC (SOLOPTION)";
pub const FAUCET_TOKEN_SYMBOL: &str = "USDC";

#[derive(Accounts)]
pub struct NameFaucetToken<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [TUSD_MINT_SEED], bump)]
    pub tusd_mint: Account<'info, Mint>,
    /// CHECK: the mint authority PDA: it signs for the name, and keeps the
    /// (frozen) right to change it.
    #[account(seeds = [FAUCET_SEED], bump)]
    pub faucet: UncheckedAccount<'info>,
    /// CHECK: the mint's metadata account, derived and created by the
    /// metadata program; its address is checked here.
    #[account(
        mut,
        seeds = [b"metadata", TOKEN_METADATA_ID.as_ref(), tusd_mint.key().as_ref()],
        bump,
        seeds::program = TOKEN_METADATA_ID,
    )]
    pub metadata: UncheckedAccount<'info>,
    /// CHECK: checked by address.
    #[account(address = TOKEN_METADATA_ID @ SoloError::WrongAccount)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Give the test stablecoin its name and symbol, once and for good: the
/// metadata is created immutable, and its text is fixed in this program, so
/// it does not matter who calls this.
pub fn handle_name_faucet_token(ctx: Context<NameFaucetToken>) -> Result<()> {
    use anchor_lang::solana_program::{
        instruction::{AccountMeta, Instruction},
        program::invoke_signed,
    };
    // CreateMetadataAccountV3, as Borsh: the instruction's number, then
    // DataV2 { name, symbol, uri, seller_fee_basis_points, creators,
    // collection, uses }, is_mutable, collection_details.
    let mut data = vec![33u8];
    for text in [FAUCET_TOKEN_NAME, FAUCET_TOKEN_SYMBOL, ""] {
        data.extend_from_slice(&(text.len() as u32).to_le_bytes());
        data.extend_from_slice(text.as_bytes());
    }
    data.extend_from_slice(&0u16.to_le_bytes());
    data.extend_from_slice(&[0, 0, 0]); // no creators, collection or uses
    data.push(0); // not mutable
    data.push(0); // no collection details

    let a = &ctx.accounts;
    let instruction = Instruction {
        program_id: TOKEN_METADATA_ID,
        accounts: vec![
            AccountMeta::new(a.metadata.key(), false),
            AccountMeta::new_readonly(a.tusd_mint.key(), false),
            AccountMeta::new_readonly(a.faucet.key(), true),
            AccountMeta::new(a.payer.key(), true),
            AccountMeta::new_readonly(a.faucet.key(), true),
            AccountMeta::new_readonly(a.system_program.key(), false),
        ],
        data,
    };
    let seeds: &[&[u8]] = &[FAUCET_SEED, &[ctx.bumps.faucet]];
    invoke_signed(
        &instruction,
        &[
            a.metadata.to_account_info(),
            a.tusd_mint.to_account_info(),
            a.faucet.to_account_info(),
            a.payer.to_account_info(),
            a.system_program.to_account_info(),
            a.token_metadata_program.to_account_info(),
        ],
        &[seeds],
    )?;
    Ok(())
}
