import GuideValorantOw2Page from "@/src/next/entries/GuideValorantOw2";
import seo from "@/src/lib/seo";
import guidesContent from "@/src/lib/guidesContent";
import renderGuidePage from "@/src/next/guidePage";

const PATHNAME = "/guides/valorant-overwatch-2-windows-bios-settings";

export const metadata = seo.getMetadataForPath(PATHNAME);
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default function Page() {
  return renderGuidePage(GuideValorantOw2Page, PATHNAME, guidesContent.VALORANT_OW2_GUIDE.headline);
}
