import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { urlFor } from "../lib/cmsImageUrl";
import { imageSrcSet } from "../lib/imageSizeLadder";
import { recordedShape } from "../lib/recordedShape";
import { reportRequestError } from "../lib/clientRequest";
import { getPublicContent } from "../lib/publicContentClient";
import ImageZoomModal from "../components/ImageZoomModal";

const reviewImageSizes = (width) =>
  `min(${[width && `${width}px`, "calc(100vw - 64px)", "1216px"].filter(Boolean).join(", ")})`;
const buildImageSrc = (image, width) => (image ? urlFor(image).width(width).format("webp").quality(60).url() : "");
const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--color-focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[color:var(--color-canvas-deep)]";
const COMPARE_SIZES = "(min-width: 1280px) 576px, (min-width: 768px) calc(50vw - 64px), calc(100vw - 84px)";

export default function Benchmarks({ initialData = null, setIsModalOpen }) {
  const [benchmarks, setBenchmarks] = useState(() => (Array.isArray(initialData) ? initialData : []));
  const [selectedImage, setSelectedImage] = useState(null);
  const [selectedAlt, setSelectedAlt] = useState("");

  const handleOpenZoom = (src, altText) => {
    setSelectedImage(src);
    setSelectedAlt(altText);
  };
  const handleCloseZoom = () => {
    setSelectedImage(null);
    setSelectedAlt("");
  };

  useEffect(() => {
    getPublicContent("benchmarks")
      .then((rows) => { if (Array.isArray(rows)) setBenchmarks(rows); })
      .catch(reportRequestError);
  }, []);

  return (
    <section className="relative px-4 pb-28 page-top max-w-7xl mx-auto text-ink">
      {selectedImage && (
        <ImageZoomModal
          src={selectedImage}
          alt={selectedAlt || "Benchmark zoomed"}
          onClose={handleCloseZoom}
          setIsModalOpen={setIsModalOpen}
        />
      )}

      <h1 className="section-title text-center">Performance Benchmarks</h1>
      <p className="section-lede text-center">Real results from real tuning.</p>
      <p className="section-lede mb-12 text-center">
        Want numbers like these on your own PC?{" "}
        <Link to="/packages" className="inline-flex min-h-11 items-center text-accent underline underline-offset-4">
          See the packages
        </Link>
      </p>

      <div className="py-5 px-4 max-w-7xl mx-auto text-ink">
        {benchmarks.map((b, i) => {
          const reviewDims = b.reviewImage?.dimensions;
          const reviewAlt = b.title ? `${b.title} client review` : "Client review screenshot";
          const panels = [
            {
              label: "BEFORE",
              image: b.beforeImage,
              alt: b.title ? `${b.title} benchmark before optimization` : "Benchmark before optimization",
              frame: "border-danger-border",
              badge: "bg-danger",
              imgBorder: "border-danger-border group-hover:border-danger group-hover:shadow-danger-soft",
            },
            {
              label: "AFTER",
              image: b.afterImage,
              alt: b.title ? `${b.title} benchmark after optimization` : "Benchmark after optimization",
              frame: "border-success-border",
              badge: "bg-success",
              imgBorder: "border-success-border group-hover:border-success group-hover:shadow-success-soft",
            },
          ];

          return (
            <div key={i} className="mb-12">
              <h2 className="text-3xl font-bold text-center mb-1">{b.title}</h2>
              {b.subtitle && <p className="text-center text-ink-secondary mb-4 text-sm">{b.subtitle}</p>}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {panels.map(({ label, image, alt, frame, badge, imgBorder }) => {
                  const dims = image?.dimensions;
                  return (
                    <div key={label} className={`border-2 ${frame} rounded-lg p-2`}>
                      <div className={`${badge} text-black text-xs font-bold px-2 py-1 inline-block rounded mb-2`}>{label}</div>
                      <figure className="m-0">
                        <button
                          type="button"
                          aria-label={`Open ${alt}`}
                          className={`group block w-full rounded ${FOCUS_RING}`}
                          onClick={() => handleOpenZoom(urlFor(image).url(), alt)}
                        >
                          <img
                            src={buildImageSrc(image, 1280)}
                            srcSet={imageSrcSet(image, buildImageSrc)}
                            alt={alt}
                            width={dims?.width}
                            height={dims?.height}
                            style={recordedShape(dims)}
                            loading={i === 0 ? "eager" : "lazy"}
                            fetchPriority={i === 0 ? "high" : "auto"}
                            decoding="async"
                            sizes={COMPARE_SIZES}
                            className={`rounded box-content w-[calc(100%-2px)] cursor-pointer shadow-lg border ${imgBorder} transition duration-300`}
                          />
                        </button>
                        <figcaption className="sr-only">{alt}</figcaption>
                      </figure>
                    </div>
                  );
                })}
              </div>

              {b.reviewImage && (
                <div className="mt-6 text-center">
                  <figure className="m-0">
                    <button
                      type="button"
                      aria-label={`Open ${reviewAlt}`}
                      className={`group inline-block max-w-full rounded-lg ${FOCUS_RING}`}
                      onClick={() => handleOpenZoom(urlFor(b.reviewImage).url(), reviewAlt)}
                    >
                      <img
                        src={buildImageSrc(b.reviewImage, 960)}
                        srcSet={imageSrcSet(b.reviewImage, buildImageSrc)}
                        alt={reviewAlt}
                        width={reviewDims?.width}
                        height={reviewDims?.height}
                        style={recordedShape(reviewDims)}
                        loading="lazy"
                        decoding="async"
                        sizes={reviewImageSizes(reviewDims?.width)}
                        className="rounded-lg box-content max-w-[calc(100%-2px)] shadow-lg mx-auto cursor-pointer border border-line-strong group-hover:border-success group-hover:shadow-success-soft transition duration-300"
                      />
                    </button>
                    <figcaption className="sr-only">{reviewAlt}</figcaption>
                  </figure>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
