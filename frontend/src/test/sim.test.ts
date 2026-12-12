import { describe, expect, it } from "vitest";

import { SimService, simMessage } from "../api/sim";
import { ApiError, type Balance, type BuildAction, type Position, type WithdrawalPaid } from "../api/types";
import { expiryFor } from "../lib/grid";
import { newKey, publicKey, signMessage } from "../lib/keys";
import { tusd } from "../lib/money";

// A clock the test moves. 1 765 540 800 s is a multiple of 180, 300 and 900,
// so rounds start exactly at T.
const T = 1_765_540_800_000;

function world(options: { failRate?: number } = {}) {
  let now = T;
  const sim = new SimService({ now: () => now, seed: 7, blockTimeMs: 4000, failRate: options.failRate ?? 0 });
  const walletKey = newKey();
  const owner = publicKey(walletKey);
  const address = owner;
  const tradingKey = newKey();
  const session = { key: publicKey(tradingKey), expiry: T + 86_400_000 };
  const events: { positions: Position[]; balances: Balance[] } = { positions: [], balances: [] };
  sim.stream(owner, {
    position: (p) => events.positions.push(p),
    balance: (b) => events.balances.push(b),
  });
  const advance = (ms: number) => {
    now += ms;
    sim.step();
  };
  const sign = (key: string, message: string) => ({ vkey: publicKey(key), signature: signMessage(key, message) });
  /** Faucet, then open the trading account with `dollars`. */
  const fund = async (dollars: number) => {
    await sim.faucet(address);
    advance(4000);
    const built = await sim.buildTx({
      action: "account.fund",
      params: { amount: tusd(dollars).toString(), session },
      wallet: { address: address },
    });
    await sim.submitTx({ id: built.id, signatures: [sign(walletKey, built.message)] });
    advance(4000);
  };
  const tap = async (side: "higher" | "lower", dollars = 25) => {
    const quoted = await sim.trade({ owner, feed: "BTC/USD", side, stake: tusd(dollars).toString(), duration: 180 });
    const signed = await sim.tradeSign({ id: quoted.id, ...sign(tradingKey, quoted.message) });
    return { quoted, signed };
  };
  return { sim, owner, address, walletKey, tradingKey, session, events, advance, sign, fund, tap, now: () => now };
}

describe("simulation: funds", () => {
  it("credits the faucet after a block, not before", async () => {
    const w = world();
    const res = await w.sim.faucet(w.address);
    expect(res.tusd).toBe(tusd(1000).toString());
    expect((await w.sim.balance(w.owner, w.address)).wallet?.tusd).toBe("0");
    w.advance(4000);
    const balance = await w.sim.balance(w.owner, w.address);
    expect(balance.wallet?.tusd).toBe(tusd(1000).toString());
    // The faucet's test SOL: nothing here needs it, the operator pays every fee.
    expect(balance.wallet?.lamports).toBe("50000000");
    expect(res.sol).toBe("50000000");
    expect(res.txHash).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  });

  it("opens the trading account with the session the wallet signed", async () => {
    const w = world();
    await w.fund(100);
    const balance = await w.sim.balance(w.owner, w.address);
    expect(balance.wallet?.tusd).toBe(tusd(900).toString());
    expect(balance.account.tusd).toBe(tusd(100).toString());
    expect(balance.account.session).toEqual(w.session);
    // Opening it cost the wallet nothing but the USDC it moved.
    expect(balance.wallet?.lamports).toBe("50000000");
  });

  it("refuses a transaction signed by another key", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    const built = await w.sim.buildTx({
      action: "account.fund",
      params: { amount: tusd(10).toString(), session: w.session },
      wallet: { address: w.address },
    });
    await expect(w.sim.submitTx({ id: built.id, signatures: [w.sign(newKey(), built.message)] })).rejects.toMatchObject({
      code: "BAD_SIGNATURE",
    });
    // A signature of another message by the right key is no better.
    await expect(
      w.sim.submitTx({ id: built.id, signatures: [w.sign(w.walletKey, simMessage("another"))] }),
    ).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
    // Nor is the whole transaction from an injected wallet: the simulation has none.
    await expect(w.sim.submitTx({ id: built.id, signedTx: built.tx })).rejects.toMatchObject({ code: "SIM_WALLET" });
    // What is signed is the message the build came with.
    expect(built.message).toBe(simMessage(built.txHash));
    await expect(
      w.sim.submitTx({ id: built.id, signatures: [w.sign(w.walletKey, built.message)] }),
    ).resolves.toMatchObject({ txHash: built.txHash });
  });

  it("refuses to move more than the wallet holds", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    await expect(
      w.sim.buildTx({
        action: "account.fund",
        params: { amount: tusd(1001).toString(), session: w.session },
        wallet: { address: w.address },
      }),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
  });

  it("withdraws everything and turns one tap off", async () => {
    const w = world();
    await w.fund(100);
    const built = await w.sim.buildTx({ action: "account.withdraw", params: { amount: "all" }, wallet: { address: w.address } });
    await w.sim.submitTx({ id: built.id, signatures: [w.sign(w.walletKey, built.message)] });
    w.advance(4000);
    const balance = await w.sim.balance(w.owner, w.address);
    expect(balance.account.tusd).toBe("0");
    expect(balance.account.session).toBeNull();
    expect(balance.wallet?.tusd).toBe(tusd(1000).toString());
  });
});

describe("simulation: a one-tap trade", () => {
  it("goes sending, open, settling, then won or lost, and pays accordingly", async () => {
    const w = world();
    await w.fund(100);
    const before = await w.sim.vault();
    const { quoted, signed } = await w.tap("higher");

    // Locked at the tap: price, time and the round's expiry.
    expect(quoted.position.state).toBe("sending");
    expect(quoted.position.openedAt).toBe(w.now());
    expect(quoted.position.expiry).toBe(expiryFor(w.now(), 180, 90));
    expect(quoted.position.stake).toBe(tusd(25).toString());
    // A quiet market: a win adds 90% of the stake.
    expect(quoted.position.reserve).toBe("22500000");
    expect(quoted.position.payout).toBe("47500000");
    expect(quoted.position.oneTap).toBe(true);
    expect(signed.position.state).toBe("sending");
    // The stake left the account at the tap.
    expect((await w.sim.balance(w.owner)).account.tusd).toBe(tusd(75).toString());

    w.advance(6000);
    const open = (await w.sim.positions(w.owner)).open[0]!;
    expect(open.state).toBe("open");
    expect(open.strike).toBe(quoted.position.strike);
    expect((await w.sim.vault()).reserved).toBe("22500000");

    // To the expiry: settling, with the closing price fixed.
    w.advance(open.expiry - w.now());
    const settling = (await w.sim.positions(w.owner)).open[0]!;
    expect(settling.state).toBe("settling");
    expect(settling.closePrice).not.toBeNull();

    w.advance(4000);
    const { open: none, closed } = await w.sim.positions(w.owner);
    expect(none).toHaveLength(0);
    const final = closed[0]!;
    expect(final.closeTx).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    expect(final.closePrice).toBe(settling.closePrice);

    const account = BigInt((await w.sim.balance(w.owner)).account.tusd);
    const after = await w.sim.vault();
    expect(after.reserved).toBe("0");
    const vaultChange = BigInt(after.nav) - BigInt(before.nav);
    // The protocol's 0.5% of the stake: the vault set it aside when the trade
    // opened, whatever came of it. The trader is paid in full.
    const fee = 125_000n;
    expect(after.fees).toBe(fee.toString());
    if (final.closePrice! > final.strike) {
      expect(final.state).toBe("won");
      expect(account).toBe(tusd(75) + 47_500_000n);
      expect(vaultChange).toBe(-22_500_000n - fee);
    } else if (final.closePrice! < final.strike) {
      expect(final.state).toBe("lost");
      expect(account).toBe(tusd(75));
      expect(vaultChange).toBe(tusd(25) - fee);
    } else {
      expect(final.state).toBe("tie");
      expect(account).toBe(tusd(100));
      expect(vaultChange).toBe(-fee);
    }

    // The stream told the whole story, in order.
    const states = w.events.positions.filter((p) => p.id === final.id).map((p) => p.state);
    expect(states).toEqual(["sending", "open", "settling", final.state]);
  });

  it("pays opposite sides of one price oppositely", async () => {
    const w = world();
    await w.fund(200);
    await w.tap("higher");
    await w.tap("lower");
    w.advance(6000);
    const open = (await w.sim.positions(w.owner)).open;
    expect(open.map((p) => p.state)).toEqual(["open", "open"]);
    w.advance(open[0]!.expiry - w.now() + 4000);
    const closed = (await w.sim.positions(w.owner)).closed;
    expect(closed).toHaveLength(2);
    const states = closed.map((p) => p.state).sort();
    // Same strike within a tick of each other: one won and one lost, unless the price closed exactly on it.
    if (!states.includes("tie")) expect(states).toEqual(["lost", "won"]);
  });

  it("takes three taps in a row without waiting for a block", async () => {
    const w = world();
    await w.fund(100);
    await w.tap("higher");
    await w.tap("higher");
    await w.tap("lower");
    const open = (await w.sim.positions(w.owner)).open;
    expect(open.map((p) => p.state)).toEqual(["sending", "sending", "sending"]);
    expect((await w.sim.balance(w.owner)).account.tusd).toBe(tusd(25).toString());
    w.advance(6000);
    expect((await w.sim.positions(w.owner)).open.map((p) => p.state)).toEqual(["open", "open", "open"]);
  });

  it("only takes the trading key's signature", async () => {
    const w = world();
    await w.fund(100);
    const quoted = await w.sim.trade({ owner: w.owner, feed: "BTC/USD", side: "higher", stake: tusd(25).toString(), duration: 180 });
    // The wallet's own key is not the trading key.
    await expect(w.sim.tradeSign({ id: quoted.id, ...w.sign(w.walletKey, quoted.message) })).rejects.toMatchObject({
      code: "BAD_SIGNATURE",
    });
    await expect(w.sim.tradeSign({ id: quoted.id, ...w.sign(w.tradingKey, quoted.message) })).resolves.toBeDefined();
  });

  it("drops a trade that is never signed and gives the stake back", async () => {
    const w = world();
    await w.fund(100);
    const quoted = await w.sim.trade({ owner: w.owner, feed: "BTC/USD", side: "higher", stake: tusd(25).toString(), duration: 180 });
    expect((await w.sim.balance(w.owner)).account.tusd).toBe(tusd(75).toString());
    w.advance(31_000);
    expect((await w.sim.positions(w.owner)).open).toHaveLength(0);
    expect((await w.sim.balance(w.owner)).account.tusd).toBe(tusd(100).toString());
    expect(w.events.positions.filter((p) => p.id === quoted.position.id).map((p) => p.state)).toEqual(["sending", "failed"]);
  });

  it("reports a trade that does not land as failed, stake untouched", async () => {
    const w = world({ failRate: 1 });
    await w.fund(100);
    const { quoted } = await w.tap("higher");
    w.advance(7000);
    expect((await w.sim.positions(w.owner)).open).toHaveLength(0);
    expect((await w.sim.positions(w.owner)).closed).toHaveLength(0);
    expect((await w.sim.balance(w.owner)).account.tusd).toBe(tusd(100).toString());
    expect(w.events.positions.at(-1)).toMatchObject({ id: quoted.position.id, state: "failed" });
    expect((await w.sim.vault()).reserved).toBe("0");
  });

  it("enforces the limits", async () => {
    const w = world();
    await expect(w.tap("higher")).rejects.toMatchObject({ code: "NO_SESSION" });
    await w.fund(100);
    await expect(w.tap("higher", 101)).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    await expect(
      w.sim.trade({ owner: w.owner, feed: "BTC/USD", side: "higher", stake: "999", duration: 180 }),
    ).rejects.toMatchObject({ code: "STAKE_TOO_SMALL" });
    await expect(
      w.sim.trade({ owner: w.owner, feed: "BTC/USD", side: "higher", stake: tusd(25).toString(), duration: 60 }),
    ).rejects.toMatchObject({ code: "BAD_DURATION" });
    await expect(
      w.sim.trade({ owner: w.owner, feed: "DOGE/USD", side: "higher", stake: tusd(25).toString(), duration: 180 }),
    ).rejects.toMatchObject({ code: "UNKNOWN_FEED" });
  });

  it("stops a trading key that has expired", async () => {
    const w = world();
    await w.fund(100);
    w.advance(86_400_000 + 1000);
    await expect(w.tap("higher")).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
  });
});

describe("simulation: a wallet-signed trade and the vault", () => {
  it("holds the quoted price until the hold runs out", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    const config = await w.sim.config();
    const request = {
      action: "trade" as const,
      params: { feed: "ETH/USD", side: "lower" as const, stake: tusd(50).toString(), duration: 300 },
      wallet: { address: w.address },
    };
    const built = await w.sim.buildTx(request);
    expect(built.position?.state).toBe("sending");
    expect(built.expiresAt).toBe(w.now() + config.quoteHoldMs);

    // Signed in time: the trade is sent at the held price, from the wallet.
    w.advance(5000);
    const sent = await w.sim.submitTx({ id: built.id, signatures: [w.sign(w.walletKey, built.message)] });
    expect(sent.position?.strike).toBe(built.position?.strike);
    expect(sent.position?.oneTap).toBe(false);
    expect((await w.sim.balance(w.owner, w.address)).wallet?.tusd).toBe(tusd(950).toString());

    // Too late: the quote is gone.
    const late = await w.sim.buildTx(request);
    w.advance(config.quoteHoldMs + 1000);
    await expect(w.sim.submitTx({ id: late.id, signatures: [w.sign(w.walletKey, late.message)] })).rejects.toMatchObject({
      code: "QUOTE_EXPIRED",
      status: 410,
    });
  });

  it("asks for a new signature when the vault moved, under the same id", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    const built = await w.sim.buildTx({
      action: "trade",
      params: { feed: "BTC/USD", side: "higher", stake: tusd(40).toString(), duration: 180 },
      wallet: { address: w.address },
    });
    w.sim.rebuildNext(1);
    const first = w.sign(w.walletKey, built.message);
    const refused = await w.sim.submitTx({ id: built.id, signatures: [first] }).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiError);
    const { code, status, draft } = refused as ApiError;
    expect([code, status]).toEqual(["REBUILD", 409]);
    expect(draft?.id).toBe(built.id);
    expect(draft?.txHash).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    expect(draft?.message).toBe(simMessage(draft!.txHash));
    expect(draft?.txHash).not.toBe(built.txHash);
    expect(draft?.expiresAt).toBe(built.expiresAt);
    // Nothing moved yet, and the old signature is worth nothing now.
    expect((await w.sim.balance(w.owner, w.address)).wallet?.tusd).toBe(tusd(1000).toString());
    await expect(w.sim.submitTx({ id: built.id, signatures: [first] })).rejects.toMatchObject({ code: "BAD_SIGNATURE" });

    const sent = await w.sim.submitTx({ id: draft!.id, signatures: [w.sign(w.walletKey, draft!.message)] });
    expect(sent.txHash).toBe(draft!.txHash);
    // The position kept its id and its held price; only the opening transaction is another.
    expect(sent.position?.id).toBe(built.position?.id);
    expect(sent.position?.strike).toBe(built.position?.strike);
    expect(sent.position?.openTx).toBe(draft!.txHash);
  });

  it("does the same for a one-tap trade", async () => {
    const w = world();
    await w.fund(100);
    const quoted = await w.sim.trade({ owner: w.owner, feed: "BTC/USD", side: "lower", stake: tusd(25).toString(), duration: 180 });
    w.sim.rebuildNext(2);
    let { id, txHash, message } = quoted;
    for (let i = 0; i < 2; i++) {
      const err = (await w.sim.tradeSign({ id, ...w.sign(w.tradingKey, message) }).catch((e: unknown) => e)) as ApiError;
      expect([err.code, err.status]).toEqual(["REBUILD", 409]);
      expect(err.draft?.txHash).not.toBe(txHash);
      expect(err.draft?.message).not.toBe(message);
      ({ id, txHash, message } = err.draft!);
      expect(id).toBe(quoted.id);
    }
    const { position } = await w.sim.tradeSign({ id, ...w.sign(w.tradingKey, message) });
    expect(position.id).toBe(quoted.position.id);
    expect(position.openTx).toBe(txHash);
    expect(position.strike).toBe(quoted.position.strike);
    w.advance(6000);
    expect((await w.sim.positions(w.owner)).open[0]).toMatchObject({ id: quoted.position.id, state: "open", openTx: txHash });
    // Staked once, however many times it was built.
    expect((await w.sim.balance(w.owner)).account.tusd).toBe(tusd(75).toString());
  });

  it("answers 410 to a signature that comes after the trade was given up", async () => {
    const w = world();
    await w.fund(100);
    const quoted = await w.sim.trade({ owner: w.owner, feed: "BTC/USD", side: "lower", stake: tusd(25).toString(), duration: 180 });
    w.advance(31_000);
    await expect(w.sim.tradeSign({ id: quoted.id, ...w.sign(w.tradingKey, quoted.message) })).rejects.toMatchObject({
      code: "QUOTE_EXPIRED",
      status: 410,
    });
  });

  it("gives positions ids that say nothing about their transactions", async () => {
    const w = world();
    await w.fund(100);
    const { quoted } = await w.tap("higher");
    expect(quoted.position.id).not.toContain(quoted.position.openTx);
    expect(quoted.position.openTx).toBe(quoted.txHash);
    expect((await w.sim.config()).priceSource).toBe("Simulated");
  });

  /** Sign and send a wallet transaction of the test wallet. */
  const send = async (w: ReturnType<typeof world>, request: BuildAction) => {
    const built = await w.sim.buildTx({ ...request, wallet: { address: w.address } });
    await w.sim.submitTx({ id: built.id, signatures: [w.sign(w.walletKey, built.message)] });
    return built;
  };

  it("mints vault shares at the share price while no trade is open", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    const before = await w.sim.vault(w.address);
    expect(before.entryPrice).toBe(before.sharePrice);
    expect(before.exitPrice).toBe(before.sharePrice);
    await send(w, { action: "vault.deposit", params: { amount: tusd(500).toString() } });
    w.advance(4000);
    const mid = await w.sim.vault(w.address);
    const minted = BigInt(mid.yourShares);
    expect(minted).toBe((tusd(500) * BigInt(before.shares)) / BigInt(before.nav));
    expect(BigInt(mid.nav)).toBe(BigInt(before.nav) + tusd(500));
    // Worth what was put in, less at most one base unit of rounding.
    expect(tusd(500) - BigInt(mid.yourValue)).toBeLessThanOrEqual(1n);
  });

  it("pays a withdrawal by itself, and only after its notice", async () => {
    const w = world();
    const paid: WithdrawalPaid[] = [];
    w.sim.stream(w.owner, { withdrawal: (p) => paid.push(p) });
    await w.sim.faucet(w.address);
    w.advance(4000);
    const before = await w.sim.vault(w.address);
    await send(w, { action: "vault.deposit", params: { amount: tusd(500).toString() } });
    w.advance(4000);
    const minted = (await w.sim.vault(w.address)).yourShares;
    const delay = (await w.sim.config()).params.withdrawDelayMs;

    const asked = w.now();
    const built = await send(w, { action: "vault.withdraw", params: { shares: minted } });
    expect((built.summary as { claimableAt: number }).claimableAt).toBe(asked + delay);
    w.advance(4000);
    // The shares left the wallet and wait in the vault: nothing was paid.
    const waiting = await w.sim.vault(w.address);
    expect(waiting.yourShares).toBe("0");
    expect(waiting.requests).toMatchObject([{ shares: minted, state: "waiting", claimableAt: asked + delay }]);
    expect(tusd(500) - BigInt(waiting.requests[0]!.value)).toBeLessThanOrEqual(1n);
    expect(BigInt(waiting.shares)).toBe(BigInt(before.shares) + BigInt(minted));
    expect((await w.sim.balance(w.owner, w.address)).wallet?.tusd).toBe(tusd(500).toString());

    // A second before it is due: still there.
    w.advance(delay - 5000);
    expect((await w.sim.vault(w.address)).requests).toHaveLength(1);
    expect(paid).toHaveLength(0);

    w.advance(1000);
    const after = await w.sim.vault(w.address);
    expect(after.requests).toEqual([]);
    expect(after.shares).toBe(before.shares);
    const wallet = BigInt((await w.sim.balance(w.owner, w.address)).wallet!.tusd);
    expect(tusd(1000) - wallet).toBeLessThanOrEqual(1n);
    expect(wallet).toBeLessThanOrEqual(tusd(1000));
    expect(paid).toMatchObject([{ id: waiting.requests[0]!.id, shares: minted, amount: (wallet - tusd(500)).toString() }]);
  });

  it("lets only its owner cancel a withdrawal, and nobody take it early", async () => {
    const w = world();
    await w.sim.faucet(w.address);
    w.advance(4000);
    await send(w, { action: "vault.deposit", params: { amount: tusd(500).toString() } });
    w.advance(4000);
    const minted = (await w.sim.vault(w.address)).yourShares;
    await send(w, { action: "vault.withdraw", params: { shares: minted } });
    w.advance(4000);
    const request = (await w.sim.vault(w.address)).requests[0]!.id;

    const early = await send(w, { action: "vault.claim", params: { request } }).catch((e: unknown) => e);
    expect(early).toMatchObject({ code: "NOT_DUE" });
    // Another wallet.
    const other = publicKey(newKey());
    await w.sim.faucet(other);
    w.advance(4000);
    const stranger = await w.sim
      .buildTx({ action: "vault.cancel", params: { request }, wallet: { address: other } })
      .catch((e: unknown) => e);
    expect(stranger).toMatchObject({ code: "NOT_YOURS" });

    await send(w, { action: "vault.cancel", params: { request } });
    w.advance(4000);
    const back = await w.sim.vault(w.address);
    expect(back.requests).toEqual([]);
    expect(back.yourShares).toBe(minted);
    // Cancelled for good: the notice passing pays nothing.
    w.advance(300_000);
    expect((await w.sim.balance(w.owner, w.address)).wallet?.tusd).toBe(tusd(500).toString());
    const gone = await send(w, { action: "vault.cancel", params: { request } }).catch((e: unknown) => e);
    expect(gone).toMatchObject({ code: "NO_REQUEST" });
  });

  it("charges the entry price and pays the exit price while trades are open", async () => {
    const w = world();
    // $4,000 of test funds: $3,400 to trade with, the rest for the vault.
    for (let i = 0; i < 4; i++) await w.sim.faucet(w.address);
    w.advance(4000);
    await send(w, { action: "account.fund", params: { amount: tusd(3400).toString(), session: w.session } });
    await send(w, { action: "vault.deposit", params: { amount: tusd(500).toString() } });
    w.advance(4000);
    const minted = (await w.sim.vault(w.address)).yourShares;
    await send(w, { action: "vault.withdraw", params: { shares: minted } });
    w.advance(4000);
    const delay = (await w.sim.config()).params.withdrawDelayMs;

    // A large trade opens shortly before the withdrawal is due: more than 1%
    // of the vault is set aside for it.
    w.advance(delay - 30_000);
    await w.tap("higher", 3200);
    // A block and a half at most: it has landed.
    w.advance(9000);
    const busy = await w.sim.vault(w.address);
    expect(BigInt(busy.reserved)).toBe((tusd(3200) * 9000n) / 10_000n);
    expect(busy.autoPay).toBe(false);
    expect(busy.entryPrice).toBeGreaterThan(busy.sharePrice);
    expect(busy.exitPrice).toBeLessThan(busy.sharePrice);
    // The entry price counts the stake as won: reserve / 70% on top of the vault.
    const entryNav = BigInt(busy.nav) + (BigInt(busy.reserved) * 10_000n + 6_999n) / 7_000n;
    expect(busy.entryPrice).toBeCloseTo(Number(entryNav) / Number(busy.shares), 12);
    expect(busy.exitPrice).toBeCloseTo(Number(busy.liquid) / Number(busy.shares), 12);

    // A deposit now buys fewer shares than the share price would give.
    await send(w, { action: "vault.deposit", params: { amount: tusd(100).toString() } });
    w.advance(4000);
    const bought = BigInt((await w.sim.vault(w.address)).yourShares);
    expect(bought).toBe((tusd(100) * BigInt(busy.shares)) / entryNav);
    expect(bought).toBeLessThan((tusd(100) * BigInt(busy.shares)) / BigInt(busy.nav));

    // The withdrawal comes due with the trade still open: nobody pays it but
    // its owner, who gets their part of what is free.
    w.advance(25_000);
    const due = await w.sim.vault(w.address);
    expect(due.requests).toMatchObject([{ shares: minted, state: "due" }]);
    const held = BigInt((await w.sim.balance(w.owner, w.address)).wallet!.tusd);
    await send(w, { action: "vault.claim", params: { request: due.requests[0]!.id } });
    w.advance(4000);
    const got = BigInt((await w.sim.balance(w.owner, w.address)).wallet!.tusd) - held;
    expect(got).toBe((BigInt(minted) * BigInt(due.liquid)) / BigInt(due.shares));
    expect(got).toBeLessThan(tusd(500));
    expect((await w.sim.vault(w.address)).requests).toEqual([]);
  });

  it("serves prices: history, and events on every step", async () => {
    const w = world();
    const seen: number[] = [];
    w.sim.stream(null, { price: (e) => e.feed === "BONK/USD" && seen.push(e.price) });
    const { points } = await w.sim.prices("BONK/USD", 600);
    expect(points.length).toBeGreaterThan(590);
    expect(points.at(-1)![0]).toBeLessThanOrEqual(w.now());
    w.advance(1000);
    w.advance(1000);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeGreaterThan(0);
  });
});
