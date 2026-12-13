import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import {
  clusterApiUrl,
  Connection,
  Keypair,
  type PublicKey,
  SendTransactionError,
  type Signer,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { parse as parseDotenv } from "dotenv";

import type { CoinGeckoPlan } from "./oracle/coingecko.js";
import { generateKeyPair } from "./oracle/sign.js";
import { programError } from "./protocol/codec.js";
import type { Params } from "./protocol/solo.js";

// The Node side of the library: the environment (which chain, which keys),
// the deployment record, and sending a transaction and waiting for it. The
// protocol itself (src/protocol) has none of this in it.

/** This package's directory, whatever the working directory is. */
export const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CLUSTERS = ["devnet", "testnet", "mainnet"] as const;
export type Cluster = (typeof CLUSTERS)[number];

/** The name deployments and the API report: "localnet" for a local validator. */
export type NetworkName = Cluster | "localnet";

export type SoloEnv = {
  networkName: NetworkName;
  rpcUrl: string;
  /** The operator: pays every fee, owns the configuration, settles. */
  operator: Keypair;
  /** The oracle's Ed25519 secret key, 32 bytes hex. */
  oracleKey: string;
  coingecko: { apiKey: string; plan: CoinGeckoPlan };
};

export type EnvResult = { ok: true; env: SoloEnv } | { ok: false; missing: string[] };

const LOCAL_KEYS = resolve(PACKAGE_DIR, ".solo", "localnet-keys.json");

/** A secret key in any of the forms people keep one: base58 (64 or 32 bytes), a JSON array, or 32 bytes hex. */
export function parseSecretKey(text: string): Keypair {
  const value = text.trim();
  let bytes: Uint8Array;
  if (value.startsWith("[")) bytes = Uint8Array.from(JSON.parse(value) as number[]);
  else if (/^[0-9a-fA-F]{64}$/.test(value)) bytes = hexToBytes(value);
  else bytes = bs58.decode(value);
  if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return Keypair.fromSeed(bytes);
  throw new Error("A secret key is 32 or 64 bytes");
}

/** A keypair's secret as base58, the form `OPERATOR_KEY` is written in. */
export function secretKeyText(keypair: Keypair): string {
  return bs58.encode(keypair.secretKey);
}

/** Keys for a local validator, made once and kept out of git. */
function localKeys(): { operatorKey: string; oracleKey: string } {
  if (existsSync(LOCAL_KEYS)) return JSON.parse(readFileSync(LOCAL_KEYS, "utf-8"));
  const keys = { operatorKey: secretKeyText(Keypair.generate()), oracleKey: generateKeyPair().secretKey };
  mkdirSync(dirname(LOCAL_KEYS), { recursive: true });
  writeFileSync(LOCAL_KEYS, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
  return keys;
}

/** Give `env` the values it has none for. A blank value counts as none. */
export function fillEnv(env: NodeJS.ProcessEnv, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    if ((env[key] ?? "") === "") env[key] = value;
  }
}

/** Read the .env files into the process environment: the shared ../.env first, then secrets. */
export function readEnvFiles(): void {
  for (const file of ["../.env", ".env.local", "../.env.local", ".env"]) {
    const path = resolve(PACKAGE_DIR, file);
    if (!existsSync(path)) continue;
    fillEnv(process.env, parseDotenv(readFileSync(path)));
  }
}

/** The CoinGecko key and its plan, from the environment. No key: the keyless public API. */
export function coingeckoFromEnv(env: NodeJS.ProcessEnv = process.env): { apiKey: string; plan: CoinGeckoPlan } {
  const apiKey = (env.COINGECKO_API_KEY ?? "").trim();
  const plan = (env.COINGECKO_PLAN ?? "").trim().toLowerCase();
  if (apiKey === "") return { apiKey, plan: "none" };
  return { apiKey, plan: plan === "demo" ? "demo" : "pro" };
}

/**
 * Read the environment. Never throws: reports what is missing so callers can
 * degrade to guidance.
 *
 * - `RPC_URL` set (a local validator publishes it in ../.env) → that chain is
 *   used, as "localnet"; missing keys are made for it.
 * - `RPC_URL` blank → a public cluster: `SOLANA_NETWORK` (devnet by default),
 *   through `SOLANA_RPC_URL` when given, else the cluster's public endpoint.
 */
export function loadEnv(): EnvResult {
  readEnvFiles();
  const local = (process.env.RPC_URL ?? "").trim();
  const cluster = ((process.env.SOLANA_NETWORK ?? "").trim() || "devnet") as Cluster;
  let operatorKey = (process.env.OPERATOR_KEY ?? "").trim();
  let oracleKey = (process.env.ORACLE_KEY ?? "").trim();

  const missing: string[] = [];
  if (!local && !CLUSTERS.includes(cluster)) missing.push("SOLANA_NETWORK (one of devnet|testnet|mainnet)");
  if (local) {
    if (!operatorKey || !oracleKey) {
      const keys = localKeys();
      operatorKey ||= keys.operatorKey;
      oracleKey ||= keys.oracleKey;
    }
  } else {
    if (!operatorKey) missing.push("OPERATOR_KEY (run `just keygen` to make one)");
    if (!oracleKey) missing.push("ORACLE_KEY (run `just keygen` to make one)");
  }
  if (oracleKey && !/^[0-9a-f]{64}$/i.test(oracleKey)) missing.push("ORACLE_KEY (32 bytes hex)");
  let operator: Keypair | null = null;
  if (operatorKey) {
    try {
      operator = parseSecretKey(operatorKey);
    } catch {
      missing.push("OPERATOR_KEY (a Solana secret key: base58, a JSON array, or 32 bytes hex)");
    }
  }
  if (missing.length > 0 || operator === null) return { ok: false, missing };

  const rpcUrl =
    local ||
    (process.env.SOLANA_RPC_URL ?? "").trim() ||
    clusterApiUrl(cluster === "mainnet" ? "mainnet-beta" : cluster);
  return {
    ok: true,
    env: {
      networkName: local ? "localnet" : cluster,
      rpcUrl,
      operator,
      oracleKey: oracleKey.toLowerCase(),
      coingecko: coingeckoFromEnv(),
    },
  };
}

/** RPC endpoints to turn to when the first one says "too many requests": `SOLANA_RPC_FALLBACK_URLS`, comma separated. */
export function fallbackRpcUrls(): string[] {
  return (process.env.SOLANA_RPC_FALLBACK_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//.test(u));
}

/** What went to the RPC since the last look: requests by method, and how many were turned away. */
export type RpcUse = { methods: Map<string, number>; limited: number; rescued: number };
const rpcUse: RpcUse = { methods: new Map(), limited: 0, rescued: 0 };

/** The RPC use since the last call, as one line; null when nothing was turned away. */
export function takeRpcUse(): string | null {
  const { methods, limited, rescued } = rpcUse;
  const total = [...methods.values()].reduce((a, b) => a + b, 0);
  const line =
    limited === 0
      ? null
      : `RPC: ${limited} of ${total} request(s) turned away (429), ${rescued} answered by a fallback. ` +
        [...methods.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([m, n]) => `${m} ${n}`)
          .join(", ");
  rpcUse.methods = new Map();
  rpcUse.limited = 0;
  rpcUse.rescued = 0;
  return line;
}

function methodsOf(body: unknown): string[] {
  if (typeof body !== "string") return [];
  try {
    const parsed = JSON.parse(body) as { method?: string } | { method?: string }[];
    return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => r.method ?? "?");
  } catch {
    return [];
  }
}

/**
 * A connection that counts what it asks, and takes a request the endpoint
 * turns away (429) to the fallback endpoints at once instead of waiting.
 */
export function createConnection(env: Pick<SoloEnv, "rpcUrl">, fallbacks: string[] = fallbackRpcUrls()): Connection {
  const others = fallbacks.filter((u) => u !== env.rpcUrl);
  const counting = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    for (const method of methodsOf(init?.body)) rpcUse.methods.set(method, (rpcUse.methods.get(method) ?? 0) + 1);
    const first = await fetch(input, init);
    if (first.status !== 429) return first;
    rpcUse.limited += 1;
    for (const url of others) {
      try {
        const next = await fetch(url, init);
        if (next.ok) {
          rpcUse.rescued += 1;
          return next;
        }
      } catch {
        // That one is away too: the next.
      }
    }
    return first;
  };
  return new Connection(env.rpcUrl, { commitment: "confirmed", disableRetryOnRateLimit: false, fetch: counting as never });
}

/** The public key of the oracle's secret, as a base58 address. */
export function oraclePublicKey(oracleKey: string): string {
  return bs58.encode(ed25519.getPublicKey(hexToBytes(oracleKey)));
}

/** A fresh oracle secret, 32 bytes hex. */
export function newOracleKey(): string {
  return bytesToHex(ed25519.utils.randomPrivateKey());
}

/** Why a transaction failed, in the program's own words where it has some. */
export function describeFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const logs = error instanceof SendTransactionError ? (error.logs ?? []) : [];
  const custom = /custom program error: 0x([0-9a-f]+)/i.exec(`${text}\n${logs.join("\n")}`);
  if (custom) {
    const known = programError(parseInt(custom[1]!, 16));
    if (known) return known.message;
  }
  const said = logs.find((line) => /Error Message: /.test(line));
  if (said) return said.replace(/^.*Error Message: /, "").replace(/\.$/, "");
  if (/insufficient funds/i.test(`${text}${logs.join("")}`)) return "Not enough funds";
  return text.split("\n")[0] ?? text;
}

/** Sign, send and wait for a transaction to be confirmed. The first signer pays. */
export async function sendAndConfirm(
  connection: Connection,
  instructions: TransactionInstruction[],
  signers: Signer[],
): Promise<string> {
  const latest = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, ...latest }).add(...instructions);
  tx.sign(...signers);
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  } catch (error) {
    throw new Error(describeFailure(error));
  }
  const result = await connection.confirmTransaction({ signature, ...latest }, "confirmed");
  if (result.value.err) throw new Error(`Transaction ${signature} failed: ${JSON.stringify(result.value.err)}`);
  return signature;
}

/** SOL (in lamports) an address holds. */
export async function lamportsOf(connection: Connection, address: PublicKey): Promise<bigint> {
  return BigInt(await connection.getBalance(address, "confirmed"));
}

/** On a local validator, or where a cluster's faucet answers: ask for SOL. Says whether it came. */
export async function airdrop(connection: Connection, to: PublicKey, sol: number): Promise<boolean> {
  try {
    const signature = await connection.requestAirdrop(to, Math.round(sol * 1e9));
    const latest = await connection.getLatestBlockhash("confirmed");
    const result = await connection.confirmTransaction({ signature, ...latest }, "confirmed");
    return result.value.err === null;
  } catch {
    return false;
  }
}

/**
 * Make the operator's keys where there are none: `OPERATOR_KEY` and
 * `ORACLE_KEY` in the gitignored .env.local. Keys that are there are kept.
 */
export function ensureOperatorKeys(): { path: string; added: string[]; operator: string; oracle: string } {
  readEnvFiles();
  const path = resolve(PACKAGE_DIR, ".env.local");
  const added: string[] = [];
  let operatorKey = (process.env.OPERATOR_KEY ?? "").trim();
  let oracleKey = (process.env.ORACLE_KEY ?? "").trim();
  const lines: string[] = [];
  if (operatorKey === "") {
    operatorKey = secretKeyText(Keypair.generate());
    lines.push(`OPERATOR_KEY=${operatorKey}`);
    added.push("OPERATOR_KEY");
  }
  if (oracleKey === "") {
    oracleKey = newOracleKey();
    lines.push(`ORACLE_KEY=${oracleKey}`);
    added.push("ORACLE_KEY");
  }
  if (lines.length > 0) {
    const before = existsSync(path) ? readFileSync(path, "utf-8").replace(/\n*$/, "\n") : "";
    writeFileSync(path, `${before}${lines.join("\n")}\n`, { mode: 0o600 });
    process.env.OPERATOR_KEY = operatorKey;
    process.env.ORACLE_KEY = oracleKey;
  }
  return {
    path,
    added,
    operator: parseSecretKey(operatorKey).publicKey.toBase58(),
    oracle: oraclePublicKey(oracleKey),
  };
}

// ----------------------------------------------------------- deployments

/** What is recorded of an instance: enough to find it and to know whose it is. */
export type DeploymentFile = {
  network: NetworkName;
  programId: string;
  admin: string;
  oracle: string;
  stableMint: string;
  deployedAt: string;
};

export function deploymentPath(network: NetworkName, own = false): string {
  return resolve(PACKAGE_DIR, "deployments", `${network}${own ? ".local" : ""}.json`);
}

/** The recorded instance of a network: your own (`*.local.json`) before the project's. */
export function loadDeployment(network: NetworkName): DeploymentFile | null {
  for (const path of [deploymentPath(network, true), deploymentPath(network)]) {
    if (!existsSync(path)) continue;
    try {
      return JSON.parse(readFileSync(path, "utf-8")) as DeploymentFile;
    } catch {
      // An unreadable record is no record.
    }
  }
  return null;
}

export function saveDeployment(file: DeploymentFile, own = false): string {
  const path = deploymentPath(file.network, own);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
  return path;
}

// ------------------------------------------------------------ parameters

/** `PROTOCOL_FEE_BPS`: the fee a new instance starts with; 50 (0.5%) when not set. */
export function protocolFeeFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const text = (env.PROTOCOL_FEE_BPS ?? "").trim();
  if (text === "") return 50;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0 || value > 200) throw new Error("PROTOCOL_FEE_BPS is a whole number, 0 to 200");
  return value;
}

/** The parameters a new instance starts with. */
export function defaultParams(name: NetworkName): Params {
  const local = name === "localnet";
  return {
    payoutMinBps: 7_000,
    payoutMaxBps: 9_500,
    minStake: 1_000_000n,
    maxStake: 1_000_000_000n,
    maxExposureBps: 2_500,
    minLeadMs: 20_000,
    // The longest option. On a public network it is shorter than the notice
    // a withdrawal gives, so every position that was open when a liquidity
    // provider asked to leave has ended before they are paid.
    maxDurationMs: local ? 3_600_000 : 1_200_000,
    // How far a quote's time may be from the chain's clock when its trade
    // lands: the time a wallet has to sign, and the clock's own drift.
    maxQuoteAgeMs: 90_000,
    // A position the oracle never priced is refunded without a signature, so
    // the wait before that is what the oracle and the keeper are given to
    // close it properly. On a local validator one minute is enough to try the
    // refund path.
    refundDelayMs: local ? 60_000 : 3_600_000,
    // Leaving the vault takes half an hour's notice; locally, long enough to
    // try paying early.
    withdrawDelayMs: local ? 20_000 : 1_800_000,
    autoPayMaxBps: 100,
    protocolFeeBps: protocolFeeFromEnv(),
  };
}
