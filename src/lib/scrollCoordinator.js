import { normalizeSectionHash } from "./sectionNavigation";
import { prefersReducedMotion } from "./scrollWindowTo";

const SCROLL_TOLERANCE_PX = 1;
const FAST_SMOOTH_DURATION_MS = 220;
const SCROLL_KEYS = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "]);

const easeOutCubic = (value) => 1 - Math.pow(1 - value, 3);
const readCssPx = (name, fallback = 0) => {
  const parsed = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
  return Number.isFinite(parsed) ? parsed : fallback;
};
const setWindowScrollTop = (top) => window.scrollTo({ top: Math.max(0, top), behavior: "auto" });

export const getCssHeaderOffsetPx = (fallback = 110) => {
  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const parsed = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--section-nav-offset"));
  return Number.isFinite(parsed) ? parsed + 12 : fallback;
};

export const alignToHashTarget = ({
  hash,
  behavior = "auto",
  scrollMode,
  durationMs = FAST_SMOOTH_DURATION_MS,
  getOffsetPx = () => getCssHeaderOffsetPx(),
  stableFramesRequired = 8,
  preAlignStableFramesRequired = 8,
  minRuntimeMs = 0,
  maxWaitMs = 4200,
  observeMutations = true,
} = {}) => {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const normalizedHash = normalizeSectionHash(hash);
  const targetId = normalizedHash ? normalizedHash.slice(1) : "";
  if (!targetId) return () => {};

  const resolvedScrollMode = prefersReducedMotion()
    ? "instant"
    : scrollMode || (behavior === "smooth" ? "fast-smooth" : "instant");
  const root = document.documentElement;
  const previousRootScrollBehavior = root.style.scrollBehavior;
  root.style.scrollBehavior = "auto";

  const startTs = performance.now();
  const deadline = startTs + maxWaitMs;
  let rafId = 0;
  let animationRafId = 0;
  let cancelled = false;
  let finished = false;
  let stableFrames = 0;
  let preAlignStableFrames = 0;
  let firstAlign = true;
  let observer = null;
  let resizeObserver = null;
  let observedTarget = null;
  let resizeTimeout = null;
  let resizeHandler = null;
  let lastDocumentTop = null;
  let lastHeaderOffset = null;
  let activeAnimation = null;

  const markUnstable = () => {
    stableFrames = 0;
    preAlignStableFrames = 0;
  };

  const cancelAnimation = () => {
    activeAnimation = null;
    if (!animationRafId) return;
    window.cancelAnimationFrame(animationRafId);
    animationRafId = 0;
  };

  let userIntentHandler = (event) => {
    if (event?.type === "keydown" && !SCROLL_KEYS.has(String(event.key || ""))) return;
    finish({ notify: true });
  };

  const finish = ({ notify = true } = {}) => {
    if (finished) return;
    finished = true;
    cancelled = true;
    if (userIntentHandler) {
      for (const evt of ["wheel", "touchmove", "keydown"]) window.removeEventListener(evt, userIntentHandler);
      userIntentHandler = null;
    }
    cancelAnimation();
    if (rafId) window.cancelAnimationFrame(rafId);
    if (resizeTimeout) clearTimeout(resizeTimeout);
    observer?.disconnect();
    if (resizeObserver) {
      if (observedTarget) resizeObserver.unobserve(observedTarget);
      resizeObserver.disconnect();
    }
    if (resizeHandler) window.removeEventListener("resize", resizeHandler);
    if (previousRootScrollBehavior) root.style.scrollBehavior = previousRootScrollBehavior;
    else root.style.removeProperty("scroll-behavior");
    if (notify && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("roo:section-align-settled", { detail: { hash: normalizedHash } }));
    }
  };

  const animateTo = (targetTop) => {
    const startTop = window.scrollY;
    const nextTop = Math.max(0, targetTop);
    if (Math.abs(nextTop - startTop) <= SCROLL_TOLERANCE_PX) {
      setWindowScrollTop(nextTop);
      return;
    }
    cancelAnimation();
    const startAt = performance.now();
    activeAnimation = { targetTop: nextTop, startedAt: startAt };
    const step = () => {
      if (cancelled || !activeAnimation) return;
      const progress = Math.min(1, (performance.now() - startAt) / Math.max(1, durationMs));
      setWindowScrollTop(startTop + (nextTop - startTop) * easeOutCubic(progress));
      if (progress >= 1) {
        setWindowScrollTop(nextTop);
        activeAnimation = null;
        animationRafId = 0;
        return;
      }
      animationRafId = window.requestAnimationFrame(step);
    };
    animationRafId = window.requestAnimationFrame(step);
  };

  if (observeMutations && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(markUnstable);
    observer.observe(document.body, { subtree: true, childList: true, attributes: false });
    resizeHandler = () => {
      if (resizeTimeout) clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(markUnstable, 50);
    };
    window.addEventListener("resize", resizeHandler, { passive: true });
  }
  if (observeMutations && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(markUnstable);
    if (document.body) resizeObserver.observe(document.body);
  }

  window.addEventListener("wheel", userIntentHandler, { passive: true });
  window.addEventListener("touchmove", userIntentHandler, { passive: true });
  window.addEventListener("keydown", userIntentHandler);

  const tick = () => {
    if (cancelled) return;
    const now = performance.now();
    const el = document.getElementById(targetId);
    if (!el) {
      if (now < deadline) rafId = window.requestAnimationFrame(tick);
      else finish({ notify: true });
      return;
    }

    const hasPendingLayout = [...document.querySelectorAll("[data-section-placeholder]")].some((placeholder) =>
      el.contains(placeholder) || Boolean(placeholder.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
    if (hasPendingLayout && now < deadline) {
      markUnstable();
      rafId = window.requestAnimationFrame(tick);
      return;
    }

    if (resizeObserver && observedTarget !== el) {
      if (observedTarget) resizeObserver.unobserve(observedTarget);
      observedTarget = el;
      resizeObserver.observe(el);
    }

    const rectTop = el.getBoundingClientRect().top;
    const documentTop = rectTop + window.scrollY;
    const headerOffset = readCssPx("--header-offset");
    const diff = rectTop - getOffsetPx();
    const geometryStable =
      (lastDocumentTop === null || Math.abs(documentTop - lastDocumentTop) <= SCROLL_TOLERANCE_PX) &&
      (lastHeaderOffset === null || Math.abs(headerOffset - lastHeaderOffset) <= SCROLL_TOLERANCE_PX);

    if (geometryStable) {
      preAlignStableFrames += 1;
    } else {
      preAlignStableFrames = 0;
      stableFrames = 0;
    }
    lastDocumentTop = documentTop;
    lastHeaderOffset = headerOffset;

    if (firstAlign && preAlignStableFrames < preAlignStableFramesRequired && now < deadline) {
      rafId = window.requestAnimationFrame(tick);
      return;
    }

    if (Math.abs(diff) > SCROLL_TOLERANCE_PX) {
      const nextTop = window.scrollY + diff;
      if (!activeAnimation) {
        if (resolvedScrollMode === "fast-smooth" && firstAlign) animateTo(nextTop);
        else setWindowScrollTop(nextTop);
      }
      stableFrames = 0;
    } else if (!activeAnimation && geometryStable) {
      stableFrames += 1;
    } else {
      stableFrames = 0;
    }

    firstAlign = false;
    if ((performance.now() - startTs >= minRuntimeMs && stableFrames >= stableFramesRequired) || now >= deadline) {
      finish({ notify: true });
      return;
    }
    rafId = window.requestAnimationFrame(tick);
  };

  rafId = window.requestAnimationFrame(tick);
  return () => finish({ notify: false });
};
