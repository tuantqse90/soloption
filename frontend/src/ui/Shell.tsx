import { useEffect, useRef, type ReactNode } from "react";

import { clock, durationLabel } from "../lib/grid";
import { toBig, usd } from "../lib/money";
import { percent } from "../lib/payout";
import { useAppState, useLive, useNow, usePhone, useStore } from "../store/react";
import { priceSourceText, type Route } from "../store/store";
import { Coin, IconChart, IconChevron, IconCoins, IconHistory, IconMenu, IconPortfolio, IconTrophy, IconUser, IconVault, IconWallet, Logo, Wordmark } from "./icons";
import { PriceCredit } from "./common";
import { Avatar } from "./Social";
import { Spark } from "./Screens";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const RAIL: { route: Route; label: string; icon: typeof IconChart }[] = [
  { route: "trade", label: "Trade", icon: IconChart },
  { route: "history", label: "History", icon: IconHistory },
  { route: "leaders", label: "Leaders", icon: IconTrophy },
  { route: "vault", label: "Vault", icon: IconVault },
  { route: "wallet", label: "Wallet", icon: IconWallet },
  { route: "account", label: "Account", icon: IconUser },
];

/** What is shown as the balance: wallet plus trading account. */
function useBalance(): { total: bigint; label: string } {
  const { balance } = useAppState();
  return { total: toBig(balance?.wallet?.tusd) + toBig(balance?.account.tusd), label: "Balance" };
}

function FeedTabs() {
  const store = useStore();
  const { config, feed, duration, route } = useAppState();
  const row = useRef<HTMLDivElement>(null);
  useLive(1);
  // More markets than fit: the row scrolls, and the one in view is kept in sight.
  useEffect(() => {
    row.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [feed, config?.feeds.length]);
  if (!config) return null;
  return (
    <div className="tabs" role="tablist" aria-label="Markets" ref={row}>
      {config.feeds.map((f) => (
        <button
          key={f.id}
          role="tab"
          aria-selected={f.id === feed}
          className={`tab${f.id === feed && route === "trade" ? " tab-on" : ""}`}
          onClick={() => {
            store.setFeed(f.id);
            if (route !== "trade") store.go("trade");
          }}
        >
          <Coin symbol={f.id} size={24} />
          <span className="tab-text">
            <b>{f.id}</b>
            <span>
              {durationLabel(duration)} <i>+{percent(f.payoutBps)}%</i>
            </span>
          </span>
          <Spark feed={f.id} />
        </button>
      ))}
    </div>
  );
}

function Header() {
  const store = useStore();
  const { wallet, social } = useAppState();
  const { total, label } = useBalance();
  return (
    <header className="top">
      <button className="brand" onClick={() => store.go("trade")} aria-label="SOLOPTION home">
        <Logo size={28} /> <Wordmark />
      </button>
      <FeedTabs />
      <span className="grow" />
      {wallet ? (
        <>
          <button
            className="avatar q"
            onClick={() => store.open({ kind: "profile" })}
            aria-label={social?.you ? `Your profile: ${social.you.name}` : "Your profile"}
            title={social?.you?.name}
          >
            {social?.you ? <Avatar player={social.you} size={40} /> : <IconUser size={20} />}
          </button>
          <button className="balance q" onClick={() => store.go("wallet")}>
            <span>{label}</span>
            <b>
              {usd(total)} <IconChevron size={15} stroke={2} />
            </b>
          </button>
          <button className="btn btn-outline btn-deposit" onClick={() => store.open({ kind: "deposit" })}>
            <IconCoins size={20} /> Deposit
          </button>
        </>
      ) : (
        <button className="btn btn-outline btn-deposit" onClick={() => store.open({ kind: "connect" })}>
          Connect wallet
        </button>
      )}
    </header>
  );
}

function PhoneHeader() {
  const store = useStore();
  const { wallet, positions, inFlight, route } = useAppState();
  const { total, label } = useBalance();
  const count = positions.length + inFlight;
  return (
    <>
      <header className="ptop">
        <button className="icon-btn" onClick={() => store.open({ kind: "menu" })} aria-label="Menu">
          <IconMenu size={22} />
        </button>
        {wallet ? (
          <button className="balance" onClick={() => store.go("wallet")}>
            <span>{label}</span>
            <b>
              {usd(total)} <IconChevron size={14} stroke={2} />
            </b>
          </button>
        ) : (
          <button className="brand" onClick={() => store.go("trade")}>
            <Logo size={24} /> <Wordmark />
          </button>
        )}
        <span className="grow" />
        {wallet ? (
          <>
            <button className="icon-btn badge-btn" onClick={() => store.open({ kind: "positions" })} aria-label={`Open trades: ${count}`}>
              <IconPortfolio size={22} />
              {count > 0 ? <span className="badge">{count}</span> : null}
            </button>
            <button className="btn btn-outline btn-small" onClick={() => store.open({ kind: "deposit" })}>
              Deposit
            </button>
          </>
        ) : (
          <button className="btn btn-outline btn-small" onClick={() => store.open({ kind: "connect" })}>
            Connect
          </button>
        )}
      </header>
      {route === "trade" ? <PhoneFeeds /> : null}
    </>
  );
}

function PhoneFeeds() {
  const store = useStore();
  const { config, feed, duration } = useAppState();
  if (!config) return null;
  return (
    <div className="pfeeds" role="tablist" aria-label="Markets">
      {config.feeds.map((f) => (
        <button key={f.id} role="tab" aria-selected={f.id === feed} className={`pfeed${f.id === feed ? " pfeed-on" : ""}`} onClick={() => store.setFeed(f.id)}>
          <Coin symbol={f.id} size={22} />
          <span>
            <b>{f.id}</b>
            <small>{durationLabel(duration)}</small>
          </span>
        </button>
      ))}
    </div>
  );
}

function Rail() {
  const store = useStore();
  const { route } = useAppState();
  return (
    <nav className="rail" aria-label="Sections">
      {RAIL.map((item) => (
        <button key={item.route} className={`rail-item q${item.route === route ? " rail-on" : ""}`} onClick={() => store.go(item.route)}>
          <item.icon size={22} />
          <span>{item.label}</span>
        </button>
      ))}
    </nav>
  );
}

function Footer() {
  const { sim, online, config } = useAppState();
  const now = useNow(1000);
  const date = new Date(now);
  const offset = -date.getTimezoneOffset() / 60;
  return (
    <footer className="foot">
      <span className={`dot${online ? " dot-on" : ""}`} aria-hidden="true" />
      <span>{online || sim ? `${priceSourceText(config, sim)}, locked when you tap` : "Reconnecting to the price feed"}</span>
      <PriceCredit />
      <span className="grow" />
      <span className="foot-net">{sim ? "Simulation" : config?.network}</span>
      <span>
        Current time{" "}
        <b>
          {date.getDate()} {MONTHS[date.getMonth()]}, {clock(now, true)}
        </b>{" "}
        (UTC{offset >= 0 ? "+" : ""}
        {offset})
      </span>
    </footer>
  );
}

/** The frame around every screen but the welcome one. */
export function Shell({ children }: { children: ReactNode }) {
  const phone = usePhone();
  if (phone) {
    return (
      <div className="pshell">
        <PhoneHeader />
        <main className="pmain">{children}</main>
      </div>
    );
  }
  return (
    <div className="shell">
      <Header />
      <div className="mid">
        <Rail />
        <main className="main">{children}</main>
      </div>
      <Footer />
    </div>
  );
}

export function SimBanner() {
  return (
    <div className="sim-banner" role="status">
      <span>
        <b>Simulation.</b> Not connected to a chain.<span className="sim-more"> Prices, balances and trades here are made up.</span>
      </span>
      <button className="link" onClick={() => window.location.reload()}>
        Try to connect again
      </button>
    </div>
  );
}

export function Notices() {
  const store = useStore();
  const { notices } = useAppState();
  if (notices.length === 0) return null;
  return (
    <div className="notices" aria-live="polite">
      {notices.map((n) => (
        <button key={n.id} className={`notice notice-${n.tone} rise`} onClick={() => store.dismiss(n.id)}>
          <b>{n.title}</b>
          {n.text ? <span>{n.text}</span> : null}
        </button>
      ))}
    </div>
  );
}
