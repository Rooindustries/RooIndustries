const { NOINDEX_ROUTES } = require("./routes");
const { HOME_COPY } = require("./homeCopy");
const { buildPackageOffers } = require("./packageContent");
const { getEffectivePackagePrices } = require("./packagesFaq");
const { getPackagePricePresentation, toMoney } = require("./packagePricing");
const { summarizeReviewRatings } = require("./reviewRatings");

const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || "https://www.rooindustries.com").replace(/\/$/, "");

const { CONTACT_EMAIL } = require("./companyContent");

const SITE_NAME = "Roo Industries";
const DEFAULT_OG_IMAGE = "/embed_logo.png";
const DEFAULT_DESCRIPTION =
  "Remote PC game optimization for competitive players who want more FPS, lower input lag, cleaner frametimes, and stable performance in the games they play.";

const routeMeta = {
  "/": {
    title: "Remote PC Game Optimization Service for Gamers | Roo Industries",
    description:
      "We tune your BIOS, Windows, RAM and game settings remotely so the games you actually play get more FPS and less input lag. Same-day sessions available.",
    noindex: false,
  },
  "/benchmarks": {
    title: "Before & After PC Optimization Benchmarks | Roo Industries",
    description:
      "Before and after benchmark screenshots from real Roo Industries tuning sessions, run on the clients' own PCs. No lab rigs, just the numbers they got.",
    noindex: false,
  },
  "/reviews": {
    title: "PC Optimization Reviews & Results | Roo Industries",
    description:
      "Screenshots of what real clients said after their tuning sessions: more FPS, less input lag, a smoother mouse feel. Read them yourself before you book.",
    noindex: false,
  },
  "/faq": {
    title: "FAQ: Remote PC Optimization Sessions | Roo Industries",
    description:
      "Is it safe for your PC, what results to expect, how long a session takes, which games and hardware it works on, and how the money-back guarantee works.",
    noindex: false,
  },
  "/contact": {
    title: "Contact | Roo Industries",
    description: "Send your PC details, ask what package fits, or start a remote game tuning session.",
    noindex: false,
  },
  "/about": {
    title: "About Roo Industries | Remote PC Game Optimization",
    description: "Learn about Roo Industries remote PC optimization, how sessions work, and where to find results, service terms, and support.",
    noindex: false,
  },
  "/terms": {
    title: "Terms & Conditions | Roo Industries",
    description: "Read the terms and conditions for Roo Industries services.",
    noindex: false,
  },
  "/privacy": {
    title: "Privacy Policy | Roo Industries",
    description: "How Roo Industries collects, uses, and protects your data.",
    noindex: false,
  },
  "/meet-the-team": {
    title: "Meet The Team | Roo Industries",
    description:
      "Meet the people behind Roo Industries FPS tuning, BIOS work, Windows setup, and game-specific performance sessions.",
    noindex: false,
  },
  "/tools": {
    title: "Free PC Performance Tools & Downloads | Roo Industries",
    description:
      "Grab Roo Industries tools for benchmarks, prep checks, FPS testing, and PC performance notes before your remote tuning session starts around real games.",
    noindex: false,
  },
  "/guides": {
    title: "PC Optimization Guides & Comparisons | Roo Industries",
    description:
      "Straight PC optimization guides and comparisons from Roo Industries on FPS, input lag, BIOS tuning, and free game boosters.",
    noindex: false,
  },
  "/guides/razer-cortex-vs-remote-pc-optimization": {
    title: "Razer Cortex vs Remote PC Optimization | Roo Industries",
    description:
      "Compare Razer Cortex with manual remote PC tuning for FPS, 1% lows, BIOS and RAM timings, pricing, and when a free booster is already enough.",
    noindex: false,
  },
  "/guides/single-pc-streaming-obs-frametimes": {
    title: "Single-PC OBS Streaming Stutter & RAM Guide | Roo Industries",
    description:
      "Fix frame stutter, 1% low drops, and RAM overhead when streaming with OBS on one PC. Free encoder and FPS cap steps plus when remote tuning helps.",
    noindex: false,
  },
  "/guides/valorant-overwatch-2-windows-bios-settings": {
    title: "Valorant & Overwatch 2 Windows and BIOS FPS Guide | Roo Industries",
    description:
      "Vanguard-safe BIOS, Windows, Reflex, and RAM tuning steps to lift 1% lows and cut input lag in Valorant and Overwatch 2.",
    noindex: false,
  },
  "/guides/ddr5-ram-timing-tuning-vs-upgrade": {
    title: "DDR5 RAM Timing Tuning vs Buying a $400 Kit | Roo Industries",
    description:
      "Compare manual DDR5 secondary and tertiary sub-timing tuning against buying a $400 RAM kit for gaming 1% lows, AM5 1:1 limits, and real value.",
    noindex: false,
  },
  "/guides/hone-vs-remote-pc-optimization": {
    title: "Hone vs Remote PC Optimization | Roo Industries",
    description:
      "Compare Hone's free tier and Premium subscription against one-time manual remote PC tuning for BIOS, DDR5 RAM timings, input lag, and real value.",
    noindex: false,
  },
  "/packages": {
    title: "PC Game Optimization Cost & Packages | Roo Industries",
    description:
      "Roo Industries remote PC game optimization costs $34.95, $69.95 or $129.95, one-time with no subscription. Buy directly on this page: book, send your specs, pay, and get session details by email.",
    noindex: false,
  },
  "/tourney": {
    title: "6v6 Legacy Series: GetSkii'd Win 4–1 Final | Roo Industries",
    description:
      "GetSkii'd won the Roo Industries 6v6 Legacy Series Overwatch creator tournament (Aug 15–16, 2026), beating Rents Due 4–1 in the grand final. FerociousFurrys took third.",
    noindex: false,
  },
  "/booking": {
    title: "Book PC Game Tuning | Roo Industries",
    description: "Book the remote session, send specs, and lock in a time for your Roo Industries tuning session.",
    noindex: true,
  },
  "/payment": {
    title: "Complete Booking Payment | Roo Industries",
    description: "Finish payment and confirm the booking details for your Roo Industries session.",
    noindex: true,
  },
  "/payment-success": {
    title: "Payment Successful | Roo Industries",
    description:
      "Your Roo Industries payment was successful. Review your booking confirmation and next steps.",
    noindex: true,
  },
  "/thank-you": {
    title: "Thank You | Roo Industries",
    description: "Your booking is in. Roo Industries is getting the session details ready.",
    noindex: true,
  },
  "/upgrade-xoc": {
    title: "Upgrade to Performance Vertex Max | Roo Industries",
    description:
      "Check your order eligibility and upgrade to Performance Vertex Max with Roo Industries.",
    noindex: true,
  },
  "/referrals/login": {
    title: "Referral Partner Login | Roo Industries Performance Portal",
    description:
      "Sign in to your Roo Industries referral portal to track clicks, monitor conversions, review payout progress, and manage your active partner account securely.",
    noindex: true,
  },
  "/referrals/register": {
    title: "Referral Program Sign Up | Roo Industries Partner Access",
    description:
      "Create your Roo Industries referral partner account to get a unique tracking link, monitor conversions, and earn rewards for qualified customer referrals.",
    noindex: true,
  },
  "/referrals/verify": {
    title: "Confirm Creator Account | Roo Industries",
    description:
      "Confirm your Roo Industries creator account email to finish referral registration and return securely to the referral partner sign-in page.",
    noindex: true,
  },
  "/referrals/dashboard": {
    title: "Referral Earnings Dashboard | Roo Industries Partner Portal",
    description:
      "View referral clicks, conversions, and payout totals in your Roo Industries dashboard, with secure access to your partner performance and reward activity.",
    noindex: true,
  },
  "/referrals/change-password": {
    title: "Change Referral Password | Roo Industries Secure Access",
    description:
      "Update your Roo Industries referral account password securely to protect payouts, tracking data, and account access before continuing in your dashboard.",
    noindex: true,
  },
  "/referrals/forgot": {
    title: "Forgot Referral Password | Roo Industries Account Recovery",
    description:
      "Start account recovery for your Roo Industries referral profile by requesting a secure reset link, then return to your dashboard and referral performance tools.",
    noindex: true,
  },
  "/referrals/reset": {
    title: "Reset Referral Account Password | Roo Industries Recovery",
    description:
      "Set a new secure password for your Roo Industries referral account so you can restore access, protect payouts, and continue managing partner performance.",
    noindex: true,
  },
  "/404": {
    title: "404 Page Not Found | Roo Industries PC Game Optimization",
    description:
      "That page is not here. Use the nav to get back to packages, reviews, tools, contact, or booking for Roo Industries game tuning, FPS results, and reviews.",
    noindex: true,
  },
};

const normalizePath = (value) => {
  if (!value || value === "/") return "/";
  const clean = value.split("?")[0].split("#")[0];
  return clean.endsWith("/") ? clean.slice(0, -1) : clean;
};

const isProd =
  (process.env.VERCEL_ENV || process.env.NEXT_PUBLIC_VERCEL_ENV || process.env.NODE_ENV || "development").trim().toLowerCase() ===
  "production";

const resolveCanonical = (pathname) => {
  const normalized = normalizePath(pathname);
  return normalized === "/" ? siteUrl : `${siteUrl}${normalized}`;
};

function buildMetadata({
  pathname,
  title,
  description,
  noindex = false,
  type = "website",
  image = DEFAULT_OG_IMAGE,
  imageAlt = "Roo Industries logo",
}) {
  const canonicalUrl = resolveCanonical(pathname);
  const normalizedPath = normalizePath(pathname);
  const forceNoIndex = !isProd || noindex || NOINDEX_ROUTES.includes(normalizedPath);
  const imageUrl = image.startsWith("http") ? image : `${siteUrl}${image}`;

  return {
    metadataBase: new URL(siteUrl),
    title,
    description,
    applicationName: SITE_NAME,
    manifest: "/manifest.json",
    alternates: {
      canonical: canonicalUrl,
    },
    robots: forceNoIndex
      ? {
          index: false,
          follow: false,
          nocache: true,
        }
      : {
          index: true,
          follow: true,
        },
    openGraph: {
      title,
      description,
      type,
      siteName: SITE_NAME,
      url: canonicalUrl,
      images: [
        {
          url: imageUrl,
          width: 500,
          height: 500,
          alt: imageAlt,
        },
      ],
    },
    twitter: {
      card: "summary",
      title,
      description,
      images: [imageUrl],
    },
    other: {
      "twitter:image:alt": imageAlt,
      "canonical-path": normalizedPath,
    },
  };
}

function getMetadataForPath(pathname) {
  const normalized = normalizePath(pathname);
  if (normalized.startsWith("/upgrade/")) {
    return buildMetadata({
      pathname: normalized,
      title: "Upgrade Booking | Roo Industries",
      description:
        "Check your order details and continue your Roo Industries package upgrade securely.",
      noindex: true,
    });
  }
  if (normalized.startsWith("/downloads/")) {
    return buildMetadata({
      pathname: normalized,
      title: "Customer Download | Roo Industries",
      description:
        "Verify your Roo Industries order details to access a customer download securely.",
      noindex: true,
    });
  }

  const entry = routeMeta[normalized] || routeMeta["/404"];
  return buildMetadata({
    pathname: normalized,
    title: entry.title,
    description: entry.description,
    noindex: entry.noindex,
  });
}

function buildPackagesMetaDescription(packagesList) {
  const prices = getEffectivePackagePrices(packagesList).map((entry) => entry.price);
  if (prices.length === 0) {
    return "Roo Industries remote PC game optimization is billed one-time with no subscription. Buy directly on this page: book, send your specs, pay, and get session details by email.";
  }
  const priceText =
    prices.length === 1
      ? prices[0]
      : `${prices.slice(0, -1).join(", ")} or ${prices[prices.length - 1]}`;
  return `Roo Industries remote PC game optimization costs ${priceText}, one-time with no subscription. Buy directly on this page: book, send your specs, pay, and get session details by email.`;
}

function buildPackagesMetadata(packagesList) {
  const entry = routeMeta["/packages"];
  return buildMetadata({
    pathname: "/packages",
    title: entry.title,
    description: buildPackagesMetaDescription(packagesList),
    noindex: entry.noindex,
  });
}

const buildOrganizationJsonLd = () => ({
  "@context": "https://schema.org",
  "@type": "Organization",
  "@id": `${siteUrl}/#organization`,
  name: SITE_NAME,
  description: DEFAULT_DESCRIPTION,
  url: siteUrl,
  logo: `${siteUrl}${DEFAULT_OG_IMAGE}`,
  sameAs: [
    "https://discord.com/invite/qs5HKNyazD",
    "https://www.trustpilot.com/review/rooindustries.com",
    "https://github.com/Rooindustries",
  ],
  areaServed: "Worldwide",
  contactPoint: {
    "@type": "ContactPoint",
    email: CONTACT_EMAIL,
    contactType: "customer support",
    url: `${siteUrl}/contact`,
  },
});

const parseUsdAmount = (value) => {
  if (/[€£₹]/.test(String(value || ""))) return null;
  const amount = toMoney(value);
  const shown = Number(String(value || "").replace(/[\s,$]/g, ""));
  return amount > 0 && shown === amount ? String(amount) : null;
};

const buildOfferCatalog = (packages = []) => {
  const itemListElement = buildPackageOffers(packages).map((pkg) => {
    const { price } = getPackagePricePresentation(
      pkg.title,
      pkg.price || pkg.compareAtPrice || pkg.originalPrice
    );
    const amount = parseUsdAmount(price);
    if (!pkg.title || !amount) return null;
    return {
      "@type": "Offer",
      url: `${siteUrl}/packages`,
      price: amount,
      priceCurrency: "USD",
      seller: { "@id": `${siteUrl}/#organization` },
      itemOffered: { "@type": "Service", name: pkg.title },
    };
  });
  if (!itemListElement.length || itemListElement.includes(null)) return null;
  return {
    "@type": "OfferCatalog",
    "@id": `${siteUrl}/packages#offer-catalog`,
    name: "PC Game Optimization Packages",
    url: `${siteUrl}/packages`,
    itemListElement,
  };
};

const buildServiceNode = (catalog) => ({
  "@type": "Service",
  "@id": `${siteUrl}/#pc-game-optimization-service`,
  name: "Remote PC Game Optimization",
  serviceType: "PC game optimization",
  url: siteUrl,
  provider: {
    "@id": `${siteUrl}/#organization`,
  },
  areaServed: "Worldwide",
  description:
    "Remote optimization for BIOS, Windows, memory, GPU, RAM, and in-game settings focused on FPS, input lag, frametime stability, and ranked-game performance.",
  ...(catalog ? { hasOfferCatalog: { "@id": catalog["@id"] } } : {}),
});

const buildReviewRating = (reviews = [], galleryCount = 0) => {
  const summary = summarizeReviewRatings(reviews, galleryCount);
  if (!summary) return null;
  return {
    "@type": "AggregateRating",
    itemReviewed: { "@id": `${siteUrl}/#pc-game-optimization-service` },
    ratingValue: summary.ratingValue,
    ratingCount: summary.ratingCount,
    reviewCount: summary.reviewCount,
    bestRating: 5,
    worstRating: 1,
  };
};

const buildHomePageJsonLd = (hero = HOME_COPY.hero, packages = [], reviews = []) => {
  const catalog = buildOfferCatalog(packages);
  const rating = buildReviewRating(reviews);
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${siteUrl}/#website`,
        name: SITE_NAME,
        url: siteUrl,
        publisher: {
          "@id": `${siteUrl}/#organization`,
        },
      },
      {
        "@type": "WebPage",
        "@id": `${siteUrl}/#webpage`,
        url: siteUrl,
        name: "Roo Industries | PC Game Optimization",
        headline: `${hero.headingLine1} ${hero.headingLine2}`,
        description:
          "Roo Industries tunes BIOS, Windows, memory, GPU, and game settings around the games players actually play for smoother ranked games, higher FPS, lower input lag, and cleaner frametimes.",
        isPartOf: {
          "@id": `${siteUrl}/#website`,
        },
        publisher: {
          "@id": `${siteUrl}/#organization`,
        },
        mainEntity: {
          "@id": `${siteUrl}/#pc-game-optimization-service`,
        },
      },
      buildServiceNode(catalog),
      ...(catalog ? [catalog] : []),
      ...(rating ? [rating] : []),
    ],
  };
};

const buildOfferCatalogJsonLd = (packages = []) => {
  const catalog = buildOfferCatalog(packages);
  return {
    "@context": "https://schema.org",
    "@graph": [buildServiceNode(catalog), ...(catalog ? [catalog] : [])],
  };
};

const buildFaqJsonLd = (items = [], pathname = "/faq") => {
  const canonicalUrl = resolveCanonical(pathname);
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": `${canonicalUrl}#faq`,
    url: canonicalUrl,
    mainEntity: items
      .filter((item) => item?.question && item?.answer)
      .map((item) => ({
        "@type": "Question",
        name: item.question,
        acceptedAnswer: {
          "@type": "Answer",
          text: item.answer,
        },
      })),
  };
};

const buildArticleJsonLd = ({ pathname, headline, description }) => ({
  "@context": "https://schema.org",
  "@type": "Article",
  headline,
  description,
  mainEntityOfPage: resolveCanonical(pathname),
  publisher: {
    "@type": "Organization",
    name: SITE_NAME,
    logo: {
      "@type": "ImageObject",
      url: `${siteUrl}${DEFAULT_OG_IMAGE}`,
    },
  },
});

module.exports = {
  SITE_NAME,
  SITE_URL: siteUrl,
  routeMeta,
  normalizePath,
  resolveCanonical,
  buildMetadata,
  buildPackagesMetaDescription,
  buildPackagesMetadata,
  getMetadataForPath,
  buildOrganizationJsonLd,
  buildHomePageJsonLd,
  buildOfferCatalogJsonLd,
  buildFaqJsonLd,
  buildArticleJsonLd,
};
