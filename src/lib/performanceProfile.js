import { onMediaChange } from "./mediaQuery";

const LOW_PERFORMANCE_CLASS = "low-performance-mode";
const REDUCED_EFFECTS_CLASS = "perf-reduced-effects-mode";
const REDUCED_MOTION_CLASS = "perf-reduced-motion-mode";

let reducedMotionPreferred = false;
let reducedMotionCleanup = null;

const isBrowser = () =>
  typeof window !== "undefined" && typeof document !== "undefined";

const applyRootClasses = () => {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  if (!root) return;
  root.classList.toggle(LOW_PERFORMANCE_CLASS, true);
  root.classList.toggle(REDUCED_EFFECTS_CLASS, false);
  root.classList.toggle(REDUCED_MOTION_CLASS, reducedMotionPreferred);
};

const syncReducedMotionPreference = () => {
  if (!isBrowser() || !window.matchMedia) return;
  reducedMotionPreferred = Boolean(
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
  applyRootClasses();
};

export const initializePerformanceProfile = () => {
  if (isBrowser()) {
    if (!reducedMotionCleanup && window.matchMedia) {
      const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      syncReducedMotionPreference();
      reducedMotionCleanup = onMediaChange(mediaQuery, syncReducedMotionPreference);
    }
    applyRootClasses();
  }
  return {
    profile: "lite",
    source: "auto",
    reason: "default-lite-mode",
    prefersReducedMotion: reducedMotionPreferred,
  };
};
