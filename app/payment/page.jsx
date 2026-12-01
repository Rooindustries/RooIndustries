import Payment from "@/src/next/entries/Payment";
import { preload } from "react-dom";
import RouteRenderer from "@/src/next/RouteRenderer";
import seo from "@/src/lib/seo";
import contentServer from "@/src/lib/contentServer";

export const metadata = seo.getMetadataForPath("/payment");
export const dynamic = "force-static";
export const revalidate = 3600;
export const maxDuration = 50;

export default async function Page() {
  preload("https://razorpay.com/assets/razorpay-logo.svg", { as: "image" });
  const homePageData = await contentServer.fetchHomePageData({
    requireContent: process.env.NEXT_PHASE !== "phase-production-build",
    page: "/payment",
  });
  return <RouteRenderer entry={Payment} pathname="/payment" searchParams={{}} initialHomeData={homePageData} />;
}
