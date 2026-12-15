import React, { useEffect, useId, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { CLIENT_REQUEST_TIMEOUT_MS, reportRequestError, requestTimeoutError } from "../lib/clientRequest";
import { getPublicContent } from "../lib/publicContentClient";
import packageContent from "../lib/packageContent";
import packagePricing from "../lib/packagePricing";
import UpgradeOrderFlow from "./UpgradeOrderFlow";

const { normalizePackageText } = packageContent;
const { applyPackagePricing } = packagePricing;

export default function UpgradeLink() {
  const { slug } = useParams();
  const [linkInfo, setLinkInfo] = useState(null);
  const [linkLoading, setLinkLoading] = useState(true);
  const [linkError, setLinkError] = useState(null);
  const [linkRetryKey, setLinkRetryKey] = useState(0);
  const formId = useId();
  const normalizedSlug = useMemo(() => (slug ? String(slug).toLowerCase() : ""), [slug]);

  useEffect(() => {
    let active = true;
    setLinkLoading(true);
    setLinkError(null);
    setLinkInfo(null);

    if (!normalizedSlug) {
      setLinkLoading(false);
      setLinkError("Missing upgrade link. Please contact support.");
      return () => { active = false; };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(requestTimeoutError()), CLIENT_REQUEST_TIMEOUT_MS);
    getPublicContent("upgrade-link", { slug: normalizedSlug }, { signal: controller.signal })
      .then((data) => {
        if (!active) return;
        if (!data) {
          setLinkError("Upgrade link not found. Please contact support.");
          return;
        }
        setLinkInfo({
          ...data,
          title: normalizePackageText(data.title || ""),
          intro: normalizePackageText(data.intro || ""),
          targetPackage: applyPackagePricing(data.targetPackage),
        });
      })
      .catch((error) => {
        reportRequestError(error);
        if (active) setLinkError("Could not load this upgrade link. Please try again.");
      })
      .finally(() => {
        clearTimeout(timeout);
        if (active) setLinkLoading(false);
      });

    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [normalizedSlug, linkRetryKey]);

  const headingText =
    linkInfo?.title ||
    (linkInfo?.targetPackage?.title ? `Upgrade to ${linkInfo.targetPackage.title}` : "Upgrade Package");
  const introText =
    linkInfo?.intro ||
    (linkInfo?.targetPackage?.title
      ? `Enter your Order ID to see the upgrade price for ${linkInfo.targetPackage.title}.`
      : "Enter your Order ID to check your upgrade price.");

  return (
    <UpgradeOrderFlow
      heading={headingText}
      intro={introText}
      slug={normalizedSlug}
      requireSlug
      submitDisabled={linkLoading || Boolean(linkError)}
      resetKey={`${normalizedSlug}:${linkRetryKey}`}
      emailInputId={`${formId}-email`}
      orderInputId={`${formId}-order`}
      orderHelpId={`${formId}-order-help`}
      errorId={`${formId}-error`}
      inputRingClass="outline-none"
      summaryIntro="Here is how your upgrade price is calculated."
      getTargetPackage={(info) => info.targetPackage}
      getFullPriceLabel={(pkg) => `Full ${pkg?.title || "package"} price`}
      getFooterTargetLabel={(pkg) => pkg?.title || "the new package"}
      onEligibilityLoaded={(data) => {
        if (!linkInfo && data.upgradeLink) {
          setLinkInfo({
            title: normalizePackageText(data.upgradeLink.title),
            intro: normalizePackageText(data.upgradeLink.intro),
            targetPackage: data.targetPackage,
          });
        }
      }}
      beforeForm={
        <>
          {linkLoading && <p className="mt-4 text-center text-sm text-ink-muted">Loading upgrade link...</p>}
          {linkError && (
            <div role="alert" className="mt-6 rounded-xl border border-danger-border bg-danger-soft text-danger-text text-sm px-4 py-3 text-center">
              {linkError}
              <button type="button" onClick={() => setLinkRetryKey((key) => key + 1)} className="block mx-auto mt-3 font-semibold underline">
                Retry
              </button>
            </div>
          )}
        </>
      }
    />
  );
}
