import { generateKeyPair, signMessage } from "./oracle/sign.js";

// A player, played by a script: it drives a running operator service over its
// HTTP API exactly as the web app does. A new key pair is the wallet (as the
// app's in-browser wallet is), another is the trading key. Nothing here knows
// the chain: every transaction is built by the service and only signed here.
// It trades, then provides liquidity and leaves the vault again, which takes
// the vault's notice: by default the script waits for the payment only when
// the notice is short (a local validator), and with `wait` whatever it is.
//
//   npx tsx src/cli.ts smoke [url] [trades] [wait]

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TUSD = 1_000_000n;
const show = (amount: string | bigint) => (Number(BigInt(amount)) / 1e6).toFixed(2);

export async function smoke(
  url: string,
  options: { trades?: number; wait?: boolean; log?: (line: string) => void } = {},
): Promise<void> {
  const log = options.log ?? console.log;
  const trades = options.trades ?? 3;
  const clock = (time: number) => new Date(time).toISOString().slice(11, 19) + " UTC";

  const call = async (path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const ok = async (path: string, body?: unknown) => {
    const result = await call(path, body);
    if (result.status !== 200) {
      throw new Error(`${path} answered ${result.status}: ${JSON.stringify(result.body.error ?? result.body)}`);
    }
    return result.body;
  };
  /** Sign the transaction's message, as the service built it, and send the signature. */
  const signed = async (path: string, id: string, message: string, secretKey: string, wallet: boolean) => {
    const signature = signMessage(secretKey, Buffer.from(message, "base64"));
    const result = await call(path, wallet ? { id, signatures: [signature] } : { id, ...signature });
    if (result.status === 200) return result.body;
    throw new Error(`${path} answered ${result.status}: ${JSON.stringify(result.body.error)}`);
  };
  const until = async <T>(what: string, read: () => Promise<T>, done: (value: T) => boolean, seconds: number) => {
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await wait(2_000);
    }
  };

  const config = await ok("/v1/config");
  const block = Math.max(config.blockTimeMs, 1_000) / 1000;
  log(`Service on ${config.network}, prices from ${config.priceSource}.`);

  const walletKey = generateKeyPair();
  const session = generateKeyPair();
  // On Solana the wallet's public key is its address, and the owner of all it has.
  const owner = walletKey.publicKey;
  const address = owner;
  const balance = () => ok(`/v1/balance?owner=${owner}&address=${address}`);
  const walletTx = async (action: string, params: Record<string, unknown>) => {
    const draft = await ok("/v1/tx/build", { action, params, wallet: { address } });
    return signed("/v1/tx/submit", draft.id, draft.message, walletKey.secretKey, true);
  };
  log(`Player ${address}`);

  const faucet = await ok("/v1/faucet", { address });
  log(`Faucet: ${show(faucet.tusd)} USDC in ${faucet.txHash}`);
  // The operator pays every fee: the player needs the USDC and no SOL at all.
  await until("the faucet's USDC", balance, (b) => BigInt(b.wallet.tusd) >= BigInt(faucet.tusd), block * 30);
  if ((await balance()).wallet.lamports !== "0") throw new Error("A new player should hold no SOL");

  const fund = await walletTx("account.fund", {
    amount: (100n * TUSD).toString(),
    session: { key: session.publicKey, expiry: Date.now() + 3_600_000 },
  });
  log(`Trading account funded with 100.00 USDC in ${fund.txHash}`);

  const duration = config.durations[0].seconds as number;
  const ids: string[] = [];
  const started = Date.now();
  for (let i = 0; i < trades; i++) {
    const feed = config.feeds[i % config.feeds.length].id as string;
    const side = i % 2 === 0 ? "higher" : "lower";
    const tapped = Date.now();
    const quote = await ok("/v1/trade", { owner, feed, side, stake: (5n * TUSD).toString(), duration });
    const quoted = Date.now();
    const { position } = await signed("/v1/trade/sign", quote.id, quote.message, session.secretKey, false);
    ids.push(position.id);
    log(
      `  tap ${i + 1}: ${feed} ${side} 5.00 at ${position.strike}, ends ${new Date(position.expiry).toISOString()}` +
        ` (built in ${quoted - tapped} ms, sent in ${Date.now() - quoted} ms)`,
    );
  }
  log(`${trades} one-tap trade(s) sent in ${((Date.now() - started) / 1000).toFixed(1)} s, none waiting for a block.`);

  const positions = async () => (await ok(`/v1/positions?owner=${owner}`)) as { open: any[]; closed: any[] };
  await until("the trades to confirm", positions, (list) => list.open.every((p) => p.state !== "sending"), block * 30);
  log("All trades are in a block. Waiting for the rounds to end and the keeper to settle ...");
  const closed = await until(
    "settlement",
    positions,
    (list) => ids.every((id) => list.closed.some((p) => p.id === id)),
    duration * 2 + block * 30,
  );
  let expected = 100n * TUSD;
  for (const position of closed.closed) {
    expected -= BigInt(position.stake);
    if (position.state === "won") expected += BigInt(position.payout);
    if (position.state === "tie" || position.state === "refunded") expected += BigInt(position.stake);
    log(`  ${position.feed} ${position.side}: ${position.state} (strike ${position.strike}, close ${position.closePrice}) in ${position.closeTx}`);
  }
  await until("the account balance", balance, (b) => b.account.tusd === expected.toString(), block * 30);
  log(`Trading account now holds ${show(expected)} USDC, as the results say.`);

  const withdrawn = await walletTx("account.withdraw", { amount: "all" });
  await until("the withdrawal", balance, (b) => b.account.tusd === "0", block * 30);
  const end = await balance();
  log(`Withdrew everything in ${withdrawn.txHash}. Wallet: ${show(end.wallet.tusd)} USDC.`);
  if (BigInt(end.wallet.tusd) !== BigInt(faucet.tusd) - 100n * TUSD + expected) {
    throw new Error("The wallet does not hold what the results say it should");
  }

  // Liquidity: into the vault, ask to leave, think again, ask again.
  const vault = () => ok(`/v1/vault?address=${address}`);
  const deposit = await walletTx("vault.deposit", { amount: (200n * TUSD).toString() });
  const mine = await until("the vault shares", vault, (v) => BigInt(v.yourShares) > 0n, block * 30);
  log(`Vault: 200.00 USDC in for ${show(mine.yourShares)} shares in ${deposit.txHash}`);

  const half = (BigInt(mine.yourShares) / 2n).toString();
  const asked = await walletTx("vault.withdraw", { shares: half });
  const waiting = await until("the withdrawal request", vault, (v) => v.requests.length === 1, block * 30);
  const request = waiting.requests[0];
  log(`Asked to withdraw ${show(half)} shares in ${asked.txHash}: payable from ${clock(request.claimableAt)}, nothing paid yet.`);
  const early = await call("/v1/tx/build", {
    action: "vault.claim",
    params: { request: request.id },
    wallet: { address },
  });
  if (early.body.error?.code !== "NOT_DUE") throw new Error("A request could be paid before its time");
  const cancelled = await walletTx("vault.cancel", { request: request.id });
  await until(
    "the cancellation",
    vault,
    (v) => v.requests.length === 0 && v.yourShares === mine.yourShares,
    block * 30,
  );
  log(`Thought again: the shares are back in ${cancelled.txHash}`);

  const before = BigInt((await balance()).wallet.tusd);
  const again = await walletTx("vault.withdraw", { shares: mine.yourShares });
  const leaving = await until("the withdrawal request", vault, (v) => v.requests.length === 1, block * 30);
  const due = leaving.requests[0].claimableAt as number;
  log(`Asked to withdraw everything in ${again.txHash}: the keeper pays it from ${clock(due)}.`);
  if (options.wait ?? config.withdrawWaitMs <= 120_000) {
    const seconds = Math.max(0, (due - Date.now()) / 1000) + block * 45;
    log(`Waiting for it (about ${Math.ceil((due - Date.now()) / 60_000)} min) ...`);
    await until("the payment", vault, (v) => v.requests.length === 0 && v.yourShares === "0", seconds);
    const paid = await until("the payment to reach the wallet", balance, (b) => BigInt(b.wallet.tusd) > before, block * 30);
    log(`Paid ${show(BigInt(paid.wallet.tusd) - before)} USDC without another signature. Wallet: ${show(paid.wallet.tusd)} USDC.`);
  } else {
    log("Not waiting for it: pass `wait` to see the payment.");
  }
  log("OK");
}
