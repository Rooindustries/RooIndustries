import GuideArticlePage from "../components/GuideArticlePage";
import guidesContent from "../lib/guidesContent";

const { RAZER_CORTEX_GUIDE, buildComparisonRows } = guidesContent;

const COMPARISON_COLUMNS = [
  { key: "criteria", label: "Criteria" },
  { key: "cortex", label: "Razer Cortex" },
  { key: "roo", label: "Roo Industries" },
];

export default function GuideRazerCortexPage({ initialData = null }) {
  return (
    <GuideArticlePage
      guide={{
        ...RAZER_CORTEX_GUIDE,
        leftFitTitle: RAZER_CORTEX_GUIDE.whenCortexFitsTitle,
        leftFitItems: RAZER_CORTEX_GUIDE.whenCortexFits,
        rightFitTitle: RAZER_CORTEX_GUIDE.whenRemoteFitsTitle,
        rightFitItems: RAZER_CORTEX_GUIDE.whenRemoteFits,
      }}
      comparisonColumns={COMPARISON_COLUMNS}
      buildRows={buildComparisonRows}
      fitLabel="Who each option fits"
      initialData={initialData}
    />
  );
}
