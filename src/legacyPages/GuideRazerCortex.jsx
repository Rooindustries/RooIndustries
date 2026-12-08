import { useEffect, useState } from "react";
import {
  GuideArticleShell,
  GuideComparisonTable,
  GuideCtaPanel,
  GuideFaqRail,
  GuideHeader,
  GuidePackagesRail,
  GuideTwoColumnFit,
} from "../components/GuideArticleLayout";
import guidesContent from "../lib/guidesContent";
import { getPublicContent } from "../lib/publicContentClient";
import { reportRequestError } from "../lib/clientRequest";

const { RAZER_CORTEX_GUIDE, buildComparisonRows } = guidesContent;

const COMPARISON_COLUMNS = [
  { key: "criteria", label: "Criteria" },
  { key: "cortex", label: "Razer Cortex" },
  { key: "roo", label: "Roo Industries" },
];
const CTA_ACTIONS = [
  { href: "/packages", label: "View packages" },
  { href: "/benchmarks", label: "See benchmarks" },
  { href: "/contact", label: "Ask about your PC" },
];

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
    <GuideArticleShell>
      <GuideHeader
        backHref="/guides"
        backLabel="All guides"
        title={RAZER_CORTEX_GUIDE.headline}
        lead={RAZER_CORTEX_GUIDE.lead}
        intro={RAZER_CORTEX_GUIDE.intro}
      />
      <GuideComparisonTable title="Side-by-side breakdown" columns={COMPARISON_COLUMNS} rows={rows} />
      <GuideTwoColumnFit
        label="Who each option fits"
        left={{ title: RAZER_CORTEX_GUIDE.whenCortexFitsTitle, items: RAZER_CORTEX_GUIDE.whenCortexFits }}
        right={{ title: RAZER_CORTEX_GUIDE.whenRemoteFitsTitle, items: RAZER_CORTEX_GUIDE.whenRemoteFits }}
      />
      <GuidePackagesRail
        title={RAZER_CORTEX_GUIDE.packagesHeading}
        intro={RAZER_CORTEX_GUIDE.packagesIntro}
        packages={RAZER_CORTEX_GUIDE.packagesList}
      />
      <GuideFaqRail title={RAZER_CORTEX_GUIDE.faqHeading} faqs={RAZER_CORTEX_GUIDE.faqs} />
      <GuideCtaPanel
        title="Want to check pricing or real numbers?"
        body="Look at current package pricing, browse client benchmarks, or send us your PC specs if you aren't sure which tier makes sense."
        actions={CTA_ACTIONS}
      />
    </GuideArticleShell>
  );
}
