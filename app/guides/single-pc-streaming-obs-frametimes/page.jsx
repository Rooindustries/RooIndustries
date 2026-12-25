import GuideObsStreamingPage from "@/src/next/entries/GuideObsStreaming";
import seo from "@/src/lib/seo";
import guidesContent from "@/src/lib/guidesContent";
import renderGuidePage from "@/src/next/guidePage";

const PATHNAME = "/guides/single-pc-streaming-obs-frametimes";

export const metadata = seo.getMetadataForPath(PATHNAME);
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default function Page() {
  return renderGuidePage(GuideObsStreamingPage, PATHNAME, guidesContent.OBS_STREAMING_GUIDE.headline);
}
