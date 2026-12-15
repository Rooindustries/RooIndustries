import { readBrowserStorage, writeBrowserStorage, removeBrowserStorage } from "./browserStorage";

let memoryToggles = null;
let memoryEnabled = null;
let queryApplied = false;

const PERF_DEBUG_STORAGE_KEY = "roo_perf_debug";
const PERF_DEBUG_TOGGLES_KEY = "roo_perf_debug_toggles";
const PERF_DEBUG_EVENT = "roo-perf-debug-change";

export const PERF_TOGGLE_KEYS = {
  NO_NAVBAR_BLUR: "noNavbarBlur",
  NO_BANNER_BLUR: "noBannerBlur",
  PAUSE_REVIEWS_AUTOPLAY: "pauseReviewsAutoplay",
  PAUSE_HOWITWORKS_VIDEOS: "pauseHowItWorksVideos",
  NO_GLOW_ANIMATIONS: "noGlowAnimations",
};

const TOGGLE_CLASS_MAP = {
  [PERF_TOGGLE_KEYS.NO_NAVBAR_BLUR]: "perf-no-navbar-blur",
  [PERF_TOGGLE_KEYS.NO_BANNER_BLUR]: "perf-no-banner-blur",
  [PERF_TOGGLE_KEYS.NO_GLOW_ANIMATIONS]: "perf-no-glow",
  [PERF_TOGGLE_KEYS.PAUSE_REVIEWS_AUTOPLAY]: "perf-pause-reviews",
  [PERF_TOGGLE_KEYS.PAUSE_HOWITWORKS_VIDEOS]: "perf-pause-howitworks",
};

const DEFAULT_TOGGLES = Object.freeze(
  Object.fromEntries(Object.values(PERF_TOGGLE_KEYS).map((key) => [key, false]))
);

const isBrowser = () => typeof window !== "undefined" && typeof document !== "undefined";
const parseJson = (raw) => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const storeEnabled = (enabled) => {
  const stored = enabled
    ? writeBrowserStorage("localStorage", PERF_DEBUG_STORAGE_KEY, "1")
    : removeBrowserStorage("localStorage", PERF_DEBUG_STORAGE_KEY);
  memoryEnabled = stored ? null : enabled;
};

export const isPerfDebugEnabled = () => {
  if (!isBrowser()) return false;
  if (!queryApplied) {
    queryApplied = true;
    if (new URLSearchParams(window.location.search).get("perfdebug") === "1") storeEnabled(true);
  }
  if (memoryEnabled !== null) return memoryEnabled;
  return readBrowserStorage("localStorage", PERF_DEBUG_STORAGE_KEY) === "1";
};

export const readPerfDebugToggles = () => {
  if (!isBrowser()) return { ...DEFAULT_TOGGLES };
  if (memoryToggles) return { ...memoryToggles };
  const parsed = parseJson(readBrowserStorage("localStorage", PERF_DEBUG_TOGGLES_KEY) || "");
  return { ...DEFAULT_TOGGLES, ...(parsed && typeof parsed === "object" ? parsed : {}) };
};

const applyPerfDebugClasses = (toggles = readPerfDebugToggles()) => {
  if (!isBrowser()) return;
  const enabled = isPerfDebugEnabled();
  const root = document.documentElement;
  for (const [key, className] of Object.entries(TOGGLE_CLASS_MAP)) {
    root.classList.toggle(className, Boolean(enabled && toggles[key]));
  }
};

const dispatchChange = (detail = {}) => {
  if (isBrowser()) window.dispatchEvent(new CustomEvent(PERF_DEBUG_EVENT, { detail }));
};

export const syncPerfDebugFromEnvironment = () => {
  const enabled = isPerfDebugEnabled();
  const toggles = readPerfDebugToggles();
  applyPerfDebugClasses(toggles);
  return { enabled, toggles };
};

export const setPerfDebugEnabled = (enabled) => {
  if (!isBrowser()) return;
  storeEnabled(Boolean(enabled));
  const toggles = readPerfDebugToggles();
  applyPerfDebugClasses(toggles);
  dispatchChange({ enabled, toggles });
};

export const getPerfToggleEnabled = (key) => Boolean(readPerfDebugToggles()[key]);

export const setPerfDebugToggle = (key, enabled) => {
  if (!isBrowser()) return;
  const toggles = { ...readPerfDebugToggles(), [key]: Boolean(enabled) };
  const stored = writeBrowserStorage("localStorage", PERF_DEBUG_TOGGLES_KEY, JSON.stringify(toggles));
  memoryToggles = stored ? null : { ...toggles };
  applyPerfDebugClasses(toggles);
  dispatchChange({ enabled: isPerfDebugEnabled(), toggles });
};

export const subscribePerfDebugChanges = (callback) => {
  if (!isBrowser()) return () => {};
  const handler = (event) => callback?.(event?.detail || {});
  const storageHandler = (event) => {
    if (event.key === PERF_DEBUG_STORAGE_KEY || event.key === null) memoryEnabled = null;
    if (event.key === PERF_DEBUG_TOGGLES_KEY || event.key === null) memoryToggles = null;
    if ([PERF_DEBUG_STORAGE_KEY, PERF_DEBUG_TOGGLES_KEY, null].includes(event.key)) callback?.({});
  };
  window.addEventListener(PERF_DEBUG_EVENT, handler);
  window.addEventListener("storage", storageHandler);
  return () => {
    window.removeEventListener(PERF_DEBUG_EVENT, handler);
    window.removeEventListener("storage", storageHandler);
  };
};
