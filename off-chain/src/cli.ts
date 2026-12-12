import { hasIdl } from "./protocol/codec.js";
import { ensureOperatorKeys, lamportsOf, loadEnv, sendAndConfirm } from "./node.js";
import type { Params } from "./protocol/solo.js";
import { programIsDeployed } from "./deploy.js";
import {
  botsFromEnv,
  connect,
  deploy,
  fundOperatorOnLocalnet,
  type Link,
  publishEnv,
  type Running,
  serve,
} from "./service/run.js";
import { smoke } from "./smoke.js";

// Commands of the off-chain component. They submit real transactions when the
// program's IDL is bundled and the environment is complete, and degrade to
// guidance otherwise. The IDL is bundled from ../idl/soloption.json before
// this runs (the npm "pre" hooks call scripts/bundle-idl.mjs).
//
//   npx tsx src/cli.ts status            what is bundled, configured, deployed
//   npx tsx src/cli.ts keygen            make operator keys in .env.local
//   npx tsx src/cli.ts deploy [tUSD]     create the market, seed its vault
//   npx tsx src/cli.ts pause | unpause   the pause switch
//   npx tsx src/cli.ts set <name> <value>   one numeric parameter
//   npx tsx src/cli.ts collect [tUSD]    take the protocol's fees out of the vault
//   npx tsx src/cli.ts serve             run the operator service
//   npx tsx src/cli.ts smoke [url] [n] [wait]   play a session against a running service

const TUSD = 1_000_000n;
const log = (line: string) => console.log(line);
const money = (units: bigint) => `${units / TUSD}.${(units % TUSD).toString().padStart(6, "0").slice(0, 2)}`;

function requireEnv() {
  const env = loadEnv();
  if (!env.ok) {
    console.error("Missing configuration (see .env.example):");
    for (const key of env.missing) console.error(`  - ${key}`);
    process.exit(1);
  }
  return env.env;
}

function requireIdl(): boolean {
  if (hasIdl()) return true;
  log("No program IDL bundled.");
  log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
  return false;
}

async function status(): Promise<void> {
  if (!requireIdl()) return;
  const env = loadEnv();
  if (!env.ok) {
    log("IDL bundled.");
    log("");
    log("To reach a chain, set the following (see .env.example):");
    for (const key of env.missing) log(`  - ${key}`);
    return;
  }
  const { solo, connection } = connect(env.env);
  const operator = env.env.operator.publicKey;
  log(`Network:  ${env.env.networkName} (${env.env.rpcUrl})`);
  log(`Program:  ${solo.programId.toBase58()}`);
  log(`Operator: ${operator.toBase58()}`);
  try {
    log(`  holds   ${Number(await lamportsOf(connection, operator)) / 1e9} SOL`);
    if (!(await programIsDeployed(solo))) {
      log("The program is not on this chain yet:  just -f ../on-chain/Justfile deploy");
      return;
    }
    const config = await solo.fetchConfig();
    if (config === null) {
      log("The program is deployed; its market is not created yet:  just deploy");
      return;
    }
    const vault = await solo.fetchVault();
    const p = config.params;
    log(`Config:   ${solo.config.toBase58()}`);
    log(`Vault:    ${solo.vault.toBase58()}`);
    log(`  holds   ${money(vault.liquid)} tUSD liquid, ${money(vault.reserved)} reserved, ${money(vault.shares)} shares`);
    log(`Stable:   ${config.stableMint}`);
    log(`Admin:    ${config.admin}`);
    log(`Oracle:   ${config.oracle}`);
    log(`Paused:   ${config.paused}`);
    log(
      `Fee:      ${p.protocolFeeBps / 100}% of every stake, ${money(vault.fees)} tUSD waiting ` +
        `in the vault for the treasury ${config.treasury}`,
    );
  } catch (error) {
    log(`The chain does not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Make the operator's keys once, into the gitignored .env.local. */
function keygen(): void {
  const keys = ensureOperatorKeys();
  if (keys.added.length > 0) {
    log(`Wrote ${keys.added.join(" and ")} to ${keys.path} (never commit this file).`);
  } else {
    log(`${keys.path} already has OPERATOR_KEY and ORACLE_KEY.`);
  }
  log(`Operator address:  ${keys.operator}`);
  log(`Oracle public key: ${keys.oracle}`);
  log("Fund the operator address with SOL (https://faucet.solana.com on devnet), then run:  just deploy");
}

async function deployCommand(liquidity: string | undefined): Promise<void> {
  if (!requireIdl()) return;
  const env = requireEnv();
  const link = connect(env);
  if (env.networkName === "localnet") await fundOperatorOnLocalnet(link);
  const amount = BigInt(liquidity ?? "50000") * TUSD;
  const { file, path } = await deploy(link, { liquidity: amount, log });
  log("");
  log(`The market is live on ${env.networkName}. Recorded in ${path}:`);
  for (const [name, value] of Object.entries(file)) log(`  ${name.padEnd(12)} ${value}`);
}

/** The parameters `set` changes: the numeric ones. */
const NUMERIC = [
  "payoutMinBps",
  "payoutMaxBps",
  "minStake",
  "maxStake",
  "maxExposureBps",
  "minLeadMs",
  "maxDurationMs",
  "maxQuoteAgeMs",
  "refundDelayMs",
  "withdrawDelayMs",
  "autoPayMaxBps",
  "protocolFeeBps",
] as const satisfies readonly (keyof Params)[];

/** The configuration as it is, for a change by its admin. */
async function adminLink(): Promise<{ link: Link; config: NonNullable<Awaited<ReturnType<Link["solo"]["fetchConfig"]>>> }> {
  const link = connect(requireEnv());
  const config = await link.solo.fetchConfig();
  if (config === null) throw new Error("The market is not created on this chain. Run `just deploy` first.");
  if (config.admin !== link.env.operator.publicKey.toBase58()) {
    throw new Error(`The admin of this market is ${config.admin}, not this operator's key.`);
  }
  return { link, config };
}

/**
 * Change the configuration. It takes effect with the transaction: there is no
 * notice period on this version (see the README's limits), so the admin key
 * is trusted with every parameter within the bounds the program enforces.
 */
async function change(describe: string, edit: (args: { paused: boolean; params: Params }) => void): Promise<void> {
  const { link, config } = await adminLink();
  const args = { oracle: config.oracle, treasury: config.treasury, paused: config.paused, params: { ...config.params } };
  edit(args);
  const { operator } = link.env;
  const signature = await sendAndConfirm(
    link.connection,
    [link.solo.setConfig({ admin: operator.publicKey, args })],
    [operator],
  );
  log(`${describe} in ${signature}`);
}

async function setCommand(name: string | undefined, value: string | undefined): Promise<void> {
  const key = NUMERIC.find((k) => k === name);
  if (key === undefined || value === undefined || !/^[0-9]{1,18}$/.test(value)) {
    console.error(`Usage: set <name> <whole number>, where <name> is one of: ${NUMERIC.join(", ")}`);
    process.exit(1);
  }
  return change(`${key} = ${value}`, (args) => {
    if (key === "minStake" || key === "maxStake") args.params[key] = BigInt(value);
    else args.params[key] = Number(value);
  });
}

/**
 * Take the protocol's fees out of the vault into this wallet, which has to be
 * the treasury of the Config. A running operator service does this by itself
 * (COLLECT_FEES_AT).
 */
async function collectCommand(amount: string | undefined): Promise<void> {
  if (amount !== undefined && !/^[0-9]{1,12}$/.test(amount)) {
    console.error("Usage: collect [whole tUSD]; with no amount, all the fees the vault holds");
    process.exit(1);
  }
  const link = connect(requireEnv());
  const { solo, connection } = link;
  const { operator } = link.env;
  const config = await solo.fetchConfig();
  if (config === null) throw new Error("The market is not created on this chain. Run `just deploy` first.");
  const vault = await solo.fetchVault();
  log(`The vault holds ${money(vault.fees)} tUSD of protocol fees (${config.params.protocolFeeBps / 100}% of every stake).`);
  if (vault.fees === 0n) return;
  if (config.treasury !== operator.publicKey.toBase58()) {
    log(`The treasury is the key ${config.treasury}, not this wallet's: its holder collects.`);
    return;
  }
  const wanted = amount === undefined ? vault.fees : BigInt(amount) * TUSD;
  const taken = wanted < vault.fees ? wanted : vault.fees;
  const me = operator.publicKey;
  const signature = await sendAndConfirm(
    connection,
    [solo.createAta(me, me), solo.collectFees({ treasury: me, to: solo.ata(me), amount: taken })],
    [operator],
  );
  log(`Collected ${money(taken)} tUSD in ${signature}`);
}

async function serveCommand(): Promise<void> {
  if (!requireIdl()) return;
  let env = loadEnv();
  // A public cluster with no operator yet: make its keys. What is still
  // missing after that is for the user to supply.
  const keysOnly = (missing: string[]) =>
    missing.every((item) => item.startsWith("OPERATOR_KEY (run") || item.startsWith("ORACLE_KEY (run"));
  if (!env.ok && keysOnly(env.missing)) {
    const keys = ensureOperatorKeys();
    log(`No operator keys yet: wrote ${keys.added.join(" and ")} to ${keys.path} (never commit this file).`);
    env = loadEnv();
  }
  if (!env.ok) {
    log("The operator service needs a chain to talk to. Either start a local validator:");
    log("  just -f ../localnet/Justfile dev");
    log("or, for a public cluster, set in .env.local (see .env.example):");
    for (const key of env.missing) log(`  - ${key}`);
    return;
  }
  let running: Running | undefined;
  const stop = () => {
    if (running === undefined) {
      // Stopped while still setting up: all there is to take back is the
      // address the stand-in published.
      publishEnv({ API_URL: "", API_PORT: "" });
      process.exit(0);
    }
    void running.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  running = await serve(env.env, { log, publish: true, autoDeploy: true, bots: botsFromEnv() });
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      return status();
    case "keygen":
      return keygen();
    case "deploy":
      return deployCommand(args[0]);
    case "pause":
      return change("Trading paused", (a) => (a.paused = true));
    case "unpause":
      return change("Trading resumed", (a) => (a.paused = false));
    case "set":
      return setCommand(args[0], args[1]);
    case "collect":
      return collectCommand(args[0]);
    case "serve":
      return serveCommand();
    case "keyfile":
      // The operator's key as the Solana CLI reads one (a JSON array), on
      // stdout: for `solana program deploy` in on-chain/Justfile. A secret.
      process.stdout.write(`${JSON.stringify([...requireEnv().operator.secretKey])}\n`);
      return;
    case "smoke": {
      loadEnv(); // for API_URL in the shared ../.env
      const url = (args[0] || process.env.API_URL || "").trim() || "http://127.0.0.1:8787";
      return smoke(url.replace(/\/+$/, ""), {
        trades: args[1] ? Number(args[1]) : undefined,
        wait: args[2] === "wait" ? true : undefined,
      });
    }
    default:
      console.error(`Unknown command: ${command}`);
      console.error(
        "Commands: status | keygen | deploy [tUSD] | pause | unpause | set <name> <value> | collect [tUSD] | serve | smoke [url] [trades] [wait]",
      );
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
