const packageContent = require("./packageContent");
const packagePricing = require("./packagePricing");

const { buildPackageOffers, WINDOWS_REOPTIMIZATION_LABEL } = packageContent;
const { getPackagePricePresentation, toMoney } = packagePricing;

const getEffectivePackagePrices = (packagesList = []) =>
  buildPackageOffers(Array.isArray(packagesList) ? packagesList : [])
    .map((pkg) => {
      const { price } = getPackagePricePresentation(
        pkg.title,
        pkg.price || pkg.compareAtPrice || pkg.originalPrice
      );
      const trimmedPrice = String(price || "").trim();
      const amount = toMoney(trimmedPrice);
      if (!pkg.title || !trimmedPrice || !(amount > 0)) return null;
      return { title: pkg.title, price: trimmedPrice, amount };
    })
    .filter(Boolean)
    .sort((a, b) => a.amount - b.amount);

const formatPackagesFaqCostAnswer = (packagesList) => {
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
  getEffectivePackagePrices,
  buildPackagesFaqItems,
};

module.exports = api;
module.exports.default = api;
