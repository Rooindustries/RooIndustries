import { ArrowRight } from "lucide-react";
import { GuideArticleShell, GuideCtaPanel, GuideHeader } from "../components/GuideArticleLayout";
import guidesContent from "../lib/guidesContent";

const { GUIDE_CARDS } = guidesContent;

const CTA_ACTIONS = [
  { href: "/packages", label: "View packages" },
  { href: "/benchmarks", label: "See benchmarks" },
];

export default function GuidesPage() {
  return (
    <GuideArticleShell>
      <GuideHeader
        title="PC Optimization Guides"
        lead="Straight comparisons and setup notes from real tuning sessions. What actually helps FPS and input lag, and what isn't worth your time."
      />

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

      <GuideCtaPanel
        title="Want to see packages and pricing?"
        body="Check all three one-time packages or look at before-and-after benchmarks from client PCs."
        actions={CTA_ACTIONS}
      />
    </GuideArticleShell>
  );
}
