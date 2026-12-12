import type { SimService } from "./api/sim";
import type { Store } from "./store/store";
import { createTradingKey } from "./wallet/browser";

// `?demo=<state>` puts the simulation into a ready-made state, so a screen
// that needs several steps can be opened (and photographed) directly. It only
// exists on the simulation: main.tsx never calls it with a real service.
//
//   welcome                 the landing page
//   trade                   funded, one tap on, one trade on chain, three sending
//   onetap                  funded wallet, the one tap setup sheet open
//   confirm                 one tap off, the confirm sheet open
//   receipt                 the details of a finished trade
//   deposit | withdraw | positions | markets | connect
//   vault | wallet | account | history

export async function runDemo(name: string, store: Store, sim: SimService): Promise<void> {
  // The first two start without a wallet, whatever this browser connected before.
  if (name === "welcome" || name === "connect") store.disconnect();
  if (name === "welcome") return;
  if (name === "connect") {
    store.enter();
    store.open({ kind: "connect" });
    return;
  }
  await store.connectBrowser();
  const wallet = store.getState().wallet;
  if (!wallet) return;
  const fresh = name === "onetap" || name === "confirm";
  if (fresh) sim.seedDemo(wallet.address, null);
  else {
    const key = createTradingKey(store.storage, wallet.owner, store.now() + 7 * 86_400_000);
    sim.seedDemo(wallet.address, { key: key.vkey, expiry: key.expiry });
  }
  await store.refresh();
  switch (name) {
    case "onetap":
      store.open({ kind: "onetap" });
      break;
    case "confirm":
      store.open({ kind: "confirm", side: "higher" });
      break;
    case "receipt": {
      const first = store.getState().closed[0];
      if (first) store.open({ kind: "receipt", id: first.id });
      break;
    }
    case "deposit":
    case "withdraw":
    case "positions":
    case "markets":
      store.open({ kind: name });
      break;
    case "vault":
    case "wallet":
    case "account":
    case "history":
      store.go(name);
      break;
    default:
      break;
  }
}
