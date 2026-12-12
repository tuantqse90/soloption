import { useEffect } from "react";

import { useAppState, useStore } from "./store/react";
import type { Route } from "./store/store";
import { Logo, Spinner } from "./ui/icons";
import { AccountScreen, HistoryScreen, VaultScreen, WalletScreen, Welcome } from "./ui/Screens";
import { Sheets } from "./ui/Sheets";
import { Notices, Shell, SimBanner } from "./ui/Shell";
import { LeadersScreen } from "./ui/Social";
import { TradeScreen } from "./ui/Trade";

const ROUTES: readonly Route[] = ["trade", "history", "leaders", "vault", "wallet", "account"];

function routeOfHash(): Route | null {
  const name = window.location.hash.replace(/^#\/?/, "");
  return (ROUTES as readonly string[]).includes(name) ? (name as Route) : null;
}

export function App() {
  const store = useStore();
  const state = useAppState();

  // The section is in the address bar, so Back and reload keep it.
  useEffect(() => {
    const onHash = () => {
      const route = routeOfHash();
      if (route && route !== store.getState().route) store.go(route);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [store]);
  useEffect(() => {
    if (state.phase !== "ready" || !state.entered) return;
    const hash = `#/${state.route}`;
    if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
  }, [state.phase, state.entered, state.route]);

  if (state.phase === "loading") {
    return (
      <div className="splash">
        <Logo size={52} />
        <Spinner size={22} />
      </div>
    );
  }
  if (state.phase === "error") {
    return (
      <div className="splash">
        <Logo size={44} />
        <p>SOLOPTION could not start: {state.error}</p>
        <button className="btn btn-primary" onClick={() => window.location.reload()}>
          Try again
        </button>
      </div>
    );
  }

  let screen;
  switch (state.route) {
    case "history":
      screen = <HistoryScreen />;
      break;
    case "leaders":
      screen = <LeadersScreen />;
      break;
    case "vault":
      screen = <VaultScreen />;
      break;
    case "wallet":
      screen = <WalletScreen />;
      break;
    case "account":
      screen = <AccountScreen />;
      break;
    default:
      screen = <TradeScreen />;
  }

  return (
    <div className={`app${state.sim ? " app-sim" : ""}`}>
      {state.sim ? <SimBanner /> : null}
      {state.entered ? <Shell>{screen}</Shell> : <Welcome />}
      <Sheets />
      <Notices />
    </div>
  );
}
