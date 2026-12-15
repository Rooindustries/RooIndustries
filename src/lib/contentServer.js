const { applyHomePageCopyOverrides, resolveHeroCopy } = require("./homeCopy");
const { buildPackageOffers, withCanonicalFaqEntries } = require("./packageContent");

const REFUSAL_MEMORY_MS = 10 * 60 * 1000;
const PER_REQUEST_CONTENT_WAIT_MS = 1000;
const HOME_RESOURCES = [
  "hero", "reviews", "about", "services", "packages-list", "packages-settings",
  "how-it-works", "supported-games", "faq-settings", "faq-questions", "referral-box",
];

const createPublicContentFetcher = async ({ confirmed = false } = {}) => {
  const [{ fetchPublicContent, fetchPublicContentEntry }, { resolveSupabaseRuntimePolicy }] = await Promise.all([
    import("../server/content/publicContent.js"),
    import("../server/supabase/runtime.js"),
  ]);
  const backend = resolveSupabaseRuntimePolicy().primaryBackend;
  if (!confirmed) {
    return (resource) => fetchPublicContent({ resource, backend, searchParams: new URLSearchParams() });
  }
  return async (resource) => {
    const entry = await fetchPublicContentEntry({ resource, searchParams: new URLSearchParams() });
    if (!entry.confirmed) {
      throw Object.assign(new Error("Public content was not confirmed at the current revision."), {
        code: "PUBLIC_CONTENT_UNCONFIRMED",
      });
    }
    return entry.data;
  };
};

const refusals = new Map();
const contentConfirmed = (key, mark, value) => {
  if (refusals.get(key) === mark) refusals.delete(key);
  return value;
};

const refuseContentFallback = async (key, message, error) => {
  const now = Date.now();
  for (const [refused, entry] of refusals) {
    if (now - entry.at > REFUSAL_MEMORY_MS) refusals.delete(refused);
  }
  const ongoing = refusals.size > 0;
  refusals.set(key, { at: now });
  if (!ongoing) {
    const { logSafeError } = await import("../server/safeErrorLog.js");
    logSafeError(message, error);
  }
  throw error;
};

const loadAtOneRevision = async (resources, required) => {
  const { fetchPageContentEntries } = await import("../server/content/publicContent.js");
  const reads = await fetchPageContentEntries(resources, required);
  const parts = {};
  const problems = [];
  for (const { resource, data, problem } of reads) {
    if (!problem) parts[resource] = data;
    else if (required.includes(resource)) problems.push(`${resource}: ${problem}`);
  }
  if (problems.length) {
    throw Object.assign(new Error(`Page content is unavailable (${problems.join("; ")}).`), {
      code: "PAGE_CONTENT_UNAVAILABLE",
      status: 503,
    });
  }
  return parts;
};

const readRequiredParts = async (key, resources, required, message) => {
  const mark = refusals.get(key);
  try {
    const parts = await loadAtOneRevision(resources, required);
    return contentConfirmed(key, mark, parts);
  } catch (error) {
    await refuseContentFallback(key, message, error);
  }
};

const readOptionalResource = async (resource, { confirmed, fallback = null, warnLabel = "" } = {}) => {
  try {
    const fetchContent = await createPublicContentFetcher({ confirmed });
    return await fetchContent(resource);
  } catch {
    if (warnLabel) console.warn(`[content] ${warnLabel} fetch failed`);
    return fallback;
  }
};

const buildHomePageData = (part) => applyHomePageCopyOverrides({
  hero: resolveHeroCopy(part("hero", null)),
  reviews: part("reviews", null),
  about: part("about", null),
  services: part("services", null),
  packagesList: buildPackageOffers(part("packages-list", [])),
  packagesSettings: part("packages-settings", null),
  howItWorks: part("how-it-works", null),
  supportedGames: part("supported-games", null),
  faqSettings: part("faq-settings", null),
  faqQuestions: withCanonicalFaqEntries(Array.isArray(part("faq-questions", [])) ? part("faq-questions", []) : []),
  referralBox: part("referral-box", null),
});

async function fetchFaqQuestions() {
  const rows = await readOptionalResource("faq-questions", { warnLabel: "FAQ" });
  if (!Array.isArray(rows)) return [];
  return withCanonicalFaqEntries(rows)
    .map((item) => ({ question: String(item?.question || "").trim(), answer: String(item?.answer || "").trim() }))
    .filter((item) => item.question && item.answer);
}

async function fetchHomePageData({ requireContent = false, requiredResources = HOME_RESOURCES, page = "/" } = {}) {
  if (requireContent) {
    const msg = page === "/" ? "Home content unavailable; keeping the previous page" : "Page content unavailable; keeping the previous page";
    const parts = await readRequiredParts(page, HOME_RESOURCES, requiredResources, msg);
    return buildHomePageData((resource, fallback) => (resource in parts ? parts[resource] : fallback));
  }
  let fetchContent;
  try {
    fetchContent = await createPublicContentFetcher();
  } catch {
    console.warn("[content] home fetch failed");
    fetchContent = async () => null;
  }
  const values = await Promise.all(HOME_RESOURCES.map(async (resource) => {
    const fallback = resource === "packages-list" || resource === "faq-questions" ? [] : null;
    try {
      return (await fetchContent(resource)) ?? fallback;
    } catch {
      console.warn("[content] home fetch failed");
      return fallback;
    }
  }));
  const parts = Object.fromEntries(HOME_RESOURCES.map((resource, index) => [resource, values[index]]));
  return buildHomePageData((resource) => parts[resource]);
}

async function withinRequestWait(load, label) {
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), PER_REQUEST_CONTENT_WAIT_MS);
  });
  try {
    return await Promise.race([
      load().catch(() => {
        console.warn(`[content] ${label} fetch failed`);
        return null;
      }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const fetchFlowPageHomeData = () => withinRequestWait(() => fetchHomePageData(), "flow page home");

async function fetchDiscordBanner() {
  const banner = await withinRequestWait(() => fetchStaticPageContent("discord-banner", { confirmed: true }), "discord banner");
  const link = typeof banner?.link === "string" ? banner.link.trim() : "";
  return link ? { link } : null;
}

const fetchHeroCopy = async () => resolveHeroCopy(await readOptionalResource("hero", { warnLabel: "hero" }));
const fetchPrivacyPolicy = () => readOptionalResource("privacy-policy");

async function fetchStaticPageContent(resource, { requireContent = false, confirmed } = {}) {
  if (requireContent) {
    const parts = await readRequiredParts(resource, [resource], [resource], "Page content unavailable; keeping the previous page");
    return parts[resource];
  }
  return readOptionalResource(resource, { confirmed });
}

const READ_ERROR = Symbol("read_error");

async function fetchContentList(resource, label, { requireContent = false } = {}) {
  if (requireContent) {
    const parts = await readRequiredParts(resource, [resource], [resource], `${label} content unavailable; keeping the previous page`);
    return parts[resource];
  }
  const rows = await readOptionalResource(resource, { fallback: READ_ERROR });
  return rows === READ_ERROR ? null : Array.isArray(rows) ? rows : [];
}

const fetchBenchmarks = (options) => fetchContentList("benchmarks", "Benchmarks", options);
const fetchReviewsGallery = (options) => fetchContentList("reviews-gallery", "Reviews", options);

async function fetchPackagesPageData({
  requireContent = false,
  requiredResources = ["packages-list", "packages-settings", "reviews"],
  page = "/packages",
} = {}) {
  if (requireContent) {
    const parts = await readRequiredParts(page, requiredResources, requiredResources, "Packages content unavailable; keeping the previous page");
    return {
      packagesList: parts["packages-list"] ?? null,
      packagesSettings: parts["packages-settings"] ?? null,
      reviews: parts.reviews ?? null,
    };
  }
  let fetchContent;
  try {
    fetchContent = await createPublicContentFetcher();
  } catch {
    return { packagesList: null, packagesSettings: null, reviews: null };
  }
  const read = async (resource) => {
    if (!requiredResources.includes(resource)) return null;
    try {
      return await fetchContent(resource);
    } catch {
      return null;
    }
  };
  const [packagesList, packagesSettings, reviews] = await Promise.all([
    read("packages-list"),
    read("packages-settings"),
    read("reviews"),
  ]);
  return { packagesList, packagesSettings, reviews };
}

module.exports = {
  fetchBenchmarks,
  fetchReviewsGallery,
  fetchStaticPageContent,
  fetchPrivacyPolicy,
  fetchFaqQuestions,
  fetchHomePageData,
  fetchFlowPageHomeData,
  fetchDiscordBanner,
  fetchHeroCopy,
  fetchPackagesPageData,
};
