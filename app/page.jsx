import Home from "@/src/next/entries/Home";
import RouteRenderer from "@/src/next/RouteRenderer";
import JsonLd from "@/src/next/JsonLd";
import seo from "@/src/lib/seo";
import contentServer from "@/src/lib/contentServer";

export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

const homeMetadata = seo.getMetadataForPath("/");

export const metadata = {
  ...homeMetadata,
  other: {
    ...homeMetadata.other,
    "jam-challenge": "jam-31e24cf060",
  },
};

export default async function Page() {
  const homePageData = await contentServer.fetchHomePageData({
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
  });

  return (
    <>
      <JsonLd data={seo.buildOrganizationJsonLd()} />
      <RouteRenderer entry={Home}
        pathname="/"
        searchParams={{}}
        initialHomeData={homePageData}
        routeJsonLd={seo.buildHomePageJsonLd(
          homePageData?.hero,
          homePageData?.packagesList,
          homePageData?.reviews?.reviews
        )}
      />
    </>
  );
}
