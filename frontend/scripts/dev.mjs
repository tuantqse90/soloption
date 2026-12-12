// `just dev`: the SOLOPTION app in one command.
//
//   1. Read API_URL from the project's shared ../.env (default
//      http://127.0.0.1:8787).
//   2. If no operator service answers GET /v1/health there, start one through
//      its own entry point (`just -f ../off-chain/Justfile dev`) and wait
//      until it answers. Its output is shown here. ../.env is re-read while
//      waiting: the service writes its URL there when it starts. If it stops
//      without answering, step 3 runs without it.
//      A service answers before it is ready: the first time it deploys the
//      protocol (a few seconds on a local validator; on Devnet it first waits
//      for you to fund its wallet), and says so in its health answer. That is enough to go on: the web UI shows what it waits for.
//   3. Start the web UI (Vite) with VITE_API_URL set. With no service, the UI
//      runs on its built-in simulation and says so on screen.
//
//   node scripts/dev.mjs --sim     skip steps 1 and 2: simulation only
//
// Both children stop when this launcher stops.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const frontend = resolve(here, "..");
const root = resolve(frontend, "..");
const DEFAULT_API = "http://127.0.0.1:8787";
const simOnly = process.argv.includes("--sim");

/** Minimal .env reader: `KEY=value` lines, last wins, no interpolation. */
function readEnv(path) {
  const env = {};
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) env[match[1]] = match[2].trim();
  }
  return env;
}

function apiUrl() {
  const fromEnv = (process.env.API_URL ?? readEnv(resolve(root, ".env")).API_URL ?? "").trim();
  return (fromEnv || DEFAULT_API).replace(/\/+$/, "");
}

/**
 * Who answers at `url`: "ready" (the API is there), "setup" (a service that
 * is still setting up its instance and says what it waits for), or null.
 */
async function probe(url) {
  try {
    const res = await fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const body = await res.json();
    if (body?.ok === true) return "ready";
    return body?.ok === false && typeof body.setup === "object" && body.setup !== null ? "setup" : null;
  } catch {
    return null;
  }
}

const children = [];

function prefixed(stream, prefix, out) {
  let rest = "";
  stream.setEncoding("utf-8");
  stream.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) out.write(`${prefix}${line}\n`);
  });
  stream.on("end", () => {
    if (rest) out.write(`${prefix}${rest}\n`);
  });
}

function stopAll() {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    // Each child leads its own process group (detached), so the signal also
    // reaches what it started: `just` runs npm, which runs node.
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
    }
  }
}

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  stopAll();
  setTimeout(() => process.exit(code), 400).unref();
}
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
process.on("exit", stopAll);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start the operator service and wait until it answers. Returns its URL and state, or null. */
async function startService() {
  const justfile = resolve(root, "off-chain", "Justfile");
  if (!existsSync(justfile)) {
    console.log("• No off-chain component here, so no operator service to start.");
    return null;
  }
  if (spawnSync("just", ["--version"], { stdio: "ignore" }).status !== 0) {
    console.log("• `just` is not installed, so the operator service was not started.");
    return null;
  }
  const hasDev = spawnSync("just", ["-f", justfile, "--show", "dev"], { stdio: "ignore" }).status === 0;
  if (!hasDev) {
    console.log("• The off-chain component has no `dev` target, so no operator service was started.");
    return null;
  }

  console.log("Starting the operator service: just -f ../off-chain/Justfile dev");
  const service = spawn("just", ["-f", justfile, "dev"], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(service);
  prefixed(service.stdout, "[service] ", process.stdout);
  prefixed(service.stderr, "[service] ", process.stderr);
  let exited = false;
  service.on("exit", (code, signal) => {
    exited = true;
    if (!stopping) console.log(`[service] stopped (${signal ?? `exit ${code}`}).`);
  });

  // No deadline: the service says what it is doing, and what it is waiting
  // for. It is over when the service answers or its process ends.
  let lastNote = Date.now();
  while (!exited && !stopping) {
    const url = apiUrl();
    const state = await probe(url);
    if (state) return { url, state };
    if (Date.now() - lastNote > 60_000) {
      lastNote = Date.now();
      console.log("Still waiting for the operator service to come up (Ctrl-C to stop) ...");
    }
    await wait(2000);
  }
  return null;
}

async function main() {
  let url = null;
  if (simOnly) {
    console.log("Simulation only: no operator service is contacted.");
  } else {
    const configured = apiUrl();
    let state = await probe(configured);
    if (state) {
      url = configured;
      console.log(`Operator service found at ${url}.`);
    } else {
      const started = await startService();
      if (stopping) return;
      if (started) {
        ({ url, state } = started);
        if (state === "ready") console.log(`Operator service is up at ${url}.`);
      }
    }
    if (state === "setup") {
      console.log("");
      console.log("The operator service is still setting up its instance. The app opens now and");
      console.log("shows what it is waiting for; it carries on by itself when the service is ready.");
      console.log("");
    }
    if (!url) {
      console.log("");
      console.log("No operator service is reachable. The app will run on its built-in SIMULATION:");
      console.log("prices, balances and trades are made up and nothing touches a chain.");
      console.log("For the real thing, start the operator service (`just -f off-chain/Justfile dev`):");
      console.log("it runs against a local validator, or against Solana Devnet as the project's");
      console.log(".env.example describes. Then run this command again.");
      console.log("Or point the app at a service that is already running somewhere:");
      console.log("  API_URL=https://your-service.example just frontend");
      console.log("");
    }
  }

  const vite = resolve(frontend, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(vite)) {
    console.error("Vite is not installed. Run `npm install` in frontend/ (or use `just dev`).");
    shutdown(1);
    return;
  }
  const env = { ...process.env };
  if (url) {
    env.VITE_API_URL = url;
    delete env.VITE_SIM;
  } else {
    delete env.VITE_API_URL;
    env.VITE_SIM = "1";
  }
  const ui = spawn(process.execPath, [vite, "--port", "5173", "--host", "localhost"], {
    cwd: frontend,
    env,
    stdio: "inherit",
    detached: true,
  });
  children.push(ui);
  ui.on("exit", (code) => shutdown(code ?? 0));
}

main().catch((err) => {
  console.error(err);
  shutdown(1);
});
