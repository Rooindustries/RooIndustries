import { useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";
import Footer from "../components/Footer";
import guidesContent from "../lib/guidesContent";
import { getPublicContent } from "../lib/publicContentClient";
import { reportRequestError } from "../lib/clientRequest";

const { RAZER_CORTEX_GUIDE, buildComparisonRows } = guidesContent;

export default function GuideRazerCortexPage({ initialData = null }) {
  const [packagesList, setPackagesList] = useState(() =>
    Array.isArray(initialData?.packagesList) ? initialData.packagesList : []
  );

  useEffect(() => {
    if (Array.isArray(initialData?.packagesList) && initialData.packagesList.length > 0) {
      setPackagesList(initialData.packagesList);
      return undefined;
    }
    let active = true;
    getPublicContent("packages-list")
      .then((data) => {
        if (active && Array.isArray(data)) {
          setPackagesList(data);
        }
      })
      .catch(reportRequestError);
    return () => {
      active = false;
    };
  }, [initialData]);

  const rows = buildComparisonRows(packagesList);

  return (
    <>
      <article className="page-top mx-auto max-w-4xl px-5 pb-24 text-ink sm:px-6">
        <a
          href="/guides"
          className="inline-flex items-center gap-2 text-sm font-semibold text-ink-secondary transition-colors hover:text-ink"
        >
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          All guides
        </a>

        <h1 className="section-title mt-5">{RAZER_CORTEX_GUIDE.headline}</h1>
        <p className="mt-6 text-lg leading-relaxed text-ink sm:text-xl">
          {RAZER_CORTEX_GUIDE.lead}
        </p>
        <p className="mt-4 text-base leading-relaxed text-ink-secondary">
          {RAZER_CORTEX_GUIDE.intro}
        </p>

        <section className="mt-10">
          <h2 id="comparison-heading" className="text-xl font-bold tracking-tight text-ink sm:text-2xl">
            Side-by-side breakdown
          </h2>
          <div
            role="region"
            aria-labelledby="comparison-heading"
            tabIndex={0}
            className="mt-4 overflow-x-auto rounded-2xl border border-line-soft bg-surface-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <table className="w-full table-fixed border-collapse text-left text-xs sm:text-sm">
              <thead>
                <tr className="border-b border-line-soft text-[11px] uppercase tracking-wider text-ink-muted sm:text-xs">
                  <th scope="col" className="w-[24%] px-2.5 py-3 font-semibold sm:px-4 sm:py-3.5">Criteria</th>
                  <th scope="col" className="w-[38%] px-2.5 py-3 font-semibold sm:px-4 sm:py-3.5">Razer Cortex</th>
                  <th scope="col" className="w-[38%] px-2.5 py-3 font-semibold sm:px-4 sm:py-3.5">Roo Industries</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-soft">
                {rows.map((row) => (
                  <tr key={row.criteria}>
                    <th
                      scope="row"
                      className="break-words px-2.5 py-3 align-top font-semibold text-ink sm:px-4 sm:py-3.5"
                    >
                      {row.criteria}
                    </th>
                    <td className="break-words px-2.5 py-3 align-top text-ink-secondary sm:px-4 sm:py-3.5">
                      {row.cortex}
                    </td>
                    <td className="break-words px-2.5 py-3 align-top text-ink-secondary sm:px-4 sm:py-3.5">
                      {row.roo}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mt-10 grid gap-6 md:grid-cols-2" aria-label="Who each option fits">
          <div className="rounded-2xl border border-line-soft bg-surface-card p-6">
            <h2 className="text-lg font-bold text-ink">{RAZER_CORTEX_GUIDE.whenCortexFitsTitle}</h2>
            <ul className="mt-4 list-disc space-y-2.5 pl-5 text-sm leading-relaxed text-ink-secondary">
              {RAZER_CORTEX_GUIDE.whenCortexFits.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
          <div className="rounded-2xl border border-line-accent bg-surface-card p-6">
            <h2 className="text-lg font-bold text-ink">{RAZER_CORTEX_GUIDE.whenRemoteFitsTitle}</h2>
            <ul className="mt-4 list-disc space-y-2.5 pl-5 text-sm leading-relaxed text-ink-secondary">
              {RAZER_CORTEX_GUIDE.whenRemoteFits.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </section>

        <section className="mt-10 border-t border-line-soft pt-8" aria-labelledby="packages-heading">
          <h2 id="packages-heading" className="text-xl font-bold tracking-tight text-ink sm:text-2xl">
            {RAZER_CORTEX_GUIDE.packagesHeading}
          </h2>
          <p className="mt-3 text-base leading-relaxed text-ink-secondary">
            {RAZER_CORTEX_GUIDE.packagesIntro}
          </p>
          <ul className="mt-5 space-y-3">
            {RAZER_CORTEX_GUIDE.packagesList.map((tier) => (
              <li
                key={tier.name}
                className="rounded-xl border border-line-soft bg-surface-card px-5 py-4"
              >
                <p className="font-semibold text-ink">{tier.name}</p>
                <p className="mt-1 text-sm leading-relaxed text-ink-secondary">{tier.summary}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="mt-10 border-t border-line-soft pt-8" aria-labelledby="faq-heading">
          <h2 id="faq-heading" className="text-xl font-bold tracking-tight text-ink sm:text-2xl">
            {RAZER_CORTEX_GUIDE.faqHeading}
          </h2>
          <dl className="mt-5 space-y-5">
            {RAZER_CORTEX_GUIDE.faqs.map((faq) => (
              <div key={faq.question} className="rounded-xl border border-line-soft bg-surface-card p-5">
                <dt className="font-semibold text-ink">{faq.question}</dt>
                <dd className="mt-2 text-sm leading-relaxed text-ink-secondary">{faq.answer}</dd>
              </div>
            ))}
          </dl>
        </section>

        <div className="mt-12 flex flex-col gap-4 rounded-2xl border border-line-soft bg-surface-card p-6 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold text-ink">Ready to check packages or real numbers?</h2>
            <p className="mt-1 text-sm text-ink-secondary">
              See current package pricing, inspect client benchmarks, or send your PC specs if you are not sure which tier fits.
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
              Benchmarks
            </a>
            <a
              href="/contact"
              className="inline-flex min-h-11 items-center justify-center rounded-full border border-line-soft px-5 py-2.5 text-sm font-semibold text-ink transition-colors hover:bg-surface-hover"
            >
              Ask about your PC
            </a>
          </div>
        </div>
      </article>
      <Footer />
    </>
  );
}
