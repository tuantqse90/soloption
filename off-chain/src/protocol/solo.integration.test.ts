import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { deployInstance } from "../deploy.js";
import { airdrop, defaultParams, describeFailure, loadEnv, readEnvFiles, sendAndConfirm } from "../node.js";
import { generateKeyPair, keyPairFrom, signPrice } from "../oracle/sign.js";
import { newNonce, Solo } from "./solo.js";

// The library against the real program, on a local validator. Runs when
// RPC_URL points at one (`just -f ../localnet/Justfile test` sets it up),
// and is skipped otherwise.

readEnvFiles();
const RPC_URL = (process.env.RPC_URL ?? "").trim();
const TUSD = 1_000_000n;
const hexSeed = (keypair: Keypair) => Buffer.from(keypair.secretKey.slice(0, 32)).toString("hex");

describe.skipIf(RPC_URL === "")("the protocol library on a local validator", () => {
  const connection = new Connection(RPC_URL || "http://127.0.0.1:8899", "confirmed");
  const solo = new Solo(connection);
  // The keys the operator service uses on a local validator, so that the
  // instance this creates is the one the service's own test then serves. An
  // instance made under other keys cannot be traded on from here: those
  // tests are skipped.
  const env = loadEnv();
  const operator = env.ok ? env.env.operator : Keypair.generate();
  const oracle = keyPairFrom(env.ok ? env.env.oracleKey : hexSeed(Keypair.generate()));
  const oracleKeypair = Keypair.fromSeed(Buffer.from(oracle.secretKey, "hex"));
  let ours = false;

  it("launches an instance, or finds the one that is there", async () => {
    expect(await airdrop(connection, operator.publicKey, 20)).toBe(true);
    const file = await deployInstance({
      connection,
      networkName: "localnet",
      operator,
      oracle: oracle.publicKey,
      params: defaultParams("localnet"),
      liquidity: 10_000n * TUSD,
    });
    expect(file.programId).toBe(solo.programId.toBase58());
    const config = await solo.fetchConfig();
    expect(config?.stableMint).toBe(solo.tusdMint.toBase58());
    ours = config?.oracle === oracle.publicKey;
    const vault = await solo.fetchVault();
    expect(vault.shares).toBeGreaterThan(0n);
    expect(vault.liquid).toBe(vault.balance - vault.locked - vault.fees);
  }, 60_000);

  it("plays a trade from a wallet and one from a trading account, and settles both", async (context) => {
    if (!ours) return context.skip();
    const trader = Keypair.generate();
    const session = Keypair.generate();
    const me = trader.publicKey;
    await sendAndConfirm(
      connection,
      [
        solo.createAta(operator.publicKey, me),
        solo.faucet({ to: solo.ata(me), amount: 1_000n * TUSD }),
        solo.fundAccount({
          owner: me,
          payer: operator.publicKey,
          amount: 400n * TUSD,
          session: session.publicKey,
          sessionExpiry: Date.now() + 3_600_000,
        }),
      ],
      [operator, trader],
    );
    const holdings = await solo.fetchHoldings(me);
    expect(holdings.tusd).toBe(600n * TUSD);
    expect(holdings.account?.tusd).toBe(400n * TUSD);
    expect(holdings.account?.session).toBe(session.publicKey.toBase58());

    const now = await solo.chainTime();
    const strike = 57_600_000_000_000n;
    const quote = (side: "higher" | "lower") => ({
      nonce: newNonce(),
      feed: "SOL/USD",
      side,
      strike,
      openedAt: now,
      expiry: now + 30_000,
      stake: 100n * TUSD,
      reserve: 90n * TUSD,
    });
    const fromWallet = quote("higher");
    const fromAccount = quote("lower");
    await sendAndConfirm(
      connection,
      [solo.open({ owner: me, oracle: oracle.publicKey, payer: operator.publicKey, args: fromWallet })],
      [operator, trader, oracleKeypair],
    );
    // One tap: the trading key signs, the wallet does not.
    await sendAndConfirm(
      connection,
      [
        solo.openFromAccount({
          authority: session.publicKey,
          owner: me,
          oracle: oracle.publicKey,
          payer: operator.publicKey,
          args: fromAccount,
        }),
      ],
      [operator, session, oracleKeypair],
    );
    const open = (await solo.fetchPositions()).filter((p) => p.owner === me.toBase58());
    expect(open).toHaveLength(2);
    const vault = await solo.fetchVault();
    expect(vault.reserved).toBeGreaterThanOrEqual(180n * TUSD);

    // The price went up: Higher wins, Lower loses. Both in one transaction.
    const price = signPrice(oracle.secretKey, "SOL/USD", fromWallet.expiry, strike + 1n);
    const ixs = open.flatMap((position) => solo.settle({ position, oracle: oracle.publicKey, price }));
    await sendAndConfirm(connection, ixs, [operator]);
    const after = await solo.fetchHoldings(me);
    expect(after.tusd).toBe(500n * TUSD + 190n * TUSD);
    expect(after.account?.tusd).toBe(300n * TUSD);
    expect((await solo.fetchPositions()).filter((p) => p.owner === me.toBase58())).toHaveLength(0);
  }, 60_000);

  it("refuses a price the oracle did not sign, in the program's own words", async (context) => {
    if (!ours) return context.skip();
    const trader = Keypair.generate();
    const me = trader.publicKey;
    const now = await solo.chainTime();
    const args = {
      nonce: newNonce(),
      feed: "SOL/USD",
      side: "higher" as const,
      strike: 1_000n,
      openedAt: now,
      expiry: now + 30_000,
      stake: 10n * TUSD,
      reserve: 9n * TUSD,
    };
    await sendAndConfirm(
      connection,
      [
        solo.createAta(operator.publicKey, me),
        solo.faucet({ to: solo.ata(me), amount: 10n * TUSD }),
        solo.open({ owner: me, oracle: oracle.publicKey, payer: operator.publicKey, args }),
      ],
      [operator, trader, oracleKeypair],
    );
    const position = (await solo.fetchPosition(solo.positionOf(me, args.nonce)))!;
    const forged = signPrice(generateKeyPair().secretKey, "SOL/USD", args.expiry, 2_000n);
    const latest = await connection.getLatestBlockhash();
    const tx = new Transaction({ feePayer: operator.publicKey, ...latest }).add(
      ...solo.settle({ position, oracle: oracle.publicKey, price: forged }),
    );
    tx.sign(operator);
    // The Ed25519 program itself refuses a signature that does not verify.
    await expect(connection.sendRawTransaction(tx.serialize())).rejects.toThrow();
    // And a refund before its delay is refused by the program, by name.
    await expect(sendAndConfirm(connection, [solo.refund({ position })], [operator])).rejects.toThrow(
      /cannot be refunded yet/,
    );
    expect(describeFailure(new Error("custom program error: 0x1783"))).toMatch(/exposure/i);
  }, 60_000);

  it("takes liquidity in, gives notice, and pays a withdrawal", async (context) => {
    if (!ours) return context.skip();
    const lp = Keypair.generate();
    const me = lp.publicKey;
    await sendAndConfirm(
      connection,
      [
        solo.createAta(operator.publicKey, me),
        solo.createAta(operator.publicKey, me, solo.shareMint),
        solo.faucet({ to: solo.ata(me), amount: 500n * TUSD }),
        solo.deposit({ depositor: me, amount: 500n * TUSD }),
      ],
      [operator, lp],
    );
    const shares = (await solo.fetchHoldings(me)).shares;
    expect(shares).toBeGreaterThan(0n);
    const nonce = newNonce();
    await sendAndConfirm(
      connection,
      [solo.requestWithdraw({ owner: me, payer: operator.publicKey, nonce, shares })],
      [operator, lp],
    );
    const request = (await solo.fetchRequests()).find((r) => r.owner === me.toBase58())!;
    expect(request.address).toBe(solo.withdrawalOf(me, nonce).toBase58());
    expect(request.shares).toBe(shares);
    // Not before the notice is over...
    await expect(
      sendAndConfirm(connection, [solo.payWithdrawal({ authority: operator.publicKey, request })], [operator]),
    ).rejects.toThrow(/not due/);
    // ...and then by anyone, to the owner.
    for (;;) {
      if ((await solo.chainTime()) >= request.claimableAt + 1_000) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    await sendAndConfirm(connection, [solo.payWithdrawal({ authority: me, request })], [operator, lp]);
    const after = await solo.fetchHoldings(me);
    expect(after.shares).toBe(0n);
    expect(after.tusd).toBeGreaterThan(490n * TUSD);
  }, 60_000);
});
