import Terms from "@/src/next/entries/Terms";
import RouteRenderer from "@/src/next/RouteRenderer";
import seo from "@/src/lib/seo";
import contentServer from "@/src/lib/contentServer";

export const metadata = seo.getMetadataForPath("/terms");
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default async function Page() {
  const terms = await contentServer.fetchStaticPageContent("terms", {
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
  });
  return <RouteRenderer entry={Terms} pathname="/terms" searchParams={{}} initialRouteData={{ terms }} />;
}
