import "@fontsource/roboto/300.css";
import "@fontsource/roboto/400.css";
import "@fontsource/roboto/500.css";
import "@fontsource/roboto/700.css";
import "./styles.css";

import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { HttpClient } from "./api/http";
import { SimService } from "./api/sim";
import type { ApiClient } from "./api/types";
import { App } from "./App";
import { runDemo } from "./demo";
import { setupOf } from "./lib/setup";
import { browserStore } from "./lib/storage";
import { StoreProvider } from "./store/react";
import { Store } from "./store/store";
import { SetupScreen } from "./ui/Setup";

/**
 * The operator service when one answers, else the built-in simulation.
 *
 * In development the service is reached through the dev server's /v1 proxy
 * (same origin). A production build calls VITE_API_URL directly when it is
 * set, else its own origin.
 *
 * A service that answers but is still setting up its instance (a first run on
 * a public network: its wallet waits for funds, then it deploys) is waited
 * for, on a page that shows what it is waiting for.
 */
async function pickClient(root: Root): Promise<ApiClient> {
  const query = new URLSearchParams(window.location.search);
  const forced = import.meta.env.VITE_SIM === "1" || query.has("sim") || query.has("demo");
  if (!forced) {
    const base = import.meta.env.DEV ? "" : ((import.meta.env.VITE_API_URL as string | undefined) ?? "");
    const http = new HttpClient(base);
    try {
      const health = await http.health();
      if (health.ok === true) return http;
      const setup = setupOf(health);
      if (setup !== null) {
        await new Promise<void>((ready) => {
          root.render(
            <StrictMode>
              <SetupScreen api={http} network={health.network} first={setup} onReady={ready} />
            </StrictMode>,
          );
        });
        return http;
      }
    } catch {
      // No service: fall through to the simulation.
    }
  }
  const sim = new SimService({ failRate: 0.02, rebuildRate: 0, latencyMs: 90, blockTimeMs: 1200, crowd: true });
  sim.start();
  return sim;
}

async function main(): Promise<void> {
  const root = createRoot(document.getElementById("root")!);
  const api = await pickClient(root);
  const storage = browserStore();
  const store = new Store({ api, storage });
  root.render(
    <StrictMode>
      <StoreProvider value={store}>
        <App />
      </StoreProvider>
    </StrictMode>,
  );
  await store.init();
  // ?demo=<state>: a ready-made state of the simulation, for screenshots.
  const demo = new URLSearchParams(window.location.search).get("demo");
  if (demo && api instanceof SimService) await runDemo(demo, store, api);
}

void main();
