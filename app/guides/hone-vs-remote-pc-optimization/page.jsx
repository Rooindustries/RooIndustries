import GuideHonePage from "@/src/next/entries/GuideHone";
import seo from "@/src/lib/seo";
import guidesContent from "@/src/lib/guidesContent";
import renderGuidePage from "@/src/next/guidePage";

const PATHNAME = "/guides/hone-vs-remote-pc-optimization";

export const metadata = seo.getMetadataForPath(PATHNAME);
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default function Page() {
  return renderGuidePage(GuideHonePage, PATHNAME, guidesContent.HONE_GUIDE.headline);
}
