//! How a price is proven. This is the only module that knows: another proof
//! (a decentralised feed, a threshold signature) can replace it without
//! changing the market's rules.
//!
//! The oracle signs, with Ed25519, the bytes
//!
//!   "SOLO" ‖ len(feed) as 1 byte ‖ feed ‖ time as 8 bytes BE ‖ price as 8 bytes BE
//!
//! A program cannot afford to verify Ed25519 itself, so the signature is
//! checked by Solana's Ed25519 precompile: an instruction of the native
//! Ed25519 program placed just before ours in the same transaction. If that
//! instruction is there, the runtime has already verified it, and all that is
//! left is to read which key signed which message.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::pubkey::Pubkey as SolPubkey;
use solana_instructions_sysvar::get_instruction_relative;

use crate::error::SoloError;

pub const DOMAIN: &[u8] = b"SOLO";
pub const ED25519_PROGRAM: SolPubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
pub const INSTRUCTIONS_SYSVAR: SolPubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");

/// The bytes the oracle signs for a feed, a time (POSIX ms) and a price.
pub fn price_message(feed: &str, time: i64, price: u64) -> Vec<u8> {
    let name = feed.as_bytes();
    let mut out = Vec::with_capacity(DOMAIN.len() + 1 + name.len() + 16);
    out.extend_from_slice(DOMAIN);
    out.push(name.len() as u8);
    out.extend_from_slice(name);
    out.extend_from_slice(&(time as u64).to_be_bytes());
    out.extend_from_slice(&price.to_be_bytes());
    out
}

fn u16_at(data: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_le_bytes([*data.get(at)?, *data.get(at + 1)?]) as usize)
}

/// The key and the message of an Ed25519 precompile instruction that carries
/// exactly one signature, with everything in its own data.
pub fn parse_ed25519(data: &[u8]) -> Option<(&[u8], &[u8])> {
    // 1 byte count, 1 byte padding, then seven u16 offsets.
    if *data.first()? != 1 {
        return None;
    }
    let _signature_offset = u16_at(data, 2)?;
    let signature_ix = u16_at(data, 4)?;
    let key_offset = u16_at(data, 6)?;
    let key_ix = u16_at(data, 8)?;
    let message_offset = u16_at(data, 10)?;
    let message_size = u16_at(data, 12)?;
    let message_ix = u16_at(data, 14)?;
    // 0xffff: "this instruction". Anything else would point at data we have
    // not looked at.
    if signature_ix != 0xffff || key_ix != 0xffff || message_ix != 0xffff {
        return None;
    }
    let key = data.get(key_offset..key_offset.checked_add(32)?)?;
    let message = data.get(message_offset..message_offset.checked_add(message_size)?)?;
    Some((key, message))
}

/// Check that the instruction just before this one is the Ed25519 program
/// verifying `oracle`'s signature over the price of `feed` at `time`.
pub fn verify_price(
    instructions: &AccountInfo,
    oracle: &Pubkey,
    feed: &str,
    time: i64,
    price: u64,
) -> Result<()> {
    require_keys_eq!(*instructions.key, INSTRUCTIONS_SYSVAR, SoloError::WrongAccount);
    let previous =
        get_instruction_relative(-1, instructions).map_err(|_| error!(SoloError::MissingPrice))?;
    require_keys_eq!(previous.program_id, ED25519_PROGRAM, SoloError::MissingPrice);
    let (key, message) = parse_ed25519(&previous.data).ok_or(error!(SoloError::BadPrice))?;
    require!(key == oracle.as_ref(), SoloError::BadPrice);
    require!(message == price_message(feed, time, price).as_slice(), SoloError::BadPrice);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn precompile(key: &[u8; 32], message: &[u8]) -> Vec<u8> {
        // The layout web3.js and the SDK produce: header, key, signature, message.
        let mut data = vec![1u8, 0];
        let key_offset = 16u16;
        let signature_offset = key_offset + 32;
        let message_offset = signature_offset + 64;
        for v in [
            signature_offset,
            0xffff,
            key_offset,
            0xffff,
            message_offset,
            message.len() as u16,
            0xffff,
        ] {
            data.extend_from_slice(&v.to_le_bytes());
        }
        data.extend_from_slice(key);
        data.extend_from_slice(&[7u8; 64]);
        data.extend_from_slice(message);
        data
    }

    #[test]
    fn message_layout() {
        let m = price_message("SOL/USD", 1_700_000_000_000, 18_840_000_000);
        assert_eq!(&m[..4], b"SOLO");
        assert_eq!(m[4], 7);
        assert_eq!(&m[5..12], b"SOL/USD");
        assert_eq!(&m[12..20], &1_700_000_000_000u64.to_be_bytes());
        assert_eq!(&m[20..28], &18_840_000_000u64.to_be_bytes());
        assert_eq!(m.len(), 28);
    }

    #[test]
    fn reads_key_and_message() {
        let key = [3u8; 32];
        let data = precompile(&key, b"hello");
        let (k, m) = parse_ed25519(&data).unwrap();
        assert_eq!(k, &key);
        assert_eq!(m, b"hello");
    }

    #[test]
    fn refuses_two_signatures_and_foreign_data() {
        let mut data = precompile(&[3u8; 32], b"hello");
        data[0] = 2;
        assert!(parse_ed25519(&data).is_none());
        // The message taken from another instruction.
        let mut data = precompile(&[3u8; 32], b"hello");
        data[14] = 0;
        data[15] = 0;
        assert!(parse_ed25519(&data).is_none());
        // Offsets past the end.
        let mut data = precompile(&[3u8; 32], b"hello");
        data[12] = 0xff;
        assert!(parse_ed25519(&data).is_none());
        assert!(parse_ed25519(&[]).is_none());
    }
}
