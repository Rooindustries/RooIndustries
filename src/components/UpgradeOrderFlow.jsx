import React, { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { writeBrowserStorage } from "../lib/browserStorage";
import { formatCheckoutAmount, normalizeCurrencyCode, toMoney } from "../lib/checkoutMoney";
import { reportRequestError } from "../lib/clientRequest";
import useUpgradeEligibility, { fetchUpgradeInfo } from "../lib/useUpgradeEligibility";

const formatLocalDate = (utcDate, timeZone) => {
  try {
    return new Intl.DateTimeFormat(undefined, {
      ...(timeZone ? { timeZone } : {}),
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    }).format(utcDate);
  } catch {
    return "";
  }
};

const formatLocalTime = (utcDate, timeZone) => {
  try {
    return new Intl.DateTimeFormat(undefined, {
      ...(timeZone ? { timeZone } : {}),
      hour: "numeric",
      minute: "2-digit",
    }).format(utcDate);
  } catch {
    return "";
  }
};

const GlowLines = () => (
  <>
    <span className="glow-line glow-line-top" />
    <span className="glow-line glow-line-right" />
    <span className="glow-line glow-line-bottom" />
    <span className="glow-line glow-line-left" />
  </>
);

export default function UpgradeOrderFlow({
  heading,
  intro,
  beforeForm = null,
  slug = "",
  requireSlug = false,
  submitDisabled = false,
  resetKey = "",
  emailInputId,
  orderInputId,
  orderHelpId,
  errorId,
  inputRingClass,
  missingOrderMessage = "Please enter the Order ID from your confirmation email.",
  summaryIntro,
  getTargetPackage,
  getFullPriceLabel,
  getFooterTargetLabel,
  onEligibilityLoaded,
}) {
  const navigate = useNavigate();
  const [orderId, setOrderId] = useState("");
  const [orderEmail, setOrderEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [eligibility, setUpgradeInfo] = useState(null);
  const [error, setError] = useState(null);
  const [errorField, setErrorField] = useState(null);
  const eligibilityAbortRef = useRef(null);
  const fieldInError = error ? errorField : null;

  useEffect(() => () => eligibilityAbortRef.current?.abort(), []);
  useEffect(() => {
    setUpgradeInfo(null);
    setError(null);
  }, [resetKey]);

  const eligibilityRequest = useUpgradeEligibility({ id: orderId, email: orderEmail, slug });
  const upgradeInfo = eligibilityRequest.matches(eligibility?.requestInput) ? eligibility : null;

  async function handleCheckOrder() {
    setError(null);
    setErrorField(null);
    setUpgradeInfo(null);

    const trimmed = orderId.trim();
    if (!trimmed) {
      setErrorField("order");
      setError(missingOrderMessage);
      return;
    }
    const trimmedEmail = orderEmail.trim();
    if (!trimmedEmail) {
      setErrorField("email");
      setError("Please enter the email used on the original booking.");
      return;
    }
    if (requireSlug && !slug) {
      setError("Upgrade link is missing. Please contact support.");
      return;
    }

    const snapshot = eligibilityRequest.capture();
    eligibilityAbortRef.current?.abort();
    const controller = new AbortController();
    eligibilityAbortRef.current = controller;
    setLoading(true);
    try {
      const payload = requireSlug ? { id: trimmed, email: trimmedEmail, slug } : { id: trimmed, email: trimmedEmail };
      const { response: res, data } = await fetchUpgradeInfo(payload, controller.signal);
      if (!snapshot.isCurrent()) return;
      if (!res.ok || !data.ok) {
        setError(data.error || "Could not find a matching booking. Double-check your Order ID.");
        return;
      }
      setUpgradeInfo({ ...data, requestInput: snapshot.input });
      onEligibilityLoaded?.(data);
    } catch (err) {
      if (!snapshot.isCurrent()) return;
      reportRequestError(err);
      setError("Something went wrong while checking your order. Try again.");
    } finally {
      if (eligibilityAbortRef.current === controller) eligibilityAbortRef.current = null;
      if (snapshot.isLatest()) setLoading(false);
    }
  }

  function handleProceedToPayment() {
    if (!upgradeInfo || !eligibilityRequest.matches(upgradeInfo.requestInput)) return;
    const { booking, upgradePrice } = upgradeInfo;
    const targetPackage = getTargetPackage(upgradeInfo);
    if (!upgradePrice || upgradePrice <= 0) {
      alert("This order does not require an upgrade payment. Please contact support on Discord.");
      return;
    }
    const utcStart = booking.startTimeUTC ? new Date(booking.startTimeUTC) : null;
    const clientTimeZone = booking.localTimeZone || "";
    const upgradeCurrency = normalizeCurrencyCode(upgradeInfo.currency || "USD");
    const upgradeAmount = toMoney(upgradePrice, upgradeCurrency);
    const bookingData = {
      discord: booking.discord || "",
      email: upgradeInfo.requestInput.email,
      specs: booking.specs || "",
      mainGame: booking.mainGame || "",
      message: booking.message || "",
      packageTitle: `${targetPackage.title} (Upgrade)`,
      packagePrice: formatCheckoutAmount(upgradePrice, upgradeCurrency, { includeCurrency: upgradeCurrency !== "USD" }),
      status: "pending",
      displayDate: booking.displayDate || (utcStart ? formatLocalDate(utcStart, clientTimeZone) : ""),
      displayTime: booking.displayTime || (utcStart ? formatLocalTime(utcStart, clientTimeZone) : ""),
      localTimeZone: clientTimeZone,
      startTimeUTC: booking.startTimeUTC || "",
      originalOrderId: booking._id,
      upgradeIntentToken: String(upgradeInfo.upgradeIntentToken || "").trim(),
      expectedClientTotal: upgradeAmount,
      expectedClientCurrency: upgradeCurrency,
      acceptedQuoteTotal: upgradeAmount,
      acceptedQuoteCurrency: upgradeCurrency,
    };
    writeBrowserStorage("sessionStorage", "checkout_booking_state", JSON.stringify(bookingData));
    navigate("/payment", { state: { bookingData } });
  }

  const targetPackage = upgradeInfo ? getTargetPackage(upgradeInfo) : null;
  const upgradeCurrency = normalizeCurrencyCode(upgradeInfo?.currency || "USD");
  const formatAmount = (amount) => formatCheckoutAmount(amount, upgradeCurrency, { includeCurrency: upgradeCurrency !== "USD" });
  const upgradePrice = upgradeInfo && typeof upgradeInfo.upgradePrice === "number" ? upgradeInfo.upgradePrice : null;

  const updateInput = (setter) => (e) => {
    setter(e.target.value);
    setUpgradeInfo(null);
    setError(null);
  };

  return (
    <section className="relative z-10 pt-32 pb-24 px-6 max-w-3xl mx-auto text-ink">
      <h2 className="section-title text-center">{heading}</h2>
      <p className="section-lede text-center">{intro}</p>
      {beforeForm}

      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          handleCheckOrder();
        }}
        className="mt-8 rounded-2xl border border-line-input bg-surface-card shadow-[var(--shadow-card-glow-info)] backdrop-blur-md p-6 sm:p-7"
      >
        <div className="mb-4">
          <label htmlFor={emailInputId} className="block text-sm font-semibold mb-2">Booking email</label>
          <input
            id={emailInputId}
            aria-invalid={fieldInError === "email" ? "true" : undefined}
            aria-describedby={fieldInError === "email" ? errorId : undefined}
            value={orderEmail}
            onChange={updateInput(setOrderEmail)}
            placeholder="Email used on the original booking"
            className={`w-full bg-surface-input border border-line-input rounded-md px-3 py-2 text-sm ${inputRingClass}`}
            type="email"
            autoComplete="email"
          />
        </div>
        <label htmlFor={orderInputId} className="block text-sm font-semibold mb-2">Enter your Order ID</label>
        <p id={orderHelpId} className="text-xs text-ink-muted mb-3">
          You can find this in your Roo Industries booking email (labelled &quot;Order ID&quot;).
        </p>
        <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
          <input
            id={orderInputId}
            aria-invalid={fieldInError === "order" ? "true" : undefined}
            aria-describedby={fieldInError === "order" ? `${orderHelpId} ${errorId}` : orderHelpId}
            value={orderId}
            onChange={updateInput(setOrderId)}
            placeholder="e.g. 1a2b3c4d5e6f7g8h9i"
            className={`flex-1 bg-surface-input border border-line-input rounded-md px-3 py-2 text-sm ${inputRingClass}`}
          />
          <button
            type="submit"
            disabled={loading || submitDisabled}
            className="glow-button px-4 py-2 rounded-md font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60 text-sm"
          >
            {loading ? "Checking..." : "Check eligibility"}
            <GlowLines />
          </button>
        </div>

        {error && (
          <p id={errorId} role="alert" className="mt-3 text-sm text-danger-text bg-danger-soft border border-danger-border rounded-md px-3 py-2">
            {error}
          </p>
        )}
      </form>

      {upgradeInfo && (
        <div className="mt-8 rounded-2xl border border-success-border bg-success-soft shadow-success-soft backdrop-blur-lg p-6 sm:p-7">
          <h3 className="text-[20px] font-bold text-ink">Upgrade Summary</h3>
          <p className="text-ink-muted text-sm mt-1">{summaryIntro}</p>

          <div className="mt-5 space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <span className="text-ink-secondary">Original package</span>
              <span className="font-semibold text-accent text-right">{upgradeInfo.booking.packageTitle || "-"}</span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-ink-secondary">You already paid</span>
              <span className="font-semibold text-success-text text-right">{formatAmount(upgradeInfo.originalPaid)}</span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="text-ink-secondary">{getFullPriceLabel(targetPackage)}</span>
              <span className="font-semibold text-accent text-right">
                {upgradeCurrency === "USD" && targetPackage?.priceString
                  ? targetPackage.priceString
                  : formatAmount(targetPackage?.price || 0)}
              </span>
            </div>
            <div className="h-px w-full bg-line-soft my-3" />
            <div className="flex justify-between gap-4 items-center">
              <span className="text-ink font-semibold">Upgrade price</span>
              <span className="text-2xl font-extrabold text-success-text">
                {upgradePrice !== null ? formatAmount(upgradePrice) : ""}
              </span>
            </div>
          </div>

          <p className="mt-3 text-xs text-ink-muted">
            This is the amount you pay now to upgrade your existing booking to{" "}
            <span className="text-accent">{getFooterTargetLabel(targetPackage)}</span>.
          </p>

          <button
            onClick={handleProceedToPayment}
            disabled={!upgradePrice || upgradePrice <= 0}
            className="glow-button mt-6 w-full text-white py-3 rounded-md font-semibold shadow-[var(--shadow-cta-success)] transition-all duration-300 inline-flex items-center justify-center gap-2 disabled:opacity-60"
          >
            Proceed to Payment
            <GlowLines />
          </button>
        </div>
      )}
    </section>
  );
}
