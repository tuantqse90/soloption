//! The vault's arithmetic, free of accounts so it can be tested on its own.
//! Everything is integer and rounds against whoever is acting, so rounding
//! can never take from the providers who stay.

use crate::state::{Side, BPS};

/// The stablecoin that is neither locked for an open position nor the
/// protocol's: what the providers can be paid from. `None` if the vault
/// holds less than it has promised, which no instruction can bring about.
pub fn liquid(balance: u64, locked: u64, fees: u64) -> Option<u64> {
    balance.checked_sub(locked)?.checked_sub(fees)
}

/// Net asset value: every open position counted as a draw.
pub fn nav(liquid: u64, reserved: u64) -> u128 {
    liquid as u128 + reserved as u128
}

/// The entry value: every open position counted as won by the vault. The
/// stakes are at most `reserved * 10,000 / payout_min_bps`, rounded up.
pub fn entry_value(liquid: u64, reserved: u64, payout_min_bps: u16) -> Option<u128> {
    if payout_min_bps == 0 {
        return None;
    }
    let min = payout_min_bps as u128;
    let stakes = (reserved as u128 * BPS).div_ceil(min);
    Some(liquid as u128 + reserved as u128 + stakes)
}

/// Shares a deposit of `amount` mints. The first deposit mints one for one.
pub fn shares_for_deposit(
    amount: u64,
    shares: u64,
    liquid: u64,
    reserved: u64,
    payout_min_bps: u16,
) -> Option<u64> {
    if shares == 0 {
        return Some(amount);
    }
    let ask = entry_value(liquid, reserved, payout_min_bps)?;
    if ask == 0 {
        return None;
    }
    u64::try_from(amount as u128 * shares as u128 / ask).ok()
}

/// What `n` shares are paid: their part of the exit value, every open
/// position counted as lost.
pub fn claim_amount(n: u64, liquid: u64, shares: u64) -> Option<u64> {
    if shares == 0 {
        return None;
    }
    u64::try_from(n as u128 * liquid as u128 / shares as u128).ok()
}

/// Whether little enough is at stake for anyone to pay a due request.
pub fn quiet(liquid: u64, reserved: u64, auto_pay_max_bps: u16) -> bool {
    reserved as u128 * BPS <= auto_pay_max_bps as u128 * nav(liquid, reserved)
}

/// The protocol's part of a stake.
pub fn protocol_fee(stake: u64, fee_bps: u16) -> u64 {
    (stake as u128 * fee_bps as u128 / BPS) as u64
}

/// Whether a reserve is inside the payout band for its stake.
pub fn reserve_in_band(stake: u64, reserve: u64, min_bps: u16, max_bps: u16) -> bool {
    let r = reserve as u128 * BPS;
    let s = stake as u128;
    s * min_bps as u128 <= r && r <= s * max_bps as u128
}

/// Whether `reserved` is within the exposure cap of a net asset value.
pub fn exposure_ok(reserved: u64, nav: u128, max_exposure_bps: u16) -> bool {
    reserved as u128 * BPS <= nav * max_exposure_bps as u128
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Won,
    Lost,
    Tie,
}

pub fn verdict(side: Side, strike: u64, price: u64) -> Verdict {
    if price == strike {
        Verdict::Tie
    } else if (side == Side::Higher) == (price > strike) {
        Verdict::Won
    } else {
        Verdict::Lost
    }
}

/// What the trader is paid at a verdict.
pub fn trader_payout(verdict: Verdict, stake: u64, reserve: u64) -> u64 {
    match verdict {
        Verdict::Won => stake + reserve,
        Verdict::Tie => stake,
        Verdict::Lost => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn liquid_leaves_out_locked_and_fees() {
        assert_eq!(liquid(1_000, 300, 50), Some(650));
        assert_eq!(liquid(100, 80, 30), None);
    }

    #[test]
    fn first_deposit_is_one_for_one() {
        assert_eq!(shares_for_deposit(5_000_000, 0, 0, 0, 7000), Some(5_000_000));
    }

    #[test]
    fn deposit_with_nothing_open_is_at_nav() {
        // 100 in the vault, 100 shares: 50 more buys 50.
        assert_eq!(shares_for_deposit(50_000_000, 100_000_000, 100_000_000, 0, 7000), Some(50_000_000));
    }

    #[test]
    fn deposit_while_positions_are_open_pays_the_entry_value() {
        // liquid 90, reserved 9: ask = 90 + 9 + ceil(9 / 0.9) = 109.
        let got = shares_for_deposit(109_000_000, 100_000_000, 90_000_000, 9_000_000, 9000).unwrap();
        assert_eq!(got, 100_000_000);
        // Never more than NAV would give.
        let at_nav = 109_000_000u128 * 100_000_000 / 99_000_000;
        assert!((got as u128) < at_nav);
    }

    #[test]
    fn entry_value_rounds_the_stakes_up() {
        // reserved 1 at 70%: stakes = ceil(1 / 0.7) = 2.
        assert_eq!(entry_value(0, 1, 7000), Some(3));
        assert_eq!(entry_value(0, 1, 0), None);
    }

    #[test]
    fn withdrawal_is_paid_from_the_free_part_only() {
        // 100 shares, liquid 60 (40 reserved): half the shares get 30.
        assert_eq!(claim_amount(50_000_000, 60_000_000, 100_000_000), Some(30_000_000));
        assert_eq!(claim_amount(1, 60_000_000, 0), None);
        // Rounds down.
        assert_eq!(claim_amount(1, 10, 3), Some(3));
    }

    #[test]
    fn entering_and_leaving_cannot_take_from_those_who_stay() {
        // Whatever the open positions turn out to be, a round trip through a
        // deposit and a withdrawal at the same state never gains.
        let (liquid0, reserved, shares) = (731_337_113u64, 211_000_017u64, 900_000_000u64);
        for amount in [1_000_000u64, 77_777_777, 5_000_000_000] {
            let minted = shares_for_deposit(amount, shares, liquid0, reserved, 7000).unwrap();
            let back = claim_amount(minted, liquid0 + amount, shares + minted).unwrap();
            assert!(back <= amount, "{back} > {amount}");
        }
    }

    #[test]
    fn quiet_compares_reserved_to_nav() {
        assert!(quiet(100, 0, 500));
        assert!(quiet(95, 5, 500)); // exactly 5%
        assert!(!quiet(94, 6, 500));
    }

    #[test]
    fn fee_rounds_down() {
        assert_eq!(protocol_fee(25_000_000, 50), 125_000);
        assert_eq!(protocol_fee(199, 50), 0);
    }

    #[test]
    fn reserve_band() {
        assert!(reserve_in_band(100, 70, 7000, 9500));
        assert!(reserve_in_band(100, 95, 7000, 9500));
        assert!(!reserve_in_band(100, 69, 7000, 9500));
        assert!(!reserve_in_band(100, 96, 7000, 9500));
    }

    #[test]
    fn exposure_cap() {
        assert!(exposure_ok(20, 100, 2000));
        assert!(!exposure_ok(21, 100, 2000));
    }

    #[test]
    fn verdicts() {
        assert_eq!(verdict(Side::Higher, 100, 101), Verdict::Won);
        assert_eq!(verdict(Side::Higher, 100, 99), Verdict::Lost);
        assert_eq!(verdict(Side::Lower, 100, 99), Verdict::Won);
        assert_eq!(verdict(Side::Lower, 100, 101), Verdict::Lost);
        assert_eq!(verdict(Side::Higher, 100, 100), Verdict::Tie);
        assert_eq!(verdict(Side::Lower, 100, 100), Verdict::Tie);
        assert_eq!(trader_payout(Verdict::Won, 10, 9), 19);
        assert_eq!(trader_payout(Verdict::Tie, 10, 9), 10);
        assert_eq!(trader_payout(Verdict::Lost, 10, 9), 0);
    }
}
