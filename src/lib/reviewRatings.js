const toCount = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);

const summarizeReviewRatings = (input = [], extraCount = 0) => {
  const isObject = Boolean(input) && typeof input === "object" && !Array.isArray(input);
  const reviews = isObject ? input.reviews : input;
  const galleryCount = toCount(isObject ? input.galleryCount : extraCount);
  const ratings = (Array.isArray(reviews) ? reviews : [])
    .map((review) => review?.rating)
    .filter((rating) => Number.isInteger(rating) && rating >= 1 && rating <= 5);
  if (!ratings.length) return null;
  const ratingCount = ratings.length;
  const total = ratings.reduce((sum, rating) => sum + rating, 0);
  return {
    ratingValue: Math.round((total / ratingCount) * 100) / 100,
    ratingCount,
    galleryCount,
    reviewCount: ratingCount + galleryCount,
  };
};

const formatReviewRatingSummary = (input = [], extraCount = 0) => {
  const summary = summarizeReviewRatings(input, extraCount);
  if (!summary) return null;
  const formattedAverage = Number.isInteger(summary.ratingValue)
    ? summary.ratingValue.toFixed(1)
    : String(summary.ratingValue);
  const filledStars = Math.min(5, Math.max(1, Math.round(summary.ratingValue)));
  const reviewWord = summary.reviewCount === 1 ? "review" : "reviews";
  return {
    ...summary,
    starsText: `${"★".repeat(filledStars)}${"☆".repeat(5 - filledStars)}`,
    label: `${formattedAverage} avg from ${summary.reviewCount} verified ${reviewWord}`,
  };
};

const api = {
  summarizeReviewRatings,
  formatReviewRatingSummary,
};

module.exports = api;
module.exports.default = api;
