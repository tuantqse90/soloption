import type { Connection, Keypair } from "@solana/web3.js";

import { type DeploymentFile, type NetworkName, sendAndConfirm } from "./node.js";
import { type Params, Solo, TOKEN_METADATA_ID } from "./protocol/solo.js";

// Launching an instance of the market: the program is already on chain (a
// local validator loads it at start; on a public cluster `solana program
// deploy` puts it there), and this creates what it runs on: the test
// stablecoin, the configuration and the vault, and the first liquidity.

const TUSD = 1_000_000n;
/** The most the faucet mints in one instruction. */
const FAUCET_CHUNK = 10_000n * TUSD;

export type DeployInput = {
  connection: Connection;
  networkName: NetworkName;
  /** Pays, and becomes the admin. */
  operator: Keypair;
  /** The oracle's public key, base58. */
  oracle: string;
  /** The key that may collect fees, base58. Left out: the operator. */
  treasury?: string;
  params: Params;
  /** USDC the operator mints and deposits as the first liquidity. */
  liquidity?: bigint;
  log?: (line: string) => void;
};

/** Mint USDC from the faucet to the operator and put it in the vault. */
export async function seedVault(solo: Solo, operator: Keypair, amount: bigint, log: (line: string) => void = () => {}) {
  const { connection } = solo;
  const me = operator.publicKey;
  for (let minted = 0n; minted < amount; ) {
    // Several faucet instructions fit in one transaction.
    const ixs = [solo.createAta(me, me, solo.tusdMint)];
    for (let i = 0; i < 8 && minted < amount; i++) {
      const part = amount - minted < FAUCET_CHUNK ? amount - minted : FAUCET_CHUNK;
      ixs.push(solo.faucet({ to: solo.ata(me, solo.tusdMint), amount: part }));
      minted += part;
    }
    await sendAndConfirm(connection, ixs, [operator]);
  }
  const signature = await sendAndConfirm(
    connection,
    [solo.createAta(me, me, solo.shareMint), solo.deposit({ depositor: me, amount })],
    [operator],
  );
  log(`Vault seeded with ${amount / TUSD} USDC in ${signature}`);
}

/**
 * Give the test stablecoin its name in wallets ("Test USDC (SOLOPTION)",
 * symbol USDC), where the chain has the Token Metadata program (a public
 * cluster; a bare local validator has not) and the name is not there yet.
 */
export async function nameTestToken(solo: Solo, operator: Keypair, log: (line: string) => void = () => {}): Promise<boolean> {
  const { connection } = solo;
  const [program, metadata] = await connection.getMultipleAccountsInfo([TOKEN_METADATA_ID, solo.tusdMetadata]);
  if (!program?.executable || metadata) return false;
  const signature = await sendAndConfirm(connection, [solo.nameFaucetToken({ payer: operator.publicKey })], [operator]);
  log(`Test token named for wallets: Test USDC (SOLOPTION), symbol USDC (${signature})`);
  return true;
}

/** Is the program on this chain? */
export async function programIsDeployed(solo: Solo): Promise<boolean> {
  const info = await solo.connection.getAccountInfo(solo.programId);
  return info !== null && info.executable;
}

/**
 * Create the instance, step by step, skipping what is already there: USDC,
 * then the configuration and the vault, then the first liquidity.
 */
export async function deployInstance(input: DeployInput): Promise<DeploymentFile> {
  const { connection, operator } = input;
  const log = input.log ?? (() => {});
  const solo = new Solo(connection);
  if (!(await programIsDeployed(solo))) {
    throw new Error(
      `The program ${solo.programId.toBase58()} is not on this chain. ` +
        (input.networkName === "localnet"
          ? "Start the local validator with it:  just -f localnet/Justfile dev"
          : "Deploy it first:  just -f on-chain/Justfile deploy"),
    );
  }
  const me = operator.publicKey;

  if ((await connection.getAccountInfo(solo.tusdMint)) === null) {
    const signature = await sendAndConfirm(connection, [solo.initFaucet({ payer: me })], [operator]);
    log(`USDC created: ${solo.tusdMint.toBase58()} (${signature})`);
  }

  await nameTestToken(solo, operator, log);

  let config = await solo.fetchConfig();
  if (config === null) {
    const signature = await sendAndConfirm(
      connection,
      [
        solo.initialize({
          admin: me,
          stableMint: solo.tusdMint,
          args: { oracle: input.oracle, treasury: input.treasury ?? me.toBase58(), paused: false, params: input.params },
        }),
      ],
      [operator],
    );
    log(`Market initialised: config ${solo.config.toBase58()}, vault ${solo.vault.toBase58()} (${signature})`);
    config = await solo.fetchConfig();
  } else {
    log(`Market already initialised by ${config.admin}`);
  }
  if (config === null) throw new Error("The market's configuration could not be read back");

  const liquidity = input.liquidity ?? 0n;
  if (liquidity > 0n && config.stableMint === solo.tusdMint.toBase58()) {
    const vault = await solo.fetchVault();
    if (vault.shares === 0n) await seedVault(solo, operator, liquidity, log);
  }

  return {
    network: input.networkName,
    programId: solo.programId.toBase58(),
    admin: config.admin,
    oracle: config.oracle,
    stableMint: config.stableMint,
    deployedAt: new Date().toISOString(),
  };
}
