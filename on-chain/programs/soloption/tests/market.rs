//! The market's rules, instruction by instruction: what must pass, and what
//! must not. The program is the one `anchor build` wrote to target/deploy.

mod common;

use common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use soloption::{state::*, SoloError};

const SOL_USD: &str = "SOL/USD";
const PRICE: u64 = 18_840_000_000; // 188.40

/// A market with 10,000 tUSD of liquidity from one provider.
fn funded() -> (Market, Keypair) {
    let mut m = Market::new();
    let lp = m.person(20_000 * USD);
    m.deposit(&lp, 10_000 * USD, 0).unwrap();
    (m, lp)
}

// ------------------------------------------------------------------ operator

#[test]
fn initialize_records_the_config_and_an_empty_vault() {
    let m = Market::new();
    let config: Config = m.read(&m.config);
    assert_eq!(config.admin, m.admin.pubkey());
    assert_eq!(config.oracle, m.oracle.pubkey());
    assert_eq!(config.treasury, m.treasury.pubkey());
    assert_eq!(config.stable_mint, m.mint);
    assert!(!config.paused);
    assert_eq!(config.params, default_params());
    let vault = m.vault_state();
    assert_eq!((vault.shares, vault.reserved, vault.locked, vault.fees, vault.open_positions), (0, 0, 0, 0, 0));
}

#[test]
fn initialize_runs_once() {
    let mut m = Market::new();
    assert_fails(m.initialize(default_params()));
}

#[test]
fn initialize_refuses_parameters_out_of_range() {
    for bad in [
        Params { protocol_fee_bps: 201, ..default_params() },
        Params { payout_min_bps: 0, ..default_params() },
        Params { payout_min_bps: 9600, ..default_params() },
        Params { payout_max_bps: 10_001, ..default_params() },
        Params { min_stake: 0, ..default_params() },
        Params { max_exposure_bps: 10_001, ..default_params() },
        Params { min_lead_ms: 2_000_000, ..default_params() },
    ] {
        let mut m = Market::bare();
        assert_err(m.initialize(bad), SoloError::BadParams);
    }
}

#[test]
fn only_the_admin_changes_the_config() {
    let mut m = Market::new();
    let stranger = m.person(0);
    let args = m.config_args(default_params(), true);
    assert_err(m.set_config(&stranger, args.clone()), SoloError::NotAdmin);
    let admin = m.admin.insecure_clone();
    m.set_config(&admin, args).unwrap();
    assert!(m.read::<Config>(&m.config).paused);
    let bad = m.config_args(Params { protocol_fee_bps: 500, ..default_params() }, false);
    assert_err(m.set_config(&admin, bad), SoloError::BadParams);
}

#[test]
fn the_faucet_mints_up_to_its_limit() {
    let mut m = Market::new();
    let who = m.person(0);
    let to = m.ata(&who.pubkey(), &m.mint);
    m.faucet(&to, FAUCET_MAX).unwrap();
    assert_eq!(m.tusd_of(&who), FAUCET_MAX);
    assert_err(m.faucet(&to, FAUCET_MAX + 1), SoloError::FaucetLimit);
    assert_err(m.faucet(&to, 0), SoloError::ZeroAmount);
}

// --------------------------------------------------------------------- vault

#[test]
fn the_first_deposit_mints_one_for_one() {
    let mut m = Market::new();
    let lp = m.person(100 * USD);
    m.deposit(&lp, 100 * USD, 0).unwrap();
    assert_eq!(m.shares_of(&lp), 100 * USD);
    assert_eq!(m.vault_state().shares, 100 * USD);
    assert_eq!(m.liquid(), 100 * USD);
    assert_eq!(m.tusd_of(&lp), 0);
}

#[test]
fn the_first_deposit_is_at_least_one_unit() {
    let mut m = Market::new();
    let lp = m.person(100 * USD);
    assert_err(m.deposit(&lp, USD - 1, 0), SoloError::FirstDepositTooSmall);
    assert_err(m.deposit(&lp, 0, 0), SoloError::ZeroAmount);
}

#[test]
fn a_later_deposit_with_nothing_open_is_at_nav() {
    let (mut m, _lp) = funded();
    let second = m.person(500 * USD);
    m.deposit(&second, 500 * USD, 0).unwrap();
    assert_eq!(m.shares_of(&second), 500 * USD);
}

#[test]
fn a_deposit_refuses_fewer_shares_than_asked_for() {
    let (mut m, _lp) = funded();
    let second = m.person(500 * USD);
    assert_err(m.deposit(&second, 500 * USD, 500 * USD + 1), SoloError::SlippageExceeded);
}

#[test]
fn a_deposit_while_positions_are_open_pays_the_entry_value() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    m.open(&trader, q).unwrap();
    // liquid = 10,000 - 90 - 0.5 fee = 9,909.5; reserved = 90.
    // ask = 9,909.5 + 90 + ceil(90 / 0.7) = 10,128.071429
    let second = m.person(1_000 * USD);
    m.deposit(&second, 1_000 * USD, 0).unwrap();
    let got = m.shares_of(&second);
    let ask = 9_909_500_000u128 + 90_000_000 + 128_571_429;
    assert_eq!(got as u128, 1_000_000_000u128 * 10_000_000_000 / ask);
    // Fewer than net asset value would have given.
    assert!((got as u128) < 1_000_000_000u128 * 10_000_000_000 / 9_999_500_000);
    m.assert_solvent();
}

#[test]
fn a_withdrawal_gives_notice_and_is_paid_at_the_exit_value() {
    let (mut m, lp) = funded();
    let request = m.request(&lp, 4_000 * USD).unwrap();
    assert_eq!(m.shares_of(&lp), 6_000 * USD);
    assert_eq!(m.tokens(&m.share_escrow), 4_000 * USD);
    let w: Withdrawal = m.read(&request);
    assert_eq!(w.claimable_at, T0 + 1_800_000);

    let keeper = m.person(0);
    assert_err(m.pay(&keeper, &request), SoloError::NotDue);
    m.advance(1_799_000);
    assert_err(m.pay(&keeper, &request), SoloError::NotDue);
    m.advance(1_000);
    let before = m.tusd_of(&lp);
    let rent_before = m.lamports(&m.admin.pubkey());
    m.pay(&keeper, &request).unwrap();
    assert_eq!(m.tusd_of(&lp) - before, 4_000 * USD);
    assert_eq!(m.vault_state().shares, 6_000 * USD);
    assert_eq!(m.tokens(&m.share_escrow), 0);
    assert!(!m.exists(&request));
    // The request's rent goes back to who paid it.
    assert!(m.lamports(&m.admin.pubkey()) > rent_before);
}

#[test]
fn a_request_is_at_least_one_share() {
    let (mut m, lp) = funded();
    assert_err(m.request(&lp, MIN_SHARES - 1).map(|_| ()), SoloError::RequestTooSmall);
}

#[test]
fn a_withdrawal_never_touches_the_reserves() {
    let (mut m, lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    let request = m.request(&lp, 5_000 * USD).unwrap();
    m.advance(1_800_000);
    // 90 of 9,999.5 is reserved: under the 5% quiet threshold, anyone pays.
    let keeper = m.person(0);
    let liquid = m.liquid();
    let before = m.tusd_of(&lp);
    m.pay(&keeper, &request).unwrap();
    // Half the shares get half of what is free, not half of NAV.
    assert_eq!(m.tusd_of(&lp) - before, liquid / 2);
    m.assert_solvent();
    // The open position is still fully funded: a win is paid in full.
    m.settle(&position, PRICE + 1).unwrap();
    assert_eq!(m.tusd_of(&trader), 1_000 * USD + 90 * USD);
}

#[test]
fn above_the_quiet_threshold_only_the_owner_takes_the_exit_price() {
    let (mut m, lp) = funded();
    let trader = m.person(5_000 * USD);
    // Six positions of 1,000 at 90%: 5,400 reserved, well over 5% of NAV...
    // but the exposure cap is 20%, so open two: 1,800 reserved (18%).
    for _ in 0..2 {
        let q = m.quote(SOL_USD, Side::Higher, PRICE, 1_000 * USD, 9000);
        m.open(&trader, q).unwrap();
    }
    let request = m.request(&lp, 2_000 * USD).unwrap();
    m.advance(1_800_000);
    let keeper = m.person(0);
    assert_err(m.pay(&keeper, &request), SoloError::OwnerMustSign);
    m.pay(&lp, &request).unwrap();
    m.assert_solvent();
}

#[test]
fn the_last_shares_wait_for_the_positions() {
    let (mut m, lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 10 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    // Everything, while a position is open: refused. So is leaving dust.
    let all = m.request(&lp, 10_000 * USD).unwrap();
    m.advance(1_800_000);
    assert_err(m.pay(&lp, &all), SoloError::LastShares);
    m.cancel(&lp, &all).unwrap();
    let nearly = m.request(&lp, 10_000 * USD - 1).unwrap();
    m.advance(1_800_000);
    assert_err(m.pay(&lp, &nearly), SoloError::LastShares);
    m.cancel(&lp, &nearly).unwrap();
    // With nothing at stake the last shares leave, and take everything free.
    m.settle(&position, PRICE - 1).unwrap();
    let all = m.request(&lp, 10_000 * USD).unwrap();
    m.advance(1_800_000);
    m.pay(&lp, &all).unwrap();
    assert_eq!(m.vault_state().shares, 0);
    assert_eq!(m.liquid(), 0);
    m.assert_solvent();
}

#[test]
fn only_the_owner_cancels_a_request() {
    let (mut m, lp) = funded();
    let request = m.request(&lp, 1_000 * USD).unwrap();
    let stranger = m.person(0);
    assert_fails(m.cancel(&stranger, &request));
    m.cancel(&lp, &request).unwrap();
    assert_eq!(m.shares_of(&lp), 10_000 * USD);
    assert!(!m.exists(&request));
    assert_eq!(m.vault_state().shares, 10_000 * USD);
}

#[test]
fn a_payment_goes_only_to_the_owner() {
    let (mut m, lp) = funded();
    let request = m.request(&lp, 1_000 * USD).unwrap();
    m.advance(1_800_000);
    // A keeper who names their own token account as the destination.
    let thief = m.person(0);
    let w: Withdrawal = m.read(&request);
    let ix = anchor_lang::solana_program::instruction::Instruction::new_with_bytes(
        soloption::id(),
        &anchor_lang::InstructionData::data(&soloption::instruction::PayWithdrawal {}),
        anchor_lang::ToAccountMetas::to_account_metas(
            &soloption::accounts::PayWithdrawal {
                authority: thief.pubkey(),
                config: m.config,
                vault: m.vault,
                vault_tokens: m.vault_tokens,
                share_mint: m.share_mint,
                share_escrow: m.share_escrow,
                withdrawal: request,
                owner_tokens: m.ata(&thief.pubkey(), &m.mint),
                rent_payer: w.rent_payer,
                token_program: anchor_spl::token::ID,
            },
            None,
        ),
    );
    assert_fails(m.send(&[ix], &[&thief]));
    assert_eq!(m.tusd_of(&thief), 0);
}

// --------------------------------------------------------------------- trade

#[test]
fn opening_locks_the_stake_and_the_reserve_and_sets_the_fee_aside() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q.clone()).unwrap();
    let p: Position = m.read(&position);
    assert_eq!(p.owner, trader.pubkey());
    assert_eq!(p.payout, m.ata(&trader.pubkey(), &m.mint));
    assert_eq!((p.feed.as_str(), p.side, p.strike), (SOL_USD, Side::Higher, PRICE));
    assert_eq!((p.stake, p.reserve, p.opened_at, p.expiry), (100 * USD, 90 * USD, q.opened_at, q.expiry));
    assert!(!p.from_account);
    let v = m.vault_state();
    assert_eq!(v.reserved, 90 * USD);
    assert_eq!(v.locked, 190 * USD);
    assert_eq!(v.fees, USD / 2);
    assert_eq!(v.open_positions, 1);
    assert_eq!(m.tokens(&m.vault_tokens), 10_100 * USD);
    assert_eq!(m.liquid(), 10_000 * USD - 90 * USD - USD / 2);
    assert_eq!(m.tusd_of(&trader), 900 * USD);
}

#[test]
fn opening_needs_the_oracle_to_co_sign() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let impostor = Keypair::new();
    assert_err(m.open_signed(&trader, &impostor, q).map(|_| ()), SoloError::BadPrice);
}

#[test]
fn nothing_opens_while_paused_and_everything_else_still_works() {
    let (mut m, lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    let admin = m.admin.insecure_clone();
    let paused = m.config_args(default_params(), true);
    m.set_config(&admin, paused).unwrap();
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::Paused);
    // A pause stops new risk only.
    m.deposit(&lp, 100 * USD, 0).unwrap();
    let request = m.request(&lp, 100 * USD).unwrap();
    m.advance(180_000);
    m.settle(&position, PRICE + 1).unwrap();
    m.advance(1_800_000);
    m.pay(&admin, &request).unwrap();
}

#[test]
fn the_stake_and_the_reserve_stay_in_their_bands() {
    let (mut m, _lp) = funded();
    let trader = m.person(5_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, USD - 1, 9000);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::StakeOutOfRange);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 1_001 * USD, 9000);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::StakeOutOfRange);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 6999);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::ReserveOutOfBand);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9501);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::ReserveOutOfBand);
    let q = OpenArgs { strike: 0, ..m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000) };
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::BadStrike);
    let q = OpenArgs { feed: String::new(), ..m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000) };
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::BadFeed);
    assert_eq!(m.vault_state().open_positions, 0);
}

#[test]
fn a_quote_cannot_be_held_or_post_dated() {
    let (mut m, _lp) = funded();
    let trader = m.person(5_000 * USD);
    // Held: signed a quote, sent it 61 seconds later.
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    m.advance(61_000);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::StaleQuote);
    // From the future, by more than the allowance.
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let q = OpenArgs { opened_at: q.opened_at + 61_000, expiry: q.expiry + 61_000, ..q };
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::StaleQuote);
    // Within the allowance: fine.
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    m.advance(59_000);
    m.open(&trader, q).unwrap();
}

#[test]
fn a_round_has_a_shortest_and_a_longest_length() {
    let (mut m, _lp) = funded();
    let trader = m.person(5_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let short = OpenArgs { expiry: q.opened_at + 29_999, ..q.clone() };
    assert_err(m.open(&trader, short).map(|_| ()), SoloError::BadDuration);
    let long = OpenArgs { expiry: q.opened_at + 1_200_001, ..q.clone() };
    assert_err(m.open(&trader, long).map(|_| ()), SoloError::BadDuration);
    let backwards = OpenArgs { expiry: q.opened_at - 1, ..q.clone() };
    assert_err(m.open(&trader, backwards).map(|_| ()), SoloError::BadDuration);
    // A round that ended while the quote was still young enough.
    let ended = OpenArgs { expiry: q.opened_at + 30_000, ..q };
    m.advance(30_000);
    assert_err(m.open(&trader, ended).map(|_| ()), SoloError::AfterExpiry);
}

#[test]
fn exposure_is_capped() {
    let (mut m, _lp) = funded();
    let trader = m.person(5_000 * USD);
    // 20% of 10,000 is 2,000 reserved: two positions of 1,000 at 90% fit...
    for _ in 0..2 {
        let q = m.quote(SOL_USD, Side::Higher, PRICE, 1_000 * USD, 9000);
        m.open(&trader, q).unwrap();
    }
    // ...and a third does not.
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 1_000 * USD, 9000);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::ExposureExceeded);
    m.assert_solvent();
}

#[test]
fn the_vault_must_be_able_to_cover_the_reserve() {
    let mut m = Market::with(Params { max_exposure_bps: 10_000, ..default_params() });
    let lp = m.person(50 * USD);
    m.deposit(&lp, 50 * USD, 0).unwrap();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::VaultFull);
}

#[test]
fn the_fee_is_at_most_the_vaults_margin_at_even_odds() {
    // 2% fee, 97% payout is not a band the program lets a trade open in.
    let mut m = Market::with(Params { protocol_fee_bps: 200, payout_max_bps: 9900, ..default_params() });
    let lp = m.person(10_000 * USD);
    m.deposit(&lp, 10_000 * USD, 0).unwrap();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9700);
    assert_err(m.open(&trader, q).map(|_| ()), SoloError::FeeTooHigh);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9600);
    m.open(&trader, q).unwrap();
    assert_eq!(m.vault_state().fees, 2 * USD);
}

#[test]
fn a_win_pays_stake_and_reserve() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    m.advance(180_000);
    let rent_before = m.lamports(&m.admin.pubkey());
    m.settle(&position, PRICE + 1).unwrap();
    assert_eq!(m.tusd_of(&trader), 1_090 * USD);
    let v = m.vault_state();
    assert_eq!((v.reserved, v.locked, v.open_positions), (0, 0, 0));
    // The vault lost the reserve and the fee it set aside.
    assert_eq!(m.liquid(), 10_000 * USD - 90 * USD - USD / 2);
    assert!(!m.exists(&position));
    assert!(m.lamports(&m.admin.pubkey()) > rent_before);
}

#[test]
fn a_loss_pays_the_vault() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    m.settle(&position, PRICE - 1).unwrap();
    assert_eq!(m.tusd_of(&trader), 900 * USD);
    assert_eq!(m.liquid(), 10_000 * USD + 100 * USD - USD / 2);
}

#[test]
fn lower_wins_when_the_price_falls() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Lower, PRICE, 100 * USD, 9000);
    let won = m.open(&trader, q).unwrap();
    let q = m.quote(SOL_USD, Side::Lower, PRICE, 100 * USD, 9000);
    let lost = m.open(&trader, q).unwrap();
    m.settle(&won, PRICE - 1).unwrap();
    m.settle(&lost, PRICE + 1).unwrap();
    assert_eq!(m.tusd_of(&trader), 800 * USD + 190 * USD);
}

#[test]
fn a_draw_gives_the_stake_back() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    m.settle(&position, PRICE).unwrap();
    assert_eq!(m.tusd_of(&trader), 1_000 * USD);
    // The fee stays the protocol's however the position ends.
    assert_eq!(m.vault_state().fees, USD / 2);
    assert_eq!(m.liquid(), 10_000 * USD - USD / 2);
}

#[test]
fn a_price_must_be_the_oracles_for_this_feed_and_expiry() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q.clone()).unwrap();
    let keeper = m.admin.insecure_clone();
    let oracle = m.oracle.insecure_clone();
    let settle = m.settle_ix(&position, PRICE + 1);

    // No proof at all.
    assert_err(m.send(&[settle.clone()], &[&keeper]), SoloError::MissingPrice);
    // Signed by somebody else.
    let forged = Market::price_ix(&Keypair::new(), SOL_USD, q.expiry, PRICE + 1);
    assert_err(m.send(&[forged, settle.clone()], &[&keeper]), SoloError::BadPrice);
    // The oracle's price for another moment, another feed, another price.
    let other_time = Market::price_ix(&oracle, SOL_USD, q.expiry + 1, PRICE + 1);
    assert_err(m.send(&[other_time, settle.clone()], &[&keeper]), SoloError::BadPrice);
    let other_feed = Market::price_ix(&oracle, "BTC/USD", q.expiry, PRICE + 1);
    assert_err(m.send(&[other_feed, settle.clone()], &[&keeper]), SoloError::BadPrice);
    let other_price = Market::price_ix(&oracle, SOL_USD, q.expiry, PRICE - 1);
    assert_err(m.send(&[other_price, settle.clone()], &[&keeper]), SoloError::BadPrice);
    // The proof must come just before, not after.
    let good = Market::price_ix(&oracle, SOL_USD, q.expiry, PRICE + 1);
    assert_err(m.send(&[settle.clone(), good.clone()], &[&keeper]), SoloError::MissingPrice);
    // And then it settles, once.
    m.send(&[good.clone(), settle.clone()], &[&keeper]).unwrap();
    assert_fails(m.send(&[good, settle], &[&keeper]));
    assert_eq!(m.tusd_of(&trader), 1_090 * USD);
}

#[test]
fn a_result_is_paid_only_where_the_position_said() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q.clone()).unwrap();
    let thief = m.person(0);
    let oracle = m.oracle.insecure_clone();
    let mut settle = m.settle_ix(&position, PRICE + 1);
    // Account 4 of Close is the payout.
    settle.accounts[4].pubkey = m.ata(&thief.pubkey(), &m.mint);
    let proof = Market::price_ix(&oracle, SOL_USD, q.expiry, PRICE + 1);
    assert_err(m.send(&[proof, settle], &[&thief]), SoloError::WrongAccount);
}

#[test]
fn several_positions_settle_in_one_transaction() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q1 = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let q2 = m.quote(SOL_USD, Side::Lower, PRICE, 50 * USD, 9000);
    let p1 = m.open(&trader, q1.clone()).unwrap();
    let p2 = m.open(&trader, q2).unwrap();
    let oracle = m.oracle.insecure_clone();
    let keeper = m.admin.insecure_clone();
    let proof = || Market::price_ix(&oracle, SOL_USD, q1.expiry, PRICE + 5);
    let ixs = [proof(), m.settle_ix(&p1, PRICE + 5), proof(), m.settle_ix(&p2, PRICE + 5)];
    m.send(&ixs, &[&keeper]).unwrap();
    assert_eq!(m.tusd_of(&trader), 850 * USD + 190 * USD);
    assert_eq!(m.vault_state().open_positions, 0);
    m.assert_solvent();
}

#[test]
fn a_refund_waits_for_the_delay_and_gives_the_stake_back() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open(&trader, q).unwrap();
    m.advance(180_000);
    assert_err(m.refund(&position), SoloError::RefundTooEarly);
    m.advance(21_600_000 - 1_000);
    assert_err(m.refund(&position), SoloError::RefundTooEarly);
    m.advance(1_000);
    m.refund(&position).unwrap();
    assert_eq!(m.tusd_of(&trader), 1_000 * USD);
    let v = m.vault_state();
    assert_eq!((v.reserved, v.locked, v.open_positions, v.fees), (0, 0, 0, USD / 2));
    assert_eq!(m.liquid(), 10_000 * USD - USD / 2);
    assert!(!m.exists(&position));
}

// ----------------------------------------------------------- trading account

/// A trader with 500 tUSD in a trading account and a trading key good for an hour.
fn with_account() -> (Market, Keypair, Keypair) {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    let key = Keypair::new();
    m.fund_account(&trader, 500 * USD, &key.pubkey(), T0 + 3_600_000).unwrap();
    (m, trader, key)
}

#[test]
fn funding_an_account_names_its_trading_key() {
    let (m, trader, key) = with_account();
    let account: TradingAccount = m.read(&m.account_address(&trader.pubkey()));
    assert_eq!(account.owner, trader.pubkey());
    assert_eq!(account.session, key.pubkey());
    assert_eq!(account.session_expiry, T0 + 3_600_000);
    assert_eq!(m.tokens(&m.account_tokens(&trader.pubkey())), 500 * USD);
    assert_eq!(m.tusd_of(&trader), 500 * USD);
}

#[test]
fn the_trading_key_trades_with_one_signature_and_is_paid_back_into_the_account() {
    let (mut m, trader, key) = with_account();
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    let position = m.open_from_account(&key, &trader.pubkey(), q).unwrap();
    let p: Position = m.read(&position);
    assert_eq!(p.owner, trader.pubkey());
    assert_eq!(p.payout, m.account_tokens(&trader.pubkey()));
    assert!(p.from_account);
    assert_eq!(m.tokens(&m.account_tokens(&trader.pubkey())), 400 * USD);
    m.settle(&position, PRICE + 1).unwrap();
    assert_eq!(m.tokens(&m.account_tokens(&trader.pubkey())), 590 * USD);
    // The wallet was never touched.
    assert_eq!(m.tusd_of(&trader), 500 * USD);
}

#[test]
fn the_owner_can_trade_from_the_account_too() {
    let (mut m, trader, _key) = with_account();
    let q = m.quote(SOL_USD, Side::Lower, PRICE, 100 * USD, 9000);
    m.open_from_account(&trader, &trader.pubkey(), q).unwrap();
}

#[test]
fn another_key_cannot_trade_from_the_account() {
    let (mut m, trader, _key) = with_account();
    let other = Keypair::new();
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    assert_err(m.open_from_account(&other, &trader.pubkey(), q).map(|_| ()), SoloError::BadSession);
}

#[test]
fn the_trading_key_expires() {
    let (mut m, trader, key) = with_account();
    m.advance(3_600_000);
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    assert_err(m.open_from_account(&key, &trader.pubkey(), q).map(|_| ()), SoloError::BadSession);
    // The owner renews it without moving funds.
    let renewed = Keypair::new();
    let until = m.now + 3_600_000;
    m.fund_account(&trader, 0, &renewed.pubkey(), until).unwrap();
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
    m.open_from_account(&renewed, &trader.pubkey(), q.clone()).unwrap();
    // And the old key stays out.
    let q = OpenArgs { nonce: q.nonce + 1000, ..q };
    assert_err(m.open_from_account(&key, &trader.pubkey(), q).map(|_| ()), SoloError::BadSession);
}

#[test]
fn the_trading_key_cannot_withdraw() {
    let (mut m, trader, key) = with_account();
    m.svm.airdrop(&key.pubkey(), SOL).unwrap();
    let thief_tokens = m.person(0);
    let to = m.ata(&thief_tokens.pubkey(), &m.mint);
    assert_fails(m.withdraw_account(&key, &trader.pubkey(), &to, 100 * USD));
    assert_eq!(m.tokens(&m.account_tokens(&trader.pubkey())), 500 * USD);
    // Nor can anybody fund "their" account over somebody else's and name a key:
    // the account is derived from the signer.
    let own = m.ata(&trader.pubkey(), &m.mint);
    m.withdraw_account(&trader, &trader.pubkey(), &own, 200 * USD).unwrap();
    assert_eq!(m.tokens(&m.account_tokens(&trader.pubkey())), 300 * USD);
    assert_eq!(m.tusd_of(&trader), 700 * USD);
}

#[test]
fn an_account_cannot_stake_more_than_it_holds() {
    let (mut m, trader, key) = with_account();
    let q = m.quote(SOL_USD, Side::Higher, PRICE, 501 * USD, 9000);
    assert_fails(m.open_from_account(&key, &trader.pubkey(), q).map(|_| ()));
    assert_eq!(m.vault_state().open_positions, 0);
}

// ---------------------------------------------------------------------- fees

#[test]
fn only_the_treasury_collects_and_only_the_fees() {
    let (mut m, _lp) = funded();
    let trader = m.person(1_000 * USD);
    for _ in 0..4 {
        let q = m.quote(SOL_USD, Side::Higher, PRICE, 100 * USD, 9000);
        let p = m.open(&trader, q).unwrap();
        m.settle(&p, PRICE - 1).unwrap();
    }
    assert_eq!(m.vault_state().fees, 2 * USD);
    let liquid = m.liquid();
    let treasury = m.treasury.insecure_clone();
    m.svm.airdrop(&treasury.pubkey(), SOL).unwrap();
    let sink = m.person(0);
    let to = m.ata(&sink.pubkey(), &m.mint);

    assert_err(m.collect(&sink, &to, USD), SoloError::NotTreasury);
    assert_err(m.collect(&treasury, &to, 2 * USD + 1), SoloError::NotEnoughFees);
    assert_err(m.collect(&treasury, &to, 0), SoloError::ZeroAmount);
    m.collect(&treasury, &to, USD).unwrap();
    assert_eq!(m.tusd_of(&sink), USD);
    assert_eq!(m.vault_state().fees, USD);
    // Collecting moves nothing of the providers'.
    assert_eq!(m.liquid(), liquid);
    m.collect(&treasury, &to, USD).unwrap();
    assert_eq!(m.vault_state().fees, 0);
    m.assert_solvent();
}

// ----------------------------------------------------------------- the books

#[test]
fn the_books_add_up_through_a_busy_session() {
    let (mut m, lp) = funded();
    let a = m.person(2_000 * USD);
    let b = m.person(2_000 * USD);
    let key = Keypair::new();
    m.fund_account(&b, 1_000 * USD, &key.pubkey(), T0 + 86_400_000).unwrap();
    let start = 10_000 * USD;
    let mut expected_liquid = start as i128;
    let mut fees = 0u64;
    let outcomes = [1i64, -1, 0, 1, -1, -1, 1, 0];
    for (i, move_) in outcomes.iter().enumerate() {
        let stake = (10 + 7 * i as u64) * USD;
        let side = if i % 2 == 0 { Side::Higher } else { Side::Lower };
        let q = m.quote(SOL_USD, side, PRICE, stake, 9000 + 50 * (i as u64 % 3));
        let reserve = q.reserve;
        let position = if i % 3 == 0 {
            m.open_from_account(&key, &b.pubkey(), q).unwrap()
        } else {
            m.open(&a, q).unwrap()
        };
        fees += stake * 50 / 10_000;
        m.assert_solvent();
        m.advance(180_000);
        m.settle(&position, (PRICE as i64 + move_) as u64).unwrap();
        let won = (side == Side::Higher) == (*move_ > 0);
        expected_liquid += if *move_ == 0 { 0 } else if won { -(reserve as i128) } else { stake as i128 };
        m.assert_solvent();
    }
    expected_liquid -= fees as i128;
    let v = m.vault_state();
    assert_eq!((v.reserved, v.locked, v.open_positions), (0, 0, 0));
    assert_eq!(v.fees, fees);
    assert_eq!(m.liquid() as i128, expected_liquid);
    // The provider leaves with exactly what the vault made or lost.
    let request = m.request(&lp, 10_000 * USD).unwrap();
    m.advance(1_800_000);
    let before = m.tusd_of(&lp);
    m.pay(&lp, &request).unwrap();
    assert_eq!((m.tusd_of(&lp) - before) as i128, expected_liquid);
    // What is left in the vault's token account is the protocol's fees.
    assert_eq!(m.tokens(&m.vault_tokens), fees);
}
