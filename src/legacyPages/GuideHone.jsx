import GuideArticlePage from "../components/GuideArticlePage";
import guidesContent from "../lib/guidesContent";

const { HONE_GUIDE, buildHoneComparisonRows } = guidesContent;

const COMPARISON_COLUMNS = [
  { key: "criteria", label: "Criteria" },
  { key: "hone", label: "Hone" },
  { key: "roo", label: "Roo Industries" },
];

export default function GuideHonePage({ initialData = null }) {
  return (
    <GuideArticlePage
      guide={HONE_GUIDE}
      comparisonColumns={COMPARISON_COLUMNS}
      buildRows={buildHoneComparisonRows}
      fitLabel="When Hone vs remote tuning fits"
      initialData={initialData}
    />
  );
}
