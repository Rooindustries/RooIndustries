import { ArrowLeft, Check } from "lucide-react";
import Footer from "./Footer";

const PRIMARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full bg-accent px-6 py-3 text-sm font-semibold text-accent-contrast transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const SECONDARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-full border border-line-strong px-6 py-3 text-sm font-semibold text-ink transition-colors hover:border-line-accent hover:bg-surface-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const SECTION_HEADING = "text-balance text-2xl font-bold tracking-tight text-ink sm:text-3xl";
const FIT_HEADING = "text-balance text-center text-xl font-bold tracking-tight text-ink sm:text-2xl";
const FIT_COLUMN =
  "pt-8 supports-[grid-template-rows:subgrid]:md:row-span-full supports-[grid-template-rows:subgrid]:md:grid supports-[grid-template-rows:subgrid]:md:grid-rows-subgrid";
const FIT_LIST =
  "mt-6 space-y-5 supports-[grid-template-rows:subgrid]:md:row-[2/-1] supports-[grid-template-rows:subgrid]:md:grid supports-[grid-template-rows:subgrid]:md:grid-rows-subgrid";
const COLUMN_WIDTHS = ["w-[27%] sm:w-[22%]", "w-[31%] sm:w-[33%]", "w-[42%] sm:w-[45%]"];

export function GuideArticleShell({ children }) {
  return (
    <>
      <article className="page-top mx-auto w-full max-w-5xl px-5 pb-24 text-ink sm:px-6">{children}</article>
      <Footer />
    </>
  );
}

export function GuideHeader({ title, lead, intro, backHref, backLabel }) {
  return (
    <header className="mx-auto max-w-3xl text-center">
      {backHref && (
        <a
          href={backHref}
          className="mb-4 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-ink-secondary transition-colors hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          {backLabel}
        </a>
      )}
      <h1 className="section-title">{title}</h1>
      {lead && (
        <p className="mx-auto mt-8 max-w-2xl text-lg leading-8 text-ink sm:text-xl sm:leading-9">{lead}</p>
      )}
      {intro && (
        <p className="mx-auto mt-5 max-w-2xl text-base leading-7 text-ink-secondary sm:text-lg sm:leading-8">
          {intro}
        </p>
      )}
    </header>
  );
}

export function GuideComparisonTable({ id = "comparison-heading", title, columns, rows }) {
  const [rowHeader, ...cells] = columns;
  return (
    <section className="mt-16 sm:mt-20">
      <h2 id={id} className={`${SECTION_HEADING} text-center`}>
        {title}
      </h2>
      <div
        role="region"
        aria-labelledby={id}
        tabIndex={0}
        className="-mx-5 mt-8 overflow-x-auto border-y border-line-strong focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:mx-0"
      >
        <table className="w-full table-fixed border-collapse tabular-nums">
          <thead>
            <tr className="border-b border-line-strong text-xs font-semibold uppercase tracking-[0.12em]">
              {columns.map((column, index) => {
                const highlight = index === columns.length - 1;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    className={`${COLUMN_WIDTHS[index]} px-3 py-4 text-center font-semibold sm:px-6 ${
                      highlight ? "bg-surface-hover-accent text-accent" : "text-ink-muted"
                    }`}
                  >
                    {column.label}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft">
            {rows.map((row) => (
              <tr key={row[rowHeader.key]}>
                <th
                  scope="row"
                  className="px-3 py-5 text-center align-top text-sm font-semibold leading-6 text-ink sm:px-6 sm:py-6 sm:text-base"
                >
                  {row[rowHeader.key]}
                </th>
                {cells.map((column, index) => {
                  const highlight = index === cells.length - 1;
                  return (
                    <td
                      key={column.key}
                      className={`break-words px-3 py-5 text-center align-top text-sm leading-6 sm:px-6 sm:py-6 sm:text-base sm:leading-7 ${
                        highlight ? "bg-surface-hover-accent text-ink" : "text-ink-secondary"
                      }`}
                    >
                      {row[column.key]}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function GuideTwoColumnFit({ label, left, right }) {
  const rowCount = 1 + Math.max(left.items.length, right.items.length);
  return (
    <section
      aria-label={label}
      style={{ "--fit-rows": rowCount }}
      className="mt-20 grid gap-12 sm:mt-24 md:grid-cols-2 supports-[grid-template-rows:subgrid]:md:grid-rows-[repeat(var(--fit-rows),auto)] md:gap-0"
    >
      <div className={`${FIT_COLUMN} border-t-2 border-line-strong md:pr-10`}>
        <h2 className={FIT_HEADING}>{left.title}</h2>
        <ul role="list" className={FIT_LIST}>
          {left.items.map((item) => (
            <li key={item} className="flex gap-4 text-base leading-7 text-ink-secondary">
              <span aria-hidden="true" className="mt-3 h-1.5 w-1.5 shrink-0 rounded-full bg-line-strong" />
              {item}
            </li>
          ))}
        </ul>
      </div>
      <div className={`${FIT_COLUMN} border-t-2 border-accent md:border-l md:border-l-line-soft md:pl-10`}>
        <h2 className={FIT_HEADING}>{right.title}</h2>
        <ul role="list" className={FIT_LIST}>
          {right.items.map((item) => (
            <li key={item} className="flex gap-4 text-base leading-7 text-ink">
              <Check aria-hidden="true" className="mt-1.5 h-4 w-4 shrink-0 text-accent" strokeWidth={2.5} />
              {item}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function GuideStickyRailSection({ id, title, intro, children }) {
  return (
    <section
      aria-labelledby={id}
      className="mt-20 grid gap-8 border-t border-line-strong pt-10 sm:mt-24 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16"
    >
      <div className="text-center lg:sticky lg:top-32 lg:self-start">
        <h2 id={id} className={SECTION_HEADING}>
          {title}
        </h2>
        {intro && <p className="mx-auto mt-4 max-w-2xl text-base leading-7 text-ink-secondary">{intro}</p>}
      </div>
      {children}
    </section>
  );
}

export function GuideStepsRail({
  id = "steps-heading",
  title,
  intro,
  steps,
  closingText,
  closingLinkHref,
  closingLinkLabel,
}) {
  return (
    <GuideStickyRailSection id={id} title={title} intro={intro}>
      <div>
        <ol role="list" className="divide-y divide-line-soft border-y border-line-soft">
          {steps.map((step, index) => (
            <li key={step.title} className="py-5 sm:py-6">
              <div className="flex items-start gap-4">
                <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line-accent bg-surface-hover-accent text-xs font-bold text-accent">
                  {index + 1}
                </span>
                <div>
                  <p className="text-base font-semibold leading-snug text-ink sm:text-lg">
                    {step.title}
                  </p>
                  <p className="mt-1.5 text-base leading-7 text-ink-secondary">
                    {step.detail}
                  </p>
                </div>
              </div>
            </li>
          ))}
        </ol>
        {closingText && (
          <p className="mt-6 text-base leading-7 text-ink-secondary">
            {closingText}{" "}
            {closingLinkHref && closingLinkLabel && (
              <a
                href={closingLinkHref}
                className="font-semibold text-accent underline underline-offset-4 transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                {closingLinkLabel}
              </a>
            )}
          </p>
        )}
      </div>
    </GuideStickyRailSection>
  );
}

export function GuidePackagesRail({ id = "packages-heading", title, intro, packages }) {
  return (
    <GuideStickyRailSection id={id} title={title} intro={intro}>
      <ol role="list" className="divide-y divide-line-soft border-y border-line-soft">
        {packages.map((tier, index) => (
          <li key={tier.name} className="py-6">
            <div className="flex items-center justify-between gap-6">
              <p className="text-lg font-bold tracking-tight text-ink">{tier.name}</p>
              <span aria-hidden="true" className="flex shrink-0 gap-1">
                {packages.map((step, level) => (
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
    </GuideStickyRailSection>
  );
}

export function GuideFaqRail({ id = "faq-heading", title, faqs }) {
  return (
    <GuideStickyRailSection id={id} title={title}>
      <dl className="divide-y divide-line-soft border-y border-line-soft">
        {faqs.map((faq) => (
          <div key={faq.question} className="py-6 sm:py-8">
            <dt className="text-balance text-lg font-semibold leading-snug text-ink">{faq.question}</dt>
            <dd className="mt-3 text-base leading-7 text-ink-secondary">{faq.answer}</dd>
          </div>
        ))}
      </dl>
    </GuideStickyRailSection>
  );
}

export function GuideCtaPanel({ title, body, actions }) {
  return (
    <div className="mt-24 rounded-2xl border border-line-accent bg-panel p-6 text-center shadow-surface sm:p-10">
      <h2 className={SECTION_HEADING}>{title}</h2>
      <p className="mx-auto mt-3 max-w-2xl text-base leading-relaxed text-ink-secondary">{body}</p>
      <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row sm:flex-wrap">
        {actions.map((action, index) => (
          <a key={action.href} href={action.href} className={index === 0 ? PRIMARY_BUTTON : SECONDARY_BUTTON}>
            {action.label}
          </a>
        ))}
      </div>
    </div>
  );
}
