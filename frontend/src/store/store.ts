import {
  ApiError,
  isQuoteExpired,
  rebuildOf,
  type ApiClient,
  type Balance,
  type BuildAction,
  type BuildResponse,
  type Config,
  type Draft,
  type Feed,
  type FeedEvent,
  type PayoutEvent,
  type Position,
  type PriceEvent,
  type PricePoint,
  type Profile,
  type Side,
  type Social,
  type SubmitResponse,
  type Vault,
  type WithdrawalPaid,
} from "../api/types";
import {
  CHART_DEFAULTS,
  MAX_DRAWINGS,
  readChartPrefs,
  readDrawings,
  type ChartMode,
  type ChartPrefs,
  type Drawing,
  type DrawTool,
} from "../lib/chart";
import { readIndicators, type IndicatorId, type IndicatorSettings } from "../lib/indicators";
import { toBig, usd } from "../lib/money";
import { nameProblem, profileMessage } from "../lib/social";
import type { KeyStore } from "../lib/storage";
import {
  browserWallet,
  createTradingKey,
  forgetTradingKey,
  loadTradingKey,
  usableTradingKey,
  type TradingKey,
} from "../wallet/browser";
import { connectSolana } from "../wallet/solana";
import { WalletDeclined, type WalletConnection } from "../wallet/types";

// The app's state and everything that changes it. React reads it through
// useStore; nothing here imports React, so the tests drive it directly.
//
// Two channels: `state` for what changes rarely (wallet, balances, positions,
// which screen), and `live` for prices, which change several times a second
// and are read by the chart on its own clock.

export type Route = "trade" | "history" | "leaders" | "vault" | "wallet" | "account";

export type Sheet =
  | { kind: "connect" }
  | { kind: "onetap" }
  | { kind: "deposit" }
  | { kind: "withdraw" }
  | { kind: "confirm"; side: Side }
  | { kind: "receipt"; id: string }
  | { kind: "markets" }
  | { kind: "indicators" }
  | { kind: "positions" }
  | { kind: "menu" }
  | { kind: "profile" }
  | null;

export type Notice = {
  id: number;
  tone: "win" | "loss" | "info" | "error";
  title: string;
  text?: string;
};

/** A transaction this session sent, for the wallet's activity list. */
export type Activity = {
  id: string;
  label: string;
  detail: string;
  amount: string;
  txHash: string;
  at: number;
};

export type AppState = {
  phase: "loading" | "ready" | "error";
  error: string | null;
  /** True on the built-in simulation: nothing is on a chain. */
  sim: boolean;
  /** Whether the event stream is connected. */
  online: boolean;
  config: Config | null;
  wallet: WalletConnection | null;
  balance: Balance | null;
  vault: Vault | null;
  /**
   * Everybody: the feed of what is happening, the leaderboard, and this
   * wallet's own name and rows. Null until first read.
   */
  social: Social | null;
  /** Sending, open and settling, oldest first. */
  positions: Position[];
  /** Finished, newest first. */
  closed: Position[];
  feed: string;
  duration: number;
  stake: bigint;
  /** The trader's choice; one tap also needs a usable trading key. */
  oneTapOn: boolean;
  /** How the chart is drawn: candles or a line, their size, the indicators. */
  chart: ChartPrefs;
  /** The lines the trader drew on the chart, per market. */
  drawings: Record<string, Drawing[]>;
  /** The drawing tool in hand: the next clicks on the chart place a line. */
  tool: DrawTool;
  route: Route;
  sheet: Sheet;
  notices: Notice[];
  activity: Activity[];
  /** Taps sent and not yet answered. */
  inFlight: number;
  /** Past the welcome screen: connected, or looking around without a wallet. */
  entered: boolean;
};

export type Live = {
  prices: Map<string, { price: number; t: number }>;
  /** One point a second per market, oldest first. */
  history: Map<string, PricePoint[]>;
};

export type StoreOptions = {
  api: ApiClient;
  storage: KeyStore;
  now?: () => number;
  /** False in tests: no polling, no timers. */
  timers?: boolean;
};

const PREFS_KEY = "solo.prefs.v1";
const CONNECTED_KEY = "solo.connected.v1";
const DRAWINGS_KEY = "solo.drawings.v1";
/**
 * Where a vault deposit takes its USDC: the wallet first, then the trading
 * account for what the wallet does not hold.
 */
export function depositSources(
  amount: bigint,
  balance: Balance | null | undefined,
): { fromWallet: bigint; fromAccount: bigint; available: bigint } {
  const inWallet = toBig(balance?.wallet?.tusd);
  const inAccount = toBig(balance?.account.tusd);
  const fromWallet = amount < inWallet ? amount : inWallet;
  return { fromWallet, fromAccount: amount - fromWallet, available: inWallet + inAccount };
}

/** A trade that was never confirmed: the chain was slow, nothing was taken. */
const NO_BLOCK = "The network did not confirm it before the round closed. Your stake was not used.";
/** The chart starts with half an hour of each market, and fetches six hours of the one in view. */
const FIRST_SECONDS = 1800;
const DEEP_SECONDS = 21_600;
const HISTORY_CAP = DEEP_SECONDS + 400;
const FINAL: ReadonlySet<Position["state"]> = new Set(["won", "lost", "tie", "refunded"]);

type Prefs = { feed?: string; duration?: number; stake?: string; oneTapOn?: boolean; chart?: unknown };

export function isFinal(state: Position["state"]): boolean {
  return FINAL.has(state);
}

/**
 * Where the prices come from, as the service names it. The built-in
 * simulation signs nothing, so there the oracle is not mentioned.
 */
export function priceSourceText(config: Config | null, sim: boolean): string {
  const source = config?.priceSource?.trim() || (sim ? "Simulated" : "a public price feed");
  return sim ? `Prices: ${source}` : `Prices: ${source}, signed by the SOLOPTION oracle`;
}

/** How many times a transaction is signed again because the vault moved under it. */
export const MAX_REBUILDS = 5;
/** How many times a build that expired before it was sent is asked for again. */
const MAX_REQUOTES = 2;

/** What a person should read when something failed. */
export function describeError(err: unknown): string {
  if (err instanceof WalletDeclined) return err.message;
  // Only reached when every signature in a row met a vault that had moved again.
  if (rebuildOf(err)) return "The vault kept changing while this was sent. Try again in a moment.";
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong. Try again.";
}

export class Store {
  readonly api: ApiClient;
  readonly storage: KeyStore;
  readonly now: () => number;
  readonly live: Live = { prices: new Map(), history: new Map() };
  state: AppState;

  private readonly timers: boolean;
  private readonly listeners = new Set<() => void>();
  private readonly liveListeners = new Set<() => void>();
  private closeStream: (() => void) | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private noticeId = 0;
  /** Positions this browser gave up on; later events about them are ignored. */
  private readonly dropped = new Set<string>();
  /** When each position was first seen here, to survive a stale list. */
  private readonly seenAt = new Map<string, number>();
  /** When each finished position's result arrived, for the chart's result marks. */
  readonly closedAt = new Map<string, number>();
  /** When each position was first seen on chain, for the "On chain" mark. */
  readonly landedAt = new Map<string, number>();
  /** Counts balance events, to tell whether one arrived during a request. */
  private balanceEvents = 0;
  /** Markets whose long price history was asked for. */
  private readonly deep = new Set<string>();

  constructor(options: StoreOptions) {
    this.api = options.api;
    this.storage = options.storage;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? true;
    this.state = {
      phase: "loading",
      error: null,
      sim: options.api.kind === "sim",
      online: false,
      config: null,
      wallet: null,
      balance: null,
      vault: null,
      social: null,
      positions: [],
      closed: [],
      feed: "",
      duration: 180,
      stake: 25_000_000n,
      oneTapOn: true,
      chart: CHART_DEFAULTS,
      drawings: {},
      tool: null,
      route: "trade",
      sheet: null,
      notices: [],
      activity: [],
      inFlight: 0,
      entered: false,
    };
  }

  // ------------------------------------------------------------ plumbing

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeLive = (listener: () => void): (() => void) => {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  };

  getState = (): AppState => this.state;

  private set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private later(ms: number, run: () => void): void {
    if (this.timers) setTimeout(run, ms);
  }

  dispose(): void {
    this.closeStream?.();
    this.closeStream = null;
    if (this.poll !== null) clearInterval(this.poll);
    this.poll = null;
  }

  // ---------------------------------------------------------------- start

  async init(): Promise<void> {
    try {
      const config = await this.api.config();
      const prefs = this.readPrefs();
      const feed = config.feeds.find((f) => f.id === prefs.feed)?.id ?? config.feeds[0]?.id ?? "";
      const duration =
        config.durations.find((d) => d.seconds === prefs.duration)?.seconds ?? config.durations[0]?.seconds ?? 180;
      const min = toBig(config.params.minStake);
      const max = toBig(config.params.maxStake);
      let stake = prefs.stake ? toBig(prefs.stake) : 25_000_000n;
      if (stake < min) stake = min;
      if (stake > max) stake = max;
      this.set({
        config,
        feed,
        duration,
        stake,
        oneTapOn: prefs.oneTapOn ?? true,
        chart: readChartPrefs(prefs.chart),
        drawings: this.readDrawings(),
      });

      await Promise.all(
        config.feeds.map(async (f) => {
          try {
            const { points } = await this.api.prices(f.id, FIRST_SECONDS);
            this.live.history.set(f.id, points.slice(-HISTORY_CAP));
            const last = points[points.length - 1];
            if (last) this.live.prices.set(f.id, { price: last[1], t: last[0] });
          } catch {
            this.live.history.set(f.id, []);
          }
        }),
      );
      try {
        this.set({ vault: await this.api.vault() });
      } catch {
        // The vault panel shows a dash until the next refresh.
      }
      this.openStream(null);
      this.set({ phase: "ready" });
      void this.loadDeep(feed);
      await this.reconnect();
      void this.refreshSocial();
      if (this.timers) this.poll = setInterval(() => void this.refresh(), 8000);
    } catch (err) {
      this.set({ phase: "error", error: describeError(err) });
    }
  }

  private openStream(owner: string | null): void {
    this.closeStream?.();
    this.closeStream = this.api.stream(owner, {
      price: (event) => this.onPrice(event),
      position: (position) => this.onPosition(position),
      balance: (balance) => this.onBalance(balance),
      vault: (vault) => this.onVault(vault),
      withdrawal: (paid) => this.onWithdrawal(paid),
      feed: (event) => this.onFeed(event),
      profile: (profile) => this.onProfile(profile),
      payout: (event) => this.onPayout(event),
      status: (online) => {
        // Events were missed while the connection was down: ask for the rates.
        if (online && !this.state.online) void this.reloadPayouts();
        if (online !== this.state.online) this.set({ online });
      },
    });
  }

  /** Come back as the wallet used last time, without asking anything. */
  private async reconnect(): Promise<void> {
    const last = this.storage.get(CONNECTED_KEY);
    if (last === null) return;
    try {
      if (last === "browser") await this.connectBrowser();
      else if (last.startsWith("solana:") && !this.state.sim) await this.connectWallet(last.slice(7));
    } catch {
      this.storage.remove(CONNECTED_KEY);
    }
  }

  // --------------------------------------------------------------- prefs

  private readPrefs(): Prefs {
    try {
      return JSON.parse(this.storage.get(PREFS_KEY) ?? "{}") as Prefs;
    } catch {
      return {};
    }
  }

  private savePrefs(): void {
    const { feed, duration, stake, oneTapOn, chart } = this.state;
    this.storage.set(PREFS_KEY, JSON.stringify({ feed, duration, stake: stake.toString(), oneTapOn, chart }));
  }

  setFeed(feed: string): void {
    if (!this.state.config?.feeds.some((f) => f.id === feed)) return;
    this.set({ feed, tool: null });
    this.savePrefs();
    void this.loadDeep(feed);
  }

  /**
   * Fetch the long price history of a market, once, in the background: the
   * chart can then be dragged back through it. What is already here stays;
   * only older prices are added in front.
   */
  private async loadDeep(feed: string): Promise<void> {
    if (this.deep.has(feed)) return;
    this.deep.add(feed);
    try {
      const { points } = await this.api.prices(feed, DEEP_SECONDS);
      const have = this.live.history.get(feed) ?? [];
      const first = have[0]?.[0] ?? Infinity;
      const older = points.filter(([t]) => t < first);
      if (older.length === 0) return;
      this.live.history.set(feed, older.concat(have).slice(-HISTORY_CAP));
      for (const listener of this.liveListeners) listener();
    } catch {
      // Asked again the next time the market is chosen.
      this.deep.delete(feed);
    }
  }

  /**
   * The prices of the last half hour of a market: what the small charts and
   * the "last 30 min" figures read, however much history the chart holds.
   */
  recent(feed: string, seconds = FIRST_SECONDS): PricePoint[] {
    const points = this.live.history.get(feed) ?? [];
    const from = this.now() - seconds * 1000;
    let lo = 0;
    let hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid]![0] < from) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? points : points.slice(lo);
  }

  // --------------------------------------------------------------- chart

  setChartMode(mode: ChartMode): void {
    this.set({ chart: { ...this.state.chart, mode } });
    this.savePrefs();
  }

  /** The candle size in seconds, or null to follow the length of the option. */
  setChartInterval(interval: number | null): void {
    this.set({ chart: readChartPrefs({ ...this.state.chart, interval }) });
    this.savePrefs();
  }

  /** Switch an indicator on or off, or change its numbers (kept within their limits). */
  setIndicator<K extends IndicatorId>(id: K, change: Partial<IndicatorSettings[K]>): void {
    const current = this.state.chart.indicators;
    const indicators = readIndicators({ ...current, [id]: { ...current[id], ...change } });
    this.set({ chart: { ...this.state.chart, indicators } });
    this.savePrefs();
  }

  setTool(tool: DrawTool): void {
    if (tool !== this.state.tool) this.set({ tool });
  }

  private readDrawings(): Record<string, Drawing[]> {
    try {
      return readDrawings(JSON.parse(this.storage.get(DRAWINGS_KEY) ?? "{}"));
    } catch {
      return {};
    }
  }

  private saveDrawings(feed: string, list: Drawing[]): void {
    const drawings = { ...this.state.drawings };
    if (list.length > 0) drawings[feed] = list;
    else delete drawings[feed];
    this.set({ drawings });
    this.storage.set(DRAWINGS_KEY, JSON.stringify(drawings));
  }

  /** Add a line to the market in view. Returns its place in the list. */
  addDrawing(drawing: Drawing): number {
    const feed = this.state.feed;
    const list = [...(this.state.drawings[feed] ?? []), drawing].slice(-MAX_DRAWINGS);
    this.saveDrawings(feed, list);
    return list.length - 1;
  }

  moveDrawing(index: number, drawing: Drawing): void {
    const feed = this.state.feed;
    const list = this.state.drawings[feed] ?? [];
    if (index < 0 || index >= list.length) return;
    this.saveDrawings(
      feed,
      list.map((d, i) => (i === index ? drawing : d)),
    );
  }

  removeDrawing(index: number): void {
    const feed = this.state.feed;
    this.saveDrawings(
      feed,
      (this.state.drawings[feed] ?? []).filter((_, i) => i !== index),
    );
  }

  clearDrawings(): void {
    this.saveDrawings(this.state.feed, []);
  }

  setDuration(seconds: number): void {
    if (!this.state.config?.durations.some((d) => d.seconds === seconds)) return;
    this.set({ duration: seconds });
    this.savePrefs();
  }

  /** Set the stake, kept within the protocol's limits. */
  setStake(stake: bigint): void {
    const config = this.state.config;
    if (!config) return;
    const min = toBig(config.params.minStake);
    const max = toBig(config.params.maxStake);
    this.set({ stake: stake < min ? min : stake > max ? max : stake });
    this.savePrefs();
  }

  setOneTapOn(on: boolean): void {
    this.set({ oneTapOn: on });
    this.savePrefs();
  }

  // --------------------------------------------------------------- social

  /** Read the feed, the leaderboard and this wallet's own profile again. */
  async refreshSocial(): Promise<void> {
    const wallet = this.state.wallet;
    try {
      const social = await this.api.social(wallet?.owner);
      if (this.state.wallet !== wallet) return;
      this.set({ social });
    } catch {
      // What is on screen stays; the next read corrects it.
    }
  }

  private socialTimer = false;

  /** Somebody traded, a trade ended, liquidity went in. */
  private onFeed(event: FeedEvent): void {
    const social = this.state.social;
    if (social === null || social.feed.some((e) => e.id === event.id)) return;
    this.set({ social: { ...social, feed: [event, ...social.feed].slice(0, 40) } });
    // A result moves the leaderboard: read it again, once for a burst of them.
    if (event.kind === "open" || event.kind === "deposit" || this.socialTimer) return;
    this.socialTimer = true;
    this.later(1500, () => {
      this.socialTimer = false;
      void this.refreshSocial();
    });
  }

  /** Somebody changed their name: show it wherever they already are. */
  /** A market pays more or less than a moment ago: the ticket follows. */
  private onPayout(event: PayoutEvent): void {
    const { config } = this.state;
    if (config === null) return;
    this.set({
      config: {
        ...config,
        feeds: config.feeds.map((f) =>
          f.id === event.feed ? { ...f, payoutBps: event.payoutBps, volume: event.volume, next: event.next } : f,
        ),
      },
    });
  }

  private async reloadPayouts(): Promise<void> {
    try {
      const fresh = await this.api.config();
      const { config } = this.state;
      if (config !== null) this.set({ config: { ...config, feeds: fresh.feeds, payout: fresh.payout } });
    } catch {
      // The next event, or the next trade, brings them.
    }
  }

  private onProfile(profile: Profile): void {
    const social = this.state.social;
    if (social === null) return;
    const rename = <T extends { owner: string }>(item: T): T =>
      item.owner === profile.owner ? { ...item, name: profile.name, avatar: profile.avatar } : item;
    this.set({
      social: {
        ...social,
        feed: social.feed.map(rename),
        leaders: {
          day: social.leaders.day.map(rename),
          week: social.leaders.week.map(rename),
          all: social.leaders.all.map(rename),
        },
        you: social.you && social.you.owner === profile.owner ? { ...social.you, ...profile } : social.you,
      },
    });
  }

  /**
   * Whether this wallet can sign a profile change here: with the trading key
   * its account names, or with its own key when it is the wallet in this
   * browser. Another wallet turns one tap on first.
   */
  canSetProfile(): boolean {
    return this.tradingKey() !== null || this.state.wallet?.signText !== undefined;
  }

  /** Take a name and a picture. Signed here, checked by the service. */
  async saveProfile(name: string, avatar: string): Promise<void> {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error("Connect a wallet first.");
    const problem = nameProblem(name);
    if (problem) throw new Error(problem);
    const clean = name.replace(/\s+/g, " ").trim();
    const issuedAt = this.now();
    const message = profileMessage(wallet.owner, issuedAt, avatar, clean);
    const key = this.tradingKey();
    let signed: { vkey: string; signature: string };
    if (key !== null) signed = { vkey: key.vkey, signature: key.signText(message) };
    else if (wallet.signText) signed = wallet.signText(message);
    else throw new Error("Turn on one tap first: its trading key signs your name.");
    const { profile } = await this.api.setProfile({ owner: wallet.owner, name: clean, avatar, issuedAt, ...signed });
    this.onProfile(profile);
    this.notify("info", `You are ${profile.avatar} ${profile.name}`, "Everybody sees this name next to your trades");
    void this.refreshSocial();
  }

  go(route: Route): void {
    this.set({ route, sheet: null, entered: true });
    if (route === "leaders") void this.refreshSocial();
  }

  /** Leave the welcome screen without a wallet. */
  enter(): void {
    this.set({ entered: true });
  }

  open(sheet: Sheet): void {
    this.set({ sheet });
  }

  closeSheet(): void {
    this.set({ sheet: null });
  }

  // -------------------------------------------------------------- derived

  feedOf(id: string): Feed | undefined {
    return this.state.config?.feeds.find((f) => f.id === id);
  }

  /** The trading key this browser may use right now, or null. */
  tradingKey(): TradingKey | null {
    const { wallet, balance } = this.state;
    if (!wallet || !balance) return null;
    return usableTradingKey(loadTradingKey(this.storage, wallet.owner), balance.account.session, this.now());
  }

  /** One tap is set up and switched on. */
  oneTapActive(): boolean {
    return this.state.oneTapOn && this.tradingKey() !== null;
  }

  /** What the next trade can spend: the trading account with one tap, else the wallet. */
  spendable(): bigint {
    const { balance } = this.state;
    if (!balance) return 0n;
    return this.oneTapActive() ? toBig(balance.account.tusd) : toBig(balance.wallet?.tusd);
  }

  // --------------------------------------------------------------- wallet

  private async attach(wallet: WalletConnection, remember: string): Promise<void> {
    this.dropped.clear();
    this.seenAt.clear();
    this.closedAt.clear();
    this.landedAt.clear();
    this.set({ wallet, balance: null, positions: [], closed: [], activity: [], entered: true });
    this.storage.set(CONNECTED_KEY, remember);
    this.openStream(wallet.owner);
    await this.refresh();
    void this.refreshSocial();
  }

  async connectBrowser(): Promise<void> {
    await this.attach(browserWallet(this.storage), "browser");
  }

  async connectWallet(id: string): Promise<void> {
    await this.attach(await connectSolana(id, this.state.config?.network), `solana:${id}`);
  }

  disconnect(): void {
    this.storage.remove(CONNECTED_KEY);
    this.dropped.clear();
    this.seenAt.clear();
    this.set({
      wallet: null,
      balance: null,
      positions: [],
      closed: [],
      activity: [],
      sheet: null,
      route: "trade",
      entered: false,
    });
    this.openStream(null);
    void this.refreshSocial();
  }

  /** Read balances, positions and the vault again. */
  async refresh(): Promise<void> {
    const wallet = this.state.wallet;
    // The leaderboard is read again while it is on screen; elsewhere the
    // stream's events keep the feed going.
    if (this.state.route === "leaders") void this.refreshSocial();
    try {
      if (!wallet) {
        this.set({ vault: await this.api.vault() });
        return;
      }
      const [balance, positions, vault] = await Promise.all([
        this.api.balance(wallet.owner, wallet.address),
        this.api.positions(wallet.owner),
        this.api.vault(wallet.address),
      ]);
      if (this.state.wallet !== wallet) return;
      this.set({ balance, vault });
      this.applyPositions(positions.open, positions.closed);
    } catch {
      // Keep what is on screen; the next refresh or event corrects it.
    }
  }

  private refreshSoon(): void {
    const block = this.state.config?.blockTimeMs ?? 1_000;
    this.later(800, () => void this.refresh());
    this.later(block + 1500, () => void this.refresh());
    this.later(block * 2 + 3000, () => void this.refresh());
  }

  // --------------------------------------------------------------- events

  private onPrice(event: PriceEvent): void {
    this.live.prices.set(event.feed, { price: event.price, t: event.t });
    let points = this.live.history.get(event.feed);
    if (!points) {
      points = [];
      this.live.history.set(event.feed, points);
    }
    const second = Math.floor(event.t / 1000) * 1000;
    const last = points[points.length - 1];
    if (last && last[0] === second) last[1] = event.price;
    else if (!last || second > last[0]) {
      points.push([second, event.price]);
      if (points.length > HISTORY_CAP) points.splice(0, points.length - HISTORY_CAP);
    }
    for (const listener of this.liveListeners) listener();
  }

  private onBalance(balance: Balance): void {
    const wallet = this.state.wallet;
    if (!wallet) return;
    this.balanceEvents++;
    if (balance.wallet === null) {
      // The stream knows the owner, not the wallet's address: keep the wallet
      // part and read it again.
      const previous = this.state.balance;
      this.set({ balance: { ...balance, wallet: previous?.wallet ?? null, shares: previous?.shares ?? balance.shares } });
      this.later(300, () => void this.refresh());
    } else this.set({ balance });
  }

  private onVault(vault: Vault): void {
    const mine = this.state.vault;
    // The vault as everyone gets it carries nobody's share: keep ours, valued
    // at the new exit price, until the next read brings it again.
    if (vault.address === null && this.state.wallet && mine && mine.address !== null) {
      const total = toBig(vault.shares);
      const worth = (shares: string) => (total === 0n ? 0n : (toBig(shares) * toBig(vault.liquid)) / total).toString();
      this.set({
        vault: {
          ...vault,
          address: mine.address,
          yourShares: mine.yourShares,
          yourValue: worth(mine.yourShares),
          requests: mine.requests.map((r) => ({ ...r, value: worth(r.shares) })),
        },
      });
      return;
    }
    this.set({ vault });
  }

  /** The keeper paid one of this wallet's withdrawals. */
  private onWithdrawal(paid: WithdrawalPaid): void {
    if (this.state.activity.some((a) => a.id === `paid-${paid.id}`)) return;
    this.notify("info", `${usd(paid.amount)} in your wallet`, "Your vault withdrawal was paid");
    this.set({
      activity: [
        {
          id: `paid-${paid.id}`,
          label: "Vault withdrawal paid",
          detail: "Vault to wallet",
          amount: usd(paid.amount),
          txHash: paid.txHash,
          at: this.now(),
        },
        ...this.state.activity,
      ].slice(0, 30),
    });
    this.refreshSoon();
  }

  private onPosition(position: Position): void {
    const wallet = this.state.wallet;
    if (!wallet || position.owner !== wallet.owner) return;
    this.upsert(position, true);
  }

  /** Take one position's latest state. `announce`: tell the trader how it ended. */
  private upsert(position: Position, announce: boolean): void {
    if (this.dropped.has(position.id)) return;
    const { positions, closed } = this.state;
    const wasOpen = positions.some((p) => p.id === position.id);
    const others = positions.filter((p) => p.id !== position.id);

    if (position.state === "failed") {
      this.dropped.add(position.id);
      this.set({ positions: others });
      if (wasOpen || announce) this.notify("error", "Not placed", NO_BLOCK);
      return;
    }
    if (isFinal(position.state)) {
      const already = closed.some((p) => p.id === position.id);
      this.set({
        positions: others,
        closed: [position, ...closed.filter((p) => p.id !== position.id)].sort((a, b) => b.expiry - a.expiry),
      });
      if (announce && !already) {
        this.closedAt.set(position.id, this.now());
        this.announce(position);
      }
      return;
    }
    if (!this.seenAt.has(position.id)) this.seenAt.set(position.id, this.now());
    this.markLanded(position, positions.find((p) => p.id === position.id));
    this.set({ positions: [...others, position].sort((a, b) => a.openedAt - b.openedAt) });
  }

  /** Note the moment a position this browser saw sending is first seen on chain. */
  private markLanded(next: Position, previous: Position | undefined): void {
    if (next.state === "open" && previous?.state === "sending" && !this.landedAt.has(next.id)) {
      this.landedAt.set(next.id, this.now());
    }
  }

  /** Take the service's full lists, keeping what it has not heard of yet. */
  private applyPositions(open: Position[], closed: Position[]): void {
    const now = this.now();
    // The lists can be older than an event: a read is applied when the
    // slowest of its requests has answered, and a trade can end meanwhile.
    // The service never opens a finished trade again, so one this page has
    // seen end stays ended, with the result it was told.
    const over = this.state.closed.filter(
      (p) => open.some((q) => q.id === p.id) && !closed.some((q) => q.id === p.id),
    );
    if (over.length > 0) {
      open = open.filter((p) => !over.some((q) => q.id === p.id));
      closed = [...closed, ...over];
    }
    const known = new Set(open.map((p) => p.id));
    const finished = new Set(closed.map((p) => p.id));
    // A trade just sent may be missing from a list read a moment earlier.
    const fresh = this.state.positions.filter(
      (p) => !known.has(p.id) && !finished.has(p.id) && p.state === "sending" && now - (this.seenAt.get(p.id) ?? 0) < 15_000,
    );
    const ended = closed.filter((p) => this.state.positions.some((q) => q.id === p.id));
    const gone = this.state.positions.filter((p) => !known.has(p.id) && !finished.has(p.id) && !fresh.includes(p));
    for (const p of open) {
      if (!this.seenAt.has(p.id)) this.seenAt.set(p.id, now);
      this.markLanded(p, this.state.positions.find((q) => q.id === p.id));
    }
    this.set({
      positions: [...open.filter((p) => !this.dropped.has(p.id) && p.state !== "failed" && !isFinal(p.state)), ...fresh].sort(
        (a, b) => a.openedAt - b.openedAt,
      ),
      closed: closed.filter((p) => isFinal(p.state)).sort((a, b) => b.expiry - a.expiry),
    });
    for (const p of ended) {
      this.closedAt.set(p.id, now);
      this.announce(p);
    }
    // In neither list any more: it never landed.
    for (const p of gone) {
      if (p.state === "sending") {
        this.dropped.add(p.id);
        this.notify("error", "Not placed", NO_BLOCK);
      }
    }
  }

  private announce(p: Position): void {
    const name = `${p.feed} ${p.side === "higher" ? "Higher" : "Lower"}`;
    if (p.state === "won") this.notify("win", usd(toBig(p.reserve), { signed: true }), `${name} won`);
    else if (p.state === "lost") this.notify("loss", usd(-toBig(p.stake)), `${name} lost`);
    else if (p.state === "tie") this.notify("info", `${usd(p.stake)} returned`, `${p.feed} closed at your entry price`);
    else if (p.state === "refunded") this.notify("info", `${usd(p.stake)} returned`, "No closing price was published");
  }

  notify(tone: Notice["tone"], title: string, text?: string): void {
    const id = ++this.noticeId;
    this.set({ notices: [...this.state.notices.slice(-3), { id, tone, title, text }] });
    this.later(4500, () => this.dismiss(id));
  }

  dismiss(id: number): void {
    if (this.state.notices.some((n) => n.id === id)) {
      this.set({ notices: this.state.notices.filter((n) => n.id !== id) });
    }
  }

  // --------------------------------------------------------------- trades

  /** Why a trade of the current stake cannot be placed, or null. */
  blocker(): string | null {
    const { config, stake, wallet, balance } = this.state;
    if (!config) return "Loading";
    if (!wallet) return null;
    if (config.settings.paused) return "Trading is paused. Open trades still settle.";
    if (!balance) return null;
    if (stake > this.spendable()) {
      return this.oneTapActive()
        ? "Your trading account does not hold that much. Deposit to keep trading."
        : "Your wallet does not hold that much USDC.";
    }
    return null;
  }

  /**
   * Higher or Lower was tapped. With one tap on, the trade is sent at once and
   * the next tap does not wait for it; otherwise the confirm sheet opens.
   */
  tap(side: Side): void {
    const { wallet } = this.state;
    if (!wallet) {
      this.open({ kind: "connect" });
      return;
    }
    const blocker = this.blocker();
    if (blocker) {
      this.notify("error", "Can't place this trade", blocker);
      return;
    }
    const key = this.oneTapActive() ? this.tradingKey() : null;
    if (key) void this.oneTap(side, key);
    else this.open({ kind: "confirm", side });
  }

  private async oneTap(side: Side, key: TradingKey): Promise<void> {
    const { wallet, feed, stake, duration } = this.state;
    if (!wallet) return;
    let placed: Position | null = null;
    let answered = false;
    const eventsBefore = this.balanceEvents;
    this.set({ inFlight: this.state.inFlight + 1 });
    try {
      const quoted = await this.api.trade({
        owner: wallet.owner,
        feed,
        side,
        stake: stake.toString(),
        duration,
        // What the ticket shows: nobody is paid less than they saw.
        minPayoutBps: this.feedOf(feed)?.payoutBps,
      });
      placed = quoted.position;
      answered = true;
      this.set({ inFlight: Math.max(0, this.state.inFlight - 1) });
      // The line goes up now, at the price the service locked.
      this.upsert(quoted.position, false);
      // Unless the service's own balance event already came with the answer.
      if (this.balanceEvents === eventsBefore) this.debit(toBig(quoted.position.stake));
      this.upsert(await this.signTrade(quoted.id, quoted.message, key), true);
    } catch (err) {
      if (!answered) this.set({ inFlight: Math.max(0, this.state.inFlight - 1) });
      if (placed) {
        this.dropped.add(placed.id);
        this.set({ positions: this.state.positions.filter((p) => p.id !== placed!.id) });
        this.notify("error", "Not placed", "Your stake was not used.");
        void this.refresh();
      } else {
        if (err instanceof ApiError && err.code === "PAYOUT_MOVED") void this.reloadPayouts();
        this.notify("error", "Can't place this trade", describeError(err));
      }
    }
  }

  /**
   * Sign a one-tap trade with the trading key. When the vault moved since the
   * trade was built, the service answers with the trade built again: that is
   * signed and sent under the same id, without a word, a few times at most.
   */
  private async signTrade(id: string, message: string, key: TradingKey): Promise<Position> {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.api.tradeSign({ id, vkey: key.vkey, signature: key.sign(message) })).position;
      } catch (err) {
        const draft = rebuildOf(err);
        if (!draft || attempt >= MAX_REBUILDS) throw err;
        id = draft.id;
        message = draft.message;
      }
    }
  }

  /** Show a stake as spent before the service's balance event says so. */
  private debit(stake: bigint): void {
    const balance = this.state.balance;
    if (!balance) return;
    const left = toBig(balance.account.tusd) - stake;
    this.set({ balance: { ...balance, account: { ...balance.account, tusd: (left < 0n ? 0n : left).toString() } } });
    this.later(400, () => void this.refresh());
  }

  // ------------------------------------------------- wallet-signed actions

  /** Ask the service for a transaction the wallet will sign. */
  async build(action: BuildAction): Promise<BuildResponse> {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error("Connect a wallet first.");
    const snapshot = await wallet.snapshot();
    return this.api.buildTx({ ...action, wallet: snapshot });
  }

  /**
   * Sign a built transaction with the wallet and hand it back to the service.
   * When the vault moved since it was built, the service answers with the same
   * request built again, and that is signed instead: at once by the wallet in
   * this browser; by another wallet after telling the person why it opens again.
   */
  async signAndSubmit(
    built: BuildResponse,
    log: { label: string; detail: string; amount: string },
  ): Promise<SubmitResponse> {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error("Connect a wallet first.");
    let draft: Draft = built;
    let result: SubmitResponse;
    for (let attempt = 0; ; attempt++) {
      const signed = await wallet.sign(draft.tx, draft.message);
      try {
        result = await this.api.submitTx({ id: draft.id, ...signed });
        break;
      } catch (err) {
        const next = rebuildOf(err);
        if (!next || attempt >= MAX_REBUILDS) throw err;
        draft = next;
        if (wallet.kind !== "browser") this.notify("info", "The vault moved, please sign again");
      }
    }
    this.set({
      activity: [{ id: built.id, ...log, txHash: result.txHash, at: this.now() }, ...this.state.activity].slice(0, 30),
    });
    if (result.position) this.upsert(result.position, false);
    this.refreshSoon();
    return result;
  }

  /**
   * Build, sign and submit. A build that ran out before it was sent (410
   * `QUOTE_EXPIRED`) is asked for again. Not for trades: there a new build is
   * a new price, and the person is shown it first.
   */
  private async send(action: BuildAction, log: { label: string; detail: string; amount: string }): Promise<SubmitResponse> {
    for (let attempt = 0; ; attempt++) {
      const built = await this.build(action);
      try {
        return await this.signAndSubmit(built, log);
      } catch (err) {
        if (!isQuoteExpired(err) || attempt >= MAX_REQUOTES) throw err;
        if (this.state.wallet?.kind !== "browser") this.notify("info", "That took too long, please sign again");
      }
    }
  }

  /**
   * Move USDC from the wallet into the trading account. With no usable trading
   * key yet, this is also what turns one tap on: a new key is made here and
   * named in the transaction the wallet signs.
   */
  async fundAccount(amount: bigint, lastsSeconds: number): Promise<SubmitResponse> {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error("Connect a wallet first.");
    const existing = this.tradingKey();
    const previous = loadTradingKey(this.storage, wallet.owner);
    const key = existing ?? createTradingKey(this.storage, wallet.owner, this.now() + lastsSeconds * 1000);
    try {
      const result = await this.send(
        { action: "account.fund", params: { amount: amount.toString(), session: { key: key.vkey, expiry: key.expiry } } },
        { label: existing ? "Deposit" : "One tap on", detail: "Wallet to trading account", amount: usd(amount) },
      );
      this.setOneTapOn(true);
      return result;
    } catch (err) {
      // Nothing was signed with the new key: forget it.
      if (!existing && previous === null) forgetTradingKey(this.storage, wallet.owner);
      throw err;
    }
  }

  async withdrawAccount(amount: bigint | "all"): Promise<SubmitResponse> {
    const total = toBig(this.state.balance?.account.tusd);
    return this.send(
      { action: "account.withdraw", params: { amount: amount === "all" ? "all" : amount.toString() } },
      { label: "Withdraw", detail: "Trading account to wallet", amount: usd(amount === "all" ? total : amount) },
    );
  }

  /**
   * Put USDC into the vault. What the wallet does not hold comes out of the
   * trading account, in the same transaction: one signature either way.
   */
  async vaultDeposit(amount: bigint): Promise<SubmitResponse> {
    const { fromAccount } = depositSources(amount, this.state.balance);
    return this.send(
      {
        action: "vault.deposit",
        params: { amount: amount.toString(), ...(fromAccount > 0n ? { fromAccount: fromAccount.toString() } : {}) },
      },
      {
        label: "Vault deposit",
        detail: fromAccount === 0n ? "Wallet to vault" : fromAccount === amount ? "Trading account to vault" : "Wallet and trading account to vault",
        amount: usd(amount),
      },
    );
  }

  /**
   * Ask to take shares out of the vault. Nothing is paid now: the shares are
   * locked in a request, and paid after the vault's notice period. `value` is
   * what they are worth at the exit price today.
   */
  async vaultWithdraw(shares: bigint, value: bigint): Promise<SubmitResponse> {
    return this.send(
      { action: "vault.withdraw", params: { shares: shares.toString() } },
      { label: "Withdrawal requested", detail: "Shares wait in the vault", amount: usd(value) },
    );
  }

  /** Take a withdrawal request back: the shares return to the wallet. */
  async vaultCancel(request: string, value: bigint): Promise<SubmitResponse> {
    return this.send(
      { action: "vault.cancel", params: { request } },
      { label: "Withdrawal cancelled", detail: "Shares back in your wallet", amount: usd(value) },
    );
  }

  /** Take a due withdrawal now, at the exit price, instead of waiting for the keeper. */
  async vaultClaim(request: string, value: bigint): Promise<SubmitResponse> {
    return this.send(
      { action: "vault.claim", params: { request } },
      { label: "Vault withdrawal", detail: "Vault to wallet", amount: usd(value) },
    );
  }

  /** Ask the faucet for test funds. */
  async faucet(): Promise<void> {
    const wallet = this.state.wallet;
    if (!wallet) throw new Error("Connect a wallet first.");
    const result = await this.api.faucet(wallet.address);
    this.set({
      activity: [
        {
          id: `faucet-${result.txHash}`,
          label: "Test funds",
          detail: result.sol ? "Faucet: USDC and test SOL" : "Faucet: USDC",
          amount: usd(result.tusd),
          txHash: result.txHash,
          at: this.now(),
        },
        ...this.state.activity,
      ].slice(0, 30),
    });
    this.refreshSoon();
  }
}
