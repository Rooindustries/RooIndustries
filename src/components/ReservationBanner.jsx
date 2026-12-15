import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router-dom";
import { readBrowserStorage, removeBrowserStorage, writeBrowserStorage } from "../lib/browserStorage";
import { persistBookingPackageSelection, readStoredCheckoutBooking } from "../lib/checkoutStorage";
import packagePricing from "../lib/packagePricing";
import { classifyHoldResponse } from "../lib/holdResponse";
import { CHECKOUT_CONFIRMATION_EVENT, isHoldProtectedFromExpiry } from "../lib/checkoutConfirmation";
import { CLIENT_REQUEST_TIMEOUT_MS } from "../lib/clientRequest";
import { scrollWindowTo } from "../lib/scrollWindowTo";

const { getPublicPackageTitle } = packagePricing;
const HOLD_STORAGE_KEY = "my_slot_hold";
const BOOKING_DRAFT_KEY = "booking_draft";
const MOBILE_MAX_WIDTH = 780;

const useIsMobileWidth = (maxWidth = MOBILE_MAX_WIDTH) => {
  const [isMobileWidth, setIsMobileWidth] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const mediaQuery = window.matchMedia(`(max-width: ${maxWidth}px)`);
    const handleChange = (event) => setIsMobileWidth(event.matches);
    handleChange(mediaQuery);
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      return () => mediaQuery.removeEventListener("change", handleChange);
    }
    if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(handleChange);
      return () => mediaQuery.removeListener(handleChange);
    }
    return undefined;
  }, [maxWidth]);
  return isMobileWidth;
};

const getUtcDateFromHold = (hold) => {
  if (!hold?.startTimeUTC) return null;
  const fromStart = new Date(hold.startTimeUTC);
  return Number.isNaN(fromStart.getTime()) ? null : fromStart;
};

const normalizeStoredHold = (raw) => {
  if (!raw) return null;
  const utcDate = getUtcDateFromHold(raw);
  if (!utcDate) return null;
  return {
    holdId: raw.holdId,
    holdToken: raw.holdToken,
    expiresAt: raw.expiresAt,
    startTimeUTC: utcDate.toISOString(),
    packageTitle: raw.packageTitle,
    packagePrice: raw.packagePrice,
    packageTag: raw.packageTag,
    phase: raw.phase || "",
    ...(raw.paymentStartedElsewhere ? { paymentStartedElsewhere: true } : {}),
  };
};

const formatLocalTime = (utcDate) => {
  try {
    return utcDate.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  } catch {
    return utcDate.toISOString();
  }
};

const formatCountdown = (ms) => {
  if (!ms || ms <= 0) return "00:00";
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

const broadcastHold = (payload) => {
  try {
    window.dispatchEvent(new CustomEvent("hold-state", { detail: payload }));
  } catch {
    console.error("Failed to broadcast hold state");
  }
};

export default function ReservationBanner({ hidden = false, inline = false, inlineContainer = null }) {
  const nav = useNavigate();
  const location = useLocation();
  const [hold, setHold] = useState(null);
  const [countdown, setCountdown] = useState(null);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState("");
  const currentHoldRef = useRef(null);
  const [confirmationVersion, setConfirmationVersion] = useState(0);
  const path = location.pathname || "";
  const pathRef = useRef(path);
  pathRef.current = path;
  const isMobileWidth = useIsMobileWidth();
  const isDesktopWidth = !isMobileWidth;
  const isPaymentScreen = path === "/payment" || path === "/payment-success";
  const checkoutBooking = readStoredCheckoutBooking();
  const hasMatchingCheckoutBooking =
    hold && checkoutBooking?.slotHoldId === hold.holdId && checkoutBooking?.slotHoldToken === hold.holdToken;
  const paymentInOtherTab = hold?.paymentStartedElsewhere && !hasMatchingCheckoutBooking;

  const applyHold = (raw, { broadcast = false } = {}) => {
    const normalized = normalizeStoredHold(raw);
    if (!normalized) {
      removeBrowserStorage("sessionStorage", HOLD_STORAGE_KEY);
      currentHoldRef.current = null;
      setHold(null);
      return;
    }
    writeBrowserStorage("sessionStorage", HOLD_STORAGE_KEY, JSON.stringify(normalized));
    currentHoldRef.current = normalized;
    setHold(normalized);
    if (broadcast) broadcastHold(normalized);
  };

  useEffect(() => {
    try {
      const stored = readBrowserStorage("sessionStorage", HOLD_STORAGE_KEY);
      if (!stored) return;
      const parsed = JSON.parse(stored);
      if (new Date(parsed.expiresAt) > new Date() || isHoldProtectedFromExpiry(parsed)) {
        applyHold(parsed, { broadcast: true });
      } else {
        removeBrowserStorage("sessionStorage", HOLD_STORAGE_KEY);
      }
    } catch {
      console.error("Failed to restore reservation banner");
    }
  }, []);

  useEffect(() => {
    const handler = (evt) => applyHold(evt.detail || null);
    window.addEventListener("hold-state", handler);
    return () => window.removeEventListener("hold-state", handler);
  }, []);

  useEffect(() => {
    const handler = () => setConfirmationVersion((version) => version + 1);
    window.addEventListener(CHECKOUT_CONFIRMATION_EVENT, handler);
    return () => window.removeEventListener(CHECKOUT_CONFIRMATION_EVENT, handler);
  }, []);

  useEffect(() => {
    setReleaseError("");
    if (!hold?.expiresAt) {
      setCountdown(null);
      return undefined;
    }
    const expiresAtMs = new Date(hold.expiresAt).getTime();
    if (!Number.isFinite(expiresAtMs)) {
      setCountdown(null);
      return undefined;
    }
    const tick = () => {
      const diff = expiresAtMs - Date.now();
      if (diff <= 0) {
        if (isHoldProtectedFromExpiry(hold, { paymentInOtherTab })) {
          setCountdown(0);
          return true;
        }
        const shouldRedirectHome = path === "/payment" || path === "/payment-success" || path === "/booking";
        releaseHold(true, shouldRedirectHome);
        return false;
      }
      setCountdown(diff);
      return true;
    };
    tick();
    const id = setInterval(() => {
      if (!tick()) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [hold, path, paymentInOtherTab, confirmationVersion]);

  const holdLocalTimeLabel = useMemo(() => {
    const utcDate = getUtcDateFromHold(hold);
    return utcDate ? formatLocalTime(utcDate) : "";
  }, [hold]);

  const clearReservation = (redirect, { keepDraft = false } = {}) => {
    currentHoldRef.current = null;
    setHold(null);
    removeBrowserStorage("sessionStorage", HOLD_STORAGE_KEY);
    if (!keepDraft) removeBrowserStorage("sessionStorage", BOOKING_DRAFT_KEY);
    broadcastHold(null);
    if (redirect) nav("/", { replace: false });
  };

  const releaseHold = async (clearOnly = false, redirect = false) => {
    if (!hold) return;
    if (clearOnly) {
      clearReservation(redirect);
      return;
    }
    if (releasing) return;
    const target = hold;
    const startPath = pathRef.current;
    const startDraft = readBrowserStorage("sessionStorage", BOOKING_DRAFT_KEY);
    setReleaseError("");
    setReleasing(true);
    const hasExpired = () => Date.parse(target.expiresAt) <= Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CLIENT_REQUEST_TIMEOUT_MS);
    let outcome;
    let serverMessage = "";
    try {
      const response = await fetch("/api/releaseHold", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ holdId: target.holdId, holdToken: target.holdToken }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      const message = data?.message || data?.error;
      if (response.status === 409 && typeof message === "string") serverMessage = message;
      outcome = classifyHoldResponse({
        endpoint: "release",
        status: response.status,
        ok: response.ok && data?.ok === true,
        expired: hasExpired(),
      });
    } catch {
      console.error("Failed to release hold on server");
      outcome = classifyHoldResponse({ endpoint: "release", networkError: true, expired: hasExpired() });
    } finally {
      clearTimeout(timeout);
      setReleasing(false);
    }
    if (
      currentHoldRef.current?.holdId !== target.holdId ||
      currentHoldRef.current?.holdToken !== target.holdToken
    ) return;
    if (outcome === "clear") {
      clearReservation(redirect && pathRef.current === startPath, {
        keepDraft: readBrowserStorage("sessionStorage", BOOKING_DRAFT_KEY) !== startDraft,
      });
    } else {
      setReleaseError(serverMessage || "We couldn't release this slot. Your reservation and details are still saved. Please try again.");
    }
  };

  const shouldRender = !hidden && hold && countdown !== null && countdown > 0 && path !== "/booking";
  const bannerRef = useRef(null);

  // Publish the banner's real footprint so screens underneath can reserve
  // exactly that much space, whatever the banner's current height is.
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const root = document.documentElement;
    if (!shouldRender || inline) {
      root.style.removeProperty("--reservation-banner-clearance");
      document.body.style.removeProperty("padding-bottom");
      return undefined;
    }
    const node = bannerRef.current;
    if (!node) return undefined;
    const update = () => {
      const clearance = Math.max(0, Math.ceil(window.innerHeight - node.getBoundingClientRect().top));
      root.style.setProperty("--reservation-banner-clearance", `${clearance}px`);
      // Extend the page’s scroll range so overlaid content can clear the banner.
      document.body.style.paddingBottom = `${clearance}px`;
    };
    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(node);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      root.style.removeProperty("--reservation-banner-clearance");
      document.body.style.removeProperty("padding-bottom");
    };
  }, [shouldRender, inline, inlineContainer]);

  const continueBooking = () => {
    if (releasing) return;
    const backgroundLocation = location.state?.backgroundLocation || location;
    if (String(hold?.phase || "").trim().toLowerCase() === "payment_pending" && !paymentInOtherTab) {
      const bookingData = readStoredCheckoutBooking();
      nav("/payment", { state: { ...(bookingData ? { bookingData } : {}), backgroundLocation } });
      return;
    }
    const bookingState = { backgroundLocation };
    try {
      const draftRaw = readBrowserStorage("sessionStorage", BOOKING_DRAFT_KEY);
      const draftPkg = draftRaw ? JSON.parse(draftRaw)?.selectedPackage || null : null;
      const holdPkgTitle = typeof hold?.packageTitle === "string" ? hold.packageTitle : null;
      const pkg = holdPkgTitle
        ? draftPkg?.title === holdPkgTitle
          ? draftPkg
          : {
              title: holdPkgTitle,
              price: typeof hold?.packagePrice === "string" ? hold.packagePrice : "",
              tag: typeof hold?.packageTag === "string" ? hold.packageTag : "",
            }
        : draftPkg;
      if (pkg?.title) {
        const selectedPackage = persistBookingPackageSelection(pkg);
        if (selectedPackage) bookingState.bookingPackage = selectedPackage;
      }
    } catch {
      console.error("Failed to restore reservation package");
    }
    nav("/booking", { state: bookingState });
    scrollWindowTo(0);
  };

  if (typeof document === "undefined" || !shouldRender || (inline && !inlineContainer)) return null;

  const alignmentClass = !isPaymentScreen && isMobileWidth ? "justify-start" : "justify-center";
  const containerSpacingClass = isPaymentScreen
    ? (isMobileWidth ? "bottom-1.5 sm:bottom-5 px-2.5 sm:px-4" : "bottom-4 lg:bottom-6 px-6")
    : (isMobileWidth ? "bottom-3 sm:bottom-11 px-2.5 sm:px-5" : "bottom-12 lg:bottom-[57px] px-6");
  const bannerWidthClass = isPaymentScreen
    ? (isMobileWidth ? "w-auto max-w-[95vw]" : "w-auto max-w-[46rem]")
    : (isMobileWidth ? "w-auto max-w-[90vw] sm:max-w-[30rem]" : "w-auto max-w-[47rem]");
  const paddingClass = isMobileWidth
    ? (isPaymentScreen ? "py-1.5 px-3 sm:px-4" : "py-2 px-3 sm:px-4")
    : "py-2 px-5";
  const innerFlexDirectionClass = isPaymentScreen
    ? (isMobileWidth ? "flex-row justify-center" : "flex-row items-center justify-center")
    : (isMobileWidth ? "flex-col justify-center" : "flex-row justify-center lg:justify-between");
  const textAlignmentClass = isPaymentScreen ? "text-center flex-none" : "text-left flex-1";
  const titleSizeClass = inline ? "text-sm" : isMobileWidth ? "text-xs sm:text-sm" : "text-base";
  const subtitleSizeClass = inline ? "text-sm" : isMobileWidth ? "text-[11px] sm:text-[12px]" : "text-sm";
  const buttonTextSizeClass = isMobileWidth ? "text-[11px] sm:text-xs" : "text-sm";
  const gapClass = isDesktopWidth ? "gap-3" : "gap-2 sm:gap-2.5";
  const buttonGapClass = isDesktopWidth ? "gap-2.5" : "gap-1.5 sm:gap-2";
  const buttonJustifyClass = isPaymentScreen && isDesktopWidth
    ? "justify-center"
    : isDesktopWidth
      ? "justify-end"
      : "justify-center";
  const buttonWrapClass = isPaymentScreen && isDesktopWidth ? "flex-nowrap" : "flex-wrap";

  const banner = (
    <div
      ref={bannerRef}
      className={
        inline
          ? "reservation-banner-surface mb-6 flex w-full flex-wrap items-center gap-4 rounded-xl border border-line-input bg-surface-input p-4"
          : `pointer-events-auto relative overflow-hidden ${bannerWidthClass} rounded-2xl glass-premium glass-scroll-lite ${paddingClass} inline-flex ${innerFlexDirectionClass} lg:items-center ${gapClass} reservation-banner-surface`
      }
    >
      <div className={`min-w-0 z-10 ${inline ? "flex-1" : textAlignmentClass}`}>
        <div className="lg:flex lg:items-baseline lg:gap-2.5">
          <p className={`font-semibold text-ink ${inline ? "" : "truncate"} drop-shadow-md ${titleSizeClass}`}>
            Slot {holdLocalTimeLabel || "-"}
            {hold?.packageTitle ? ` · ${getPublicPackageTitle(hold.packageTitle)}` : ""}
          </p>
          <p className={`text-info-text tabular-nums ${inline ? "" : "truncate"} drop-shadow-sm ${subtitleSizeClass}`}>
            Expires in {formatCountdown(countdown)}
          </p>
        </div>
        {releaseError && <p role="alert" className="text-danger-text text-xs">{releaseError}</p>}
      </div>

      <div className={`flex items-center ${buttonWrapClass} z-10 lg:flex-none ${buttonGapClass} ${buttonJustifyClass}`}>
        {hold?.phase !== "payment_pending" && (
          <button
            type="button"
            onClick={() => releaseHold(false, true)}
            disabled={releasing}
            className={`rounded-lg border border-danger-border bg-danger-soft px-2.5 py-1.5 sm:px-3 sm:py-2 ${buttonTextSizeClass} font-semibold text-danger-text hover:bg-danger-soft transition shadow-sm`}
          >
            {releasing ? "Releasing..." : "Release"}
          </button>
        )}

        {!isPaymentScreen && (
          <button
            type="button"
            data-reservation-continue="true"
            onClick={continueBooking}
            disabled={releasing}
            className={`rounded-lg border border-info-border bg-info-soft px-2.5 py-1.5 sm:px-3 sm:py-2 ${buttonTextSizeClass} font-semibold text-info-text hover:bg-info-soft transition whitespace-nowrap shadow-sm`}
          >
            {String(hold?.phase || "").trim().toLowerCase() === "payment_pending"
              ? paymentInOtherTab ? "View reservation" : "Return to payment"
              : "Continue booking"}
          </button>
        )}
      </div>
    </div>
  );

  return createPortal(
    inline ? banner : (
      <div className={`pointer-events-none fixed inset-x-0 z-[9999] flex ${alignmentClass} ${containerSpacingClass}`}>
        {banner}
      </div>
    ),
    inline ? inlineContainer : document.body
  );
}
