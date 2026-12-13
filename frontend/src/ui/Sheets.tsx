import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { BuildResponse, Position, Side } from "../api/types";
import { clock, countdown, dayTime, durationLabel } from "../lib/grid";
import { shorten } from "../lib/hex";
import { INDICATOR_FIELDS, INDICATOR_INFO } from "../lib/indicators";
import { exactAmount, formatPrice, mulBps, parseAmount, sol, toBig, usd, usdShort } from "../lib/money";
import { percent } from "../lib/payout";
import { networkLabel } from "../lib/setup";
import { useAppState, useLive, useNow, useStore } from "../store/react";
import { isQuoteExpired } from "../api/types";
import { describeError, priceSourceText, type Route } from "../store/store";
import { externalWallets, FEATURED, walletRegistry } from "../wallet/solana";
import { WalletDeclined } from "../wallet/types";
import { AmountField, blockWait, ErrorNote, PriceCredit, FaucetButton, Sheet, TxLink, useAction, Working } from "./common";
import {
  Coin,
  IconArrowDown,
  IconArrowUp,
  IconBolt,
  IconChart,
  IconCheck,
  IconClose,
  IconHistory,
  IconShield,
  IconTrophy,
  IconUser,
  IconVault,
  IconWallet,
  Logo,
  Wordmark,
  Spinner,
} from "./icons";
import { ProfileSheet } from "./Social";
import { ClosedList, outcome, PositionList } from "./Trade";

/** Whichever sheet the store says is open. */
export function Sheets() {
  const { sheet } = useAppState();
  const store = useStore();
  const close = useCallback(() => store.closeSheet(), [store]);
  if (!sheet) return null;
  switch (sheet.kind) {
    case "connect":
      return <ConnectSheet onClose={close} />;
    case "onetap":
      return <OneTapSheet onClose={close} />;
    case "deposit":
      return <DepositSheet onClose={close} />;
    case "withdraw":
      return <WithdrawSheet onClose={close} />;
    case "confirm":
      return <ConfirmSheet side={sheet.side} onClose={close} />;
    case "receipt":
      return <ReceiptSheet id={sheet.id} onClose={close} />;
    case "markets":
      return <MarketsSheet onClose={close} />;
    case "indicators":
      return <IndicatorsSheet onClose={close} />;
    case "positions":
      return <PositionsSheet onClose={close} />;
    case "menu":
      return <MenuSheet onClose={close} />;
    case "profile":
      return <ProfileSheet onClose={close} />;
  }
}

// ---------------------------------------------------------------- connect

export function WalletChoices({ onDone }: { onDone?: () => void }) {
  const store = useStore();
  const { sim, config } = useAppState();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Wallets announce themselves as they load: the list follows them.
  const registry = useMemo(() => walletRegistry(), []);
  const installed = useSyncExternalStore(
    (changed) => registry.subscribe(changed),
    () => registry.installed(),
    () => registry.installed(),
  );
  const missing = FEATURED.filter((f) => !installed.some((w) => w.id === f.id));
  const network = networkLabel(config?.network ?? "devnet");
  const external = externalWallets(config?.network, sim);

  const connect = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      if (id === "browser") await store.connectBrowser();
      else await store.connectWallet(id);
      onDone?.();
    } catch (err) {
      if (!(err instanceof WalletDeclined)) setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="choices">
      <button className="choice choice-main q" disabled={busy !== null} onClick={() => void connect("browser")}>
        <span className="choice-icon">
          <Logo size={30} />
        </span>
        <span className="choice-text">
          <b>Wallet in this browser</b>
          <span>Makes a Solana wallet here, nothing to install. Its key stays in this browser: use it for test funds only.</span>
        </span>
        {busy === "browser" ? <Spinner /> : null}
      </button>
      {external ? (
        <>
          <div className="or">
            <span>or your own wallet</span>
          </div>
          {installed.map((w) => (
            <button key={w.id} className="choice q" disabled={busy !== null || sim} onClick={() => void connect(w.id)}>
              <span className="choice-icon">
                {w.icon ? <img src={w.icon} alt="" width={28} height={28} /> : <IconWallet size={24} />}
              </span>
              <span className="choice-text">
                <b>{w.name}</b>
                <span>{sim ? "Not used in the simulation" : `On ${network}`}</span>
              </span>
              {busy === w.id ? <Spinner /> : null}
            </button>
          ))}
          {missing.map((w) => (
            <div key={w.id} className="choice choice-off">
              <span className="choice-icon">
                <IconWallet size={24} />
              </span>
              <span className="choice-text">
                <b>{w.name}</b>
                <span>Not installed in this browser</span>
              </span>
            </div>
          ))}
        </>
      ) : null}
      {error ? <ErrorNote text={error} /> : null}
    </div>
  );
}

function ConnectSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { wallet, balance } = useAppState();
  const [connected, setConnected] = useState(false);
  if (connected && wallet) {
    const empty = toBig(balance?.wallet?.tusd) === 0n && toBig(balance?.account.tusd) === 0n;
    return (
      <Sheet title="You're in" onClose={onClose}>
        <div className="state">
          <div className="state-icon state-ok">
            <IconCheck size={30} stroke={2.4} />
          </div>
          <div className="state-title">{wallet.name}</div>
          <div className="state-text mono">{shorten(wallet.address, 12, 6)}</div>
        </div>
        {empty ? (
          <>
            <p className="lead">This wallet has no USDC yet. Test funds are free.</p>
            <FaucetButton />
          </>
        ) : null}
        <button className="btn btn-primary" onClick={() => store.open({ kind: "onetap" })}>
          <IconBolt size={16} stroke={2} /> Turn on one tap
        </button>
        <button className="btn btn-ghost" onClick={onClose}>
          Start trading
        </button>
      </Sheet>
    );
  }
  return (
    <Sheet title="Connect wallet" onClose={onClose}>
      <WalletChoices onDone={() => setConnected(true)} />
    </Sheet>
  );
}

// ---------------------------------------------------------------- one tap

const LASTS = [
  { label: "1 hour", seconds: 3600 },
  { label: "1 day", seconds: 86_400 },
  { label: "7 days", seconds: 604_800 },
];

function OneTapSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { balance, config, wallet } = useAppState();
  const now = useNow(1000);
  const walletTusd = toBig(balance?.wallet?.tusd);
  const [amount, setAmount] = useState("100");
  const [lasts, setLasts] = useState(604_800);
  const { stage, run, reset } = useAction();
  const key = store.tradingKey();
  const parsed = parseAmount(amount);
  const tooMuch = parsed !== null && parsed > walletTusd;
  const sentAt = useRef(0);

  // Sent and now on chain: the account names this browser's trading key.
  const done = stage.kind === "sent" && key !== null;
  const slow = stage.kind === "sent" && !done && now - sentAt.current > Math.max((config?.blockTimeMs ?? 1_000) * 4, 8_000);

  const submit = () => {
    if (parsed === null || parsed <= 0n || tooMuch) return;
    sentAt.current = store.now();
    void run(() => store.fundAccount(parsed, lasts));
  };

  if (!wallet) return null;
  if (key !== null && stage.kind === "idle") {
    return (
      <Sheet title="One tap trading" onClose={onClose}>
        <div className="state">
          <div className="state-icon state-ok">
            <IconBolt size={28} stroke={2} />
          </div>
          <div className="state-title">One tap is on</div>
          <div className="state-text">
            {usd(balance?.account.tusd ?? "0")} in your trading account. The trading key ends {dayTime(key.expiry)}.
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => store.open({ kind: "deposit" })}>
          Add money
        </button>
        <button className="btn btn-ghost" onClick={onClose}>
          Start trading
        </button>
      </Sheet>
    );
  }
  if (stage.kind === "working") {
    return (
      <Sheet title="One tap trading" onClose={onClose}>
        <Working text="Sign once. It moves the money and names the trading key." />
      </Sheet>
    );
  }
  if (stage.kind === "sent") {
    return (
      <Sheet title="One tap trading" onClose={onClose}>
        <div className="state">
          <div className={`state-icon${done ? " state-ok" : ""}`}>{done ? <IconBolt size={28} stroke={2} /> : <Spinner size={30} />}</div>
          <div className="state-title">{done ? "One tap is on" : "Turning on"}</div>
          <div className="state-text">
            {done
              ? `${usd(balance?.account.tusd ?? "0")} in your trading account. The trading key ends ${dayTime(key.expiry)}.`
              : slow
                ? "This is taking longer than usual. You can close this; one tap turns on when the transaction lands."
                : `Signed and sent. On chain in ${blockWait(config?.blockTimeMs)}.`}
          </div>
          <TxLink hash={stage.txHash} />
        </div>
        <button className="btn btn-primary" onClick={onClose} disabled={!done && !slow}>
          {done ? "Start trading" : slow ? "Close" : "Waiting for the network"}
        </button>
      </Sheet>
    );
  }
  return (
    <Sheet title="One tap trading" onClose={onClose}>
      <p className="lead">No wallet popup on every trade. You sign once now; after that a tap places a trade.</p>
      {walletTusd === 0n ? (
        <div className="note">
          Your wallet has no USDC yet.
          <FaucetButton compact />
        </div>
      ) : null}
      <AmountField
        label="Move into your trading account"
        value={amount}
        onChange={(text) => {
          setAmount(text);
          if (stage.kind === "error") reset();
        }}
        hint={<>In your wallet: {usd(walletTusd)}</>}
        quick={[
          { label: "$50", value: "50" },
          { label: "$100", value: "100" },
          { label: "$250", value: "250" },
          { label: "All", value: exactAmount(walletTusd) },
        ]}
      />
      <div className="field">
        <span className="field-label">
          <span>The trading key lasts</span>
        </span>
        <div className="chips">
          {LASTS.map((l) => (
            <button key={l.seconds} className={`chip${l.seconds === lasts ? " chip-on" : ""}`} onClick={() => setLasts(l.seconds)}>
              {l.label}
            </button>
          ))}
        </div>
      </div>
      <div className="cancan">
        <div>
          <span className="cancan-yes">Can</span>
          Place trades with the money in your trading account
        </div>
        <div>
          <span className="cancan-no">Can't</span>
          Withdraw or move your money
        </div>
      </div>
      {tooMuch ? <ErrorNote text="Your wallet does not hold that much USDC." /> : null}
      {stage.kind === "error" ? <ErrorNote text={stage.text} /> : null}
      <button className="btn btn-primary" disabled={parsed === null || parsed <= 0n || tooMuch} onClick={submit}>
        <IconShield size={16} stroke={2} /> Sign once to turn on
      </button>
      <button className="btn btn-ghost" onClick={onClose}>
        Not now
      </button>
    </Sheet>
  );
}

// --------------------------------------------------------- deposit / withdraw

function DepositSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { balance, config } = useAppState();
  const walletTusd = toBig(balance?.wallet?.tusd);
  const [amount, setAmount] = useState("");
  const { stage, run, reset } = useAction();
  const key = store.tradingKey();
  const parsed = parseAmount(amount);
  const tooMuch = parsed !== null && parsed > walletTusd;

  if (stage.kind === "working") {
    return (
      <Sheet title="Make a deposit" onClose={onClose}>
        <Working />
      </Sheet>
    );
  }
  if (stage.kind === "sent") {
    return (
      <Sheet title="Make a deposit" onClose={onClose}>
        <div className="state">
          <div className="state-icon state-ok">
            <IconCheck size={30} stroke={2.4} />
          </div>
          <div className="state-title">{usd(parsed ?? 0n)} on its way</div>
          <div className="state-text">USDC to your trading account, on chain in {blockWait(config?.blockTimeMs)}.</div>
          <TxLink hash={stage.txHash} />
        </div>
        <button className="btn btn-primary" onClick={onClose}>
          Done
        </button>
      </Sheet>
    );
  }
  return (
    <Sheet title="Make a deposit" onClose={onClose}>
      <div className="source">
        <Coin symbol="TUSD" size={30} />
        <div className="source-text">
          <b>USDC in your wallet</b>
          <span>{usd(walletTusd)} available</span>
        </div>
      </div>
      {key === null ? (
        <>
          <p className="lead">Deposits go into your trading account, which one tap opens.</p>
          <button className="btn btn-primary" onClick={() => store.open({ kind: "onetap" })}>
            <IconBolt size={16} stroke={2} /> Turn on one tap
          </button>
        </>
      ) : (
        <>
          <AmountField
            label="To your trading account"
            value={amount}
            onChange={(text) => {
              setAmount(text);
              if (stage.kind === "error") reset();
            }}
            hint={<>Now {usd(balance?.account.tusd ?? "0")}</>}
            quick={[
              { label: "$50", value: "50" },
              { label: "$100", value: "100" },
              { label: "All", value: exactAmount(walletTusd) },
            ]}
          />
          <dl className="rows">
            <div>
              <dt>Network fee</dt>
              <dd>None: SOLOPTION pays it</dd>
            </div>
            <div>
              <dt>Arrives</dt>
              <dd>in {blockWait(config?.blockTimeMs)}</dd>
            </div>
          </dl>
          {tooMuch ? <ErrorNote text="Your wallet does not hold that much USDC." /> : null}
          {stage.kind === "error" ? <ErrorNote text={stage.text} /> : null}
          <button
            className="btn btn-primary"
            disabled={parsed === null || parsed <= 0n || tooMuch}
            onClick={() => parsed !== null && void run(() => store.fundAccount(parsed, 604_800))}
          >
            Deposit {parsed !== null && parsed > 0n ? usd(parsed) : ""}
          </button>
        </>
      )}
      <div className="or">
        <span>or</span>
      </div>
      <div className="source">
        <span className="source-drop">
          <Coin symbol="TUSD" size={30} />
        </span>
        <div className="source-text">
          <b>Test faucet, free USDC</b>
          <span>
            {usd(config?.faucet.tusd ?? "0", { cents: false })} to your wallet
            {config?.faucet.sol ? `, with ${sol(config.faucet.sol)}` : ""}
          </span>
        </div>
      </div>
      <FaucetButton compact />
    </Sheet>
  );
}

function WithdrawSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { balance, config, wallet } = useAppState();
  const accountTusd = toBig(balance?.account.tusd);
  const [amount, setAmount] = useState("");
  const { stage, run, reset } = useAction();
  const parsed = parseAmount(amount);
  const tooMuch = parsed !== null && parsed > accountTusd;
  const all = parsed !== null && parsed === accountTusd;

  if (stage.kind === "working") {
    return (
      <Sheet title="Withdraw" onClose={onClose}>
        <Working />
      </Sheet>
    );
  }
  if (stage.kind === "sent") {
    return (
      <Sheet title="Withdraw" onClose={onClose}>
        <div className="state">
          <div className="state-icon state-ok">
            <IconCheck size={30} stroke={2.4} />
          </div>
          <div className="state-title">{usd(parsed ?? 0n)} sent</div>
          <div className="state-text">
            USDC to {wallet ? shorten(wallet.address, 10, 4) : "your wallet"}, on chain in {blockWait(config?.blockTimeMs)}.
          </div>
          <TxLink hash={stage.txHash} />
        </div>
        <button className="btn btn-primary" onClick={onClose}>
          Done
        </button>
      </Sheet>
    );
  }
  return (
    <Sheet title="Withdraw" onClose={onClose}>
      <AmountField
        label="Amount"
        value={amount}
        onChange={(text) => {
          setAmount(text);
          if (stage.kind === "error") reset();
        }}
        hint={<>In your trading account: {usd(accountTusd)}</>}
        quick={[
          { label: "$50", value: "50" },
          { label: "$100", value: "100" },
          { label: "All", value: exactAmount(accountTusd) },
        ]}
      />
      <dl className="rows">
        <div>
          <dt>To your wallet</dt>
          <dd className="mono">{wallet ? shorten(wallet.address, 10, 4) : "–"}</dd>
        </div>
        <div>
          <dt>Network fee</dt>
          <dd>None: SOLOPTION pays it</dd>
        </div>
        <div>
          <dt>You get</dt>
          <dd>{parsed !== null && !tooMuch ? usd(parsed) : "–"}</dd>
        </div>
        <div>
          <dt>Arrives</dt>
          <dd>in {blockWait(config?.blockTimeMs)}</dd>
        </div>
      </dl>
      {all ? <p className="field-hint">Taking everything out also turns one tap off.</p> : null}
      {tooMuch ? <ErrorNote text="Your trading account does not hold that much." /> : null}
      {stage.kind === "error" ? <ErrorNote text={stage.text} /> : null}
      <button
        className="btn btn-primary"
        disabled={parsed === null || parsed <= 0n || tooMuch}
        onClick={() => parsed !== null && void run(() => store.withdrawAccount(all ? "all" : parsed))}
      >
        Withdraw {parsed !== null && parsed > 0n && !tooMuch ? usd(parsed) : ""}
      </button>
    </Sheet>
  );
}

// ------------------------------------------------------------ confirm trade

type ConfirmStage =
  | { kind: "quoting" }
  | { kind: "ready"; built: BuildResponse }
  | { kind: "signing"; built: BuildResponse }
  | { kind: "sent"; built: BuildResponse; txHash: string; position: Position | null }
  | { kind: "error"; text: string };

/** A trade the wallet signs: the entry price is held while the wallet is open. */
function ConfirmSheet({ side, onClose }: { side: Side; onClose: () => void }) {
  const store = useStore();
  const { feed, stake, duration, config, wallet } = useAppState();
  const now = useNow(250);
  useLive(2);
  const [stage, setStage] = useState<ConfirmStage>({ kind: "quoting" });
  // The held price ran out between the signature and the service: a new one is shown, not signed unasked.
  const [requoted, setRequoted] = useState(false);
  const request = useRef(0);
  const info = store.feedOf(feed);
  const decimals = info?.decimals ?? 2;

  const quote = useCallback(async () => {
    const mine = ++request.current;
    setStage({ kind: "quoting" });
    try {
      const built = await store.build({ action: "trade", params: { feed, side, stake: stake.toString(), duration } });
      if (request.current === mine) setStage({ kind: "ready", built });
    } catch (err) {
      if (request.current === mine) setStage({ kind: "error", text: describeError(err) });
    }
  }, [store, feed, side, stake, duration]);

  useEffect(() => {
    void quote();
    return () => {
      request.current++;
    };
  }, [quote]);

  // The hold ran out before the wallet was asked: lock a new price.
  useEffect(() => {
    if (stage.kind === "ready" && now >= stage.built.expiresAt) void quote();
  }, [stage, now, quote]);

  const sign = async (built: BuildResponse) => {
    setStage({ kind: "signing", built });
    try {
      const result = await store.signAndSubmit(built, {
        label: "Trade",
        detail: `${side === "higher" ? "Higher" : "Lower"} ${feed}`,
        amount: usd(stake),
      });
      setStage({ kind: "sent", built, txHash: result.txHash, position: result.position ?? built.position ?? null });
    } catch (err) {
      if (err instanceof WalletDeclined) void quote();
      else if (isQuoteExpired(err)) {
        setRequoted(true);
        void quote();
      } else setStage({ kind: "error", text: describeError(err) });
    }
  };

  const built = stage.kind === "ready" || stage.kind === "signing" || stage.kind === "sent" ? stage.built : null;
  const position = stage.kind === "sent" ? stage.position : built?.position ?? null;
  const live = store.live.prices.get(feed)?.price;
  const entry = position ? formatPrice(position.strike, decimals) : live !== undefined ? `about ${formatPrice(live, decimals)}` : "–";
  const held = built ? countdown(built.expiresAt - now) : "";
  // Once a price is held, the win is the one in the transaction; before that, the market's rate of the moment.
  const win = position ? toBig(position.payout) - toBig(position.stake) : mulBps(stake, info?.payoutBps ?? 0);
  const sideWord = side === "higher" ? "Higher" : "Lower";

  if (stage.kind === "signing") {
    return (
      <Sheet title="Confirm trade" onClose={onClose}>
        <Working
          text={
            wallet?.kind === "browser"
              ? `Entry price ${entry}.`
              : `Approve the trade there. Your price is held for ${held}.`
          }
        />
      </Sheet>
    );
  }
  if (stage.kind === "sent") {
    return (
      <Sheet title="Trade sent" onClose={onClose}>
        <div className="state">
          <div className="state-icon state-ok">
            <IconCheck size={30} stroke={2.4} />
          </div>
          <div className="state-title">
            <span className={side === "higher" ? "up" : "down"}>{sideWord}</span> {usdShort(stake)} on {feed}
          </div>
          <div className="state-text">
            Entry locked at {entry}, on chain in {blockWait(config?.blockTimeMs)}.
          </div>
          <TxLink hash={stage.txHash} />
        </div>
        <button className="btn btn-primary" onClick={onClose}>
          Done
        </button>
      </Sheet>
    );
  }
  return (
    <Sheet title="Confirm trade" onClose={onClose}>
      <div className="confirm-top">
        <Coin symbol={feed} size={34} />
        <div>
          <b>{feed}</b>
          <span className={side === "higher" ? "dir up" : "dir down"}>
            {side === "higher" ? <IconArrowUp size={15} stroke={2.2} /> : <IconArrowDown size={15} stroke={2.2} />} {sideWord}
          </span>
        </div>
        <strong>{usd(stake)}</strong>
      </div>
      <dl className="rows">
        <div>
          <dt>Entry price</dt>
          <dd>
            {stage.kind === "quoting" ? <Spinner size={13} /> : entry}{" "}
            {stage.kind === "ready" ? <span className="held">held {held}</span> : null}
          </dd>
        </div>
        <div>
          <dt>If you win</dt>
          <dd className="up">{usd(win, { signed: true })}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{position ? clock(position.expiry) : `in ${durationLabel(duration)}`}</dd>
        </div>
        <div>
          <dt>Paid by</dt>
          <dd>SOLOPTION vault</dd>
        </div>
        <div>
          <dt>Network fee</dt>
          <dd>None: SOLOPTION pays it</dd>
        </div>
      </dl>
      {requoted && stage.kind !== "error" ? (
        <div className="note">The held price ran out before the trade was sent. This is a new price: check it, then sign again.</div>
      ) : null}
      {stage.kind === "error" ? <ErrorNote text={stage.text} /> : null}
      {stage.kind === "error" ? (
        <button className="btn btn-primary" onClick={() => void quote()}>
          Try again
        </button>
      ) : (
        <button className="btn btn-primary" disabled={stage.kind !== "ready"} onClick={() => stage.kind === "ready" && void sign(stage.built)}>
          {wallet?.kind === "browser" ? "Sign and send" : "Sign in wallet"}
        </button>
      )}
      <div className="skip">
        Skip this with one tap
        <button className="link" onClick={() => store.open({ kind: "onetap" })}>
          Turn on
        </button>
      </div>
    </Sheet>
  );
}

// ------------------------------------------------------------------ receipt

function ReceiptSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const store = useStore();
  const { positions, closed, sim, config } = useAppState();
  useLive(2);
  useNow(1000);
  const p = positions.find((x) => x.id === id) ?? closed.find((x) => x.id === id);
  if (!p) {
    return (
      <Sheet title="Trade details" onClose={onClose}>
        <p className="muted pad">This trade is no longer listed.</p>
      </Sheet>
    );
  }
  const decimals = store.feedOf(p.feed)?.decimals ?? 2;
  const result = outcome(p);
  const live = store.live.prices.get(p.feed)?.price;
  const finished = p.closePrice !== null;
  return (
    <Sheet title="Trade details" onClose={onClose}>
      <div className="confirm-top">
        <Coin symbol={p.feed} size={34} />
        <div>
          <b>{p.feed}</b>
          <span className={p.side === "higher" ? "dir up" : "dir down"}>
            {p.side === "higher" ? <IconArrowUp size={15} stroke={2.2} /> : <IconArrowDown size={15} stroke={2.2} />}
            {p.side === "higher" ? "Higher" : "Lower"}
          </span>
        </div>
        <div className="receipt-result">
          <span className={`receipt-word ${result.tone}`}>
            {p.state === "sending" ? <Spinner size={12} /> : null} {result.word}
          </span>
          <strong className={result.tone}>{result.amount}</strong>
        </div>
      </div>
      <dl className="rows">
        <div>
          <dt>Amount</dt>
          <dd>{usd(p.stake)}</dd>
        </div>
        <div>
          <dt>{p.state === "won" ? "Paid" : finished ? "Would have paid" : "Pays if right"}</dt>
          <dd>{usd(p.payout)}</dd>
        </div>
        <div>
          <dt>Open price</dt>
          <dd>{formatPrice(p.strike, decimals)}</dd>
        </div>
        <div>
          <dt>Price locked at</dt>
          <dd>
            {clock(p.openedAt, true)}, when you {p.oneTap ? "tapped" : "confirmed"}
          </dd>
        </div>
        <div>
          <dt>{finished ? "Close price" : "Price now"}</dt>
          <dd>{finished ? formatPrice(p.closePrice!, decimals) : live !== undefined ? formatPrice(live, decimals) : "–"}</dd>
        </div>
        <div>
          <dt>{finished ? "Closed at" : "Expires"}</dt>
          <dd>
            {clock(p.expiry, true)}
            {!finished && store.now() < p.expiry ? `, in ${countdown(p.expiry - store.now())}` : ""}
          </dd>
        </div>
        <div>
          <dt>Price source</dt>
          <dd>{store.feedOf(p.feed)?.source ?? priceSourceText(config, sim).replace(/^Prices: /, "")}</dd>
        </div>
        <div>
          <dt>Open transaction</dt>
          <dd>
            <TxLink hash={p.openTx} />
          </dd>
        </div>
        <div>
          <dt>Settle transaction</dt>
          <dd>{p.closeTx ? <TxLink hash={p.closeTx} /> : <span className="muted">{finished ? "On its way" : "After expiry"}</span>}</dd>
        </div>
      </dl>
      {p.state === "sending" ? (
        <p className="receipt-note">
          <Spinner size={12} /> Placed at the price you {p.oneTap ? "tapped" : "confirmed"}, and waiting for Solana
          to confirm it: about a second, a few when the network is busy. If it is not confirmed before the round
          closes, the stake is not used.
        </p>
      ) : null}
      <button className="btn btn-primary" onClick={onClose}>
        {finished ? "Trade again" : "Back to the chart"}
      </button>
    </Sheet>
  );
}

// ------------------------------------------------------- markets, positions

/** One number of an indicator. It keeps what is typed and passes on only what is within the limits. */
function IndicatorNumber({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <label className="ind-number">
      <span>{label}</span>
      <input
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step ?? 1}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const typed = Number(event.target.value);
          if (event.target.value !== "" && Number.isFinite(typed) && typed >= min && typed <= max) onChange(typed);
        }}
        onBlur={() => setText(String(value))}
      />
    </label>
  );
}

/** Switch indicators on and off and set their numbers; the chart behind follows at once. */
function IndicatorsSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { chart } = useAppState();
  const settings = chart.indicators;
  const group = (place: "chart" | "below", title: string) => (
    <section className="ind-group">
      <h3>{title}</h3>
      <ul>
        {INDICATOR_INFO.filter((i) => i.place === place).map((info) => {
          const values = settings[info.id] as Record<string, number | boolean>;
          return (
            <li key={info.id} className={`ind-row${values.on ? " ind-on" : ""}`}>
              <label className="ind-main">
                <input
                  type="checkbox"
                  checked={values.on === true}
                  onChange={(event) => store.setIndicator(info.id, { on: event.target.checked })}
                />
                <span className="ind-name">
                  <b>{info.name}</b>
                  <span>{info.about}</span>
                </span>
              </label>
              <div className="ind-numbers">
                {INDICATOR_FIELDS[info.id].map((field) => (
                  <IndicatorNumber
                    key={field.key as string}
                    label={field.label}
                    value={values[field.key as string] as number}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    onChange={(value) => store.setIndicator(info.id, { [field.key as string]: value })}
                  />
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
  return (
    <Sheet title="Indicators" onClose={onClose}>
      {group("chart", "On the prices")}
      {group("below", "Below the prices")}
      <p className="ind-note">Indicators are worked out from the candles on the chart, so they change with the candle size.</p>
    </Sheet>
  );
}

function MarketsSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { config, feed, duration } = useAppState();
  useLive(2);
  if (!config) return null;
  return (
    <Sheet title="Markets" onClose={onClose}>
      <ul className="markets">
        {config.feeds.map((f, index) => {
          const price = store.live.prices.get(f.id)?.price;
          const first = store.recent(f.id)[0]?.[1];
          const change = price !== undefined && first ? ((price - first) / first) * 100 : null;
          // Markets come grouped: a heading where a group starts.
          const heading = f.group && f.group !== config.feeds[index - 1]?.group ? f.group : null;
          return (
            <li key={f.id}>
              {heading ? <h3 className="markets-group">{heading}</h3> : null}
              <button
                className={`market-row q${f.id === feed ? " market-row-on" : ""}`}
                title={f.source}
                onClick={() => {
                  store.setFeed(f.id);
                  onClose();
                }}
              >
                <Coin symbol={f.id} size={30} />
                <span className="market-row-name">
                  <b>{f.id}</b>
                  <span>{f.name}</span>
                </span>
                <span className="market-row-price">
                  <b>{price === undefined ? "–" : formatPrice(price, f.decimals)}</b>
                  {change !== null ? (
                    <span className={change >= 0 ? "up" : "down"}>
                      {change >= 0 ? "+" : ""}
                      {change.toFixed(2)}%
                    </span>
                  ) : null}
                </span>
                <span className="market-row-pay">
                  +{percent(f.payoutBps)}%<span>{durationLabel(duration)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <PriceCredit className="markets-credit" />
    </Sheet>
  );
}

function PositionsSheet({ onClose }: { onClose: () => void }) {
  const { positions, closed } = useAppState();
  const recent = closed.slice(0, 6);
  return (
    <Sheet title={`Open trades${positions.length ? ` (${positions.length})` : ""}`} onClose={onClose}>
      <PositionList positions={positions} />
      {recent.length > 0 ? (
        <>
          <h3 className="sub">Finished</h3>
          <ClosedList positions={recent} />
        </>
      ) : null}
    </Sheet>
  );
}

const MENU: { route: Route; label: string; icon: typeof IconChart }[] = [
  { route: "trade", label: "Trade", icon: IconChart },
  { route: "history", label: "History", icon: IconHistory },
  { route: "leaders", label: "Leaderboard", icon: IconTrophy },
  { route: "vault", label: "Vault", icon: IconVault },
  { route: "wallet", label: "Wallet", icon: IconWallet },
  { route: "account", label: "Account", icon: IconUser },
];

function MenuSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { route, wallet } = useAppState();
  return (
    <div className="scrim scrim-left" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <nav className="drawer" aria-label="Menu">
        <div className="drawer-head">
          <Logo size={26} />
          <Wordmark />
          <button className="icon-btn" onClick={onClose} aria-label="Close menu">
            <IconClose size={18} stroke={2} />
          </button>
        </div>
        {MENU.map((item) => (
          <button key={item.route} className={`drawer-item q${item.route === route ? " drawer-item-on" : ""}`} onClick={() => store.go(item.route)}>
            <item.icon size={20} /> {item.label}
          </button>
        ))}
        {!wallet ? (
          <button className="btn btn-primary drawer-cta" onClick={() => store.open({ kind: "connect" })}>
            Connect wallet
          </button>
        ) : null}
      </nav>
    </div>
  );
}
