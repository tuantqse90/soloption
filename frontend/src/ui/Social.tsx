import { useState } from "react";

import type { FeedEvent, LeaderRow, LeaderWindow, Player } from "../api/types";
import { toBig, usd } from "../lib/money";
import { ago, feedLine, nameProblem, winRate } from "../lib/social";
import { useAppState, useNow, usePhone, useStore } from "../store/react";
import { describeError } from "../store/store";
import { ErrorNote, Sheet } from "./common";
import { Coin, IconBolt, IconChevron, IconTrophy, Spinner } from "./icons";

// Everybody else: who is trading right now, how they have done, and the name
// this wallet goes by. The service's own bots are marked wherever they show.

const WINDOWS: { id: LeaderWindow; label: string }[] = [
  { id: "day", label: "24 hours" },
  { id: "week", label: "7 days" },
  { id: "all", label: "All time" },
];

/** A player's picture: their emoji on a disc tinted by their key. */
export function Avatar({ player, size = 28 }: { player: Pick<Player, "owner" | "avatar">; size?: number }) {
  const hue = (parseInt(player.owner.slice(6, 10), 16) || 0) % 360;
  return (
    <span
      className="avatar-pic"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.58), background: `hsl(${hue} 34% 26%)` }}
    >
      {player.avatar}
    </span>
  );
}

/** A name, marked when it is a bot's and when it is this wallet's. */
export function PlayerName({ player }: { player: Player }) {
  const { wallet } = useAppState();
  return (
    <span className="pname">
      <b>{player.name}</b>
      {player.bot ? (
        <span className="tag tag-bot" title="One of the house bots: a demo trader run by the operator, not a person">
          BOT
        </span>
      ) : null}
      {wallet?.owner === player.owner ? <span className="tag tag-you">You</span> : null}
    </span>
  );
}

function FeedItem({ event, now }: { event: FeedEvent; now: number }) {
  const line = feedLine(event);
  return (
    <li className="feed-item rise">
      <Avatar player={event} size={30} />
      <span className="feed-text">
        <PlayerName player={event} />
        <span className="feed-line">
          <b className={line.tone}>{line.verb}</b> {line.detail}
        </span>
      </span>
      <span className="feed-end">
        {event.feed ? <Coin symbol={event.feed} size={18} /> : null}
        <small>{ago(event.t, now)}</small>
      </span>
    </li>
  );
}

function FeedList({ limit }: { limit: number }) {
  const { social } = useAppState();
  const now = useNow(1000);
  const events = social?.feed.slice(0, limit) ?? [];
  if (events.length === 0) {
    return <p className="muted pad">Nothing yet. A trade placed by anyone shows here the moment it is sent.</p>;
  }
  return (
    <ul className="feed">
      {events.map((event) => (
        <FeedItem key={event.id} event={event} now={now} />
      ))}
    </ul>
  );
}

function LiveDot() {
  return <span className="live-dot" aria-hidden="true" />;
}

/** Next to the open trades on the trade screen: what everybody is doing. */
export function LivePanel({ open }: { open: boolean }) {
  const store = useStore();
  const { social } = useAppState();
  return (
    <section className={`live${open ? "" : " live-closed"}`} aria-label="Live trades">
      <div className="live-head">
        <LiveDot />
        <h2>Live</h2>
        {social && social.online > 1 ? <span className="muted">{social.online} online</span> : null}
        <button className="link" onClick={() => store.go("leaders")}>
          Leaderboard <IconChevron size={15} stroke={2} />
        </button>
      </div>
      {open ? (
        <div className="live-scroll">
          <FeedList limit={12} />
        </div>
      ) : null}
    </section>
  );
}

/** One line on a phone: the latest thing that happened. Tap for the rest. */
export function LiveTicker() {
  const store = useStore();
  const { social } = useAppState();
  const now = useNow(1000);
  const event = social?.feed[0];
  if (!event) return null;
  const line = feedLine(event);
  return (
    <button className="ticker" onClick={() => store.go("leaders")} aria-label="Live trades: open the leaderboard">
      <LiveDot />
      <span key={event.id} className="ticker-line rise">
        <span aria-hidden="true">{event.avatar}</span> <b>{event.name}</b>
        {event.bot ? <span className="tag tag-bot">BOT</span> : null} <b className={line.tone}>{line.verb}</b>{" "}
        {line.detail}
      </span>
      <small>{ago(event.t, now)}</small>
    </button>
  );
}

function LeaderTable({ rows, mine }: { rows: LeaderRow[]; mine: LeaderRow | null }) {
  const phone = usePhone();
  // The wallet's own row, when it is further down than the list goes.
  const extra = mine && !rows.some((row) => row.owner === mine.owner) ? mine : null;
  const all = extra ? [...rows, extra] : rows;
  if (all.length === 0) return <p className="muted pad">No finished trades in this period yet.</p>;
  return (
    <div className="positions-scroll">
      <table className="pos leaders">
        <thead>
          <tr>
            <th className="rank">#</th>
            <th>Player</th>
            {phone ? null : <th className="num">Trades</th>}
            <th className="num">Won</th>
            {phone ? null : <th className="num">Volume</th>}
            <th className="num">Profit</th>
          </tr>
        </thead>
        <tbody>
          {all.map((row) => {
            const pnl = toBig(row.pnl);
            return (
              <tr key={row.owner} className={row === extra ? "leaders-mine" : undefined}>
                <td className="rank">{row.rank <= 3 ? <span className={`medal medal-${row.rank}`}>{row.rank}</span> : row.rank}</td>
                <td>
                  <span className="asset">
                    <Avatar player={row} size={28} />
                    <PlayerName player={row} />
                    {row.streak >= 3 ? (
                      <span className="tag tag-streak" title={`${row.streak} wins in a row`}>
                        <IconBolt size={11} stroke={2.2} /> {row.streak}
                      </span>
                    ) : null}
                  </span>
                </td>
                {phone ? null : <td className="num">{row.trades}</td>}
                <td className="num">{winRate(row)}</td>
                {phone ? null : <td className="num">{usd(row.staked, { cents: false })}</td>}
                <td className={`num ${pnl > 0n ? "up" : pnl < 0n ? "down" : ""}`}>{usd(pnl, { signed: true })}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The leaderboard, the feed, and the name this wallet goes by. */
export function LeadersScreen() {
  const store = useStore();
  const { social, wallet, sim } = useAppState();
  const [window, setWindow] = useState<LeaderWindow>("day");
  const you = social?.you ?? null;
  const mine = you?.rows[window] ?? null;
  return (
    <div className="page page-wide">
      <div className="page-head">
        <h1>Leaderboard</h1>
        <div className="seg" role="tablist" aria-label="Period">
          {WINDOWS.map((w) => (
            <button key={w.id} role="tab" aria-selected={w.id === window} className={`seg-item${w.id === window ? " seg-on" : ""}`} onClick={() => setWindow(w.id)}>
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <div className="leaders-grid">
        <div className="leaders-main">
          <div className="card you-card">
            {you ? (
              <>
                <Avatar player={you} size={46} />
                <div className="you-text">
                  <b>{you.name}</b>
                  <span className="muted">
                    {mine
                      ? `Place ${mine.rank} · ${mine.trades} trade${mine.trades === 1 ? "" : "s"} · ${winRate(mine)} won · ${usd(mine.pnl, { signed: true })}`
                      : "No finished trade in this period yet. Your first one puts you on the board."}
                  </span>
                </div>
                <button className="btn btn-outline" onClick={() => store.open({ kind: "profile" })}>
                  Edit profile
                </button>
              </>
            ) : (
              <>
                <span className="acct-avatar">
                  <IconTrophy size={22} />
                </span>
                <div className="you-text">
                  <b>Trade to get on the board</b>
                  <span className="muted">Every wallet gets a name and a picture. You can change both.</span>
                </div>
                {wallet ? null : (
                  <button className="btn btn-primary" onClick={() => store.open({ kind: "connect" })}>
                    Connect wallet
                  </button>
                )}
              </>
            )}
          </div>

          <div className="card card-flush">
            {social ? <LeaderTable rows={social.leaders[window]} mine={mine} /> : <p className="muted pad">Loading…</p>}
          </div>
          <p className="muted leaders-note">
            Ranked by profit: what the vault added to winning trades, less the stakes of losing ones.
            {social && social.bots > 0
              ? sim
                ? " Names marked BOT are made up, like everything else in the simulation. Their names are jokes; none of them is, or speaks for, anybody real."
                : " Names marked BOT are the house's own demo traders: they place real trades with test funds so the market is never empty. Their names are jokes; none of them is, or speaks for, anybody real."
              : ""}
          </p>
        </div>

        <div className="card card-flush leaders-feed">
          <div className="live-head">
            <LiveDot />
            <h2>Live</h2>
            {social ? (
              <span className="muted">
                {social.online} online · {social.players} player{social.players === 1 ? "" : "s"}
              </span>
            ) : null}
          </div>
          <FeedList limit={30} />
        </div>
      </div>
    </div>
  );
}

/** Choose the name and the picture everybody sees next to this wallet's trades. */
export function ProfileSheet({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const { social, config } = useAppState();
  const you = social?.you ?? null;
  const [name, setName] = useState(you?.name ?? "");
  const [avatar, setAvatar] = useState(you?.avatar ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const able = store.canSetProfile();
  const problem = nameProblem(name);
  const changed = you !== null && (name.replace(/\s+/g, " ").trim() !== you.name || avatar !== you.avatar);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await store.saveProfile(name, avatar);
      onClose();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="Your profile" onClose={onClose}>
      {you === null ? (
        <p className="muted">Connect a wallet first: a profile belongs to a wallet.</p>
      ) : (
        <>
          <div className="profile-preview">
            <Avatar player={{ owner: you.owner, avatar: avatar || you.avatar }} size={56} />
            <div>
              <b>{name.trim() || you.name}</b>
              <span className="muted">This is how everybody sees you in the feed and on the leaderboard.</span>
            </div>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="profile-name">
              <span>Name</span>
              <span className="field-hint">{problem ?? "2 to 20 characters"}</span>
            </label>
            <div className="amount">
              <input
                id="profile-name"
                value={name}
                maxLength={24}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          </div>
          <div className="field">
            <span className="field-label">
              <span>Picture</span>
            </span>
            <div className="avatars" role="radiogroup" aria-label="Picture">
              {(config?.avatars ?? []).map((a) => (
                <button
                  key={a}
                  role="radio"
                  aria-checked={a === avatar}
                  aria-label={`Picture ${a}`}
                  className={`avatar-choice${a === avatar ? " avatar-on" : ""}`}
                  onClick={() => setAvatar(a)}
                >
                  {a}
                </button>
              ))}
            </div>
          </div>
          {error ? <ErrorNote text={error} /> : null}
          {able ? (
            <button className="btn btn-primary btn-wide" disabled={busy || problem !== null || !changed} onClick={() => void save()}>
              {busy ? <Spinner /> : null} Save
            </button>
          ) : (
            <>
              <p className="muted">
                A change is signed, so nobody else can rename you. This wallet signs only transactions, so the key of one tap
                trading signs it instead.
              </p>
              <button className="btn btn-primary btn-wide" onClick={() => store.open({ kind: "onetap" })}>
                Turn on one tap
              </button>
            </>
          )}
        </>
      )}
    </Sheet>
  );
}
