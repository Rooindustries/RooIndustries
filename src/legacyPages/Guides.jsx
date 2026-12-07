import { ChevronRight } from "lucide-react";
import Footer from "../components/Footer";
import guidesContent from "../lib/guidesContent";

const { GUIDE_CARDS } = guidesContent;

export default function GuidesPage() {
  return (
    <>
      <article className="page-top mx-auto max-w-6xl px-5 pb-24 text-ink sm:px-6">
        <div className="max-w-3xl">
          <h1 className="section-title">PC Optimization Guides</h1>
          <p className="mt-6 text-lg leading-relaxed text-ink-secondary sm:text-xl">
            Plain-English comparisons and setup notes from our actual tuning sessions. No hype, just what changes performance and what does not.
          </p>
        </div>

        <ul className="mt-10 grid gap-6 md:grid-cols-2">
          {GUIDE_CARDS.map((guide) => (
            <li key={guide.href}>
              <a
                href={guide.href}
                className="group flex h-full flex-col rounded-2xl border border-line-soft bg-surface-card p-6 transition-colors hover:border-line-accent hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span className="text-xs font-semibold uppercase tracking-[0.18em] text-accent">
                  {guide.category}
                </span>
                <h2 className="mt-3 text-xl font-bold tracking-tight text-ink sm:text-2xl">
                  {guide.title}
                </h2>
                <p className="mt-3 flex-1 text-sm leading-relaxed text-ink-secondary sm:text-base">
                  {guide.summary}
                </p>
                <span className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-accent">
                  Read guide
                  <ChevronRight aria-hidden="true" className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
                </span>
              </a>
            </li>
          ))}
        </ul>

        <div className="mt-12 flex flex-col gap-4 rounded-2xl border border-line-soft bg-surface-card p-6 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold text-ink">Looking for package scope or pricing?</h2>
            <p className="mt-1 text-sm text-ink-secondary">
              Compare all three one-time packages or check real before-and-after client benchmarks.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <a
              href="/packages"
              className="inline-flex min-h-11 items-center justify-center rounded-full bg-accent px-5 py-2.5 text-sm font-semibold text-black transition-opacity hover:opacity-90"
            >
              View packages
            </a>
            <a
              href="/benchmarks"
              className="inline-flex min-h-11 items-center justify-center rounded-full border border-line-soft px-5 py-2.5 text-sm font-semibold text-ink transition-colors hover:bg-surface-hover"
            >
              See benchmarks
            </a>
          </div>
        </div>
      </article>
      <Footer />
    </>
  );
}
