import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { AppState, Store } from "./store";

const StoreContext = createContext<Store | null>(null);

export const StoreProvider = StoreContext.Provider;

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("No store");
  return store;
}

/** The slow state: re-renders on every change of it. */
export function useAppState(): AppState {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getState);
}

/** Re-render when prices move, at most `hz` times a second. */
export function useLive(hz = 4): void {
  const store = useStore();
  const [, bump] = useState(0);
  const last = useRef(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const gap = 1000 / hz;
    const unsubscribe = store.subscribeLive(() => {
      const now = performance.now();
      if (now - last.current >= gap) {
        last.current = now;
        bump((n) => n + 1);
      } else if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          last.current = performance.now();
          bump((n) => n + 1);
        }, gap - (now - last.current));
      }
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [store, hz]);
}

/** The clock, re-rendering every `everyMs`. */
export function useNow(everyMs = 1000): number {
  const store = useStore();
  const [now, setNow] = useState(() => store.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(store.now()), everyMs);
    return () => clearInterval(timer);
  }, [store, everyMs]);
  return now;
}

/** True on a phone-sized screen. */
export function usePhone(): boolean {
  const query = "(max-width: 640px)";
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setPhone(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return phone;
}
