import React, { useEffect, useState } from "react";
import { reportRequestError } from "../lib/clientRequest";
import { fetchHomeSectionData, HOME_SECTION_DATA_KEYS } from "../lib/homeSectionData";

/* Record card design tokens — all theme accents derive from the active palette. */
const RC = {
  "--rc-bg": "var(--color-surface-solid)",
  "--rc-bg-mid": "var(--color-surface-card)",
  "--rc-bg-deep": "var(--color-surface-elevated)",
  "--rc-text": "var(--color-text-primary)",
  "--rc-text-muted": "var(--color-text-muted)",
  "--rc-accent": "var(--color-accent)",
  "--rc-accent-soft": "color-mix(in srgb, var(--color-accent) 12%, transparent)",
  "--rc-border": "var(--color-border-accent)",
  "--rc-border-sub": "var(--color-border-soft)",
  "--rc-cta": "var(--color-accent-strong)",
  "--rc-cta-end": "var(--color-accent)",
};

const RECORD_DETAILS_FALLBACK = [
  { label: "RANK", value: "#31", sub: "" },
  { label: "SCORE", value: "18829", sub: "" },
  { label: "DATE", value: "Jun 4, 2025", sub: "" },
  { label: "CPU", value: "AMD Ryzen 9 9950X3D", sub: "" },
  { label: "GPU", value: "NVIDIA GeForce RTX 5080", sub: "" },
];

const revealWhenInView = (node) => {
  if (!node || typeof IntersectionObserver === "undefined") return undefined;
  const rect = node.getBoundingClientRect();
  if (rect.top < window.innerHeight && rect.bottom > 0) return undefined;
  node.setAttribute("data-reveal-wait", "");
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    node.removeAttribute("data-reveal-wait");
    observer.disconnect();
  }, { rootMargin: "0px 0px -80px 0px" });
  observer.observe(node);
  return () => {
    observer.disconnect();
    node.removeAttribute("data-reveal-wait");
  };
};

export default function About({ initialData = null }) {
  const [aboutData, setAboutData] = useState(() => initialData);

  useEffect(() => {
    if (initialData !== null) setAboutData(initialData);
  }, [initialData]);

  useEffect(() => {
    if (aboutData !== null) return;
    fetchHomeSectionData(HOME_SECTION_DATA_KEYS.about).then(setAboutData).catch(reportRequestError);
  }, [aboutData]);

  if (!aboutData) {
    return (
      <section
        id="about"
        className="mx-auto h-full w-full max-w-sm text-center"
        aria-hidden="true"
      >
        <div
          className="h-full min-h-[280px] rounded-2xl"
          style={{ ...RC, background: "var(--rc-bg)", border: "1px solid var(--rc-border-sub)" }}
        />
      </section>
    );
  }

  const recordBadgeText = aboutData.recordBadgeText || "Proof";
  const recordTitle = aboutData.recordTitle || "3DMark Hall of Fame";
  const recordSubtitle = aboutData.recordSubtitle || "CPU Profile Global Hall of Fame - Official Entry";
  const recordButtonText = aboutData.recordButtonText || "See Official Leaderboard";
  const recordDetailsRaw = Array.isArray(aboutData.recordDetails)
    ? aboutData.recordDetails.filter((item) => item && (item.label || item.value || item.sub))
    : [];
  const recordDetails = recordDetailsRaw.length > 0 ? recordDetailsRaw : RECORD_DETAILS_FALLBACK;
  const leaderboardHref = typeof aboutData.recordLink === "string" && aboutData.recordLink ? aboutData.recordLink : "/benchmarks";
  const cardSurface = {
    ...RC,
    background: "linear-gradient(135deg, var(--rc-bg), var(--rc-bg-mid), var(--rc-bg-deep))",
    border: "1px solid var(--rc-border)",
  };
  const arrowIcon = (className, ariaHidden) => (
    <svg aria-hidden={ariaHidden} className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 19.5l15-15m0 0H8.25m11.25 0v11.25" />
    </svg>
  );

  const summaryStats = recordDetails.filter((detail) => !/^(cpu|gpu)$/i.test(String(detail.label || "").trim()));
  return (
    <section id="about" className="mx-auto h-full w-full max-w-sm text-center">
      <div
        ref={revealWhenInView}
        className="ri-proof-card ri-reveal relative flex h-full flex-col overflow-hidden rounded-2xl p-5 sm:p-6"
        style={{ ...cardSurface, "--ri-reveal-from": "translateY(16px)" }}
      >
        <p className="text-xs font-bold uppercase leading-4 tracking-[0.18em]" style={{ color: "var(--rc-accent)" }}>{recordBadgeText}</p>
        <h3 className="mt-2 text-xl font-bold leading-7 tracking-tight">
          <span className="ri-proof-title gold-flair-text">{recordTitle}</span>
        </h3>
        <p className="mt-1 text-sm leading-5 text-ink-secondary">{recordSubtitle.replace(/\s*[-–—]\s*Official Entry\s*$/i, "")}</p>

        <dl className="ri-proof-summary my-5 grid grid-cols-3 gap-2 border-y border-line-soft py-4">
          {summaryStats.map((detail, index) => (
            <div key={detail?._key || `${detail.label}-${index}`} className="flex min-w-0 flex-col items-center text-center">
              <dt className="text-xs uppercase leading-4 tracking-wider text-ink-muted">{detail.label}</dt>
              <dd className="mt-1 whitespace-nowrap text-base font-semibold leading-6 tabular-nums text-ink min-[350px]:text-lg">{detail.value}</dd>
            </div>
          ))}
        </dl>

        <div className="mt-auto flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
          <a
            href={leaderboardHref}
            target="_blank"
            rel="noopener noreferrer"
            className="ri-proof-cta glow-button relative inline-flex min-h-10 whitespace-nowrap items-center justify-center gap-1.5 rounded-full px-4 py-2 text-sm font-semibold text-white hover:brightness-110"
            style={{ background: "linear-gradient(135deg, var(--rc-cta), var(--rc-cta-end))", border: "1px solid var(--rc-border)" }}
          >
            {recordButtonText}
            {arrowIcon("h-3 w-3", "true")}
          </a>
          <span className="ri-proof-note shrink-0 text-xs font-semibold">Former #16</span>
        </div>
      </div>
    </section>
  );
}
