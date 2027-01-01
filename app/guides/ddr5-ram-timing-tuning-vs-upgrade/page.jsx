import GuideDdr5RamPage from "@/src/next/entries/GuideDdr5Ram";
import seo from "@/src/lib/seo";
import guidesContent from "@/src/lib/guidesContent";
import renderGuidePage from "@/src/next/guidePage";

const PATHNAME = "/guides/ddr5-ram-timing-tuning-vs-upgrade";

export const metadata = seo.getMetadataForPath(PATHNAME);
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default function Page() {
  return renderGuidePage(GuideDdr5RamPage, PATHNAME, guidesContent.DDR5_RAM_GUIDE.headline);
}
