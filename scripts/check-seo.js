const fs = require("fs");
const path = require("path");
const seo = require("../src/lib/seo");
const { ALL_PUBLIC_ROUTES, INDEXABLE_ROUTES, NOINDEX_ROUTES } = require("../src/lib/routes");
const { MARKDOWN_PATHS } = require("../src/lib/markdownContent");

const titleRange = [50, 60];
const descriptionRange = [150, 160];

const strictRoutes = [
  "/reviews",
  "/tools",
  "/referrals/login",
  "/referrals/register",
  "/referrals/dashboard",
  "/referrals/change-password",
  "/referrals/forgot",
  "/referrals/reset",
  "/404",
];

const errors = [];

const metadataRoutes = Array.from(new Set([...ALL_PUBLIC_ROUTES, "/404"]));
metadataRoutes.forEach((route) => {
  if (!seo.routeMeta[route]) {
    errors.push(`[${route}] Missing route metadata.`);
  }
});

for (const route of INDEXABLE_ROUTES) {
  if (seo.routeMeta[route]?.noindex !== false) {
    errors.push(`[${route}] Indexable route has conflicting robots metadata.`);
  }
}
for (const route of NOINDEX_ROUTES) {
  if (seo.routeMeta[route]?.noindex !== true) {
    errors.push(`[${route}] Private route must be marked noindex.`);
  }
}

const checkLength = (label, value, min, max, route) => {
  const len = String(value || "").trim().length;
  if (len < min || len > max) {
    errors.push(
      `[${route}] ${label} length ${len} is out of range ${min}-${max}`
    );
  }
};

for (const route of strictRoutes) {
  const entry = seo.routeMeta[route];
  if (!entry) {
    continue;
  }

  checkLength("title", entry.title, titleRange[0], titleRange[1], route);
  checkLength(
    "description",
    entry.description,
    descriptionRange[0],
    descriptionRange[1],
    route
  );
}

const reviewsPath = path.join(process.cwd(), "src", "legacyPages", "Reviews.jsx");
const seoConfigPath = path.join(process.cwd(), "src", "seoConfig.js");
const seoLibPath = path.join(process.cwd(), "src", "lib", "seo.js");
const biosGuideHtmlPath = path.join(process.cwd(), "public", "BIOSGuide", "index.html");
const llmsTxtPath = path.join(process.cwd(), "public", "llms.txt");

const llmsTxt = fs.readFileSync(llmsTxtPath, "utf8");
if (/<\/?[a-z!]/i.test(llmsTxt)) {
  errors.push("public/llms.txt must not contain raw HTML tags.");
}
if (!llmsTxt.includes("Use GET with `Accept: text/markdown` on `/`")) {
  errors.push("public/llms.txt must say how to ask for Markdown.");
}
for (const route of MARKDOWN_PATHS) {
  if (!ALL_PUBLIC_ROUTES.includes(route)) {
    errors.push(`[${route}] Markdown route is missing from ALL_PUBLIC_ROUTES.`);
  }
  if (!llmsTxt.includes(`\`${route}\``)) {
    errors.push(`[${route}] Markdown route is not documented in public/llms.txt.`);
  }
}

const reviewsContents = fs.readFileSync(reviewsPath, "utf8");
if (/AggregateRating/i.test(reviewsContents)) {
  errors.push("Reviews page still contains AggregateRating markup.");
}

const seoConfigContents = fs.readFileSync(seoConfigPath, "utf8");
if (/buildAggregateRatingJsonLd/.test(seoConfigContents)) {
  errors.push("seoConfig still exports buildAggregateRatingJsonLd.");
}
const seoLibContents = fs.readFileSync(seoLibPath, "utf8");
if (/"x-default"/.test(seoLibContents)) {
  errors.push("Invalid x-default meta usage is still present.");
}

const biosGuideHtml = fs.readFileSync(biosGuideHtmlPath, "utf8");
if (!/rel="canonical"\s+href="https:\/\/www\.rooindustries\.com\/BIOSGuide"/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare a canonical URL.");
}
if (!/meta\s+name="robots"\s+content="index,\s*follow"/i.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare index, follow robots metadata.");
}
if (!/<title>BIOS Settings for Gaming: XMP, PBO, ReBAR \| Roo Industries<\/title>/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare the expected title.");
}
if (!/meta\s+name="description"\s+content="Best BIOS settings for gaming: enable XMP\/EXPO for RAM, PBO on AMD, Resizable BAR, and set Fast Boot and fan curves\. Step-by-step by motherboard brand from Roo Industries\."/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must declare the expected meta description.");
}
if (!/"@type":"Article"/.test(biosGuideHtml)) {
  errors.push("BIOSGuide must include Article JSON-LD.");
}

const bodyMatch = biosGuideHtml.match(/<body[^>]*>([\s\S]*)<\/body>/i);
if (!bodyMatch) {
  errors.push("BIOSGuide body could not be parsed for integrity checks.");
} else {
  const bodyHash = require("crypto")
    .createHash("sha256")
    .update(bodyMatch[1], "utf8")
    .digest("hex");
  if (bodyHash !== "b3b919abb8792b726432325ce0ad351856aecf32ee3c877790c2220d9f9c551d") {
    errors.push("BIOSGuide body content changed unexpectedly.");
  }
}

if (errors.length) {
  console.error("SEO checks failed:\n");
  errors.forEach((error) => console.error(`- ${error}`));
  process.exit(1);
}

console.log("SEO checks passed.");
