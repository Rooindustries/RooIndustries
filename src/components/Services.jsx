import React, { useEffect, useState } from "react";
import { reportRequestError } from "../lib/clientRequest";
import { AnimatePresence, motion } from "framer-motion";
import { urlFor } from "../lib/cmsImageUrl";
import About from "./About";
import homeCopy from "../lib/homeCopy";
import { fetchHomeSectionData, HOME_SECTION_DATA_KEYS } from "../lib/homeSectionData";
import { Clock, Shield, Wrench, Zap, Video, Cpu, ChevronLeft, ChevronRight } from "lucide-react";

const { HOME_COPY } = homeCopy;
const ICONS = { clock: Clock, shield: Shield, wrench: Wrench, zap: Zap, video: Video, cpu: Cpu };
const CONTENT_SWAP = {
  animate: { opacity: 1, scale: 1 },
  exit: { opacity: 0, scale: 0.98 },
  transition: { duration: 0.25, ease: "easeOut" },
};
const PAGER_BTN_BASE =
  "h-9 w-9 rounded-full grid place-items-center ri-bench-page-button bg-surface-hover ring-1 ring-line-soft transition hover:bg-surface-hover-accent active:scale-95";

const positiveNumber = (value) => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const calcPct = (before, after) => {
  const b = positiveNumber(before);
  const a = positiveNumber(after);
  if (b === null || a === null) return null;
  const percent = ((a - b) / b) * 100;
  return Number.isFinite(percent) ? Math.round(percent) : null;
};

const BenchmarkBar = ({ label, value, fillPct, variant }) => {
  const isAfter = variant === "after";
  return (
    <div>
      <div className="flex items-center justify-between text-[13px]">
        <span className={isAfter ? "ri-bench-after-label text-accent" : "ri-bench-before-label text-ink-secondary"}>
          {label}
        </span>
        <span className="ri-bench-number font-extrabold text-ink">{value === null ? "-" : value}</span>
      </div>
      <div className={`${isAfter ? "ri-bench-after-track" : "ri-bench-before-track"} mt-2 h-2 rounded-full bg-surface-hover overflow-hidden`}>
        <motion.div
          className={`${isAfter ? "ri-bench-after-fill bg-accent" : "ri-bench-before-fill bg-ink-muted"} h-full rounded-full`}
          initial={{ width: 0 }}
          animate={{ width: `${value ? fillPct : 0}%` }}
          transition={{ duration: 0.8, ease: "easeOut" }}
        />
      </div>
    </div>
  );
};

export default function Services({ initialData = null, initialAboutData = null }) {
  const [data, setData] = useState(initialData);
  const [page, setPage] = useState(0);

  useEffect(() => {
    if (initialData !== null) setData(initialData);
  }, [initialData]);

  useEffect(() => {
    if (data !== null) return;
    let active = true;
    fetchHomeSectionData(HOME_SECTION_DATA_KEYS.services)
      .then((value) => { if (active) setData(value); })
      .catch(reportRequestError);
    return () => { active = false; };
  }, [data]);

  const pages = Array.isArray(data?.benchPages)
    ? data.benchPages
        .map((entry) => ({
          games: Array.isArray(entry?.games)
            ? entry.games.filter((game) => game && typeof game.gameTitle === "string" && game.gameTitle.trim())
            : [],
        }))
        .filter((entry) => entry.games.length)
    : [];
  const safePage = Math.min(page, Math.max(0, pages.length - 1));
  const games = pages[safePage]?.games || [];

  useEffect(() => {
    if (page !== safePage) setPage(safePage);
  }, [page, safePage]);

  if (!data) {
    return (
      <section className="mx-auto max-w-[80rem] px-4 py-8 sm:px-6" aria-hidden="true" data-section-placeholder="">
        <div className="ri-services-skeleton min-h-[900px] rounded-2xl border border-line-input bg-skeleton md:min-h-[740px] lg:min-h-[440px]" />
      </section>
    );
  }

  const beforeLabel = data.benchBeforeLabel || "Before";
  const afterLabel = data.benchAfterLabel || "After Tune";
  const showBenchmarks = data.benchEnabled !== false && games.length > 0;
  const totalPages = pages.length;
  const canPrev = safePage > 0;
  const canNext = safePage < totalPages - 1;
  const badgeSuffix = data.benchBadgeSuffix || "FPS";
  const pagePrefix = data.benchPagePrefix || "Page";
  const gridClass =
    games.length === 1 ? "grid grid-cols-1 gap-5" : games.length === 2 ? "grid grid-cols-1 lg:grid-cols-2 gap-5" : "grid grid-cols-1 lg:grid-cols-3 gap-5";
  const containerClass = games.length === 1 ? "max-w-xl" : games.length === 2 ? "max-w-5xl" : "w-full";

  return (
    <section className="ri-services-section mx-auto max-w-[80rem] px-4 pt-6 pb-8 sm:px-6 sm:pb-10" aria-labelledby="services-heading">
      <div className="text-center">
        <h2 id="services-heading" className="ri-services-heading section-title">
          {data.heading || HOME_COPY.services.heading}
        </h2>
        <p className="section-lede">{HOME_COPY.services.subheading}</p>
      </div>

      <div className="ri-performance-overview mt-10 grid w-full gap-8 lg:grid-cols-[minmax(0,1fr)_23rem] lg:gap-6">
        <ul className="grid grid-cols-2 gap-x-6 gap-y-8 sm:gap-x-8 md:grid-cols-3">
          {HOME_COPY.services.cards.map((card, index) => {
            const Icon = ICONS[card.iconType];
            const customIcon = data.cards?.[index]?.customIcon;
            return (
              <li key={card.iconType} className="ri-service-card flex flex-col items-center gap-3 border-t border-line-soft pt-5 text-center">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-surface-hover">
                  {customIcon ? (
                    <img src={urlFor(customIcon).width(48).url()} alt="" width={24} height={24} loading="lazy" decoding="async" />
                  ) : (
                    <Icon className="ri-service-icon h-6 w-6 text-accent" aria-hidden="true" />
                  )}
                </span>
                <div className="min-w-0">
                  <h3 className="ri-service-title text-base font-semibold leading-6 text-ink">{card.title}</h3>
                  <p className="ri-service-copy mt-1 text-sm leading-normal text-ink-secondary">{card.description}</p>
                </div>
              </li>
            );
          })}
        </ul>
        <About initialData={initialAboutData} compact />
      </div>

      {showBenchmarks && (
        <>
          <div className="h-10" />
          <motion.div layout className={`mx-auto ${containerClass}`}>
            <div className={gridClass}>
              {games.map((g, idx) => {
                const pct = g ? calcPct(g?.beforeFps, g?.afterFps) : null;
                const beforeNum = positiveNumber(g?.beforeFps);
                const afterNum = positiveNumber(g?.afterFps);
                const maxFps = Math.max(beforeNum || 0, afterNum || 0, 1);
                const metricText = g?.metricLabel || data?.benchMetricLabel || "Avg FPS";
                return (
                  <motion.div
                    role="article"
                    aria-label={`${g.gameTitle} benchmark`}
                    layout
                    key={idx}
                    className="overflow-hidden rounded-2xl p-5 bg-surface-card ring-1 ring-line-soft"
                  >
                    <AnimatePresence mode="wait">
                      <motion.div
                        key={`${safePage}-${idx}`}
                        initial={false}
                        animate={CONTENT_SWAP.animate}
                        exit={CONTENT_SWAP.exit}
                        transition={CONTENT_SWAP.transition}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              {g?.gameLogoUrl || g?.gameLogo ? (
                                <img
                                  src={g?.gameLogoUrl || urlFor(g.gameLogo).width(64).height(64).fit("max").url()}
                                  alt={g?.gameTitle ? `${g.gameTitle} logo` : "Game logo"}
                                  width={24}
                                  height={24}
                                  loading="lazy"
                                  decoding="async"
                                  className={`h-5 w-5 sm:h-6 sm:w-6 shrink-0 rounded-sm object-contain ${g?.gameLogoUrl ? "bg-white p-0.5" : ""}`}
                                />
                              ) : null}
                              <div className="ri-bench-game-title truncate text-[16px] sm:text-[17px] font-extrabold tracking-tight text-ink">
                                {g?.gameTitle || "-"}
                              </div>
                            </div>
                            {metricText ? (
                              <div className="mt-3">
                                <span className="ri-bench-metric-pill inline-flex items-center rounded-full px-2.5 py-1 text-[13px] font-semibold bg-surface-hover text-ink-secondary">
                                  {metricText}
                                </span>
                              </div>
                            ) : null}
                          </div>

                          <span className="ri-bench-boost-pill inline-flex items-center rounded-full px-3 py-1 text-[12px] font-extrabold bg-surface-hover-accent text-accent ring-1 ring-line-accent">
                            {pct === null ? "-" : `${pct > 0 ? "+" : ""}${pct}% ${badgeSuffix}`}
                          </span>
                        </div>

                        <div className="mt-5 space-y-3">
                          <BenchmarkBar label={beforeLabel} value={beforeNum} fillPct={((beforeNum || 0) / maxFps) * 100} variant="before" />
                          <BenchmarkBar label={afterLabel} value={afterNum} fillPct={((afterNum || 0) / maxFps) * 100} variant="after" />
                        </div>

                        <div className="ri-bench-hardware mt-5 border-t border-line-soft pt-4">
                          <div className="grid grid-cols-[1fr_1fr_1.4fr] gap-3">
                            {[
                              { label: "GPU", value: g?.gpu || "-" },
                              { label: "CPU", value: g?.cpu || "-" },
                              { label: "RAM", value: g?.ram || "-" },
                            ].map((detail) => (
                              <div key={detail.label} className="flex min-w-0 flex-col">
                                <span className="ri-bench-hardware-label mb-1 text-xs font-semibold text-ink-muted">{detail.label}</span>
                                <span className="ri-bench-hardware-value break-words text-[13px] font-medium leading-snug text-ink-secondary">
                                  {detail.value}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </motion.div>
                    </AnimatePresence>
                  </motion.div>
                );
              })}
            </div>
          </motion.div>

          <div className="mt-4 flex items-center justify-center">
            <div className="ri-bench-pager inline-flex items-center gap-3 rounded-full bg-surface-card ring-1 ring-line-soft px-3 py-2 shadow-surface">
              <button
                type="button"
                onClick={() => canPrev && setPage((p) => Math.max(0, p - 1))}
                disabled={!canPrev}
                className={`${PAGER_BTN_BASE} ${canPrev ? "" : "opacity-40 cursor-not-allowed"}`}
                aria-label="Previous benchmark page"
              >
                <ChevronLeft className="ri-bench-page-icon h-5 w-5 text-ink-secondary" />
              </button>
              <div className="ri-bench-page-label min-w-[92px] text-center text-[13px] font-extrabold text-ink-secondary">
                {pagePrefix} {safePage + 1}
              </div>
              <button
                type="button"
                onClick={() => canNext && setPage((p) => Math.min(totalPages - 1, p + 1))}
                disabled={!canNext}
                className={`${PAGER_BTN_BASE} ${canNext ? "" : "opacity-40 cursor-not-allowed"}`}
                aria-label="Next benchmark page"
              >
                <ChevronRight className="ri-bench-page-icon h-5 w-5 text-ink-secondary" />
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
