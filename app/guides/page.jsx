import GuidesPage from "@/src/next/entries/Guides";
import RouteRenderer from "@/src/next/RouteRenderer";
import seo from "@/src/lib/seo";

export const metadata = seo.getMetadataForPath("/guides");
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default function Page() {
  return <RouteRenderer entry={GuidesPage} pathname="/guides" searchParams={{}} />;
}
