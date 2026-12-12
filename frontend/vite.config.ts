import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The operator service's URL: VITE_API_URL when the launcher (scripts/dev.mjs)
// or the shell sets it, else API_URL from the project's shared ../.env, else
// the service's default port. The dev and preview servers proxy /v1 to it, so
// the browser needs no CORS in development.
const here = dirname(fileURLToPath(import.meta.url));

function rootEnv(key: string): string {
  const path = resolve(here, "..", ".env");
  if (!existsSync(path)) return "";
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match && match[1] === key) return (match[2] ?? "").trim();
  }
  return "";
}

const target = (process.env.VITE_API_URL || rootEnv("API_URL") || "http://127.0.0.1:8787").replace(/\/+$/, "");
const proxy = { "/v1": { target, changeOrigin: true } };

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 5173, proxy },
  build: { target: "es2022", sourcemap: false },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
