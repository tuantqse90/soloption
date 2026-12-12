// Sets or blanks keys in the project's shared ../.env, the seam the
// components find each other through. The operator service writes API_URL /
// API_PORT itself while it runs (src/service/run.ts); this is for the
// Justfiles: the local validator publishing RPC_URL, and `just clean`.
//
//   node scripts/set-env.mjs RPC_URL=http://127.0.0.1:8899
//   node scripts/set-env.mjs RPC_URL=          (blank it)
//   node scripts/set-env.mjs --clear           (blank API_URL and API_PORT)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const envPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env");
const values = new Map();
for (const arg of process.argv.slice(2)) {
  if (arg === "--clear") {
    values.set("API_URL", "");
    values.set("API_PORT", "");
    continue;
  }
  const at = arg.indexOf("=");
  if (at > 0) values.set(arg.slice(0, at), arg.slice(at + 1));
}
if (values.size === 0) process.exit(0);

const lines = existsSync(envPath) ? readFileSync(envPath, "utf-8").split("\n") : [];
const pending = new Set(values.keys());
const out = lines.map((line) => {
  const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
  if (key === undefined || !pending.has(key)) return line;
  pending.delete(key);
  return `${key}=${values.get(key)}`;
});
for (const key of pending) out.push(`${key}=${values.get(key)}`);
const text = out.join("\n").replace(/\n+$/, "");
writeFileSync(envPath, text.length > 0 ? `${text}\n` : "");
