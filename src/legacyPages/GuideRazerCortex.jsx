import { useEffect, useState } from "react";
import { ArrowLeft, Check } from "lucide-react";
import Footer from "../components/Footer";
import guidesContent from "../lib/guidesContent";
import { getPublicContent } from "../lib/publicContentClient";
import { reportRequestError } from "../lib/clientRequest";

const { RAZER_CORTEX_GUIDE, buildComparisonRows } = guidesContent;

const PRIMARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full bg-accent px-6 py-3 text-sm font-semibold text-accent-contrast transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const SECONDARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full border border-line-strong px-6 py-3 text-sm font-semibold text-ink transition-colors hover:border-line-accent hover:bg-surface-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const SECTION_HEADING = "text-balance text-2xl font-bold tracking-tight text-ink sm:text-3xl";
const RAIL_SECTION =
  "mt-20 grid gap-8 border-t border-line-strong pt-10 sm:mt-24 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16";

export default function GuideRazerCortexPage({ initialData = null }) {
  const [packagesList, setPackagesList] = useState(() =>
    Array.isArray(initialData?.packagesList) ? initialData.packagesList : []
  );

  useEffect(() => {
    let active = true;
    let controller = null;

    const loadPackages = () => {
      controller?.abort();
      const requestController = new AbortController();
      controller = requestController;
      getPublicContent("packages-list", undefined, { signal: requestController.signal })
        .then((data) => {
          if (active && !requestController.signal.aborted && Array.isArray(data)) {
            setPackagesList(data);
          }
        })
        .catch(reportRequestError);
    };

    if (Array.isArray(initialData?.packagesList) && initialData.packagesList.length > 0) {
      setPackagesList(initialData.packagesList);
    } else {
      loadPackages();
    }

    const handlePageShow = (event) => {
      if (event.persisted) {
        loadPackages();
      }
    };
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      active = false;
      window.removeEventListener("pageshow", handlePageShow);
      controller?.abort();
    };
  }, [initialData]);

  const rows = buildComparisonRows(packagesList);

  return (
    <>
      <article className="page-top mx-auto max-w-5xl px-5 pb-24 text-ink sm:px-6">
        <header className="max-w-3xl">
          <a
            href="/guides"
            className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-ink-secondary transition-colors hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
            All guides
          </a>

          <h1 className="section-title mt-4">{RAZER_CORTEX_GUIDE.headline}</h1>
          <p className="mt-8 text-lg leading-8 text-ink sm:text-xl sm:leading-9">
            {RAZER_CORTEX_GUIDE.lead}
          </p>
          <p className="mt-5 text-base leading-7 text-ink-secondary sm:text-lg sm:leading-8">
            {RAZER_CORTEX_GUIDE.intro}
          </p>
        </header>

        <section className="mt-16 sm:mt-20">
          <h2 id="comparison-heading" className={SECTION_HEADING}>
            Side-by-side breakdown
          </h2>
          <div
            role="region"
            aria-labelledby="comparison-heading"
            tabIndex={0}
            className="-mx-5 mt-8 overflow-x-auto border-y border-line-strong focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:mx-0"
          >
            <table className="w-full table-fixed border-collapse text-left tabular-nums">
              <thead>
                <tr className="border-b border-line-strong text-xs font-semibold uppercase tracking-[0.12em]">
                  <th scope="col" className="w-[27%] py-4 pl-5 pr-2 font-semibold text-ink-muted sm:w-[22%] sm:pl-0 sm:pr-6">
                    Criteria
                  </th>
                  <th scope="col" className="w-[31%] px-3 py-4 font-semibold text-ink-muted sm:w-[33%] sm:px-6">
                    Razer Cortex
                  </th>
                  <th scope="col" className="w-[42%] bg-surface-hover-accent py-4 pl-3 pr-5 font-semibold text-accent sm:w-[45%] sm:px-6">
                    Roo Industries
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-soft">
                {rows.map((row) => (
                  <tr key={row.criteria}>
                    <th
                      scope="row"
                      className="py-5 pl-5 pr-2 align-top text-sm font-semibold leading-6 text-ink sm:py-6 sm:pl-0 sm:pr-6 sm:text-base"
                    >
                      {row.criteria}
                    </th>
                    <td className="break-words px-3 py-5 align-top text-sm leading-6 text-ink-secondary sm:px-6 sm:py-6 sm:text-base sm:leading-7">
                      {row.cortex}
                    </td>
                    <td className="break-words bg-surface-hover-accent py-5 pl-3 pr-5 align-top text-sm leading-6 text-ink sm:px-6 sm:py-6 sm:text-base sm:leading-7">
                      {row.roo}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section
          className="mt-20 grid gap-12 sm:mt-24 md:grid-cols-2 md:gap-0"
          aria-label="Who each option fits"
        >
          <div className="border-t border-line-strong pt-8 md:pr-10">
            <h2 className="text-balance text-xl font-bold tracking-tight text-ink sm:text-2xl">
              {RAZER_CORTEX_GUIDE.whenCortexFitsTitle}
            </h2>
            <ul role="list" className="mt-6 space-y-5">
              {RAZER_CORTEX_GUIDE.whenCortexFits.map((item) => (
                <li key={item} className="flex gap-4 text-base leading-7 text-ink-secondary">
                  <span aria-hidden="true" className="mt-3 h-1.5 w-1.5 shrink-0 rounded-full bg-line-strong" />
                  {item}
                </li>
              ))}
            </ul>
          </div>
          <div className="border-t-2 border-accent pt-8 md:border-l md:border-l-line-soft md:pl-10">
            <h2 className="text-balance text-xl font-bold tracking-tight text-ink sm:text-2xl">
              {RAZER_CORTEX_GUIDE.whenRemoteFitsTitle}
            </h2>
            <ul role="list" className="mt-6 space-y-5">
              {RAZER_CORTEX_GUIDE.whenRemoteFits.map((item) => (
                <li key={item} className="flex gap-4 text-base leading-7 text-ink">
                  <Check aria-hidden="true" className="mt-1.5 h-4 w-4 shrink-0 text-accent" strokeWidth={2.5} />
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className={RAIL_SECTION} aria-labelledby="packages-heading">
          <div className="lg:self-start">
            <h2 id="packages-heading" className={SECTION_HEADING}>
              {RAZER_CORTEX_GUIDE.packagesHeading}
            </h2>
            <p className="mt-4 text-base leading-7 text-ink-secondary">
              {RAZER_CORTEX_GUIDE.packagesIntro}
            </p>
          </div>
          <ol role="list" className="divide-y divide-line-soft border-y border-line-soft">
            {RAZER_CORTEX_GUIDE.packagesList.map((tier, index) => (
              <li key={tier.name} className="py-6">
                <div className="flex items-center justify-between gap-6">
                  <p className="text-lg font-bold tracking-tight text-ink">{tier.name}</p>
                  <span aria-hidden="true" className="flex shrink-0 gap-1">
                    {RAZER_CORTEX_GUIDE.packagesList.map((step, level) => (
                      <span
                        key={step.name}
                        className={`h-1 w-5 rounded-full ${level <= index ? "bg-accent" : "bg-line-strong"}`}
                      />
                    ))}
                  </span>
                </div>
                <p className="mt-2 text-base leading-7 text-ink-secondary">{tier.summary}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={RAIL_SECTION} aria-labelledby="faq-heading">
          <div className="lg:self-start">
            <h2 id="faq-heading" className={SECTION_HEADING}>
              {RAZER_CORTEX_GUIDE.faqHeading}
            </h2>
          </div>
          <dl className="divide-y divide-line-soft border-y border-line-soft">
            {RAZER_CORTEX_GUIDE.faqs.map((faq) => (
              <div key={faq.question} className="py-6 sm:py-8">
                <dt className="text-balance text-lg font-semibold leading-snug text-ink">{faq.question}</dt>
                <dd className="mt-3 text-base leading-7 text-ink-secondary">{faq.answer}</dd>
              </div>
            ))}
          </dl>
        </section>

        <div className="mt-24 rounded-2xl border border-line-accent bg-panel p-6 shadow-surface sm:p-10">
          <h2 className="text-balance text-2xl font-bold tracking-tight text-ink sm:text-3xl">
            Want to check pricing or real numbers?
          </h2>
          <p className="mt-3 max-w-2xl text-base leading-relaxed text-ink-secondary">
            Look at current package pricing, browse client benchmarks, or send us your PC specs if you aren&apos;t sure which tier makes sense.
          </p>
          <div className="mt-8 grid gap-3 md:grid-cols-3 lg:max-w-2xl">
            <a href="/packages" className={PRIMARY_BUTTON}>
              View packages
            </a>
            <a href="/benchmarks" className={SECONDARY_BUTTON}>
              See benchmarks
            </a>
            <a href="/contact" className={SECONDARY_BUTTON}>
              Ask about your PC
            </a>
          </div>
        </div>
      </article>
      <Footer />
    </>
  );
}
