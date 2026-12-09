import Packages from "@/src/next/entries/Packages";
import RouteRenderer from "@/src/next/RouteRenderer";
import JsonLd from "@/src/next/JsonLd";
import seo from "@/src/lib/seo";
import { applyHomeSectionCopyOverride } from "@/src/lib/homeCopy";
import { buildPackagesFaqItems } from "@/src/lib/packageContent";
import contentServer from "@/src/lib/contentServer";

export const metadata = seo.getMetadataForPath("/packages");
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default async function Page() {
  const { packagesList, packagesSettings, reviews } = await contentServer.fetchPackagesPageData({
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
  });
  const packagesData = {
    packagesList,
    packagesSettings: applyHomeSectionCopyOverride("packages-settings", packagesSettings),
    reviews,
  };
  const packagesFaqItems = buildPackagesFaqItems(packagesList);
  return (
    <>
      <JsonLd data={seo.buildOfferCatalogJsonLd(packagesList)} />
      <JsonLd data={seo.buildFaqJsonLd(packagesFaqItems, "/packages")} />
      <RouteRenderer
        entry={Packages}
        pathname="/packages"
        searchParams={{}}
        initialRouteData={{ packages: packagesData }}
      />
    </>
  );
}
