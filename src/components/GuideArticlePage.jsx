import { useEffect, useState } from "react";
import {
  GuideArticleShell,
  GuideComparisonTable,
  GuideCtaPanel,
  GuideFaqRail,
  GuideHeader,
  GuidePackagesRail,
  GuideStepsRail,
  GuideTwoColumnFit,
} from "./GuideArticleLayout";
import { getPublicContent } from "../lib/publicContentClient";
import { reportRequestError } from "../lib/clientRequest";

const DEFAULT_CTA_ACTIONS = [
  { href: "/packages", label: "View packages" },
  { href: "/benchmarks", label: "See benchmarks" },
  { href: "/contact", label: "Ask about your PC" },
];

export default function GuideArticlePage({
  guide,
  comparisonTitle = "Side-by-side breakdown",
  comparisonColumns,
  buildRows,
  fitLabel,
  ctaTitle = "Want to check pricing or real numbers?",
  ctaBody = "Look at current package pricing, browse client benchmarks, or send us your PC specs if you aren't sure which tier makes sense.",
  ctaActions = DEFAULT_CTA_ACTIONS,
  initialData = null,
}) {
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

  const rows = buildRows(packagesList);

  return (
    <GuideArticleShell>
      <GuideHeader
        backHref="/guides"
        backLabel="All guides"
        title={guide.headline}
        lead={guide.lead}
        intro={guide.intro}
      />
      <GuideComparisonTable title={comparisonTitle} columns={comparisonColumns} rows={rows} />
      <GuideTwoColumnFit
        label={fitLabel}
        left={{ title: guide.leftFitTitle, items: guide.leftFitItems }}
        right={{ title: guide.rightFitTitle, items: guide.rightFitItems }}
      />
      {guide.stepsSection && (
        <GuideStepsRail
          id={guide.stepsSection.id}
          title={guide.stepsSection.title}
          intro={guide.stepsSection.intro}
          steps={guide.stepsSection.steps}
          closingText={guide.stepsSection.closingText}
          closingLinkHref={guide.stepsSection.closingLinkHref}
          closingLinkLabel={guide.stepsSection.closingLinkLabel}
        />
      )}
      <GuidePackagesRail
        title={guide.packagesHeading}
        intro={guide.packagesIntro}
        packages={guide.packagesList}
      />
      <GuideFaqRail title={guide.faqHeading} faqs={guide.faqs} />
      <GuideCtaPanel title={ctaTitle} body={ctaBody} actions={ctaActions} />
    </GuideArticleShell>
  );
}
