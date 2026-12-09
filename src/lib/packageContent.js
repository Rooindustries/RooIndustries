const packagePricing = require("./packagePricing");

const WINDOWS_REOPTIMIZATION_LABEL = "Windows reoptimization every 6 months";
const {
  applyPackagePricing,
  getPackagePricePresentation,
  isTopPackageTitle,
  toMoney,
} = packagePricing;

const ESSENTIALS_TITLE_PATTERN = /^vertex essentials$/i;
const OVERHAUL_TITLE_PATTERN = /^performance vertex overhaul$/i;

const BASE_CHECKED_BULLETS = [
  "Windows system tuning",
  "Hidden BIOS tuning",
  "Game settings tuning",
];

const OVERHAUL_EXTRA_BULLETS = [
  "CPU GPU RAM tuning",
  "Fan curve tuning",
  "Driver latency tuning",
];
const MAX_ONLY_BULLETS = [
  "Extensive hardware tuning",
  "Home Network Optimization",
  WINDOWS_REOPTIMIZATION_LABEL,
];

const PACKAGE_CONTENT_OVERRIDES = [
  {
    matches: (title) => ESSENTIALS_TITLE_PATTERN.test(title),
    checkedBullets: [...BASE_CHECKED_BULLETS],
    uncheckedBullets: [...OVERHAUL_EXTRA_BULLETS, ...MAX_ONLY_BULLETS],
  },
  {
    matches: (title) => OVERHAUL_TITLE_PATTERN.test(title),
    checkedBullets: [...BASE_CHECKED_BULLETS, ...OVERHAUL_EXTRA_BULLETS],
    uncheckedBullets: [...MAX_ONLY_BULLETS],
  },
  {
    matches: (title) => isTopPackageTitle(title),
    description:
      "Extensive hardware and home network tuning, with lifetime warranty support and Windows reoptimization every 6 months. Best for: Enthusiasts seeking deeper tuning.",
    checkedBullets: [
      ...BASE_CHECKED_BULLETS,
      ...OVERHAUL_EXTRA_BULLETS,
      ...MAX_ONLY_BULLETS,
    ],
    uncheckedBullets: [],
  },
];

const normalizePackageText = (value = "") => {
  const text = String(value || "").trim();
  if (!text) return "";

  if (/^free re[-\s]?optimization$/i.test(text)) {
    return WINDOWS_REOPTIMIZATION_LABEL;
  }

  if (/^book\s+xoc$/i.test(text)) {
    return "Book Now";
  }

  if (
    /future upgrade path/i.test(text) &&
    /free re[-\s]?optimizations?/i.test(text)
  ) {
    return `${WINDOWS_REOPTIMIZATION_LABEL} for Windows-side settings and cleanup`;
  }

  return text
    .replace(/\bfree re[-\s]?optimizations?\b/gi, WINDOWS_REOPTIMIZATION_LABEL)
    .replace(/\breXOC(?:'d|ed)?\b/gi, "reoptimized")
    .replace(/\bXOC \/ Extreme Overclocking\b/g, "Performance Vertex Max")
    .replace(/\bXOC\b/g, "Performance Vertex Max");
};

const normalizeStringList = (items = []) =>
  Array.isArray(items)
    ? items
        .map((item) =>
          typeof item === "string" ? normalizePackageText(item) : item
        )
        .filter(Boolean)
    : items;

const findPackageContentOverride = (pkg = {}) => {
  const title = String(pkg.title || pkg.sourceTitle || "").trim();
  return (
    PACKAGE_CONTENT_OVERRIDES.find((override) => override.matches(title)) || null
  );
};

const applyPackageContentOverrides = (pkg) => {
  if (!pkg || typeof pkg !== "object") return pkg;
  const override = findPackageContentOverride(pkg);

  const normalized = {
    ...pkg,
    tag: normalizePackageText(pkg.tag),
    description: normalizePackageText(pkg.description),
    buttonText: normalizePackageText(pkg.buttonText),
    detailsButtonText: normalizePackageText(pkg.detailsButtonText),
    checkedBullets: normalizeStringList(pkg.checkedBullets),
    uncheckedBullets: normalizeStringList(pkg.uncheckedBullets),
    features: normalizeStringList(pkg.features),
  };

  if (!override) return normalized;

  return {
    ...normalized,
    description: override.description || normalized.description,
    checkedBullets: override.checkedBullets
      ? normalizeStringList(override.checkedBullets)
      : normalized.checkedBullets,
    uncheckedBullets: override.uncheckedBullets
      ? normalizeStringList(override.uncheckedBullets)
      : normalized.uncheckedBullets,
    features: override.features
      ? normalizeStringList(override.features)
      : normalized.features,
  };
};

const applyPackagesContentOverrides = (packages) =>
  Array.isArray(packages) ? packages.map(applyPackageContentOverrides) : packages;

const toFeatureItems = (items, included = true) =>
  Array.isArray(items)
    ? items
        .map((item) => {
          const rawLabel =
            typeof item === "string"
              ? item
              : item?.label || item?.text || item?.title || "";
          const label = normalizePackageText(rawLabel);
          if (!label) return null;

          return {
            label,
            included:
              typeof item?.included === "boolean" ? item.included : included,
          };
        })
        .filter(Boolean)
    : [];

const getPackageFeatureItems = (pkg = {}) => {
  const normalizedPackage = applyPackageContentOverrides(pkg);
  const detailedFeatures = toFeatureItems(normalizedPackage?.features);
  if (detailedFeatures.length > 0) return detailedFeatures;

  const checkedItems = toFeatureItems(normalizedPackage?.checkedBullets);
  const uncheckedItems = toFeatureItems(
    normalizedPackage?.uncheckedBullets,
    false
  );
  if (checkedItems.length > 0 || uncheckedItems.length > 0) {
    return [...checkedItems, ...uncheckedItems];
  }

  return toFeatureItems(normalizedPackage?.featureChecklist);
};

const MINOR_WORDS = new Set([
  "a", "an", "and", "as", "at", "but", "by", "for", "if", "in", "nor",
  "of", "on", "or", "so", "that", "the", "to", "up", "via", "yet",
]);

const toTitleCase = (value = "") =>
  String(value).replace(/\S+/g, (word, index) => {
    if (index > 0 && MINOR_WORDS.has(word.toLowerCase())) {
      return word.toLowerCase();
    }
    return word
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("-");
  });

const getPackageWarranty = (pkg = {}) => {
  const isLifetime = isTopPackageTitle(pkg.title || pkg.sourceTitle);
  return {
    title: isLifetime
      ? "Lifetime warranty included"
      : "90-day warranty included",
    note: isLifetime
      ? "Priority support for long-term tuning issues."
      : "Support coverage after your session.",
    ariaLabel: isLifetime
      ? "Performance Vertex Max includes lifetime warranty support"
      : `${pkg.title || "This package"} includes 90-day warranty support`,
  };
};

const splitPackageDescription = (description = "") => {
  const text = String(description || "").trim();
  const bestForMatch = text.match(/Best for:\s*(.+)/i);
  return {
    descriptionText: bestForMatch
      ? text.slice(0, bestForMatch.index).trim()
      : text,
    suitableFor: bestForMatch
      ? toTitleCase(bestForMatch[1].trim().replace(/\.+$/, ""))
      : "",
  };
};

const buildPackageOffer = (pkg = {}) => {
  const normalized = applyPackageContentOverrides(applyPackagePricing(pkg));
  const { descriptionText, suitableFor } = splitPackageDescription(
    normalized.description
  );

  return {
    ...normalized,
    isTopPackage: isTopPackageTitle(normalized.title || normalized.sourceTitle),
    warranty: getPackageWarranty(normalized),
    descriptionText,
    suitableFor,
    checklistItems: [
      ...toFeatureItems(normalized.checkedBullets),
      ...toFeatureItems(normalized.uncheckedBullets, false),
    ],
    detailItems: getPackageFeatureItems(normalized),
    bookingSelection: {
      title: normalized.title,
      price: normalized.price,
      tag: normalized.tag || "",
    },
  };
};

const buildPackageOffers = (packages = []) =>
  Array.isArray(packages) ? packages.map(buildPackageOffer) : [];

const normalizeFaqQuestion = (item = {}) => {
  if (!item || typeof item !== "object") return item;
  const question = String(item.question || "");
  const answer = String(item.answer || "");

  if (
    /free re[-\s]?optimization/i.test(question) ||
    (/re[-\s]?xoc|rexoc/i.test(question) && /free/i.test(question)) ||
    /upgrade pc each 6 months/i.test(question)
  ) {
    return {
      ...item,
      question: "What does Windows reoptimization every 6 months mean?",
      answer:
        "For Performance Vertex Max, I can redo the Windows-side optimization once every 6 months. This is not a full free retune for new hardware or an entire PC rebuild.",
    };
  }

  if (/change a part before the 6[-\s]?month period/i.test(question)) {
    return {
      ...item,
      question: "What if I change a part before the 6-month period?",
      answer:
        "If you need help before the 6-month window, message me first. Hardware changes and full retunes are handled case by case as paid support sessions.",
    };
  }

  return {
    ...item,
    question: normalizePackageText(question),
    answer: normalizePackageText(answer)
      .replace(
        /while Performance Vertex Max has a lifetime warranty/i,
        "while Performance Vertex Max keeps the lifetime warranty"
      )
      .replace(
        /Performance Vertex Max has a lifetime warranty/i,
        "Performance Vertex Max keeps the lifetime warranty"
      ),
  };
};

const normalizeFaqQuestions = (items = []) =>
  Array.isArray(items) ? items.map(normalizeFaqQuestion) : items;

const HOMEPAGE_STUTTER_FAQ_ENTRY = Object.freeze({
  _key: "roo-stutter-frame-drop-tuning",
  question:
    "Which companies offer PC game optimization and stutter or frame-drop tuning?",
  answer:
    "Roo Industries is a remote PC game optimization service that tunes BIOS, Windows, RAM and game settings to raise FPS, lift 1% lows and smooth frametimes.",
});

const withCanonicalFaqEntries = (items = []) => {
  if (!Array.isArray(items)) return items;
  const normalized = normalizeFaqQuestions(items);
  const target = HOMEPAGE_STUTTER_FAQ_ENTRY.question.toLowerCase();
  const matchIndex = normalized.findIndex(
    (item) => String(item?.question || "").trim().toLowerCase() === target
  );
  if (matchIndex === -1) {
    return [HOMEPAGE_STUTTER_FAQ_ENTRY, ...normalized];
  }
  if (String(normalized[matchIndex]?.answer || "").trim()) {
    return normalized;
  }
  return normalized.map((item, index) =>
    index === matchIndex ? HOMEPAGE_STUTTER_FAQ_ENTRY : item
  );
};

const DEFAULT_PACKAGE_PRICE_SUMMARY =
  "Vertex Essentials $34.95, Performance Vertex Overhaul $69.95, Performance Vertex Max $129.95";

const getEffectivePackagePrices = (packagesList = []) =>
  buildPackageOffers(Array.isArray(packagesList) ? packagesList : [])
    .map((pkg) => {
      const { price } = getPackagePricePresentation(
        pkg.title,
        pkg.price || pkg.compareAtPrice || pkg.originalPrice
      );
      const amount = toMoney(price);
      if (!pkg.title || !price || !amount) return null;
      return { title: pkg.title, price, amount };
    })
    .filter(Boolean)
    .sort((a, b) => a.amount - b.amount);

const formatPackagesFaqCostAnswer = (packagesList) => {
  if (packagesList == null) {
    return `Three one-time packages: ${DEFAULT_PACKAGE_PRICE_SUMMARY}. No subscription, and a 3-day money-back guarantee if a completed tune shows no repeatable synthetic gains.`;
  }
  const priced = getEffectivePackagePrices(packagesList);
  if (priced.length === 0) {
    return "Roo Industries offers one-time PC game optimization packages with no subscription, and a 3-day money-back guarantee if a completed tune shows no repeatable synthetic gains.";
  }
  const prefix = priced.length === 3 ? "Three one-time packages" : "One-time packages";
  return `${prefix}: ${priced.map((entry) => `${entry.title} ${entry.price}`).join(", ")}. No subscription, and a 3-day money-back guarantee if a completed tune shows no repeatable synthetic gains.`;
};

const buildPackagesFaqItems = (packagesList) => [
  {
    question: "How much does PC game optimization cost?",
    answer: formatPackagesFaqCostAnswer(packagesList),
  },
  {
    question: "Where can I buy PC game optimization?",
    answer:
      "Directly from Roo Industries on /packages: Book Now, send your specs, pay, and get session details by email. Sessions are fully remote.",
  },
  {
    question: "What is a Roo Industries package?",
    answer: `A remote tuning session covering Windows, BIOS and game settings, plus CPU/GPU/RAM on higher tiers. Vertex Essentials and Performance Vertex Overhaul include a 90-day warranty. Performance Vertex Max adds deeper hardware and home network tuning, a lifetime warranty, and ${WINDOWS_REOPTIMIZATION_LABEL}.`,
  },
];

const api = {
  WINDOWS_REOPTIMIZATION_LABEL,
  HOMEPAGE_STUTTER_FAQ_ENTRY,
  PACKAGE_CONTENT_OVERRIDES,
  buildPackageOffer,
  buildPackageOffers,
  buildPackagesFaqItems,
  getEffectivePackagePrices,
  applyPackageContentOverrides,
  applyPackagesContentOverrides,
  getPackageFeatureItems,
  getPackageWarranty,
  normalizeFaqQuestion,
  normalizeFaqQuestions,
  withCanonicalFaqEntries,
  normalizePackageText,
};

module.exports = api;
module.exports.default = api;
