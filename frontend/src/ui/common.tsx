import { useCallback, useEffect, useState, type ReactNode } from "react";

import { shorten } from "../lib/hex";
import { COINGECKO_URL, explorerUrl, fromCoinGecko } from "../lib/links";
import { networkLabel } from "../lib/setup";
import { useAppState, useStore } from "../store/react";
import { describeError } from "../store/store";
import { WalletDeclined } from "../wallet/types";
import { IconCheck, IconClose, IconCopy, IconExternal, Spinner } from "./icons";

/** A dialog: centred card on a desktop, bottom sheet on a phone. */
export function Sheet({
  title,
  children,
  onClose,
  wide,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`sheet rise${wide ? " sheet-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <IconClose size={18} stroke={2} />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
      </div>
    </div>
  );
}

/**
 * The credit CoinGecko's data comes with: shown wherever its prices are, and
 * not at all when they are made up (the simulation) or from somewhere else.
 */
export function PriceCredit({ className = "" }: { className?: string }) {
  const { config } = useAppState();
  if (!fromCoinGecko(config?.priceSource)) return null;
  return (
    <a
      className={`credit ${className}`.trim()}
      href={COINGECKO_URL}
      target="_blank"
      rel="noreferrer"
      title="Prices come from the CoinGecko API"
    >
      Price data by <b>CoinGecko</b>
    </a>
  );
}

/** A transaction id: a link to the explorer where there is one, else copyable. */
export function TxLink({ hash }: { hash: string | null }) {
  const { config } = useAppState();
  const [copied, setCopied] = useState(false);
  if (!hash) return <span className="muted">–</span>;
  if (config?.explorer) {
    return (
      <a className="tx" href={explorerUrl(config.explorer, hash)} target="_blank" rel="noreferrer">
        {shorten(hash)} <IconExternal size={13} />
      </a>
    );
  }
  return (
    <button
      className="tx"
      title="Copy the transaction id"
      onClick={() => {
        void navigator.clipboard?.writeText(hash).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? "Copied" : shorten(hash)} <IconCopy size={13} />
    </button>
  );
}

export function CopyText({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="copy"
      title={`Copy ${label}`}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      <span>{copied ? "Copied" : shorten(text, 12, 6)}</span>
      {copied ? <IconCheck size={14} stroke={2.2} /> : <IconCopy size={14} />}
    </button>
  );
}

export type ActionStage =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "sent"; txHash: string }
  | { kind: "error"; text: string };

/** Run one wallet-signed action and follow it: working, sent, or what went wrong. */
export function useAction(): {
  stage: ActionStage;
  run: (action: () => Promise<{ txHash: string }>) => Promise<boolean>;
  reset: () => void;
} {
  const [stage, setStage] = useState<ActionStage>({ kind: "idle" });
  const run = useCallback(async (action: () => Promise<{ txHash: string }>) => {
    setStage({ kind: "working" });
    try {
      const { txHash } = await action();
      setStage({ kind: "sent", txHash });
      return true;
    } catch (err) {
      // Saying no in the wallet is not an error: go back to the form.
      setStage(err instanceof WalletDeclined ? { kind: "idle" } : { kind: "error", text: describeError(err) });
      return false;
    }
  }, []);
  const reset = useCallback(() => setStage({ kind: "idle" }), []);
  return { stage, run, reset };
}

/** What the wallet is doing while an action is being signed. */
export function Working({ text }: { text?: string }) {
  const { wallet, config } = useAppState();
  const browser = wallet?.kind === "browser";
  // A wallet that only knows mainnet cannot read a transaction of another
  // network, and some then refuse to confirm it: say what to do about it.
  const network = config?.network;
  const offMainnet = !browser && network !== undefined && network !== "mainnet";
  return (
    <div className="state">
      <div className="state-icon">
        <Spinner size={30} />
      </div>
      <div className="state-title">{browser ? "Signing in this browser" : "Waiting for your wallet"}</div>
      <div className="state-text">{text ?? (browser ? "This takes a moment." : "Approve it there.")}</div>
      {offMainnet ? (
        <div className="state-hint">
          This is {networkLabel(network)}. If your wallet cannot confirm, it has no such network: switch it to{" "}
          {network === "localnet" ? "the local validator" : "Devnet (Phantom: Testnet mode)"}, or connect the wallet in this browser instead.
        </div>
      ) : null}
    </div>
  );
}

export function ErrorNote({ text }: { text: string }) {
  return (
    <div className="note note-error" role="alert">
      {text}
    </div>
  );
}

/** `a second or two`, `about 6 seconds`: from the service's expected time to a confirmation. */
export function blockWait(ms: number | undefined): string {
  const seconds = Math.max(1, Math.round((ms ?? 1_000) / 1000));
  return seconds <= 2 ? "a second or two" : `about ${seconds} seconds`;
}

/** Money input with quick amounts. Works in text; the caller parses. */
export function AmountField({
  label,
  value,
  onChange,
  quick,
  hint,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  quick?: { label: string; value: string }[];
  hint?: ReactNode;
}) {
  return (
    <div className="field">
      <label className="field-label">
        <span>{label}</span>
        {hint ? <span className="field-hint">{hint}</span> : null}
      </label>
      <div className="amount">
        <span className="amount-sign">$</span>
        <input
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="0.00"
          aria-label={label}
          autoComplete="off"
        />
        <span className="amount-unit">USDC</span>
      </div>
      {quick ? (
        <div className="chips">
          {quick.map((q) => (
            <button key={q.label} className={`chip${q.value === value ? " chip-on" : ""}`} onClick={() => onChange(q.value)}>
              {q.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Ask the faucet for test funds; says what happened in place. */
export function FaucetButton({ compact }: { compact?: boolean }) {
  const store = useStore();
  const { config } = useAppState();
  const [state, setState] = useState<"idle" | "asking" | "sent" | "error">("idle");
  const [error, setError] = useState("");
  if (!config) return null;
  const ask = async () => {
    setState("asking");
    try {
      await store.faucet();
      setState("sent");
    } catch (err) {
      setError(describeError(err));
      setState("error");
    }
  };
  return (
    <div className="faucet">
      <button className={`btn ${compact ? "btn-ghost" : "btn-green"}`} disabled={state === "asking" || state === "sent"} onClick={() => void ask()}>
        {state === "asking" ? <Spinner /> : null}
        {state === "sent" ? "Test funds are on the way" : "Get test funds"}
      </button>
      {state === "sent" ? <div className="field-hint">They arrive in {blockWait(config.blockTimeMs)}.</div> : null}
      {state === "error" ? <ErrorNote text={error} /> : null}
    </div>
  );
}
