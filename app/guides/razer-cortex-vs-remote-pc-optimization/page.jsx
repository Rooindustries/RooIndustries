import GuideRazerCortexPage from "@/src/next/entries/GuideRazerCortex";
import seo from "@/src/lib/seo";
import guidesContent from "@/src/lib/guidesContent";
import renderGuidePage from "@/src/next/guidePage";

const PATHNAME = "/guides/razer-cortex-vs-remote-pc-optimization";

export const metadata = seo.getMetadataForPath(PATHNAME);
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default function Page() {
  return renderGuidePage(GuideRazerCortexPage, PATHNAME, guidesContent.RAZER_CORTEX_GUIDE.headline);
}
