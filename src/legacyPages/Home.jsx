import React, { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import Hero from "../components/Hero";
import Services from "../components/Services";
import Packages from "../components/Packages";
import Faq from "../components/Faq";
import StreamerYoutuberReviews from "../components/StreamerYoutuberReviews";
import Footer from "../components/Footer";
import HowItWorks from "../components/HowItWorks";
import ReferralBox from "../components/ReferralBox";
import SupportedGames from "../components/SupportedGames";
import { isHomeSectionHash, normalizeSectionHash, readPendingSectionTarget } from "../lib/sectionNavigation";
import useHomeSectionLinkHandler from "../lib/useHomeSectionLinkHandler";

const DEFERRED_HEIGHTS = {
  packages: "[--deferred-height:2800px] xl:[--deferred-height:1370px]",
  howItWorks: "[--deferred-height:1970px] sm:[--deferred-height:1140px] lg:[--deferred-height:690px]",
  supportedGames: "[--deferred-height:420px]",
  faq: "[--deferred-height:1180px]",
  referral: "[--deferred-height:300px] sm:[--deferred-height:175px] lg:[--deferred-height:128px]",
};
const SECTION_STYLE = { scrollMarginTop: "var(--section-nav-offset)" };

function DeferredSection({ children, heightClass, contentStyle }) {
  return (
    <div>
      {heightClass ? (
        <div className={`deferred-section-content ${heightClass}`} style={contentStyle}>{children}</div>
      ) : children}
    </div>
  );
}

export default function Home({ initialData = null, heroHeadingTag = "h1" }) {
  const location = useLocation();
  const handleHomeSectionLink = useHomeSectionLinkHandler();
  const [forceEagerSections, setForceEagerSections] = useState(false);
  const contentStyle = forceEagerSections ? { contentVisibility: "visible" } : undefined;

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const syncForceEagerSections = () => {
      const hash = normalizeSectionHash((window.location.hash || "") || location.hash || "");
      if (isHomeSectionHash(hash) || isHomeSectionHash(readPendingSectionTarget())) {
        setForceEagerSections(true);
      }
    };
    syncForceEagerSections();
    window.addEventListener("hashchange", syncForceEagerSections);
    window.addEventListener("roo:pending-section-target", syncForceEagerSections);
    return () => {
      window.removeEventListener("hashchange", syncForceEagerSections);
      window.removeEventListener("roo:pending-section-target", syncForceEagerSections);
    };
  }, [location.hash]);

  return (
    <>
      <Hero initialData={initialData?.hero || null} headingTag={heroHeadingTag} />
      <DeferredSection>
        <StreamerYoutuberReviews initialData={initialData?.reviews || null} />
      </DeferredSection>
      <section id="services" style={SECTION_STYLE}>
        <Services initialData={initialData?.services || null} initialAboutData={initialData?.about || null} />
      </section>
      <section id="packages" style={SECTION_STYLE}>
        <DeferredSection heightClass={DEFERRED_HEIGHTS.packages} contentStyle={contentStyle}>
          <Packages
            initialPackages={initialData?.packagesList || null}
            initialSectionCopy={initialData?.packagesSettings || null}
            initialReviews={Array.isArray(initialData?.reviews?.reviews) ? initialData.reviews : null}
          />
        </DeferredSection>
      </section>
      <section id="how-it-works" style={SECTION_STYLE}>
        <DeferredSection heightClass={DEFERRED_HEIGHTS.howItWorks} contentStyle={contentStyle}>
          <HowItWorks initialData={initialData?.howItWorks || null} />
        </DeferredSection>
      </section>
      <div className="mt-4 flex items-center justify-center">
        <Link
          to="/#packages"
          onClick={(event) => handleHomeSectionLink(event, "#packages")}
          className="glow-button book-optimization-button relative inline-flex items-center justify-center gap-2 rounded-md px-4 sm:px-6 py-2.5 sm:py-3.5 text-sm sm:text-base font-semibold text-white ring-2 ring-line-accent hover:text-white active:translate-y-px transition-all duration-300"
        >
          Tune My PC
          <span className="glow-line glow-line-top" />
          <span className="glow-line glow-line-right" />
          <span className="glow-line glow-line-bottom" />
          <span className="glow-line glow-line-left" />
        </Link>
      </div>
      <DeferredSection heightClass={DEFERRED_HEIGHTS.supportedGames} contentStyle={contentStyle}>
        <SupportedGames initialData={initialData?.supportedGames || null} />
      </DeferredSection>
      <section id="faq" style={SECTION_STYLE}>
        <DeferredSection heightClass={DEFERRED_HEIGHTS.faq} contentStyle={contentStyle}>
          <Faq
            compact
            onPaginationStart={() => setForceEagerSections(true)}
            initialFaqCopy={initialData?.faqSettings || null}
            initialQuestions={initialData?.faqQuestions || null}
          />
        </DeferredSection>
      </section>
      <DeferredSection heightClass={DEFERRED_HEIGHTS.referral} contentStyle={contentStyle}>
        <ReferralBox initialData={initialData?.referralBox || null} />
      </DeferredSection>
      <Footer />
    </>
  );
}
