import RouteRenderer from "@/src/next/RouteRenderer";
import seo from "@/src/lib/seo";
import contentServer from "@/src/lib/contentServer";

export default async function renderGuidePage(entry, pathname, headline) {
  const { packagesList } = await contentServer.fetchPackagesPageData({
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
    requiredResources: ["packages-list"],
    page: pathname,
  });

  return (
    <RouteRenderer
      entry={entry}
      pathname={pathname}
      searchParams={{}}
      routeJsonLd={seo.buildArticleJsonLd({
        pathname,
        headline,
        description: seo.routeMeta[pathname].description,
      })}
      initialRouteData={{ guides: { packagesList } }}
    />
  );
}
