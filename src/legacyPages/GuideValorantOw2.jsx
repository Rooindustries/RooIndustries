import GuideArticlePage from "../components/GuideArticlePage";
import guidesContent from "../lib/guidesContent";

const { VALORANT_OW2_GUIDE, buildValorantOw2ComparisonRows } = guidesContent;

const COMPARISON_COLUMNS = [
  { key: "criteria", label: "Criteria" },
  { key: "diy", label: "Free DIY setup" },
  { key: "roo", label: "Roo Industries" },
];

export default function GuideValorantOw2Page({ initialData = null }) {
  return (
    <GuideArticlePage
      guide={VALORANT_OW2_GUIDE}
      comparisonColumns={COMPARISON_COLUMNS}
      buildRows={buildValorantOw2ComparisonRows}
      fitLabel="When DIY settings vs remote tuning fit"
      initialData={initialData}
    />
  );
}
