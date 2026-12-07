import GuideArticlePage from "../components/GuideArticlePage";
import guidesContent from "../lib/guidesContent";

const { OBS_STREAMING_GUIDE, buildObsComparisonRows } = guidesContent;

const COMPARISON_COLUMNS = [
  { key: "criteria", label: "Criteria" },
  { key: "free", label: "Free OBS setup" },
  { key: "roo", label: "Roo Industries" },
];

export default function GuideObsStreamingPage({ initialData = null }) {
  return (
    <GuideArticlePage
      guide={OBS_STREAMING_GUIDE}
      comparisonColumns={COMPARISON_COLUMNS}
      buildRows={buildObsComparisonRows}
      fitLabel="When free OBS tweaks vs remote tuning fit"
      initialData={initialData}
    />
  );
}
