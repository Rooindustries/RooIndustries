const normalizeReviewSource = (input = [], explicitGalleryCount = 0) => {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return {
      reviews: Array.isArray(input.reviews) ? input.reviews : [],
      galleryCount:
        Number.isInteger(input.galleryCount) && input.galleryCount >= 0
          ? input.galleryCount
          : 0,
    };
  }
  return {
    reviews: Array.isArray(input) ? input : [],
    galleryCount:
      Number.isInteger(explicitGalleryCount) && explicitGalleryCount >= 0
        ? explicitGalleryCount
        : 0,
  };
};

const summarizeReviewRatings = (input = [], explicitGalleryCount = 0) => {
  const { reviews, galleryCount } = normalizeReviewSource(
    input,
    explicitGalleryCount
  );
  const ratings = reviews
    .map((review) => review?.rating)
    .filter((rating) => Number.isInteger(rating) && rating >= 1 && rating <= 5);
  if (!ratings.length) return null;
  const total = ratings.reduce((sum, rating) => sum + rating, 0);
  const ratingCount = ratings.length;
  return {
    ratingValue: Math.round((total / ratingCount) * 100) / 100,
    ratingCount,
    galleryCount,
    reviewCount: ratingCount + galleryCount,
  };
};

const formatReviewRatingSummary = (input = [], explicitGalleryCount = 0) => {
  const summary = summarizeReviewRatings(input, explicitGalleryCount);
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
