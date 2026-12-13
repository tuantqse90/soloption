import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";

import type { Connection } from "@solana/web3.js";

import { deployInstance, programIsDeployed } from "../deploy.js";
import {
  airdrop,
  createConnection,
  defaultParams,
  type DeploymentFile,
  lamportsOf,
  loadDeployment,
  type NetworkName,
  PACKAGE_DIR,
  saveDeployment,
  type SoloEnv,
  takeRpcUse,
} from "../node.js";
import { CoinGeckoSource } from "../oracle/coingecko.js";
import { keyPairFrom } from "../oracle/sign.js";
import { FEEDS, Oracle, type PriceSource, SimSource } from "../oracle/source.js";
import { Solo } from "../protocol/solo.js";
import { createApi } from "./api.js";
import { Bots, PERSONAS } from "./bots.js";
import { NO_LIMITS, PUBLIC_LIMITS } from "./limits.js";
import { type PayoutSchedule, scheduleFromEnv } from "./payout.js";
import { type Duration, PRICE_HISTORY_SECONDS, Service } from "./service.js";
import { createSetupApi, Setup } from "./setup.js";

// Starting the operator service: connect, make sure an instance exists (a
// local validator gets one on first start), then serve the API and keep the
// market.

const TUSD = 1_000_000n;
const SOL = 1_000_000_000n;

/**
 * The option lengths, and how long before a round ends buying into it closes.
 * A Solana transaction is in a block a second or two after it is sent, so the
 * cutoff is not there for the chain: it is there for the price. CoinGecko's
 * prices follow the market by some seconds, and nobody should buy a round
 * whose end they can already see.
 */
export const DEFAULT_DURATIONS: Duration[] = [
  { seconds: 180, cutoff: 30 },
  { seconds: 300, cutoff: 45 },
  { seconds: 900, cutoff: 60 },
];

/** A block explorer's transaction page, `{tx}` where the signature goes. */
export function explorerOf(network: NetworkName, rpcUrl: string): string {
  const base = "https://explorer.solana.com/tx/{tx}";
  if (network === "mainnet") return base;
  if (network === "localnet") return `${base}?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}`;
  return `${base}?cluster=${network}`;
}

/** `SOLO_DURATIONS="60:15,180:45"`: seconds and cutoff of each duration. */
export function parseDurations(text: string | undefined): Duration[] {
  if (!text?.trim()) return DEFAULT_DURATIONS;
  const parsed = text.split(",").map((part) => {
    const [seconds, cutoff] = part.split(":").map((n) => Number(n.trim()));
    return { seconds: seconds ?? NaN, cutoff: cutoff ?? NaN };
  });
  const ok = parsed.every(
    (d) => Number.isInteger(d.seconds) && Number.isInteger(d.cutoff) && d.cutoff > 0 && d.seconds > d.cutoff,
  );
  if (!ok) throw new Error("SOLO_DURATIONS is a list like 180:45,300:60");
  return parsed;
}

export type Link = { env: SoloEnv; connection: Connection; solo: Solo };

export function connect(env: SoloEnv): Link {
  const connection = createConnection(env);
  return { env, connection, solo: new Solo(connection) };
}

/** On a local validator: give the operator SOL when it is short. */
export async function fundOperatorOnLocalnet(link: Link): Promise<void> {
  const address = link.env.operator.publicKey;
  if ((await lamportsOf(link.connection, address)) >= 20n * SOL) return;
  await airdrop(link.connection, address, 100);
}

/** How long a local validator that has just been started may take to answer. */
const LOCALNET_START_MS = 90_000;

/**
 * Connect to a local validator and fund the operator. The validator publishes
 * its address before it answers, so a service started right after it waits
 * instead of failing on the first refused request.
 */
async function connectToLocalnet(env: SoloEnv, log: (line: string) => void): Promise<Link> {
  const deadline = Date.now() + LOCALNET_START_MS;
  const link = connect(env);
  for (let told = false; ; ) {
    try {
      await link.connection.getLatestBlockhash();
      await fundOperatorOnLocalnet(link);
      return link;
    } catch (error) {
      if (Date.now() > deadline) {
        throw new Error(
          `The local validator does not answer (${error instanceof Error ? error.message : String(error)}). ` +
            "Is it running?  just -f localnet/Justfile dev",
        );
      }
      if (!told) log("Waiting for the local validator to come up ...");
      told = true;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}

/** Create the instance, seed its vault and record it. */
export async function deploy(
  link: Link,
  options: { liquidity: bigint; log?: (line: string) => void },
): Promise<{ file: DeploymentFile; path: string }> {
  const { env, connection } = link;
  const file = await deployInstance({
    connection,
    networkName: env.networkName,
    operator: env.operator,
    oracle: keyPairFrom(env.oracleKey).publicKey,
    params: defaultParams(env.networkName),
    liquidity: options.liquidity,
    log: options.log,
  });
  // The instance is where it was, whoever asks: keep the day it was launched.
  const before = loadDeployment(env.networkName);
  if (before !== null && before.programId === file.programId && before.admin === file.admin) {
    file.deployedAt = before.deployedAt;
  }
  return { file, path: saveDeployment(file) };
}

/** What creating an instance needs in the operator's wallet: rent for its accounts, and fees. */
const DEPLOY_LAMPORTS = SOL / 20n;
const FAUCET_URL = "https://faucet.solana.com";

/** On a public cluster: wait until the operator can pay for creating the instance. */
async function waitForFunds(
  link: Link,
  log: (line: string) => void,
  onHeld: (lamports: bigint) => void = () => {},
): Promise<void> {
  const address = link.env.operator.publicKey;
  let told = 0;
  let asked = false;
  for (;;) {
    const held = await lamportsOf(link.connection, address).catch(() => 0n);
    onHeld(held);
    if (held >= DEPLOY_LAMPORTS) {
      if (told > 0) log(`${Number(held) / 1e9} SOL arrived.`);
      return;
    }
    // A test cluster may give some by itself; it often will not, and says no.
    if (!asked && link.env.networkName !== "mainnet") {
      asked = true;
      if (await airdrop(link.connection, address, 1)) continue;
    }
    if (Date.now() - told > 60_000) {
      told = Date.now();
      log(`The operator holds ${Number(held) / 1e9} SOL and needs ${Number(DEPLOY_LAMPORTS) / 1e9} to create the market.`);
      log(`Send SOL (${link.env.networkName}) to:`);
      log(`  ${address.toBase58()}`);
      log(`from the faucet: ${FAUCET_URL}`);
      log("Waiting for it to arrive ...");
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

async function choosePriceSource(env: SoloEnv, log: (line: string) => void): Promise<PriceSource> {
  const wanted = (process.env.PRICE_SOURCE ?? "").trim().toLowerCase();
  if (wanted === "sim") return new SimSource(FEEDS);
  const stream = (process.env.COINGECKO_STREAM ?? "").trim() !== "0";
  const live = new CoinGeckoSource(FEEDS, { ...env.coingecko, stream });
  if (wanted === "coingecko") return live;
  // Not chosen: live prices when they can be reached, else the simulation on
  // a local validator. A public network never runs on simulated prices by
  // accident.
  let why = "CoinGecko is unreachable";
  try {
    const got = await live.poll();
    if (got.size === FEEDS.length) return live;
    why = `CoinGecko has a price for ${got.size} of the ${FEEDS.length} markets`;
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  if (env.networkName !== "localnet") {
    throw new Error(`${why}. Set COINGECKO_API_KEY (off-chain/.env.local), or PRICE_SOURCE=sim to simulate.`);
  }
  log(`${why}: using simulated prices. Set COINGECKO_API_KEY in off-chain/.env.local for live ones.`);
  return new SimSource(FEEDS);
}

/** The API's port: `API_PORT`, else 8787. */
const apiPort = (): number => Number(process.env.API_PORT || 8787);

/**
 * Listen on the API's interface. This machine only, unless told otherwise:
 * the faucet spends the operator's funds. A hosted service sets
 * API_HOST=0.0.0.0. Returns the port taken and the address clients on this
 * machine use: the IPv4 loopback by number, since `localhost` may resolve to
 * ::1 first.
 */
async function listen(server: Server, port: number): Promise<{ url: string; port: number }> {
  const host = (process.env.API_HOST ?? "").trim() || "127.0.0.1";
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => done());
  });
  const address = server.address();
  const actual = typeof address === "object" && address !== null ? address.port : port;
  return { url: `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${actual}`, port: actual };
}

/** Write (or with empty values, blank) keys in the project's shared ../.env. */
export function publishEnv(values: Record<string, string>): void {
  const path = resolve(PACKAGE_DIR, "..", ".env");
  const lines = existsSync(path) ? readFileSync(path, "utf-8").split("\n") : [];
  const pending = new Set(Object.keys(values));
  const out = lines.map((line) => {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    if (key !== undefined && pending.has(key)) {
      pending.delete(key);
      return `${key}=${values[key]}`;
    }
    return line;
  });
  for (const key of pending) out.push(`${key}=${values[key]}`);
  const text = out.join("\n").replace(/\n+$/, "");
  writeFileSync(path, text.length > 0 ? `${text}\n` : "");
}

/** The house bots a service runs. Left out, or a count of 0 and no target: none. */
export type BotsConfig = {
  /** How many of the traders run. */
  count: number;
  /** One trade about this often, all bots together. */
  everyMs: number;
  /** The liquidity bot deposits until the vault holds this much; 0: no liquidity bot. */
  vaultTarget: bigint;
  /** The bots stand still while the operator holds less SOL (lamports) than this. */
  minOperatorLamports: bigint;
};

/**
 * The bots asked for in the environment: `BOTS` (how many trade, up to
 * eight), `BOTS_EVERY_SECONDS` (one trade about this often, default 180),
 * `BOTS_VAULT_TARGET` (USDC the liquidity bot fills the vault to) and
 * `BOTS_MIN_OPERATOR_SOL` (default 0.2). Nothing set: no bots.
 */
export function botsFromEnv(env: NodeJS.ProcessEnv = process.env): BotsConfig | undefined {
  const number = (key: string, fallback: number): number => {
    const text = (env[key] ?? "").trim();
    if (text === "") return fallback;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} is a number, 0 or more`);
    return value;
  };
  const count = Math.min(PERSONAS.length, Math.floor(number("BOTS", 0)));
  const vaultTarget = BigInt(Math.floor(number("BOTS_VAULT_TARGET", 0))) * TUSD;
  if (count === 0 && vaultTarget === 0n) return undefined;
  return {
    count,
    everyMs: Math.max(5, number("BOTS_EVERY_SECONDS", 180)) * 1000,
    vaultTarget,
    minOperatorLamports: BigInt(Math.floor(number("BOTS_MIN_OPERATOR_SOL", 0.2) * 1e9)),
  };
}

export type Running = {
  service: Service;
  oracle: Oracle;
  server: Server;
  url: string;
  stop: () => Promise<void>;
};

export type ServeOptions = {
  port?: number;
  log?: (line: string) => void;
  /** Write API_URL / API_PORT to the shared ../.env while running. */
  publish?: boolean;
  durations?: Duration[];
  priceSource?: PriceSource;
  /**
   * On a public cluster where the program has no instance yet: create one
   * (after waiting for the operator to be funded) instead of failing.
   */
  autoDeploy?: boolean;
  /** The house bots to run. Left out: none. */
  bots?: BotsConfig;
  /** What a win pays, by volume. Left out: from the environment, else the default. */
  payout?: PayoutSchedule;
  /**
   * The keeper collects the protocol's fees when the vault holds this much of
   * them (USDC units). Left out: `COLLECT_FEES_AT` (whole USDC), else 100.
   */
  collectAt?: bigint;
  /** How often the keeper runs. Left out: every second locally, every three on a cluster. */
  keepEveryMs?: number;
};

/** `COLLECT_FEES_AT`: whole USDC of fees worth a collecting transaction; 0 is never. */
export function collectAtFromEnv(env: NodeJS.ProcessEnv = process.env): bigint {
  const text = (env.COLLECT_FEES_AT ?? "").trim();
  if (text === "") return 100n * TUSD;
  if (!/^[0-9]{1,12}$/.test(text)) throw new Error("COLLECT_FEES_AT is a whole number of USDC");
  return BigInt(text) * TUSD;
}

/** Start the service on an instance that exists: API, price feed and keeper. */
export async function startService(
  link: Link,
  options: ServeOptions = {},
  /** Runs when the API is ready to listen, right before it does: whatever held its port lets go here. */
  beforeListen: () => Promise<void> = async () => {},
): Promise<Running> {
  const { env, connection, solo } = link;
  const log = options.log ?? (() => {});
  const local = env.networkName === "localnet";
  const oracleKey = keyPairFrom(env.oracleKey);
  const config = await solo.fetchConfig();
  if (config === null) throw new Error("The market is not initialised on this chain. Run `just deploy` first.");
  if (config.oracle !== oracleKey.publicKey) {
    throw new Error("ORACLE_KEY is not the oracle key this instance was created with.");
  }
  const source = options.priceSource ?? (await choosePriceSource(env, log));
  const oracle = new Oracle(source, oracleKey.secretKey, FEEDS);
  const file = loadDeployment(env.networkName);
  const launchedAt =
    file !== null && file.programId === solo.programId.toBase58() ? Date.parse(file.deployedAt) : undefined;

  const service = await Service.create({
    solo,
    connection,
    operator: env.operator,
    oracle,
    oracleKey,
    networkName: env.networkName,
    durations: options.durations ?? parseDurations(process.env.SOLO_DURATIONS),
    blockTimeMs: local ? 800 : 1_500,
    quoteHoldMs: 20_000,
    // A transaction's blockhash is good for about a minute: a wallet has most
    // of it to sign.
    walletHoldMs: 40_000,
    // A public RPC endpoint rations requests: share a read for a few seconds.
    cacheMs: local ? 0 : 3_000,
    scanMs: local ? 10_000 : 45_000,
    collectAt: options.collectAt ?? collectAtFromEnv(),
    lateAfterMs: local ? 20_000 : 60_000,
    faucet: { tusd: 1_000n * TUSD, everyMs: local ? 5_000 : 600_000 },
    limits: local ? NO_LIMITS : PUBLIC_LIMITS,
    payout: options.payout ?? scheduleFromEnv(),
    explorer: explorerOf(env.networkName, env.rpcUrl),
    launchedAt,
    statePath: resolve(PACKAGE_DIR, ".solo", `history-${env.networkName}-${solo.programId.toBase58().slice(0, 8)}.json`),
    log,
  });

  oracle.start(source instanceof SimSource ? 1_000 : 2_000, (error) =>
    log(`Price source: ${error instanceof Error ? error.message : String(error)}`),
  );
  void oracle.loadImages();
  // The chart can be dragged back through six hours; a service that has just
  // started fills them in from the source, where the source keeps a history.
  void oracle.backfill(PRICE_HISTORY_SECONDS).then((count) => {
    if (count > 0) log(`Price history: ${count} past prices from ${source.label}, for the chart.`);
  });
  let keeping = false;
  const keeper = setInterval(
    () => {
      if (keeping) return;
      keeping = true;
      service
        .keep()
        .catch((error) => log(`Keeper: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => (keeping = false));
    },
    options.keepEveryMs ?? (local ? 1_000 : 3_000),
  );

  // Say so when the RPC endpoint turns requests away: everything slows down then.
  const rpcWatch = setInterval(() => {
    const line = takeRpcUse();
    if (line !== null) log(line);
  }, 60_000);
  rpcWatch.unref?.();

  // The house bots, when asked for: players like any other, marked as bots.
  let botsTimer: ReturnType<typeof setInterval> | undefined;
  if (options.bots !== undefined) {
    const bots = new Bots({
      host: service,
      // Their keys come from the oracle's secret, hashed: the same bots after
      // every restart, and no further secret to keep.
      seed: env.oracleKey,
      ...options.bots,
      waitMs: local ? 3_000 : 8_000,
      log,
    });
    const profiles = bots.profiles();
    service.social.setBots(profiles);
    botsTimer = setInterval(
      () => void bots.step().catch((error) => log(`Bots: ${error instanceof Error ? error.message : String(error)}`)),
      local ? 1_000 : 3_000,
    );
    log(`House bots: ${profiles.map((p) => p.name).join(", ")}`);
  }

  // TRUST_PROXY=1: the service sits behind a reverse proxy or a tunnel, and the
  // caller's address is the one the proxy reports.
  const server = createApi(service, log, { trustProxy: (process.env.TRUST_PROXY ?? "").trim() === "1" });
  await beforeListen();
  const { url, port: actual } = await listen(server, options.port ?? apiPort());
  if (options.publish) publishEnv({ API_URL: url, API_PORT: String(actual) });
  log(`SOLOPTION operator service on ${url} (${env.networkName}, prices: ${source.label})`);
  log(`  program  ${solo.programId.toBase58()}`);
  log(`  vault    ${solo.vault.toBase58()}`);
  log(`  operator ${env.operator.publicKey.toBase58()} (pays every fee)`);

  return {
    service,
    oracle,
    server,
    url,
    stop: async () => {
      clearInterval(keeper);
      clearInterval(rpcWatch);
      clearInterval(botsTimer);
      oracle.stop();
      if (options.publish) publishEnv({ API_URL: "", API_PORT: "" });
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/**
 * Start the service from the environment. It serves the program's instance
 * when there is one and its oracle key is this operator's. A local validator
 * otherwise gets one created (on first start, and again after it was reset);
 * so does a public cluster with `autoDeploy`.
 */
export async function serve(env: SoloEnv, options: ServeOptions = {}): Promise<Running> {
  const log = options.log ?? (() => {});
  const local = env.networkName === "localnet";
  const link = local ? await connectToLocalnet(env, log) : connect(env);
  const { solo } = link;

  if (!(await programIsDeployed(solo))) {
    throw new Error(
      `The program ${solo.programId.toBase58()} is not on this chain. ` +
        (local
          ? "Start the local validator with it:  just -f localnet/Justfile dev"
          : "Deploy it first:  just -f on-chain/Justfile deploy"),
    );
  }
  const config = await solo.fetchConfig();
  if (config !== null) {
    if (config.oracle !== keyPairFrom(env.oracleKey).publicKey) {
      throw new Error(
        "This program's market belongs to another oracle key. A program has one market: " +
          "to run your own, build the program under your own id (on-chain/README.md) and deploy that.",
      );
    }
    return startService(link, options);
  }
  if (!local && !options.autoDeploy) {
    throw new Error("The market is not initialised on this chain. Create it first: just deploy");
  }

  log("No market on this chain yet: creating one.");
  // Until the API is there a stand-in answers on its port and says what the
  // service is waiting for (setup.ts), so the web app can open now and show
  // the address to fund.
  const setup = new Setup({
    network: env.networkName,
    address: env.operator.publicKey.toBase58(),
    needed: local ? 0n : DEPLOY_LAMPORTS,
    faucet: local ? null : FAUCET_URL,
    phase: local ? "deploying" : "funding",
  });
  const standIn = createSetupApi(setup);
  const at = await listen(standIn, options.port ?? apiPort());
  if (options.publish) publishEnv({ API_URL: at.url, API_PORT: String(at.port) });
  const letGo = async () => {
    standIn.closeAllConnections();
    await new Promise<void>((done) => standIn.close(() => done()));
  };
  try {
    if (!local) await waitForFunds(link, log, (held) => (setup.held = held));
    setup.deploy();
    const deployed = await deploy(link, {
      liquidity: 50_000n * TUSD,
      log: (line) => {
        setup.note(line);
        log(line);
      },
    });
    if (!local) log(`Recorded in ${deployed.path}`);
    // The API takes the stand-in's place on the same port, the moment it is
    // ready to listen.
    return await startService(link, { ...options, port: at.port }, letGo);
  } catch (error) {
    await letGo();
    if (options.publish) publishEnv({ API_URL: "", API_PORT: "" });
    throw error;
  }
}
