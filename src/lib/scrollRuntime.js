import { useSyncExternalStore } from "react";

const SCROLL_IDLE_MS = 160;
const SERVER_SNAPSHOT = Object.freeze({ scrollY: 0, isScrolling: false });
const navbarScrollZone = (y) => (y <= 8 ? 0 : y <= 12 ? 1 : 2);
const isLowPerf = () =>
  typeof document !== "undefined" && document.documentElement.classList.contains("low-performance-mode");
const getScrollY = () => (typeof window === "undefined" ? 0 : window.scrollY || window.pageYOffset || 0);
const applyScrollingClass = (active) => {
  if (typeof document !== "undefined") document.documentElement.classList.toggle("is-scrolling", active);
};

let snapshot = { scrollY: 0, isScrolling: false };
let cleanup = null;
let idleTimer = null;
let rafId = null;
let pendingScrollY = 0;
const listeners = new Set();

const setSnapshot = (next) => {
  if (next.scrollY === snapshot.scrollY && next.isScrolling === snapshot.isScrolling) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
};

const clearIdleTimer = () => {
  if (!idleTimer) return;
  window.clearTimeout(idleTimer);
  idleTimer = null;
};

const flushScrollFrame = () => {
  rafId = null;
  const nextScrollY = pendingScrollY;
  // Low-performance consumers use thresholds, not exact scroll positions.
  if (isLowPerf() && navbarScrollZone(nextScrollY) === navbarScrollZone(snapshot.scrollY) && snapshot.isScrolling) {
    return;
  }
  setSnapshot({ scrollY: nextScrollY, isScrolling: true });
};

const handleScroll = () => {
  pendingScrollY = getScrollY();
  applyScrollingClass(true);
  if (rafId === null) rafId = window.requestAnimationFrame(flushScrollFrame);
  clearIdleTimer();
  idleTimer = window.setTimeout(() => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    applyScrollingClass(false);
    setSnapshot({ scrollY: getScrollY(), isScrolling: false });
  }, SCROLL_IDLE_MS);
};

const attach = () => {
  if (cleanup || typeof window === "undefined") return;
  snapshot = { scrollY: getScrollY(), isScrolling: false };
  pendingScrollY = snapshot.scrollY;
  window.addEventListener("scroll", handleScroll, { passive: true });
  cleanup = () => {
    window.removeEventListener("scroll", handleScroll);
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    clearIdleTimer();
    applyScrollingClass(false);
    cleanup = null;
  };
};

const subscribe = (listener) => {
  listeners.add(listener);
  attach();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && cleanup) cleanup();
  };
};

export const useScrollRuntime = () => useSyncExternalStore(subscribe, () => snapshot, () => SERVER_SNAPSHOT);
