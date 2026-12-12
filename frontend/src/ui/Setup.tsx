import { useEffect, useState } from "react";

import type { ApiClient, Setup } from "../api/types";
import { fundedShare, networkLabel, untilReady, wholeSol } from "../lib/setup";
import { IconCheck, IconCopy, IconExternal, Logo, Spinner, Wordmark } from "./icons";

// Shown in place of the app while the operator service sets up its instance:
// on a first run on a public network its wallet has to be funded, and the
// deployment then takes a moment. The service says where that stands
// (GET /v1/health); this page shows it and steps aside when the API is there.

/** How often the service is asked. It looks at its wallet every ten seconds. */
const ASK_EVERY_MS = 3000;

function CopyAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn btn-primary"
      onClick={() => {
        void navigator.clipboard?.writeText(address).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        });
      }}
    >
      {copied ? <IconCheck size={16} stroke={2.2} /> : <IconCopy size={16} />}
      {copied ? "Copied" : "Copy the address"}
    </button>
  );
}

function Funding({ setup, network }: { setup: Setup; network: string }) {
  const needed = wholeSol(setup.needed);
  const share = fundedShare(setup);
  return (
    <>
      <h1>One step before the first trade</h1>
      <p className="setup-lead">
        This copy of SOLOPTION runs an instance of its own on {networkLabel(network)}. The operator wallet of its
        service pays for the deployment, and needs {needed} test SOL for it.
      </p>
      <ol className="setup-steps">
        <li className="now">
          <b>Send {needed} test SOL to the operator wallet</b>
          <code className="setup-address">{setup.address}</code>
          <div className="setup-actions">
            <CopyAddress address={setup.address} />
            {setup.faucet !== null ? (
              <a className="btn btn-ghost" href={setup.faucet} target="_blank" rel="noreferrer">
                Open the faucet <IconExternal size={15} />
              </a>
            ) : null}
          </div>
          <div
            className="setup-meter"
            role="progressbar"
            aria-label="Test SOL arrived"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(share * 100)}
          >
            <span style={{ width: `${Math.round(share * 100)}%` }} />
          </div>
          <span className="setup-note">
            {wholeSol(setup.held)} of {needed} SOL has arrived. The service looks every ten seconds.
            {setup.faucet !== null ? ` In the faucet, choose ${network}.` : ""}
          </span>
        </li>
        <li>
          <b>The instance is deployed</b>
          <span className="setup-note">
            Under a minute: the program's settings, the test stablecoin, and a vault with its first liquidity.
          </span>
        </li>
        <li>
          <b>The app opens here</b>
          <span className="setup-note">By itself, with nothing to reload.</span>
        </li>
      </ol>
    </>
  );
}

function Deploying({ setup, network }: { setup: Setup; network: string }) {
  return (
    <>
      <h1>Deploying your instance</h1>
      <p className="setup-lead">
        The program's settings, the test stablecoin and a vault with its first liquidity are going on chain on{" "}
        {networkLabel(network)}. Under a minute. The app opens here
        by itself.
      </p>
      {setup.log.length > 0 ? (
        <ul className="setup-log">
          {setup.log.map((line, index) => (
            <li key={`${index}-${line}`}>
              <IconCheck size={14} stroke={2.2} /> <span>{line}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="setup-current">
        <Spinner size={18} /> <span>{setup.doing || "Working on the next step"}</span>
      </div>
    </>
  );
}

export function SetupScreen({
  api,
  network,
  first,
  onReady,
}: {
  api: Pick<ApiClient, "health">;
  network: string;
  first: Setup;
  onReady: () => void;
}) {
  const [setup, setSetup] = useState(first);
  const [answering, setAnswering] = useState(true);

  useEffect(() => {
    const watch = { stopped: false };
    void untilReady(
      api,
      (next) => {
        setAnswering(next !== null);
        if (next !== null) setSetup(next);
      },
      { everyMs: ASK_EVERY_MS, watch },
    ).then((ready) => {
      if (ready) onReady();
    });
    return () => {
      watch.stopped = true;
    };
  }, [api, onReady]);

  return (
    <div className="setup dots">
      <header className="welcome-bar">
        <span className="brand">
          <Logo size={28} /> <Wordmark />
        </span>
        <span className="setup-network">{networkLabel(network)}</span>
      </header>
      <main className="setup-main">
        <section className="setup-card rise" aria-live="polite">
          {setup.phase === "funding" ? (
            <Funding setup={setup} network={network} />
          ) : (
            <Deploying setup={setup} network={network} />
          )}
          {answering ? null : (
            <p className="setup-away">The service is not answering at the moment. Still asking.</p>
          )}
        </section>
        <p className="setup-aside">
          Rather not wait? <a href="?sim">Open the built-in simulation</a>: made-up prices and balances, nothing on a
          chain.
        </p>
      </main>
    </div>
  );
}
