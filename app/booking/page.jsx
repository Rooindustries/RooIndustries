import Book from "@/src/next/entries/Book";
import RouteRenderer from "@/src/next/RouteRenderer";
import seo from "@/src/lib/seo";
import contentServer from "@/src/lib/contentServer";

export const metadata = seo.getMetadataForPath("/booking");
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default async function Page() {
  const homePageData = await contentServer.fetchHomePageData({
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
    page: "/booking",
  });
  return <RouteRenderer entry={Book} pathname="/booking" searchParams={{}} initialHomeData={homePageData} />;
}
