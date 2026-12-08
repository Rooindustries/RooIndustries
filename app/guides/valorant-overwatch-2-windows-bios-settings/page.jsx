import GuideValorantOw2Page from "@/src/next/entries/GuideValorantOw2";
import RouteRenderer from "@/src/next/RouteRenderer";
import seo from "@/src/lib/seo";
import guidesContent from "@/src/lib/guidesContent";
import contentServer from "@/src/lib/contentServer";

const PATHNAME = "/guides/valorant-overwatch-2-windows-bios-settings";

export const metadata = seo.getMetadataForPath(PATHNAME);
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default async function Page() {
  const { packagesList } = await contentServer.fetchPackagesPageData({
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
    requiredResources: ["packages-list"],
    page: PATHNAME,
  });

  return (
    <RouteRenderer
      entry={GuideValorantOw2Page}
      pathname={PATHNAME}
      searchParams={{}}
      routeJsonLd={seo.buildArticleJsonLd({
        pathname: PATHNAME,
        headline: guidesContent.VALORANT_OW2_GUIDE.headline,
        description: seo.routeMeta[PATHNAME].description,
      })}
      initialRouteData={{ guides: { packagesList } }}
    />
  );
}
