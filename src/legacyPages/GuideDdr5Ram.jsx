import GuideArticlePage from "../components/GuideArticlePage";
import guidesContent from "../lib/guidesContent";

const { DDR5_RAM_GUIDE, buildDdr5ComparisonRows } = guidesContent;

const COMPARISON_COLUMNS = [
  { key: "criteria", label: "Criteria" },
  { key: "kit", label: "$400 RAM kit" },
  { key: "roo", label: "Roo Industries" },
];

export default function GuideDdr5RamPage({ initialData = null }) {
  return (
    <GuideArticlePage
      guide={DDR5_RAM_GUIDE}
      comparisonColumns={COMPARISON_COLUMNS}
      buildRows={buildDdr5ComparisonRows}
      fitLabel="When a new RAM kit vs RAM tuning fits"
      initialData={initialData}
    />
  );
}
