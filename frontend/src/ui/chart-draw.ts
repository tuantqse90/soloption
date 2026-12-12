import type { Position, PricePoint } from "../api/types";
import { firstAt, type Candle, type Drawing, type Study } from "../lib/chart";
import { clock, countdown, countdownPadded } from "../lib/grid";
import { indicatorLabel, type IndicatorSettings, type Line } from "../lib/indicators";
import { formatPrice, toBig, usd, usdShort } from "../lib/money";

// The trade chart, drawn on a canvas every frame: candles or a line, the
// indicators a trader switched on (on the prices, or in panes below them), the
// current price, the purchase-time and expiry markers of the round a tap would
// join, one entry line per open trade, and the lines the trader drew. A
// trade's line is dashed while its transaction waits to be confirmed ("Confirming")
// and solid once it is.
//
// The view follows the clock until the trader drags it into the past; then it
// holds still at that time until they come back.

/** Where the trader put the view. */
export type ChartWindow = {
  /** Null: follow the clock. Else the time at the left edge, held still. */
  left: number | null;
  /** Width of a held view, in ms. */
  span: number;
  /** While following: how much past is shown, as a multiple of the usual. */
  zoom: number;
  /** Stretch of the price scale; 1 fits what is in view. */
  stretch: number;
};

export type ChartModel = {
  now: number;
  points: PricePoint[];
  price: number | null;
  decimals: number;
  duration: number;
  cutoff: number;
  /** Expiry of the round a tap would join now. */
  expiry: number;
  positions: Position[];
  /** Trades that ended a moment ago, with when their result arrived. */
  results: { position: Position; at: number }[];
  /** When each position was first seen on chain. */
  landedAt: Map<string, number>;
  mode: "candles" | "line";
  compact: boolean;
  /** Seconds in a candle. */
  interval: number;
  /** Every candle there is of that size, and the indicator lines over them. */
  bars: Candle[];
  study: Study;
  indicators: IndicatorSettings;
  window: ChartWindow;
  drawings: Drawing[];
  /** The drawing the trader picked, by index. */
  selected: number | null;
  /** A trend line with one end placed and the other under the pointer. */
  draft: Drawing | null;
  /** A mouse over the chart, in canvas pixels. */
  cursor: { x: number; y: number } | null;
};

export type ChartView = { t0: number; t1: number; p0: number; p1: number };
export type ChartHit = { x: number; y: number; w: number; h: number; ids: string[] };

/** What a frame leaves behind for the pointer handlers: where things are and how far the view can go. */
export type ChartFrame = {
  view: ChartView;
  hits: ChartHit[];
  /** The remove button of the picked drawing. */
  handles: { x: number; y: number; r: number; index: number }[];
  plotW: number;
  axisW: number;
  top: number;
  /** Height of the price pane, and of it with the indicator panes below. */
  mainH: number;
  bodyH: number;
  /** The edges of the view if it followed the clock, and the zoom that view has. */
  liveLeft: number;
  liveRight: number;
  zoom: number;
  minSpan: number;
  maxSpan: number;
};

const FONT = "Roboto, 'Helvetica Neue', Arial, sans-serif";
const GREEN = "#3BD16F";
const RED = "#FF6B5B";
const GREEN_DEEP = "#00852A";
const RED_DEEP = "#C13B2B";
const MUTED = "#8F95A3";
const SOFT = "#C9CDD6";
const INK = "#E9EBEF";
// Indicator lines. Green and red stay with rising and falling prices; these
// three are told apart on the dark surface with any colour vision.
const AMBER = "#F2C94C";
const BLUE = "#338CED";
const MAGENTA = "#E24D8B";
const ORANGE = "#E76624";

function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const power = Math.pow(10, Math.floor(Math.log10(raw)));
  const unit = raw / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

/** How much past the view shows when nobody zoomed: enough of the option, and enough candles. */
function usualPast(m: ChartModel): number {
  const byOption = Math.min(m.compact ? m.duration * 1.5 : m.duration * 2.6, 1700);
  const byCandles = m.interval * (m.compact ? 28 : 48);
  return Math.max(byOption, byCandles) * 1000;
}

/** The time window: following the clock, or held where the trader left it. */
function timeWindow(
  m: ChartModel,
  minSpan: number,
  maxSpan: number,
): { t0: number; t1: number; liveLeft: number; liveRight: number; zoom: number } {
  const pad = m.compact ? 0.13 : 0.085;
  let end = m.expiry;
  for (const p of m.positions) if (p.expiry > end) end = p.expiry;
  const ahead = end - m.now;
  const usual = usualPast(m);
  const least = Math.max(m.interval * 8000, minSpan / (1 + pad) - ahead);
  const most = Math.max(least, maxSpan / (1 + pad) - ahead);
  const past = clamp(usual * m.window.zoom, least, most);
  const liveLeft = m.now - past;
  const liveRight = end + (end - liveLeft) * pad;
  if (m.window.left === null) return { t0: liveLeft, t1: liveRight, liveLeft, liveRight, zoom: past / usual };
  const span = clamp(m.window.span, minSpan, maxSpan);
  return { t0: m.window.left, t1: m.window.left + span, liveLeft, liveRight, zoom: past / usual };
}

/** The price range that fits what the time window shows. */
function priceRange(m: ChartModel, t0: number, t1: number): { p0: number; p1: number } {
  const size = m.interval * 1000;
  let lo = Infinity;
  let hi = -Infinity;
  const bands = m.study.bb;
  for (let i = Math.max(0, firstAt(m.bars, t0 - size)); i < m.bars.length; i++) {
    const bar = m.bars[i]!;
    if (bar.t > t1) break;
    if (bar.l < lo) lo = bar.l;
    if (bar.h > hi) hi = bar.h;
    const upper = bands?.upper[i];
    const lower = bands?.lower[i];
    if (upper !== null && upper !== undefined && upper > hi) hi = upper;
    if (lower !== null && lower !== undefined && lower < lo) lo = lower;
  }
  if (m.price !== null && m.now >= t0 && m.now <= t1) {
    lo = Math.min(lo, m.price);
    hi = Math.max(hi, m.price);
  }
  for (const p of m.positions) {
    if (p.expiry < t0 || p.openedAt > t1) continue;
    lo = Math.min(lo, p.strike);
    hi = Math.max(hi, p.strike);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = m.price ?? 0;
    hi = m.price ?? 1;
  }
  const middle = (lo + hi) / 2;
  const span = Math.max(hi - lo, Math.abs(middle) * 0.0012, 1e-9);
  const stretch = m.window.stretch;
  return { p0: middle - span * 0.74 * stretch, p1: middle + span * 0.8 * stretch };
}

function approach(from: ChartView | null, to: ChartView, held: boolean): ChartView {
  if (!from) return to;
  // Time follows the clock (or the trader's hand) exactly; only a jump of the
  // far edge (a new round) and the price range are eased.
  const k = 0.16;
  const mix = (a: number, b: number) => (Math.abs(b - a) < 1e-12 ? b : a + (b - a) * k);
  return { t0: to.t0, t1: held ? to.t1 : mix(from.t1, to.t1), p0: mix(from.p0, to.p0), p1: mix(from.p1, to.p1) };
}

/** The time under a pixel of the frame, and the price (in the price pane). */
export function timeAt(frame: ChartFrame, px: number): number {
  return frame.view.t0 + (px / frame.plotW) * (frame.view.t1 - frame.view.t0);
}

export function priceAt(frame: ChartFrame, py: number): number {
  return frame.view.p1 - ((py - frame.top) / frame.mainH) * (frame.view.p1 - frame.view.p0);
}

/** The drawing under a point, the last drawn first; null when there is none within `slop` pixels. */
export function drawingAt(frame: ChartFrame, drawings: Drawing[], px: number, py: number, slop = 6): number | null {
  if (px > frame.plotW || py < frame.top || py > frame.top + frame.mainH) return null;
  const x = (t: number) => ((t - frame.view.t0) / (frame.view.t1 - frame.view.t0)) * frame.plotW;
  const y = (p: number) => frame.top + (1 - (p - frame.view.p0) / (frame.view.p1 - frame.view.p0)) * frame.mainH;
  for (let i = drawings.length - 1; i >= 0; i--) {
    const d = drawings[i]!;
    if (d.kind === "level") {
      if (Math.abs(py - y(d.price)) <= slop) return i;
      continue;
    }
    const ax = x(d.t1);
    const ay = y(d.p1);
    const bx = x(d.t2);
    const by = y(d.p2);
    const length = (bx - ax) ** 2 + (by - ay) ** 2;
    const along = length === 0 ? 0 : clamp(((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / length, 0, 1);
    if (Math.hypot(px - (ax + along * (bx - ax)), py - (ay + along * (by - ay))) <= slop) return i;
  }
  return null;
}

const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400];

type Chip = {
  x: number;
  y: number;
  w: number;
  ids: string[];
  winning: boolean;
  side: Position["side"];
  label: string;
  pending: boolean;
  fresh: boolean;
  settling: boolean;
  note: string;
};

/** Draw one frame. Returns where things ended up: the eased view, to pass in again, and what can be clicked. */
export function drawChart(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  m: ChartModel,
  previous: ChartView | null,
): ChartFrame {
  const hits: ChartHit[] = [];
  const handles: ChartFrame["handles"] = [];
  const size = m.interval * 1000;
  const bars = m.bars;
  // The axis is as wide as the price tag needs: a 9-character price does not fit what 0.4521 does.
  ctx.font = `700 ${m.compact ? 12 : 14}px ${FONT}`;
  const widest = formatPrice(Math.max(Math.abs(previous?.p1 ?? 0), m.price ?? bars[bars.length - 1]?.c ?? 0), m.decimals);
  const axisW = Math.max(m.compact ? 58 : 88, Math.ceil(ctx.measureText(widest).width) + 26);
  const top = m.compact ? 6 : 10;
  const bottom = m.compact ? 30 : 36;
  const plotW = Math.max(40, w - axisW);
  const bodyH = Math.max(40, h - top - bottom);

  // Indicator panes sit below the prices, which keep at least half the height.
  const paneIds = (["rsi", "macd", "stoch"] as const).filter((id) => m.study[id] !== null);
  const paneH = paneIds.length === 0 ? 0 : Math.floor(Math.min(m.compact ? 62 : 104, (bodyH * 0.5) / paneIds.length));
  const mainH = bodyH - paneH * paneIds.length;

  // A candle is never narrower than 2 pixels nor wider than 60, and the view
  // does not zoom out far past the prices there are.
  const minSpan = (plotW / (m.compact ? 40 : 60)) * size;
  const known = m.points.length > 0 ? m.now - m.points[0]![0] : 0;
  const maxSpan = Math.max(minSpan * 2, Math.min((plotW / 2) * size, Math.max(known * 1.5, usualPast(m) * 2)));
  const time = timeWindow(m, minSpan, maxSpan);
  const held = m.window.left !== null;
  const view = approach(previous, { t0: time.t0, t1: time.t1, ...priceRange(m, time.t0, time.t1) }, held);

  const x = (t: number) => ((t - view.t0) / (view.t1 - view.t0)) * plotW;
  const y = (p: number) => top + (1 - (p - view.p0) / (view.p1 - view.p0)) * mainH;
  const small = m.compact ? 11 : 12;
  // The candles in view, with one either side so lines run off the edges.
  const from = Math.max(0, firstAt(bars, view.t0 - size) - 1);
  const to = Math.min(bars.length - 1, firstAt(bars, view.t1 + 1));

  // The candle the legends read: the one under the pointer, else the latest.
  const cursor = m.cursor;
  const hovering = cursor !== null && cursor.x >= 0 && cursor.x <= plotW && cursor.y >= top && cursor.y <= top + bodyH;
  let focus = bars.length - 1;
  if (hovering) {
    const bucket = Math.floor((view.t0 + (cursor.x / plotW) * (view.t1 - view.t0)) / size) * size;
    const i = firstAt(bars, bucket);
    focus = i < bars.length && bars[i]!.t === bucket ? i : Math.min(bars.length - 1, Math.max(0, i - 1));
  }

  const strokeLine = (line: Line, color: string, scale: (v: number) => number, width = 1.5) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    let pen = false;
    for (let i = from; i <= to; i++) {
      const v = line[i];
      if (v === null || v === undefined) {
        pen = false;
        continue;
      }
      const px = x(bars[i]!.t + size / 2);
      if (pen) ctx.lineTo(px, scale(v));
      else ctx.moveTo(px, scale(v));
      pen = true;
    }
    ctx.stroke();
  };

  // A row of legend keys: a swatch carries the colour, the text stays in the text inks.
  type Key = { color?: string; name?: string; value?: string };
  const legend = (lx: number, ly: number, keys: Key[]) => {
    ctx.textAlign = "left";
    let cx = lx;
    for (const key of keys) {
      if (key.color) {
        ctx.strokeStyle = key.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(cx, ly);
        ctx.lineTo(cx + 10, ly);
        ctx.stroke();
        cx += 15;
      }
      if (key.name) {
        ctx.font = `400 ${small}px ${FONT}`;
        ctx.fillStyle = SOFT;
        ctx.fillText(key.name, cx, ly + 0.5);
        cx += ctx.measureText(key.name).width + 6;
      }
      if (key.value) {
        ctx.font = `500 ${small}px ${FONT}`;
        ctx.fillStyle = "#FFFFFF";
        ctx.fillText(key.value, cx, ly + 0.5);
        cx += ctx.measureText(key.value).width + 6;
      }
      cx += 6;
    }
  };
  const at = (line: Line | undefined) => {
    const v = line?.[focus];
    return v === null || v === undefined ? null : v;
  };
  const priced = (v: number | null) => (v === null ? "–" : formatPrice(v, m.decimals));
  const plain = (v: number | null, digits: number) => (v === null ? "–" : v.toFixed(digits));

  ctx.clearRect(0, 0, w, h);
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";

  // Price grid and axis labels.
  const step = niceStep((view.p1 - view.p0) / (m.compact ? 4 : 6));
  ctx.font = `400 ${small}px ${FONT}`;
  ctx.textAlign = "right";
  for (let p = Math.ceil(view.p0 / step) * step; p < view.p1; p += step) {
    const py = Math.round(y(p)) + 0.5;
    if (py < top + 8 || py > top + mainH - 4) continue;
    ctx.strokeStyle = "rgba(255,255,255,0.045)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(plotW, py);
    ctx.stroke();
    // The pointer's own price tag takes the place of a label it would sit on.
    if (hovering && cursor.y <= top + mainH && Math.abs(py - cursor.y) < 16) continue;
    ctx.fillStyle = SOFT;
    ctx.fillText(formatPrice(p, m.decimals), w - 8, py);
  }

  // Time grid and labels: as fine as fits without the labels touching.
  const buyX = Math.round(x(m.expiry - m.cutoff * 1000)) + 0.5;
  const expX = Math.round(x(m.expiry)) + 0.5;
  const tickSeconds =
    TIME_STEPS.find((s) => ((s * 1000) / (view.t1 - view.t0)) * plotW >= (m.compact ? 62 : 84)) ?? 28_800;
  ctx.textAlign = "center";
  for (let t = Math.ceil(view.t0 / (tickSeconds * 1000)) * tickSeconds * 1000; t < view.t1; t += tickSeconds * 1000) {
    const px = Math.round(x(t)) + 0.5;
    if (px < 24 || px > plotW - 24) continue;
    ctx.strokeStyle = "rgba(255,255,255,0.035)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, top);
    ctx.lineTo(px, top + bodyH);
    ctx.stroke();
    // The round's own markers have the bottom row to themselves.
    if (Math.abs(px - expX) < 36 || Math.abs(px - buyX) < 24) continue;
    // So does the time under the pointer.
    if (hovering && Math.abs(px - cursor.x) < 62) continue;
    ctx.fillStyle = SOFT;
    ctx.fillText(clock(t, tickSeconds < 60), px, h - bottom / 2 + 2);
  }

  // Indicator panes.
  paneIds.forEach((id, index) => {
    const y0 = top + mainH + index * paneH;
    const inner = paneH - 14;
    ctx.strokeStyle = "rgba(255,255,255,0.10)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y0) + 0.5);
    ctx.lineTo(w, Math.round(y0) + 0.5);
    ctx.stroke();
    const guide = (py: number, label: string) => {
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(py) + 0.5);
      ctx.lineTo(plotW, Math.round(py) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = `400 ${small - 1}px ${FONT}`;
      ctx.fillStyle = MUTED;
      ctx.textAlign = "right";
      ctx.fillText(label, w - 8, py);
    };
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y0 + 1, w, paneH - 1);
    ctx.clip();
    const keys: Key[] = [];
    if (id === "macd") {
      const lines = m.study.macd!;
      let reach = 0;
      for (let i = from; i <= to; i++) {
        for (const line of [lines.macd, lines.signal, lines.hist]) {
          const v = line[i];
          if (v !== null && v !== undefined && Math.abs(v) > reach) reach = Math.abs(v);
        }
      }
      if (!(reach > 0)) reach = 1;
      const scale = (v: number) => y0 + 7 + (1 - (v / (reach * 1.1) + 1) / 2) * inner;
      guide(scale(0), "0");
      // The histogram: how far the MACD line is from its signal, above or below.
      const bw = Math.max(1, (x(size) - x(0)) * 0.6);
      for (let i = from; i <= to; i++) {
        const v = lines.hist[i];
        if (v === null || v === undefined) continue;
        ctx.fillStyle = v >= 0 ? "rgba(59,209,111,0.5)" : "rgba(255,107,91,0.5)";
        const zero = scale(0);
        const py = scale(v);
        ctx.fillRect(x(bars[i]!.t + size / 2) - bw / 2, Math.min(zero, py), bw, Math.max(1, Math.abs(py - zero)));
      }
      strokeLine(lines.macd, BLUE, scale);
      strokeLine(lines.signal, ORANGE, scale);
      const digits = Math.min(m.decimals + 1, 6);
      keys.push({ name: indicatorLabel("macd", m.indicators) });
      if (!m.compact) {
        keys.push({ color: BLUE, name: "MACD", value: plain(at(lines.macd), digits) });
        keys.push({ color: ORANGE, name: "Signal", value: plain(at(lines.signal), digits) });
        keys.push({ name: "Hist", value: plain(at(lines.hist), digits) });
      }
    } else {
      const scale = (v: number) => y0 + 7 + (1 - v / 100) * inner;
      const [low, high] = id === "rsi" ? [30, 70] : [20, 80];
      ctx.fillStyle = "rgba(255,255,255,0.025)";
      ctx.fillRect(0, scale(high), plotW, scale(low) - scale(high));
      guide(scale(high), String(high));
      guide(scale(low), String(low));
      if (id === "rsi") {
        strokeLine(m.study.rsi!, BLUE, scale);
        keys.push({ color: BLUE, name: indicatorLabel("rsi", m.indicators), value: plain(at(m.study.rsi!), 1) });
      } else {
        const lines = m.study.stoch!;
        strokeLine(lines.k, BLUE, scale);
        strokeLine(lines.d, ORANGE, scale);
        keys.push({ name: indicatorLabel("stoch", m.indicators) });
        keys.push({ color: BLUE, name: "%K", value: plain(at(lines.k), 1) });
        keys.push({ color: ORANGE, name: "%D", value: plain(at(lines.d), 1) });
      }
    }
    // Clear of the tools, which sit over the left of the panes.
    legend(m.compact ? 44 : 52, y0 + 11, keys);
    ctx.restore();
  });

  // Everything on the price scale stays inside the price pane.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotW, top + mainH);
  ctx.clip();

  // Bollinger Bands, under the prices.
  const bands = m.study.bb;
  if (bands) {
    ctx.beginPath();
    let first = -1;
    let last = -1;
    for (let i = from; i <= to; i++) {
      const v = bands.upper[i];
      if (v === null || v === undefined) continue;
      if (first < 0) {
        first = i;
        ctx.moveTo(x(bars[i]!.t + size / 2), y(v));
      } else ctx.lineTo(x(bars[i]!.t + size / 2), y(v));
      last = i;
    }
    if (first >= 0) {
      for (let i = last; i >= first; i--) ctx.lineTo(x(bars[i]!.t + size / 2), y(bands.lower[i]!));
      ctx.closePath();
      ctx.fillStyle = "rgba(226,77,139,0.07)";
      ctx.fill();
    }
    strokeLine(bands.upper, MAGENTA, y, 1.2);
    strokeLine(bands.lower, MAGENTA, y, 1.2);
    ctx.setLineDash([4, 4]);
    strokeLine(bands.mid, MAGENTA, y, 1);
    ctx.setLineDash([]);
  }

  // Price history.
  const price = m.price;
  if (m.mode === "candles") {
    const pitch = x(size) - x(0);
    const bw = pitch >= 3 ? Math.max(1.5, pitch * 0.68) : Math.max(1, pitch - 0.5);
    for (let i = from; i <= to; i++) {
      const bar = bars[i]!;
      const cx = x(bar.t + size / 2);
      const up = bar.c >= bar.o;
      ctx.strokeStyle = up ? GREEN : RED;
      ctx.fillStyle = up ? GREEN : RED;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(cx) + 0.5, y(bar.h));
      ctx.lineTo(Math.round(cx) + 0.5, y(bar.l));
      ctx.stroke();
      const yo = y(bar.o);
      const yc = y(bar.c);
      ctx.fillRect(cx - bw / 2, Math.min(yo, yc), bw, Math.max(1, Math.abs(yc - yo)));
    }
  } else {
    // More points than the screen can show when zoomed out: skip evenly. How
    // many there are is counted, not assumed: a polled source gives a price
    // every few seconds, an exchange one a second.
    let start = 0;
    let stop = m.points.length;
    while (start < stop) {
      const mid = (start + stop) >> 1;
      if (m.points[mid]![0] < view.t0) start = mid + 1;
      else stop = mid;
    }
    // The last point before the left edge too, so the line runs off it.
    if (start > 0) start -= 1;
    let end = start;
    let high = m.points.length;
    while (end < high) {
      const mid = (end + high) >> 1;
      if (m.points[mid]![0] <= view.t1) end = mid + 1;
      else high = mid;
    }
    const stride = Math.max(1, Math.floor((end - start) / (plotW * 2)));
    ctx.beginPath();
    let first: number | null = null;
    let lastX = 0;
    for (let i = start; i < m.points.length; i += stride) {
      const [t, p] = m.points[i]!;
      if (t > view.t1) break;
      const px = x(t);
      if (first === null) {
        first = px;
        ctx.moveTo(px, y(p));
      } else ctx.lineTo(px, y(p));
      lastX = px;
    }
    if (first !== null) {
      if (price !== null && m.now <= view.t1) {
        ctx.lineTo(x(m.now), y(price));
        lastX = x(m.now);
      }
      ctx.strokeStyle = INK;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.lineTo(lastX, top + mainH);
      ctx.lineTo(first, top + mainH);
      ctx.closePath();
      const fill = ctx.createLinearGradient(0, top, 0, top + mainH);
      fill.addColorStop(0, "rgba(233,235,239,0.16)");
      fill.addColorStop(1, "rgba(233,235,239,0)");
      ctx.fillStyle = fill;
      ctx.fill();
    }
  }

  // Moving averages, over the prices.
  if (m.study.sma) strokeLine(m.study.sma, AMBER, y);
  if (m.study.ema) strokeLine(m.study.ema, BLUE, y);

  // The trader's own lines.
  const drawn = m.draft ? [...m.drawings, m.draft] : m.drawings;
  drawn.forEach((d, index) => {
    const draft = index >= m.drawings.length;
    const picked = !draft && index === m.selected;
    ctx.strokeStyle = INK;
    ctx.fillStyle = INK;
    ctx.lineWidth = picked ? 2.2 : 1.4;
    if (d.kind === "level") {
      const py = Math.round(y(d.price)) + 0.5;
      ctx.setLineDash([10, 4]);
      ctx.beginPath();
      ctx.moveTo(0, py);
      ctx.lineTo(plotW, py);
      ctx.stroke();
      ctx.setLineDash([]);
      if (picked) handles.push({ x: plotW - 22, y: py, r: 10, index });
      return;
    }
    const ax = x(d.t1);
    const ay = y(d.p1);
    const bx = x(d.t2);
    const by = y(d.p2);
    if (draft) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const [px, py] of [
      [ax, ay],
      [bx, by],
    ] as const) {
      ctx.beginPath();
      ctx.arc(px, py, picked ? 4.5 : 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (picked) handles.push({ x: clamp((ax + bx) / 2, 14, plotW - 14), y: clamp((ay + by) / 2 - 18, top + 12, top + mainH - 12), r: 10, index });
  });
  // The remove button of the picked line.
  for (const handle of handles) {
    ctx.fillStyle = "#3A4152";
    ctx.beginPath();
    ctx.arc(handle.x, handle.y, handle.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.4)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(handle.x - 3.5, handle.y - 3.5);
    ctx.lineTo(handle.x + 3.5, handle.y + 3.5);
    ctx.moveTo(handle.x + 3.5, handle.y - 3.5);
    ctx.lineTo(handle.x - 3.5, handle.y + 3.5);
    ctx.stroke();
  }
  ctx.restore();

  // The round's markers run the whole height, and stay off the price axis.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotW, h);
  ctx.clip();

  // Purchase time: buying into this round closes here.
  ctx.strokeStyle = "#FFFFFF";
  ctx.lineWidth = 1.5;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(buyX, 0);
  ctx.lineTo(buyX, top + bodyH + 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#FFFFFF";
  ctx.beginPath();
  ctx.arc(buyX, top + bodyH + 6, 10, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#1F2431";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(buyX, top + bodyH + 7, 5, 0, Math.PI * 2);
  ctx.moveTo(buyX, top + bodyH + 4.5);
  ctx.lineTo(buyX, top + bodyH + 7);
  ctx.lineTo(buyX + 2, top + bodyH + 8.2);
  ctx.moveTo(buyX - 1.6, top + bodyH + 0.8);
  ctx.lineTo(buyX + 1.6, top + bodyH + 0.8);
  ctx.stroke();

  ctx.textAlign = "right";
  ctx.fillStyle = "#FFFFFF";
  const left = m.expiry - m.cutoff * 1000 - m.now;
  ctx.font = `300 ${m.compact ? 20 : 26}px ${FONT}`;
  const timer = countdownPadded(left);
  const timerW = ctx.measureText(timer).width;
  ctx.fillText(timer, buyX - 9, top + (m.compact ? 16 : 20));
  ctx.font = `700 ${m.compact ? 9 : 10}px ${FONT}`;
  ctx.fillText("Purchase", buyX - 15 - timerW, top + (m.compact ? 11 : 14));
  ctx.fillText("time", buyX - 15 - timerW, top + (m.compact ? 21 : 26));

  // Expiry of the round.
  ctx.strokeStyle = "#E0483A";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(expX, 0);
  ctx.lineTo(expX, top + bodyH + 2);
  ctx.stroke();
  ctx.fillStyle = "#E0483A";
  ctx.beginPath();
  ctx.arc(expX, top + bodyH + 6, 10, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#FFFFFF";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(expX - 3, top + bodyH + 11);
  ctx.lineTo(expX - 3, top + bodyH + 1.5);
  ctx.lineTo(expX + 4, top + bodyH + 1.5);
  ctx.lineTo(expX + 4, top + bodyH + 6.5);
  ctx.lineTo(expX - 3, top + bodyH + 6.5);
  ctx.stroke();
  ctx.font = `700 ${m.compact ? 10 : 11}px ${FONT}`;
  ctx.textAlign = "center";
  const leftToExpiry = countdown(m.expiry - m.now);
  const chipW = ctx.measureText(leftToExpiry).width + 12;
  ctx.fillStyle = "#E0483A";
  roundRect(ctx, expX - chipW / 2, top + mainH - 26, chipW, 17, 3);
  ctx.fill();
  ctx.fillStyle = "#FFFFFF";
  ctx.fillText(leftToExpiry, expX, top + mainH - 17);
  ctx.font = `400 ${small}px ${FONT}`;
  ctx.fillStyle = SOFT;
  ctx.fillText(clock(m.expiry), expX, h - 6);
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotW, top + mainH);
  ctx.clip();

  // Current price: a line across, a dot at now.
  if (price !== null) {
    const py = Math.round(y(price)) + 0.5;
    ctx.strokeStyle = "rgba(255,255,255,0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(plotW, py);
    ctx.stroke();
    const nx = x(m.now);
    const pulse = (m.now % 1400) / 1400;
    ctx.fillStyle = `rgba(59,209,111,${0.35 * (1 - pulse)})`;
    ctx.beginPath();
    ctx.arc(nx, py, 4 + pulse * 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = GREEN;
    ctx.beginPath();
    ctx.arc(nx, py, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Entry lines, one per open trade.
  const groups = new Map<string, Position[]>();
  for (const p of m.positions) {
    const pending = p.state === "sending";
    const winning = price === null ? true : p.side === "higher" ? price > p.strike : price < p.strike;
    const color = winning ? GREEN : RED;
    const py = Math.round(y(p.strike)) + 0.5;
    const x0 = x(p.openedAt);
    const x1 = x(p.expiry);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash(pending ? [6, 4] : []);
    ctx.beginPath();
    ctx.moveTo(x0, py);
    ctx.lineTo(x1, py);
    ctx.stroke();
    ctx.setLineDash([]);
    if (!pending) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x1, py, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const key = `${p.side}|${p.expiry}|${pending ? "s" : p.state === "settling" ? "x" : "o"}`;
    const list = groups.get(key);
    if (list) list.push(p);
    else groups.set(key, [p]);
  }

  // One chip per side, round and state: `$75 ×3`.
  ctx.font = `700 ${m.compact ? 12 : 13}px ${FONT}`;
  const chips: Chip[] = [];
  for (const list of groups.values()) {
    const latest = list[list.length - 1]!;
    const first = list[0]!;
    let total = 0n;
    for (const p of list) total += toBig(p.stake);
    const pending = latest.state === "sending";
    const fresh = !pending && list.some((p) => m.now - (m.landedAt.get(p.id) ?? 0) < 3500);
    const label = `${usdShort(total)}${list.length > 1 ? ` ×${list.length}` : ""}`;
    const winning = price === null ? true : latest.side === "higher" ? price > latest.strike : price < latest.strike;
    const icon = pending || fresh || latest.state === "settling" ? 17 : 0;
    chips.push({
      x: Math.max(4, x(first.openedAt) - 6),
      y: y(latest.strike),
      w: ctx.measureText(label).width + 30 + icon,
      ids: list.map((p) => p.id),
      winning,
      side: latest.side,
      label,
      pending,
      fresh,
      settling: latest.state === "settling",
      note: pending
        ? list.length > 1
          ? `${list.length} confirming`
          : "Confirming"
        : latest.state === "settling"
          ? "Settling"
          : fresh
            ? "On chain"
            : "",
    });
  }
  chips.sort((a, b) => a.y - b.y);
  const placed: Chip[] = [];
  for (const chip of chips) {
    // Chips at close prices sit side by side instead of on top of each other.
    let right = Math.max(chip.x, chip.w + 4);
    for (const other of placed) {
      if (Math.abs(other.y - chip.y) < 25 && right > other.x - other.w - 6 && right - chip.w < other.x + 6) {
        right = Math.max(chip.w + 4, other.x - other.w - 6);
      }
    }
    chip.x = right;
    placed.push(chip);
    const cx = chip.x - chip.w;
    const cy = chip.y - 11;
    ctx.fillStyle = chip.winning ? GREEN_DEEP : RED_DEEP;
    roundRect(ctx, cx, cy, chip.w, 22, 3);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.18)";
    ctx.lineWidth = 1;
    ctx.stroke();
    // Arrow: the side of the trade.
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 1.8;
    const ax = cx + 11;
    const dir = chip.side === "higher" ? -1 : 1;
    ctx.beginPath();
    ctx.moveTo(ax, chip.y - dir * 5);
    ctx.lineTo(ax, chip.y + dir * 5);
    ctx.moveTo(ax - 4, chip.y + dir * 1);
    ctx.lineTo(ax, chip.y + dir * 5);
    ctx.lineTo(ax + 4, chip.y + dir * 1);
    ctx.stroke();
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "left";
    ctx.fillText(chip.label, cx + 21, chip.y + 0.5);
    const ix = cx + chip.w - 13;
    if (chip.pending || chip.settling) {
      const turn = ((m.now % 900) / 900) * Math.PI * 2;
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(ix, chip.y, 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "#FFFFFF";
      ctx.beginPath();
      ctx.arc(ix, chip.y, 5, turn, turn + Math.PI * 0.6);
      ctx.stroke();
    } else if (chip.fresh) {
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(ix - 4.5, chip.y + 0.5);
      ctx.lineTo(ix - 1, chip.y + 4);
      ctx.lineTo(ix + 5, chip.y - 3.5);
      ctx.stroke();
    }
    if (chip.note) {
      ctx.font = `500 ${m.compact ? 10 : 11}px ${FONT}`;
      ctx.fillStyle = chip.pending || chip.settling ? "#E9EBEF" : GREEN;
      const noteX = Math.min(chip.x + 12, plotW - 70);
      const noteY = chip.y + 15;
      const noteW = ctx.measureText(chip.note).width + 10;
      ctx.save();
      ctx.fillStyle = "rgba(31,36,49,0.82)";
      roundRect(ctx, noteX - 5, noteY - 8, noteW, 16, 3);
      ctx.fill();
      ctx.restore();
      ctx.fillText(chip.note, noteX, noteY + 0.5);
      ctx.font = `700 ${m.compact ? 12 : 13}px ${FONT}`;
    }
    hits.push({ x: cx, y: cy, w: chip.w, h: 22, ids: chip.ids });
  }

  // Results of the trades that just ended, rising off their closing price.
  for (const { position: p, at } of m.results) {
    const age = m.now - at;
    if (age < 0 || age > 6000) continue;
    const won = p.state === "won";
    const lost = p.state === "lost";
    const text = won ? usd(toBig(p.reserve), { signed: true }) : lost ? usd(-toBig(p.stake)) : `${usd(p.stake)} back`;
    const px = Math.min(x(p.expiry), plotW - 60);
    const py = y(p.closePrice ?? p.strike) - 18 - Math.min(26, age / 60);
    ctx.globalAlpha = age > 4800 ? Math.max(0, 1 - (age - 4800) / 1200) : 1;
    ctx.font = `700 ${m.compact ? 13 : 15}px ${FONT}`;
    const tw = ctx.measureText(text).width + 18;
    ctx.fillStyle = won ? GREEN_DEEP : lost ? RED_DEEP : "#3A4152";
    roundRect(ctx, px - tw / 2, py - 13, tw, 26, 4);
    ctx.fill();
    ctx.fillStyle = "#FFFFFF";
    ctx.textAlign = "center";
    ctx.fillText(text, px, py + 0.5);
    ctx.globalAlpha = 1;
  }

  ctx.restore();

  // Legend of the price pane: the candle in focus, then each indicator drawn over the prices.
  const bar = bars[focus];
  let row = top + (m.compact ? 8 : 10);
  const legendX = m.compact ? 6 : 10;
  if (bar && (!m.compact || hovering)) {
    legend(
      legendX,
      row,
      m.mode === "candles"
        ? [
            { name: "O", value: priced(bar.o) },
            { name: "H", value: priced(bar.h) },
            { name: "L", value: priced(bar.l) },
            { name: "C", value: priced(bar.c) },
          ]
        : [{ name: "Price", value: priced(bar.c) }],
    );
    row += small + 6;
  }
  const overlays: Key[][] = [];
  if (m.study.sma) overlays.push([{ color: AMBER, name: indicatorLabel("sma", m.indicators), value: m.compact ? undefined : priced(at(m.study.sma)) }]);
  if (m.study.ema) overlays.push([{ color: BLUE, name: indicatorLabel("ema", m.indicators), value: m.compact ? undefined : priced(at(m.study.ema)) }]);
  if (bands) {
    overlays.push([
      {
        color: MAGENTA,
        name: indicatorLabel("bb", m.indicators),
        value: m.compact ? undefined : `${priced(at(bands.upper))}  ${priced(at(bands.mid))}  ${priced(at(bands.lower))}`,
      },
    ]);
  }
  if (m.compact) {
    for (const keys of overlays) {
      legend(legendX, row, keys);
      row += small + 5;
    }
  } else if (overlays.length > 0) legend(legendX, row, overlays.flat());

  // The pointer: a line each way, the time below and the value on the axis.
  if (hovering) {
    const cx = Math.round(cursor.x) + 0.5;
    const cy = Math.round(cursor.y) + 0.5;
    ctx.strokeStyle = "rgba(255,255,255,0.4)";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(cx, top);
    ctx.lineTo(cx, top + bodyH);
    ctx.moveTo(0, cy);
    ctx.lineTo(plotW, cy);
    ctx.stroke();
    ctx.setLineDash([]);
    const tag = (text: string, tx: number, ty: number, align: "center" | "left") => {
      ctx.font = `500 ${small}px ${FONT}`;
      // On the axis the tag is as wide as the axis, so no label shows from under it.
      const tw = align === "center" ? ctx.measureText(text).width + 12 : axisW - 4;
      const left = align === "center" ? clamp(tx - tw / 2, 0, plotW - tw) : tx;
      ctx.fillStyle = "#3A4152";
      roundRect(ctx, left, ty - 10, tw, 20, 3);
      ctx.fill();
      ctx.fillStyle = "#FFFFFF";
      ctx.textAlign = "left";
      ctx.fillText(text, left + 6, ty + 0.5);
    };
    tag(clock(view.t0 + (cursor.x / plotW) * (view.t1 - view.t0), true), cx, h - bottom / 2 + 2, "center");
    if (cursor.y <= top + mainH) {
      tag(formatPrice(view.p1 - ((cursor.y - top) / mainH) * (view.p1 - view.p0), m.decimals), plotW + 2, cy, "left");
    }
  }

  // The price of each level the trader drew, on the axis.
  for (const d of m.drawings) {
    if (d.kind !== "level") continue;
    const py = y(d.price);
    if (py < top + 8 || py > top + mainH - 8) continue;
    const text = formatPrice(d.price, m.decimals);
    ctx.font = `500 ${small}px ${FONT}`;
    const tw = Math.min(axisW - 6, ctx.measureText(text).width + 12);
    ctx.fillStyle = "#1F2431";
    roundRect(ctx, plotW + 2, py - 10, tw, 20, 3);
    ctx.fill();
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = INK;
    ctx.textAlign = "left";
    ctx.fillText(text, plotW + 8, py + 0.5);
  }

  // The current price, on the axis: held at the edge when the view is elsewhere.
  if (price !== null) {
    const py = clamp(y(price), top + 12, top + mainH - 12);
    const text = formatPrice(price, m.decimals);
    ctx.font = `500 ${m.compact ? 12 : 14}px ${FONT}`;
    const tagX = plotW + 2;
    const tagW = axisW - 6;
    ctx.fillStyle = "#E9EBEF";
    ctx.beginPath();
    ctx.moveTo(tagX, py);
    ctx.lineTo(tagX + 9, py - 12);
    ctx.lineTo(tagX + tagW - 3, py - 12);
    ctx.arcTo(tagX + tagW, py - 12, tagX + tagW, py - 9, 3);
    ctx.lineTo(tagX + tagW, py + 9);
    ctx.arcTo(tagX + tagW, py + 12, tagX + tagW - 3, py + 12, 3);
    ctx.lineTo(tagX + 9, py + 12);
    ctx.closePath();
    ctx.fill();
    // The last two digits move the most: they are set apart, as on the design.
    const head = text.slice(0, -2);
    const tail = text.slice(-2);
    ctx.textAlign = "left";
    const headW = ctx.measureText(head).width;
    const total = headW + ctx.measureText(tail).width;
    const start = tagX + 9 + Math.max(2, (tagW - 12 - total) / 2);
    ctx.fillStyle = "#1F2431";
    ctx.fillText(head, start, py + 0.5);
    ctx.font = `700 ${m.compact ? 12 : 14}px ${FONT}`;
    ctx.fillStyle = "#D9463A";
    ctx.fillText(tail, start + headW, py + 0.5);
  }

  if (m.points.length === 0 && price === null) {
    ctx.font = `400 13px ${FONT}`;
    ctx.fillStyle = MUTED;
    ctx.textAlign = "center";
    ctx.fillText("Waiting for prices", plotW / 2, top + mainH / 2);
  }

  return {
    view,
    hits,
    handles,
    plotW,
    axisW,
    top,
    mainH,
    bodyH,
    liveLeft: time.liveLeft,
    liveRight: time.liveRight,
    zoom: time.zoom,
    minSpan,
    maxSpan,
  };
}
