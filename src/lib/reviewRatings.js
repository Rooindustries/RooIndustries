const summarizeReviewRatings = (reviews = []) => {
  const ratings = (Array.isArray(reviews) ? reviews : [])
    .map((review) => review?.rating)
    .filter((rating) => Number.isInteger(rating) && rating >= 1 && rating <= 5);
  if (!ratings.length) return null;
  const total = ratings.reduce((sum, rating) => sum + rating, 0);
  return {
    ratingValue: Math.round((total / ratings.length) * 100) / 100,
    ratingCount: ratings.length,
  };
};

const formatReviewRatingSummary = (reviews = []) => {
  const summary = summarizeReviewRatings(reviews);
  if (!summary) return null;
  const formattedAverage = Number.isInteger(summary.ratingValue)
    ? summary.ratingValue.toFixed(1)
    : String(summary.ratingValue);
  const filledStars = Math.min(5, Math.max(1, Math.round(summary.ratingValue)));
  const reviewWord = summary.ratingCount === 1 ? "review" : "reviews";
  return {
    ...summary,
    starsText: `${"★".repeat(filledStars)}${"☆".repeat(5 - filledStars)}`,
    label: `${formattedAverage} avg from ${summary.ratingCount} verified ${reviewWord}`,
  };
};

const api = {
  summarizeReviewRatings,
  formatReviewRatingSummary,
};

module.exports = api;
module.exports.default = api;
