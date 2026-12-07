import { ArrowRight } from "lucide-react";
import Footer from "../components/Footer";
import guidesContent from "../lib/guidesContent";

const { GUIDE_CARDS } = guidesContent;

const PRIMARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full bg-accent px-6 py-3 text-sm font-semibold text-accent-contrast transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const SECONDARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full border border-line-strong px-6 py-3 text-sm font-semibold text-ink transition-colors hover:border-line-accent hover:bg-surface-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export default function GuidesPage() {
  return (
    <>
      <article className="page-top mx-auto max-w-5xl px-5 pb-24 text-ink sm:px-6">
        <header className="max-w-3xl">
          <h1 className="section-title">PC Optimization Guides</h1>
          <p className="mt-6 text-lg leading-relaxed text-ink-secondary sm:text-xl sm:leading-relaxed">
            Straight comparisons and setup notes from real tuning sessions. What actually helps FPS and input lag, and what isn&apos;t worth your time.
          </p>
        </header>

        <ul role="list" className="mt-12 border-t border-line-strong sm:mt-16">
          {GUIDE_CARDS.map((guide) => (
            <li key={guide.href} className="border-b border-line-soft">
              <a
                href={guide.href}
                className="group grid gap-6 py-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent sm:py-10 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:gap-16"
              >
                <div>
                  <h2 className="text-balance text-2xl font-bold tracking-tight text-ink transition-colors group-hover:text-accent sm:text-3xl">
                    {guide.title}
                  </h2>
                  <p className="mt-3 max-w-2xl text-base leading-relaxed text-ink-secondary sm:text-lg sm:leading-relaxed">
                    {guide.summary}
                  </p>
                  <p className="mt-4 text-xs font-semibold uppercase tracking-[0.16em] text-ink-muted">
                    {guide.category}
                  </p>
                </div>
                <span className="inline-flex items-center gap-3 text-sm font-semibold text-accent">
                  Read guide
                  <span
                    aria-hidden="true"
                    className="grid h-10 w-10 place-items-center rounded-full border border-line-accent transition-colors group-hover:bg-accent group-hover:text-accent-contrast"
                  >
                    <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>

        <div className="mt-20 grid gap-8 rounded-2xl border border-line-accent bg-panel p-6 shadow-surface sm:p-10 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center lg:gap-16">
          <div>
            <h2 className="text-balance text-2xl font-bold tracking-tight text-ink sm:text-3xl">
              Want to see packages and pricing?
            </h2>
            <p className="mt-3 max-w-xl text-base leading-relaxed text-ink-secondary">
              Check all three one-time packages or look at before-and-after benchmarks from client PCs.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <a href="/packages" className={PRIMARY_BUTTON}>
              View packages
            </a>
            <a href="/benchmarks" className={SECONDARY_BUTTON}>
              See benchmarks
            </a>
          </div>
        </div>
      </article>
      <Footer />
    </>
  );
}
