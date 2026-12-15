import React, { useEffect, useRef, useState } from "react";
import {
  PERF_TOGGLE_KEYS,
  readPerfDebugToggles,
  setPerfDebugEnabled,
  setPerfDebugToggle,
  subscribePerfDebugChanges,
  syncPerfDebugFromEnvironment,
} from "../lib/perfDebug";

const TOGGLE_CONFIG = [
  { key: PERF_TOGGLE_KEYS.NO_NAVBAR_BLUR, label: "Disable navbar blur" },
  { key: PERF_TOGGLE_KEYS.NO_BANNER_BLUR, label: "Disable reservation blur" },
  { key: PERF_TOGGLE_KEYS.PAUSE_REVIEWS_AUTOPLAY, label: "Pause reviews autoplay" },
  { key: PERF_TOGGLE_KEYS.PAUSE_HOWITWORKS_VIDEOS, label: "Pause how-it-works videos" },
  { key: PERF_TOGGLE_KEYS.NO_GLOW_ANIMATIONS, label: "Disable glow/shimmer animations" },
];

const INITIAL_STATS = {
  fpsAvg: 0,
  fpsP95: 0,
  fpsP99: 0,
  frames: 0,
  longFrames24: 0,
  longFrames50: 0,
  longFrameRatio: 0,
  longTaskCount: 0,
  longTaskTotalMs: 0,
  clsDelta: 0,
};

const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

const toFixed = (value, digits = 1) => (Number.isFinite(value) ? Number(value).toFixed(digits) : "0");

export default function PerfDebugOverlay() {
  const [enabled, setEnabled] = useState(false);
  const [ready, setReady] = useState(false);
  const [toggles, setToggles] = useState(readPerfDebugToggles);
  const [stats, setStats] = useState(INITIAL_STATS);
  const frameSamplesRef = useRef([]);
  const longTaskSamplesRef = useRef([]);
  const clsDeltaRef = useRef(0);

  useEffect(() => {
    const sync = () => {
      const result = syncPerfDebugFromEnvironment();
      setEnabled(result.enabled);
      setToggles(result.toggles);
    };
    sync();
    setReady(true);
    return subscribePerfDebugChanges(sync);
  }, []);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;
    let rafId = 0;
    let lastFrameTs = performance.now();
    let longTaskObserver = null;
    let clsObserver = null;

    const pruneSamples = (now) => {
      const windowStart = now - 10000;
      frameSamplesRef.current = frameSamplesRef.current.filter((item) => item.ts >= windowStart);
      longTaskSamplesRef.current = longTaskSamplesRef.current.filter((item) => item.ts >= windowStart);
    };

    const sample = (ts) => {
      const delta = ts - lastFrameTs;
      lastFrameTs = ts;
      if (delta > 0 && delta < 250) frameSamplesRef.current.push({ ts, delta });
      pruneSamples(ts);
      rafId = window.requestAnimationFrame(sample);
    };

    const computeStats = () => {
      const deltas = frameSamplesRef.current.map((item) => item.delta);
      const avgDelta = deltas.reduce((acc, v) => acc + v, 0) / Math.max(1, deltas.length);
      const p95Delta = percentile(deltas, 0.95);
      const p99Delta = percentile(deltas, 0.99);
      const longFrames24 = deltas.filter((v) => v > 24).length;
      setStats({
        fpsAvg: avgDelta ? 1000 / avgDelta : 0,
        fpsP95: p95Delta ? 1000 / p95Delta : 0,
        fpsP99: p99Delta ? 1000 / p99Delta : 0,
        frames: deltas.length,
        longFrames24,
        longFrames50: deltas.filter((v) => v > 50).length,
        longFrameRatio: deltas.length ? (longFrames24 / deltas.length) * 100 : 0,
        longTaskCount: longTaskSamplesRef.current.length,
        longTaskTotalMs: longTaskSamplesRef.current.reduce((acc, item) => acc + item.duration, 0),
        clsDelta: clsDeltaRef.current,
      });
    };

    rafId = window.requestAnimationFrame(sample);
    const sampleTimer = window.setInterval(computeStats, 500);

    if ("PerformanceObserver" in window) {
      const observe = (type, onEntries) => {
        try {
          const observer = new PerformanceObserver((list) => onEntries(list.getEntries()));
          observer.observe({ type, buffered: true });
          return observer;
        } catch (err) {
          void err;
          return null;
        }
      };
      longTaskObserver = observe("longtask", (entries) => {
        const now = performance.now();
        entries.forEach((entry) => longTaskSamplesRef.current.push({ ts: now, duration: entry.duration || 0 }));
        pruneSamples(now);
      });
      clsObserver = observe("layout-shift", (entries) => {
        entries.forEach((entry) => { if (!entry.hadRecentInput) clsDeltaRef.current += entry.value || 0; });
      });
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.clearInterval(sampleTimer);
      longTaskObserver?.disconnect();
      clsObserver?.disconnect();
    };
  }, [enabled]);

  if (!ready || !enabled) return null;

  const statRows = [
    ["FPS avg", toFixed(stats.fpsAvg)],
    ["FPS p95", toFixed(stats.fpsP95)],
    ["FPS p99", toFixed(stats.fpsP99)],
    ["Frames (10s)", stats.frames],
    [">24ms", stats.longFrames24],
    [">50ms", stats.longFrames50],
    ["Long-frame ratio", `${toFixed(stats.longFrameRatio, 2)}%`],
    ["CLS delta", toFixed(stats.clsDelta, 4)],
    ["Long tasks (10s)", stats.longTaskCount],
    ["Long task ms", toFixed(stats.longTaskTotalMs, 1)],
  ];

  return (
    <aside className="fixed right-3 sm:right-4 bottom-3 sm:bottom-4 z-[95] w-[min(92vw,420px)] rounded-2xl border border-info-border bg-surface-solid p-3 sm:p-4 shadow-glow-soft backdrop-blur-md text-ink">
      <div className="flex items-center justify-between">
        <div className="text-xs uppercase tracking-wider text-info-text font-semibold">Perf Debug</div>
        <button
          type="button"
          onClick={() => setPerfDebugEnabled(false)}
          className="rounded-md border border-line-soft bg-surface-hover px-2 py-1 text-[11px] font-semibold hover:bg-surface-hover-accent"
        >
          Hide
        </button>
      </div>

      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] sm:text-xs">
        {statRows.map(([label, value]) => <div key={label}>{label}: {value}</div>)}
      </div>

      <div className="mt-3 space-y-2 border-t border-line-soft pt-3">
        {TOGGLE_CONFIG.map((item) => (
          <label key={item.key} className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={Boolean(toggles[item.key])}
              onChange={(event) => {
                setPerfDebugToggle(item.key, event.target.checked);
                setToggles(readPerfDebugToggles());
              }}
            />
            <span>{item.label}</span>
          </label>
        ))}
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-line-soft pt-3">
        <button
          type="button"
          onClick={() => {
            TOGGLE_CONFIG.forEach((item) => setPerfDebugToggle(item.key, false));
            setToggles(readPerfDebugToggles());
          }}
          className="rounded-md border border-line-soft bg-white/5 px-2.5 py-1.5 text-[11px] font-semibold hover:bg-white/10"
        >
          Reset toggles
        </button>
        <button
          type="button"
          onClick={() => {
            frameSamplesRef.current = [];
            longTaskSamplesRef.current = [];
            clsDeltaRef.current = 0;
            setStats((prev) => ({ ...INITIAL_STATS, fpsAvg: prev.fpsAvg, fpsP95: prev.fpsP95, fpsP99: prev.fpsP99 }));
          }}
          className="rounded-md border border-line-accent bg-surface-hover-accent px-2.5 py-1.5 text-[11px] font-semibold hover:bg-surface-hover"
        >
          Reset metrics
        </button>
      </div>
    </aside>
  );
}
