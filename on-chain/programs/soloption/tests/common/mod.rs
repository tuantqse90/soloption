//! A market in a LiteSVM, and one call per instruction. Times are POSIX
//! milliseconds, amounts are tUSD base units (6 decimals).
#![allow(dead_code)]

use {
    anchor_lang::{
        prelude::Pubkey,
        solana_program::{
            instruction::{AccountMeta, Instruction},
            system_program,
        },
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    anchor_spl::{
        associated_token::{
            get_associated_token_address,
            spl_associated_token_account::instruction::create_associated_token_account_idempotent,
        },
        token::ID as TOKEN,
    },
    litesvm::LiteSVM,
    solana_account::Account,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    soloption::{
        oracle::{price_message, ED25519_PROGRAM, INSTRUCTIONS_SYSVAR},
        state::*,
        ConfigArgs,
    },
};

pub const T0: i64 = 1_800_000_000_000;
pub const USD: u64 = 1_000_000;
pub const SOL: u64 = 1_000_000_000;

pub fn default_params() -> Params {
    Params {
        payout_min_bps: 7000,
        payout_max_bps: 9500,
        min_stake: USD,
        max_stake: 1_000 * USD,
        max_exposure_bps: 2000,
        min_lead_ms: 30_000,
        max_duration_ms: 1_200_000,
        max_quote_age_ms: 60_000,
        refund_delay_ms: 21_600_000,
        withdraw_delay_ms: 1_800_000,
        auto_pay_max_bps: 500,
        protocol_fee_bps: 50,
    }
}

pub fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &soloption::id()).0
}

pub struct Market {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub oracle: Keypair,
    pub treasury: Keypair,
    pub mint: Pubkey,
    pub config: Pubkey,
    pub vault: Pubkey,
    pub vault_tokens: Pubkey,
    pub share_mint: Pubkey,
    pub share_escrow: Pubkey,
    pub now: i64,
    nonce: u64,
}

/// What a failed transaction says, for `assert_err`.
pub type Outcome = Result<(), String>;

/// Assert that a transaction failed with one of the program's errors.
#[track_caller]
pub fn assert_err(outcome: Outcome, error: soloption::SoloError) {
    let code = 6000 + error as u32;
    match outcome {
        Ok(()) => panic!("expected error {code}, but the transaction passed"),
        Err(text) => assert!(text.contains(&format!("Custom({code})")), "expected {code}, got: {text}"),
    }
}

#[track_caller]
pub fn assert_fails(outcome: Outcome) {
    assert!(outcome.is_err(), "expected the transaction to fail");
}

impl Market {
    /// A program loaded, tUSD created, nothing initialised.
    pub fn bare() -> Self {
        let mut svm = LiteSVM::new();
        let bytes = include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/soloption.so"));
        svm.add_program(soloption::id(), bytes).unwrap();
        let admin = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100 * SOL).unwrap();
        let mut market = Market {
            svm,
            admin,
            oracle: Keypair::new(),
            treasury: Keypair::new(),
            mint: pda(&[TUSD_MINT_SEED]),
            config: pda(&[CONFIG_SEED]),
            vault: pda(&[VAULT_SEED]),
            vault_tokens: pda(&[VAULT_TOKENS_SEED]),
            share_mint: pda(&[SHARE_MINT_SEED]),
            share_escrow: pda(&[SHARE_ESCROW_SEED]),
            now: T0,
            nonce: 0,
        };
        market.set_time(T0);
        let admin = market.admin.insecure_clone();
        market
            .send(
                &[Instruction::new_with_bytes(
                    soloption::id(),
                    &soloption::instruction::InitFaucet {}.data(),
                    soloption::accounts::InitFaucet {
                        payer: admin.pubkey(),
                        tusd_mint: market.mint,
                        faucet: pda(&[FAUCET_SEED]),
                        token_program: TOKEN,
                        system_program: system_program::ID,
                    }
                    .to_account_metas(None),
                )],
                &[&admin],
            )
            .unwrap();
        market
    }

    /// A market initialised with the default parameters.
    pub fn new() -> Self {
        Self::with(default_params())
    }

    pub fn with(params: Params) -> Self {
        let mut market = Self::bare();
        market.initialize(params).unwrap();
        market
    }

    pub fn config_args(&self, params: Params, paused: bool) -> ConfigArgs {
        ConfigArgs { oracle: self.oracle.pubkey(), treasury: self.treasury.pubkey(), paused, params }
    }

    pub fn initialize(&mut self, params: Params) -> Outcome {
        let admin = self.admin.insecure_clone();
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::Initialize { args: self.config_args(params, false) }.data(),
            soloption::accounts::Initialize {
                admin: admin.pubkey(),
                config: self.config,
                vault: self.vault,
                stable_mint: self.mint,
                vault_tokens: self.vault_tokens,
                share_mint: self.share_mint,
                share_escrow: self.share_escrow,
                token_program: TOKEN,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&admin])
    }

    pub fn set_config(&mut self, signer: &Keypair, args: ConfigArgs) -> Outcome {
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::SetConfig { args }.data(),
            soloption::accounts::SetConfig { admin: signer.pubkey(), config: self.config }
                .to_account_metas(None),
        );
        self.send(&[ix], &[signer])
    }

    // ------------------------------------------------------------- plumbing

    /// Set the chain's clock (POSIX ms).
    pub fn set_time(&mut self, ms: i64) {
        self.now = ms;
        let mut data = vec![0u8; 40];
        data[32..40].copy_from_slice(&(ms / 1000).to_le_bytes());
        self.svm
            .set_account(
                "SysvarC1ock11111111111111111111111111111111".parse().unwrap(),
                Account {
                    lamports: 1,
                    data,
                    owner: "Sysvar1111111111111111111111111111111111111".parse().unwrap(),
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }

    pub fn advance(&mut self, ms: i64) {
        self.set_time(self.now + ms);
    }

    /// Send instructions; the first signer pays.
    pub fn send(&mut self, instructions: &[Instruction], signers: &[&Keypair]) -> Outcome {
        self.svm.expire_blockhash();
        let blockhash = self.svm.latest_blockhash();
        let message =
            Message::new_with_blockhash(instructions, Some(&signers[0].pubkey()), &blockhash);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(message), signers)
            .map_err(|e| format!("signing: {e:?}"))?;
        match self.svm.send_transaction(tx) {
            Ok(_) => Ok(()),
            Err(failed) => Err(format!("{:?} | {}", failed.err, failed.meta.logs.join(" | "))),
        }
    }

    pub fn tokens(&self, account: &Pubkey) -> u64 {
        let account = self.svm.get_account(account).expect("no such token account");
        u64::from_le_bytes(account.data[64..72].try_into().unwrap())
    }

    pub fn lamports(&self, account: &Pubkey) -> u64 {
        self.svm.get_account(account).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn exists(&self, account: &Pubkey) -> bool {
        self.svm.get_account(account).map(|a| a.lamports > 0 && !a.data.is_empty()).unwrap_or(false)
    }

    pub fn read<T: AccountDeserialize>(&self, account: &Pubkey) -> T {
        let account = self.svm.get_account(account).expect("no such account");
        T::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    pub fn vault_state(&self) -> Vault {
        self.read(&self.vault)
    }

    /// The vault's free liquidity: what it holds less what is locked and the fees.
    pub fn liquid(&self) -> u64 {
        let v = self.vault_state();
        self.tokens(&self.vault_tokens) - v.locked - v.fees
    }

    pub fn ata(&self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        get_associated_token_address(owner, mint)
    }

    /// A funded person: SOL for fees, a tUSD account holding `tusd`, and a
    /// share account.
    pub fn person(&mut self, tusd: u64) -> Keypair {
        let person = Keypair::new();
        self.svm.airdrop(&person.pubkey(), 10 * SOL).unwrap();
        let mut ixs = vec![
            create_associated_token_account_idempotent(&person.pubkey(), &person.pubkey(), &self.mint, &TOKEN),
        ];
        if self.exists(&self.share_mint) {
            ixs.push(create_associated_token_account_idempotent(
                &person.pubkey(),
                &person.pubkey(),
                &self.share_mint,
                &TOKEN,
            ));
        }
        self.send(&ixs, &[&person]).unwrap();
        let to = self.ata(&person.pubkey(), &self.mint);
        let mut left = tusd;
        while left > 0 {
            let amount = left.min(FAUCET_MAX);
            self.faucet(&to, amount).unwrap();
            left -= amount;
        }
        person
    }

    pub fn faucet(&mut self, to: &Pubkey, amount: u64) -> Outcome {
        let admin = self.admin.insecure_clone();
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::Faucet { amount }.data(),
            soloption::accounts::Faucet {
                tusd_mint: self.mint,
                faucet: pda(&[FAUCET_SEED]),
                to: *to,
                token_program: TOKEN,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&admin])
    }

    // ---------------------------------------------------------------- vault

    pub fn deposit(&mut self, who: &Keypair, amount: u64, min_shares: u64) -> Outcome {
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::Deposit { amount, min_shares }.data(),
            soloption::accounts::Deposit {
                depositor: who.pubkey(),
                config: self.config,
                vault: self.vault,
                vault_tokens: self.vault_tokens,
                share_mint: self.share_mint,
                from: self.ata(&who.pubkey(), &self.mint),
                shares_to: self.ata(&who.pubkey(), &self.share_mint),
                token_program: TOKEN,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }

    pub fn shares_of(&self, who: &Keypair) -> u64 {
        self.tokens(&self.ata(&who.pubkey(), &self.share_mint))
    }

    pub fn tusd_of(&self, who: &Keypair) -> u64 {
        self.tokens(&self.ata(&who.pubkey(), &self.mint))
    }

    pub fn withdrawal_address(&self, owner: &Pubkey, nonce: u64) -> Pubkey {
        pda(&[WITHDRAWAL_SEED, owner.as_ref(), &nonce.to_le_bytes()])
    }

    /// Lock shares in a request; returns the request's address.
    pub fn request(&mut self, who: &Keypair, shares: u64) -> Result<Pubkey, String> {
        self.nonce += 1;
        let nonce = self.nonce;
        let withdrawal = self.withdrawal_address(&who.pubkey(), nonce);
        let admin = self.admin.insecure_clone();
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::RequestWithdraw { nonce, shares }.data(),
            soloption::accounts::RequestWithdraw {
                owner: who.pubkey(),
                payer: admin.pubkey(),
                config: self.config,
                vault: self.vault,
                share_mint: self.share_mint,
                share_escrow: self.share_escrow,
                owner_shares: self.ata(&who.pubkey(), &self.share_mint),
                withdrawal,
                token_program: TOKEN,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&admin, who]).map(|()| withdrawal)
    }

    /// Pay a request, submitted and signed by `by`.
    pub fn pay(&mut self, by: &Keypair, withdrawal: &Pubkey) -> Outcome {
        let request: Withdrawal = self.read(withdrawal);
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::PayWithdrawal {}.data(),
            soloption::accounts::PayWithdrawal {
                authority: by.pubkey(),
                config: self.config,
                vault: self.vault,
                vault_tokens: self.vault_tokens,
                share_mint: self.share_mint,
                share_escrow: self.share_escrow,
                withdrawal: *withdrawal,
                owner_tokens: self.ata(&request.owner, &self.mint),
                rent_payer: request.rent_payer,
                token_program: TOKEN,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[by])
    }

    pub fn cancel(&mut self, by: &Keypair, withdrawal: &Pubkey) -> Outcome {
        let request: Withdrawal = self.read(withdrawal);
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::CancelWithdrawal {}.data(),
            soloption::accounts::CancelWithdrawal {
                owner: by.pubkey(),
                vault: self.vault,
                share_mint: self.share_mint,
                share_escrow: self.share_escrow,
                withdrawal: *withdrawal,
                shares_to: self.ata(&by.pubkey(), &self.share_mint),
                rent_payer: request.rent_payer,
                token_program: TOKEN,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[by])
    }

    pub fn collect(&mut self, by: &Keypair, to: &Pubkey, amount: u64) -> Outcome {
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::CollectFees { amount }.data(),
            soloption::accounts::CollectFees {
                treasury: by.pubkey(),
                config: self.config,
                vault: self.vault,
                vault_tokens: self.vault_tokens,
                to: *to,
                token_program: TOKEN,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[by])
    }

    // ------------------------------------------------------ trading account

    pub fn account_address(&self, owner: &Pubkey) -> Pubkey {
        pda(&[ACCOUNT_SEED, owner.as_ref()])
    }

    pub fn account_tokens(&self, owner: &Pubkey) -> Pubkey {
        pda(&[ACCOUNT_TOKENS_SEED, owner.as_ref()])
    }

    pub fn fund_account(&mut self, owner: &Keypair, amount: u64, session: &Pubkey, expiry: i64) -> Outcome {
        let admin = self.admin.insecure_clone();
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::FundAccount { amount, session: *session, session_expiry: expiry }.data(),
            soloption::accounts::FundAccount {
                owner: owner.pubkey(),
                payer: admin.pubkey(),
                config: self.config,
                stable_mint: self.mint,
                trading_account: self.account_address(&owner.pubkey()),
                account_tokens: self.account_tokens(&owner.pubkey()),
                from: self.ata(&owner.pubkey(), &self.mint),
                token_program: TOKEN,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&admin, owner])
    }

    /// Withdraw from `owner`'s trading account, signed by `by`.
    pub fn withdraw_account(&mut self, by: &Keypair, owner: &Pubkey, to: &Pubkey, amount: u64) -> Outcome {
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::WithdrawAccount { amount }.data(),
            vec![
                AccountMeta::new_readonly(by.pubkey(), true),
                AccountMeta::new_readonly(self.account_address(owner), false),
                AccountMeta::new(self.account_tokens(owner), false),
                AccountMeta::new(*to, false),
                AccountMeta::new_readonly(TOKEN, false),
            ],
        );
        self.send(&[ix], &[by])
    }

    // ---------------------------------------------------------------- trade

    pub fn position_address(&self, owner: &Pubkey, nonce: u64) -> Pubkey {
        pda(&[POSITION_SEED, owner.as_ref(), &nonce.to_le_bytes()])
    }

    /// A quote as the oracle would give it now: a three-minute round.
    pub fn quote(&mut self, feed: &str, side: Side, strike: u64, stake: u64, payout_bps: u64) -> OpenArgs {
        self.nonce += 1;
        OpenArgs {
            nonce: self.nonce,
            feed: feed.to_string(),
            side,
            strike,
            opened_at: self.now,
            expiry: self.now + 180_000,
            stake,
            reserve: stake * payout_bps / 10_000,
        }
    }

    /// Open from a wallet, co-signed by `oracle`. Returns the position.
    pub fn open_signed(&mut self, owner: &Keypair, oracle: &Keypair, args: OpenArgs) -> Result<Pubkey, String> {
        let position = self.position_address(&owner.pubkey(), args.nonce);
        let admin = self.admin.insecure_clone();
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::Open { args }.data(),
            soloption::accounts::Open {
                owner: owner.pubkey(),
                oracle: oracle.pubkey(),
                payer: admin.pubkey(),
                config: self.config,
                vault: self.vault,
                vault_tokens: self.vault_tokens,
                position,
                owner_tokens: self.ata(&owner.pubkey(), &self.mint),
                token_program: TOKEN,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&admin, owner, oracle]).map(|()| position)
    }

    pub fn open(&mut self, owner: &Keypair, args: OpenArgs) -> Result<Pubkey, String> {
        let oracle = self.oracle.insecure_clone();
        self.open_signed(owner, &oracle, args)
    }

    /// Open from `owner`'s trading account, signed by `authority`.
    pub fn open_from_account(&mut self, authority: &Keypair, owner: &Pubkey, args: OpenArgs) -> Result<Pubkey, String> {
        let position = self.position_address(owner, args.nonce);
        let admin = self.admin.insecure_clone();
        let oracle = self.oracle.insecure_clone();
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::OpenFromAccount { args }.data(),
            soloption::accounts::OpenFromAccount {
                authority: authority.pubkey(),
                oracle: oracle.pubkey(),
                payer: admin.pubkey(),
                config: self.config,
                vault: self.vault,
                vault_tokens: self.vault_tokens,
                trading_account: self.account_address(owner),
                account_tokens: self.account_tokens(owner),
                position,
                token_program: TOKEN,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&admin, authority, &oracle]).map(|()| position)
    }

    /// The Ed25519 precompile instruction proving `signer` signed a price.
    pub fn price_ix(signer: &Keypair, feed: &str, time: i64, price: u64) -> Instruction {
        let message = price_message(feed, time, price);
        let signature = signer.sign_message(&message);
        let mut data = vec![1u8, 0];
        let key_offset = 16u16;
        let signature_offset = key_offset + 32;
        let message_offset = signature_offset + 64;
        for v in [signature_offset, 0xffff, key_offset, 0xffff, message_offset, message.len() as u16, 0xffff] {
            data.extend_from_slice(&v.to_le_bytes());
        }
        data.extend_from_slice(signer.pubkey().as_ref());
        data.extend_from_slice(signature.as_ref());
        data.extend_from_slice(&message);
        Instruction::new_with_bytes(ED25519_PROGRAM, &data, vec![])
    }

    fn close_accounts(&self, position: &Pubkey) -> Vec<AccountMeta> {
        let p: Position = self.read(position);
        soloption::accounts::Close {
            config: self.config,
            vault: self.vault,
            vault_tokens: self.vault_tokens,
            position: *position,
            payout: p.payout,
            rent_payer: p.rent_payer,
            instructions: INSTRUCTIONS_SYSVAR,
            token_program: TOKEN,
        }
        .to_account_metas(None)
    }

    pub fn settle_ix(&self, position: &Pubkey, price: u64) -> Instruction {
        Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::Settle { price }.data(),
            self.close_accounts(position),
        )
    }

    /// Settle at a price the oracle signs for the position's feed and expiry.
    pub fn settle(&mut self, position: &Pubkey, price: u64) -> Outcome {
        let p: Position = self.read(position);
        let oracle = self.oracle.insecure_clone();
        let proof = Self::price_ix(&oracle, &p.feed, p.expiry, price);
        let keeper = self.admin.insecure_clone();
        let settle = self.settle_ix(position, price);
        self.send(&[proof, settle], &[&keeper])
    }

    pub fn refund(&mut self, position: &Pubkey) -> Outcome {
        let ix = Instruction::new_with_bytes(
            soloption::id(),
            &soloption::instruction::Refund {}.data(),
            self.close_accounts(position),
        );
        let keeper = self.admin.insecure_clone();
        self.send(&[ix], &[&keeper])
    }

    /// The books add up: what the vault's token account holds is at least
    /// what is locked for positions plus the protocol's fees.
    #[track_caller]
    pub fn assert_solvent(&self) {
        let v = self.vault_state();
        let held = self.tokens(&self.vault_tokens);
        assert!(held >= v.locked + v.fees, "vault holds {held}, owes {} + {}", v.locked, v.fees);
        assert!(v.locked >= v.reserved);
    }
}
