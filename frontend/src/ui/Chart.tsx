import { useCallback, useEffect, useRef, useState } from "react";

import { candles, candleSeconds, study, type Candle, type Drawing, type Study } from "../lib/chart";
import { expiryFor } from "../lib/grid";
import type { IndicatorSettings } from "../lib/indicators";
import { useAppState, useStore } from "../store/react";
import {
  drawChart,
  drawingAt,
  priceAt,
  timeAt,
  type ChartFrame,
  type ChartView,
  type ChartWindow,
} from "./chart-draw";
import { PriceCredit } from "./common";
import { IconMinus, IconPlus, IconToEnd } from "./icons";

type Point = { x: number; y: number };

/** What a pressed pointer is doing. */
type Gesture =
  | { kind: "pan"; x: number; left: number; span: number; moved: boolean }
  | { kind: "scale"; y: number; stretch: number; moved: boolean }
  | { kind: "pinch"; gap: number; span: number; zoom: number; anchor: number; moved: true }
  | { kind: "move"; index: number; x: number; y: number; from: Drawing; moved: boolean };

type Prepared = { key: string; indicators: IndicatorSettings; bars: Candle[]; study: Study };

const FOLLOWING: ChartWindow = { left: null, span: 0, zoom: 1, stretch: 1 };
const NO_DRAWINGS: Drawing[] = [];
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

/**
 * The live chart of the market in the ticket. Drag it to look back, scroll or
 * pinch to zoom, drag the price axis to stretch it, double-click to come back.
 * Clicking a trade's chip opens its details; with a drawing tool chosen, a
 * click places a line.
 */
export function Chart({ compact }: { compact: boolean }) {
  const store = useStore();
  const { tool } = useAppState();
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const ui = useRef({
    window: FOLLOWING,
    frame: null as ChartFrame | null,
    cursor: null as Point | null,
    selected: null as number | null,
    draft: null as Drawing | null,
    draftAt: { x: 0, y: 0 },
    /** A drawing being dragged, shown in place of the stored one until it is let go. */
    moving: null as { index: number; drawing: Drawing } | null,
    returning: false,
    gesture: null as Gesture | null,
    pointers: new Map<number, Point>(),
  });
  // What the buttons over the canvas need to know; the rest lives in `ui`, outside React.
  const [away, setAway] = useState(false);
  const [axisW, setAxisW] = useState(compact ? 58 : 88);

  useEffect(() => {
    const el = canvas.current;
    const box = wrap.current;
    if (!el || !box) return;
    const ctx = el.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let view: ChartView | null = null;
    let feed = "";
    let duration = 0;
    let prepared: Prepared | null = null;
    let shownAway = false;
    let shownAxis = 0;

    const frame = () => {
      raf = requestAnimationFrame(frame);
      const state = store.getState();
      const config = state.config;
      if (!config) return;
      const width = box.clientWidth;
      const height = box.clientHeight;
      if (width < 20 || height < 20) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (el.width !== Math.round(width * dpr) || el.height !== Math.round(height * dpr)) {
        el.width = Math.round(width * dpr);
        el.height = Math.round(height * dpr);
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const u = ui.current;
      // Another market is another picture: back to now, nothing picked.
      if (feed !== state.feed) {
        u.window = FOLLOWING;
        u.selected = null;
        u.draft = null;
        u.moving = null;
        u.returning = false;
      }
      // Another market or duration: do not ease into it.
      if (feed !== state.feed || duration !== state.duration) {
        view = null;
        feed = state.feed;
        duration = state.duration;
      }
      if (!state.tool && u.draft) u.draft = null;

      const now = store.now();
      const slot = config.durations.find((d) => d.seconds === state.duration) ?? { seconds: state.duration, cutoff: 90 };
      const interval = state.chart.interval ?? candleSeconds(state.duration);
      const points = store.live.history.get(state.feed) ?? [];
      const last = points[points.length - 1];
      // Candles and indicators are worked out again only when a price arrived or a setting changed.
      // Or when the clock moved into the next candle: prices come every few seconds, candles keep coming.
      const key = `${state.feed}|${interval}|${points.length}|${points[0]?.[0]}|${last?.[0]}|${last?.[1]}|${Math.floor(now / (interval * 1000))}`;
      if (!prepared || prepared.key !== key || prepared.indicators !== state.chart.indicators) {
        const bars = candles(points, interval, 0, now);
        prepared = { key, indicators: state.chart.indicators, bars, study: study(bars, state.chart.indicators) };
      }

      // "Live" was pressed: slide back to now.
      if (u.returning && u.window.left !== null && u.frame) {
        const target = u.frame.liveLeft;
        const next = u.window.left + (target - u.window.left) * 0.22;
        if (Math.abs(target - next) < (u.frame.view.t1 - u.frame.view.t0) * 0.004) {
          u.window = { ...u.window, left: null };
          u.returning = false;
        } else u.window = { ...u.window, left: next };
      }

      const results = [];
      for (const position of state.closed) {
        if (position.feed !== state.feed) continue;
        const at = store.closedAt.get(position.id);
        if (at !== undefined && now - at < 6000) results.push({ position, at });
      }
      const stored = state.drawings[state.feed] ?? NO_DRAWINGS;
      const moving = u.moving;
      const drawn = drawChart(
        ctx,
        width,
        height,
        {
          now,
          points,
          price: store.live.prices.get(state.feed)?.price ?? null,
          decimals: config.feeds.find((f) => f.id === state.feed)?.decimals ?? 2,
          duration: slot.seconds,
          cutoff: slot.cutoff,
          expiry: expiryFor(now, slot.seconds, slot.cutoff),
          positions: state.positions.filter((p) => p.feed === state.feed),
          results,
          landedAt: store.landedAt,
          mode: state.chart.mode,
          compact,
          interval,
          bars: prepared.bars,
          study: prepared.study,
          indicators: state.chart.indicators,
          window: u.window,
          drawings: moving ? stored.map((d, i) => (i === moving.index ? moving.drawing : d)) : stored,
          selected: u.selected !== null && u.selected < stored.length ? u.selected : null,
          draft: u.draft,
          cursor: u.gesture ? null : u.cursor,
        },
        view,
      );
      view = drawn.view;
      u.frame = drawn;
      // The frame says how far the zoom really went: keep to it, so the wheel does not wind up past the limit.
      if (u.window.left === null && Math.abs(drawn.zoom - u.window.zoom) > 1e-9) u.window = { ...u.window, zoom: drawn.zoom };
      const isAway = u.window.left !== null;
      if (isAway !== shownAway) {
        shownAway = isAway;
        setAway(isAway);
      }
      if (Math.abs(drawn.axisW - shownAxis) > 0.5) {
        shownAxis = drawn.axisW;
        setAxisW(drawn.axisW);
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [store, compact]);

  /** Hold the view at `left`, or let it follow the clock again when that is where it would be anyway. */
  const hold = useCallback(
    (left: number, span: number) => {
      const u = ui.current;
      const f = u.frame;
      if (!f) return;
      const first = store.live.history.get(store.getState().feed)?.[0]?.[0] ?? left;
      // No further back than the prices there are (half a view of nothing at
      // most), and no further ahead than the live view goes.
      const bounded = Math.max(Math.min(left, f.liveRight - span), first - span * 0.5);
      // Within a hundredth of the view of where the live view is, it is the live view.
      if (bounded < f.liveLeft - span * 0.01) {
        u.window = { ...u.window, left: bounded, span };
        return;
      }
      // Follow the clock again, at the zoom the held view had if it was zoomed.
      const ratio = span / (f.liveRight - f.liveLeft);
      u.window = { ...u.window, left: null, zoom: Math.abs(ratio - 1) > 0.02 ? f.zoom * ratio : u.window.zoom };
    },
    [store],
  );

  /** Zoom by `factor` (above 1 shows more time), about a pixel when the view is held. */
  const zoomBy = useCallback(
    (factor: number, px?: number) => {
      const u = ui.current;
      const f = u.frame;
      if (!f) return;
      u.returning = false;
      if (u.window.left === null) {
        u.window = { ...u.window, zoom: u.window.zoom * factor };
        return;
      }
      const span = clamp((f.view.t1 - f.view.t0) * factor, f.minSpan, f.maxSpan);
      const anchorX = px ?? f.plotW / 2;
      hold(timeAt(f, anchorX) - (anchorX / f.plotW) * span, span);
    },
    [hold],
  );

  const reset = useCallback(() => {
    const u = ui.current;
    u.returning = u.window.left !== null;
    u.window = { ...u.window, zoom: 1, stretch: 1 };
  }, []);

  // The wheel zooms (and a sideways swipe pans); it must not scroll the page.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      const f = ui.current.frame;
      if (!f) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
      if (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        const span = f.view.t1 - f.view.t0;
        ui.current.returning = false;
        hold(f.view.t0 + ((event.deltaX * unit) / f.plotW) * span, span);
        return;
      }
      const px = event.clientX - el.getBoundingClientRect().left;
      zoomBy(Math.exp(clamp(event.deltaY * unit, -240, 240) * (event.ctrlKey ? 0.01 : 0.0018)), Math.min(px, f.plotW));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hold, zoomBy]);

  // Escape puts a tool or a picked line down; Delete removes the picked line.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const u = ui.current;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (store.getState().sheet) return;
      if (event.key === "Escape") {
        if (store.getState().tool) store.setTool(null);
        u.draft = null;
        u.selected = null;
      } else if ((event.key === "Delete" || event.key === "Backspace") && u.selected !== null) {
        store.removeDrawing(u.selected);
        u.selected = null;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store]);

  const local = (event: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const drawings = () => store.getState().drawings[store.getState().feed] ?? NO_DRAWINGS;

  /** The pointer's shape says what a press would do there. */
  const point = (el: HTMLCanvasElement, pos: Point) => {
    const u = ui.current;
    const f = u.frame;
    if (!f) return;
    let cursor = "crosshair";
    if (pos.x > f.plotW) cursor = "ns-resize";
    else if (!store.getState().tool) {
      const over = drawingAt(f, drawings(), pos.x, pos.y);
      if (f.handles.some((h) => Math.hypot(pos.x - h.x, pos.y - h.y) <= h.r + 3)) cursor = "pointer";
      else if (f.hits.some((h) => pos.x >= h.x && pos.x <= h.x + h.w && pos.y >= h.y - 4 && pos.y <= h.y + h.h + 4)) cursor = "pointer";
      else if (over !== null) cursor = over === u.selected ? "move" : "pointer";
    }
    el.style.cursor = cursor;
  };

  const onDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const u = ui.current;
    const f = u.frame;
    if (!f || (event.pointerType === "mouse" && event.button !== 0)) return;
    const pos = local(event);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer that cannot be captured still works while it stays over the chart.
    }
    u.pointers.set(event.pointerId, pos);
    u.returning = false;
    if (u.pointers.size === 2) {
      const [a, b] = [...u.pointers.values()] as [Point, Point];
      u.gesture = {
        kind: "pinch",
        gap: Math.max(24, Math.abs(a.x - b.x)),
        span: f.view.t1 - f.view.t0,
        zoom: u.window.zoom,
        anchor: timeAt(f, (a.x + b.x) / 2),
        moved: true,
      };
      return;
    }
    if (u.pointers.size > 2) return;
    if (pos.x > f.plotW) {
      u.gesture = { kind: "scale", y: pos.y, stretch: u.window.stretch, moved: false };
      return;
    }
    const slop = event.pointerType === "mouse" ? 6 : 14;
    const list = drawings();
    if (!store.getState().tool && u.selected !== null && list[u.selected] && drawingAt(f, list, pos.x, pos.y, slop) === u.selected) {
      u.gesture = { kind: "move", index: u.selected, x: pos.x, y: pos.y, from: list[u.selected]!, moved: false };
      return;
    }
    u.gesture = { kind: "pan", x: pos.x, left: f.view.t0, span: f.view.t1 - f.view.t0, moved: false };
  };

  const onMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const u = ui.current;
    const f = u.frame;
    if (!f) return;
    const pos = local(event);
    if (u.pointers.has(event.pointerId)) u.pointers.set(event.pointerId, pos);
    const g = u.gesture;
    if (!g || u.pointers.size === 0) {
      if (event.pointerType === "mouse") {
        u.cursor = pos;
        point(event.currentTarget, pos);
      }
      if (u.draft?.kind === "trend") u.draft = { ...u.draft, t2: timeAt(f, pos.x), p2: priceAt(f, pos.y) };
      return;
    }
    if (g.kind === "pinch") {
      if (u.pointers.size < 2) return;
      const [a, b] = [...u.pointers.values()] as [Point, Point];
      const ratio = g.gap / Math.max(24, Math.abs(a.x - b.x));
      if (u.window.left === null) u.window = { ...u.window, zoom: g.zoom * ratio };
      else {
        const span = clamp(g.span * ratio, f.minSpan, f.maxSpan);
        hold(g.anchor - ((a.x + b.x) / 2 / f.plotW) * span, span);
      }
      return;
    }
    if (g.kind === "scale") {
      const dy = pos.y - g.y;
      if (Math.abs(dy) > 3) g.moved = true;
      if (g.moved) u.window = { ...u.window, stretch: clamp(g.stretch * Math.exp(dy * 0.006), 0.25, 8) };
      return;
    }
    if (g.kind === "move") {
      const dx = pos.x - g.x;
      const dy = pos.y - g.y;
      if (Math.hypot(dx, dy) > 3) g.moved = true;
      if (!g.moved) return;
      const dt = (dx / f.plotW) * (f.view.t1 - f.view.t0);
      const dp = -(dy / f.mainH) * (f.view.p1 - f.view.p0);
      u.moving = {
        index: g.index,
        drawing:
          g.from.kind === "level"
            ? { kind: "level", price: g.from.price + dp }
            : { ...g.from, t1: g.from.t1 + dt, t2: g.from.t2 + dt, p1: g.from.p1 + dp, p2: g.from.p2 + dp },
      };
      return;
    }
    const dx = pos.x - g.x;
    if (Math.abs(dx) > 4) g.moved = true;
    if (!g.moved) return;
    event.currentTarget.style.cursor = "grabbing";
    hold(g.left - (dx / f.plotW) * g.span, g.span);
  };

  /** A press that did not turn into a drag. */
  const click = (pos: Point, slop: number) => {
    const u = ui.current;
    const f = u.frame;
    if (!f) return;
    const state = store.getState();
    if (state.tool) {
      if (pos.x > f.plotW || pos.y < f.top || pos.y > f.top + f.mainH) return;
      const t = timeAt(f, pos.x);
      const p = priceAt(f, pos.y);
      if (state.tool === "level") {
        u.selected = store.addDrawing({ kind: "level", price: p });
        store.setTool(null);
      } else if (u.draft?.kind !== "trend") {
        u.draft = { kind: "trend", t1: t, p1: p, t2: t, p2: p };
        u.draftAt = pos;
      } else if (Math.hypot(pos.x - u.draftAt.x, pos.y - u.draftAt.y) >= 6) {
        // The second click, somewhere else: the other end.
        u.selected = store.addDrawing({ ...u.draft, t2: t, p2: p });
        u.draft = null;
        store.setTool(null);
      }
      return;
    }
    const handle = f.handles.find((h) => Math.hypot(pos.x - h.x, pos.y - h.y) <= h.r + 3);
    if (handle) {
      store.removeDrawing(handle.index);
      u.selected = null;
      return;
    }
    const hit = f.hits.find((h) => pos.x >= h.x && pos.x <= h.x + h.w && pos.y >= h.y - 4 && pos.y <= h.y + h.h + 4);
    if (hit) {
      if (hit.ids.length === 1 && hit.ids[0]) store.open({ kind: "receipt", id: hit.ids[0] });
      else store.open({ kind: "positions" });
      return;
    }
    u.selected = drawingAt(f, drawings(), pos.x, pos.y, slop);
  };

  const onUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const u = ui.current;
    const pos = local(event);
    const had = u.pointers.delete(event.pointerId);
    // A pinch ends when the last finger lifts.
    if (u.pointers.size > 0) return;
    const g = u.gesture;
    u.gesture = null;
    if (!had || !g) return;
    if (g.kind === "move" && g.moved && u.moving) store.moveDrawing(u.moving.index, u.moving.drawing);
    u.moving = null;
    if (event.pointerType === "mouse") point(event.currentTarget, pos);
    if (!g.moved) click(pos, event.pointerType === "mouse" ? 6 : 14);
  };

  const onCancel = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const u = ui.current;
    u.pointers.delete(event.pointerId);
    if (u.pointers.size > 0) return;
    u.gesture = null;
    u.moving = null;
  };

  return (
    <div ref={wrap} className="chart-box">
      <canvas
        ref={canvas}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onPointerLeave={() => {
          if (!ui.current.gesture) ui.current.cursor = null;
        }}
        onDoubleClick={() => {
          if (!store.getState().tool) reset();
        }}
        aria-label="Price chart with your open trades. Drag to look back, scroll to zoom."
        role="img"
      />
      {tool ? (
        <div className="chart-hint" role="status">
          {tool === "level" ? "Click a price to mark a level" : "Click two points to draw a trend line"}
          <button onClick={() => store.setTool(null)}>Cancel</button>
        </div>
      ) : null}
      <PriceCredit className="chart-credit" />
      <div className="chart-nav" style={{ marginLeft: -axisW / 2 }}>
        {away ? (
          <button
            className="chart-live"
            onClick={() => {
              const u = ui.current;
              const f = u.frame;
              // Slide back to now at the scale in view.
              if (f && u.window.left !== null) {
                u.window = { ...u.window, zoom: f.zoom * ((f.view.t1 - f.view.t0) / (f.liveRight - f.liveLeft)) };
              }
              u.returning = true;
            }}
            title="Back to the live price"
          >
            Live <IconToEnd size={16} stroke={2} />
          </button>
        ) : null}
        <button className="chart-zoom" onClick={() => zoomBy(1.5)} aria-label="Zoom out" title="Zoom out">
          <IconMinus size={16} stroke={2} />
        </button>
        <button className="chart-zoom" onClick={() => zoomBy(1 / 1.5)} aria-label="Zoom in" title="Zoom in">
          <IconPlus size={16} stroke={2} />
        </button>
      </div>
    </div>
  );
}
