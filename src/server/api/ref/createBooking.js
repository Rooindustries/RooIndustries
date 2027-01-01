import envValue from "../../supabase/envValue.cjs";
import { createDataClient as createClient } from "../../data/documentClient.js";
import * as refAttr from "./validateRefAttribution.js";
import { validateBookingContact } from "../../../lib/bookingContactValidation.js";
import { verifyHoldToken } from "../../booking/holdToken.js";
import { resolveBookingPricing, resolveCapturedUpgradeFunding, resolveUpgradeContext } from "./pricing.js";
import { buildDeterministicBookingId, buildSlotHoldId, isExactWholeMinute } from "../../booking/slotIdentity.js";
import {
  formatOwnerDateLabel, formatOwnerTimeLabel, getBookingSettings,
  isBookingBlockingStatus, isSlotAllowedForPackage, OWNER_TZ_NAME,
} from "../../booking/slotPolicy.js";
import { normalizeBookingStatus } from "../../booking/bookingStatus.js";
import { getClientAddress, requireRateLimit } from "./rateLimit.js";
import { logSafeError } from "../../safeErrorLog.js";
import { calculateCreatorCommission } from "../../referrals/commissionMoney.js";
import {
  buildDeferredEmailDispatch, getBookingForEmailDispatch,
  isBookingEmailSuppressed, sendBookingEmailsForBooking,
} from "./bookingEmails.js";
import { canIssueBookingEmailDispatchToken, issueBookingEmailDispatchToken } from "./bookingEmailDispatchToken.js";
import providerConfig from "../payment/providerConfig.js";
import {
  currencyDecimals, getPayPalCurrency, getPayPalCredentials, getRazorpayCurrency,
  resolveRazorpayCredentials, toSubunits, verifyPayPalOrder, verifyRazorpayPayment, verifyRazorpaySignature,
} from "../payment/providerClients.js";
import {
  buildBookingSeedKey, buildPaymentRecordEvent, buildPaymentRecordId, buildPricingFingerprint,
  mergePaymentRecordEvents, PAYMENT_RECORD_TYPE, PAYMENT_STATUS_ABANDONED, PAYMENT_STATUS_BOOKED,
  PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_FAILED, PAYMENT_STATUS_REFUNDED, stableHash,
} from "../payment/paymentRecord.js";
import { assertBookingReplayMatches, commitBookingTransaction } from "./bookingCommit.js";
import { reserveCouponUse } from "./couponReservations.js";
import { applyBookingRefund, resolvePaymentCurrency } from "./bookingRefunds.js";
import { verifyFrozenUpgradeIntent, verifyUpgradeIntentToken } from "./upgradeIntentToken.js";

const { resolveStoreBackend } = envValue;
const { resolvePaymentProviders } = providerConfig;
const defaultWriteClient = createClient({}, { domain: "commerce" });
const isTestEnv = process.env.NODE_ENV === "test";
const TRUSTED_PAYMENT_FINALIZE_SOURCES = new Set(["client", "webhook", "reconcile"]);

const parseUtcDate = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
};

const formatInTimeZone = (utcDate, timeZone, options = {}) => {
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, ...(timeZone ? { timeZone } : {}) }).format(utcDate);
  } catch (err) {
    logSafeError("Booking date formatting failed", err);
    return "";
  }
};

const normalizeEmail = (value) => String(value || "").trim().toLowerCase();

const buildBookingSuccessResponse = ({ bookingId = "", emailDispatch = null, emailDispatchToken = "", idempotent = false }) => ({
  bookingId,
  ...(idempotent ? { idempotent: true } : {}),
  ...(emailDispatch ? { emailDispatch } : {}),
  ...(emailDispatchToken ? { emailDispatchToken } : {}),
});

const toMoney = (value, currency = "USD") => {
  const normalized = typeof value === "string" ? value.trim().replace(/,/g, "").replace(/[$€£₹]/g, "").trim() : value;
  if (typeof normalized === "string" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) return 0;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? +parsed.toFixed(currencyDecimals(currency)) : 0;
};

const findPaymentRecordForBooking = async ({
  client, paymentRecordId = "", paymentProvider = "", paypalOrderId = "", razorpayOrderId = "", razorpayPaymentId = "",
}) => {
  if (paymentRecordId) {
    const byId = await client.fetch(`*[_type == $type && _id == $id][0]`, { type: PAYMENT_RECORD_TYPE, id: paymentRecordId });
    if (byId?._id) return byId;
  }
  if (paymentProvider === "paypal" && paypalOrderId) {
    return client.fetch(`*[_type == $type && provider == "paypal" && providerOrderId == $providerOrderId][0]`, {
      type: PAYMENT_RECORD_TYPE, providerOrderId: paypalOrderId,
    });
  }
  if (paymentProvider === "razorpay" && razorpayPaymentId) {
    return client.fetch(`*[_type == $type && provider == "razorpay" && providerPaymentId == $providerPaymentId][0]`, {
      type: PAYMENT_RECORD_TYPE, providerPaymentId: razorpayPaymentId,
    });
  }
  if (paymentProvider === "razorpay" && razorpayOrderId) {
    return client.fetch(`*[_type == $type && provider == "razorpay" && providerOrderId == $providerOrderId][0]`, {
      type: PAYMENT_RECORD_TYPE, providerOrderId: razorpayOrderId,
    });
  }
  return null;
};

const patchWithRevision = (client, id, rev) => {
  const patch = client.patch(id);
  return rev && typeof patch.ifRevisionId === "function" ? patch.ifRevisionId(rev) : patch;
};

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const writeClient = req.internalContext?.documentClient || defaultWriteClient;

  try {
    const {
      discord, email, specs, mainGame, message, packageTitle, packagePrice, status = "pending",
      referralId, referralCode, paypalOrderId = "", payerEmail = "",
      razorpayOrderId = "", razorpayPaymentId = "", razorpaySignature = "",
      originalOrderId = "", couponCode = "", localTimeZone, startTimeUTC, displayDate, displayTime,
      slotHoldId = "", slotHoldToken = "", slotHoldExpiresAt = "", paymentProvider = "",
      dodoCheckoutSessionId = "", dodoPaymentId = "", paymentRecordId = "", bookingRequestId = "",
      upgradeIntentToken = "", deferEmailsUntilConfirmation = false,
    } = req.body || {};

    const normalizedStatus = normalizeBookingStatus(status);
    if (!normalizedStatus) return res.status(400).json({ error: "Invalid booking status." });

    const isUpgrade = Boolean(originalOrderId);
    const paymentFinalizeSource = String(req.internalContext?.paymentFinalizeSource || "").trim().toLowerCase();
    const trustedPaymentFinalizeSource = TRUSTED_PAYMENT_FINALIZE_SOURCES.has(paymentFinalizeSource);
    const paymentProofClaimId = String(req.internalContext?.paymentProofClaimId || "").trim();
    const preparedPaymentProofClaim =
      req.internalContext?.paymentProofClaim && typeof req.internalContext.paymentProofClaim === "object"
        ? req.internalContext.paymentProofClaim
        : null;
    const paymentFinalizationLeaseId = String(req.internalContext?.paymentFinalizationLeaseId || "").trim();
    const existingCouponReservationId = String(req.internalContext?.couponReservationId || "").trim();
    const emailDispatchAlreadyComplete = req.internalContext?.emailDispatchAlreadyComplete === true;
    const emailDispatchCompletedAt = String(req.internalContext?.emailDispatchCompletedAt || "").trim();
    const isInternalPaymentFinalization = Boolean(
      req.internalContext && (paymentFinalizeSource || paymentProofClaimId || paymentFinalizationLeaseId)
    );
    if (isUpgrade && !isInternalPaymentFinalization) {
      return res.status(410).json({ error: "Please restart the upgrade checkout.", code: "upgrade_checkout_required" });
    }
    const preserveHistoricalAccounting = isInternalPaymentFinalization && req.internalContext?.preserveHistoricalAccounting === true;
    const backendOwner = resolveStoreBackend(req.internalContext?.backendOwner);
    const legacyCompletionDeadline = new Date(process.env.PAYMENT_LEGACY_COMPLETION_UNTIL || "").getTime();
    const allowLegacyCompletion = isTestEnv || (Number.isFinite(legacyCompletionDeadline) && legacyCompletionDeadline > Date.now());
    const isLegacyPublicCompletion = !isInternalPaymentFinalization && ["paypal", "razorpay", "free"].includes(paymentProvider);
    if (isLegacyPublicCompletion && !allowLegacyCompletion) {
      return res.status(410).json({ error: "This checkout session expired. Please restart checkout." });
    }

    const internalPaymentRecord = isInternalPaymentFinalization && paymentRecordId
      ? await writeClient.fetch(`*[_type == $type && _id == $id][0]{...}`, { type: PAYMENT_RECORD_TYPE, id: paymentRecordId })
      : null;
    const cutoverGeneration = Math.max(0, Number(req.internalContext?.cutoverGeneration ?? internalPaymentRecord?.cutoverGeneration ?? 0) || 0);
    if (isInternalPaymentFinalization && (!internalPaymentRecord?._id || internalPaymentRecord.provider !== paymentProvider)) {
      return res.status(409).json({ error: "Payment finalization record is no longer valid." });
    }
    if (
      paymentProvider === "dodo" &&
      (!isInternalPaymentFinalization || !trustedPaymentFinalizeSource ||
        internalPaymentRecord?.verificationState !== "server_verified" ||
        internalPaymentRecord?.providerOrderId !== dodoCheckoutSessionId ||
        internalPaymentRecord?.providerPaymentId !== dodoPaymentId || !dodoPaymentId)
    ) {
      return res.status(403).json({ error: "Dodo bookings require a server-verified payment session." });
    }
    if (
      !isInternalPaymentFinalization &&
      !(await requireRateLimit(res, {
        key: `create-booking:${getClientAddress(req)}`,
        max: 30,
        message: "Too many booking attempts. Please try again later.",
      }))
    ) return;

    let originalBooking = null;
    let upgradeContext = null;
    if (isUpgrade) {
      const normalizedUpgradeEmail = normalizeEmail(email);
      if (!normalizedUpgradeEmail) return res.status(403).json({ error: "Upgrade details do not match the original booking." });
      if (isInternalPaymentFinalization) {
        originalBooking = await writeClient.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: originalOrderId });
        if (!verifyFrozenUpgradeIntent({
          snapshot: internalPaymentRecord.upgradeIntentSnapshot,
          bookingId: originalOrderId,
          email: normalizedUpgradeEmail,
          targetPackageTitle: packageTitle,
        })) {
          return res.status(403).json({ error: "The frozen upgrade authorization no longer matches." });
        }
      } else {
        upgradeContext = await resolveUpgradeContext({ originalOrderId, packageTitle, client: writeClient });
        originalBooking = upgradeContext.booking;
        if (!upgradeIntentToken && !(isLegacyPublicCompletion && allowLegacyCompletion)) {
          return res.status(403).json({ error: "Upgrade authorization is required." });
        }
        if (upgradeIntentToken && !verifyUpgradeIntentToken({
          token: upgradeIntentToken,
          bookingId: originalBooking?._id || originalOrderId,
          email: normalizedUpgradeEmail,
          targetPackageTitle: packageTitle,
        })) {
          return res.status(403).json({ error: "Upgrade authorization expired or no longer matches." });
        }
        const allowedUpgradeEmails = [originalBooking?.email, originalBooking?.payerEmail].map(normalizeEmail).filter(Boolean);
        if (allowedUpgradeEmails.length > 0 && !allowedUpgradeEmails.includes(normalizedUpgradeEmail)) {
          return res.status(403).json({ error: "Upgrade details do not match the original booking." });
        }
      }
    }

    const resolvedDiscord = String(discord || originalBooking?.discord || "").trim();
    const resolvedEmail = String(email || originalBooking?.email || originalBooking?.payerEmail || "").trim();
    const resolvedSpecs = String(specs || originalBooking?.specs || "").trim();
    const resolvedMainGame = String(mainGame || originalBooking?.mainGame || "").trim();
    const resolvedMessage = String(message || originalBooking?.message || "").trim();
    const resolvedLocalTimeZone = String(localTimeZone || originalBooking?.localTimeZone || "").trim();
    const resolvedStartTimeUTC = startTimeUTC || originalBooking?.startTimeUTC || "";
    const resolvedDisplayDate = displayDate || originalBooking?.displayDate || "";
    const resolvedDisplayTime = displayTime || originalBooking?.displayTime || "";

    if (!paymentProvider) return res.status(400).json({ error: "Missing payment provider on booking request." });
    if (!["free", "paypal", "razorpay", "dodo"].includes(paymentProvider)) {
      return res.status(400).json({ error: "Unsupported payment provider." });
    }
    const availableProviders = isTestEnv ? null : resolvePaymentProviders();
    if (!isTestEnv && paymentProvider === "paypal" && (!availableProviders?.paypal?.enabled || !String(availableProviders?.paypal?.clientId || "").trim())) {
      return res.status(400).json({ error: "PayPal is not available in this environment." });
    }
    if (!isTestEnv && paymentProvider === "razorpay" && !availableProviders?.razorpay?.enabled) {
      return res.status(400).json({ error: "Razorpay is not available in this environment." });
    }

    let verifiedPartialRefund = null;
    const deferEmailDispatchRequested = deferEmailsUntilConfirmation === true;

    const syncPaidPaymentRecordForBooking = async ({ bookingId, emailDispatch = null, emailDispatchToken = "", source = "legacy" }) => {
      const normalizedBookingId = String(bookingId || "").trim();
      const normalizedProvider = String(paymentProvider || "").trim().toLowerCase();
      if (!normalizedBookingId || !["paypal", "razorpay"].includes(normalizedProvider)) return null;
      const bookingDoc = await writeClient.fetch(`*[_type == "booking" && _id == $id][0]`, { id: normalizedBookingId });
      if (!bookingDoc?._id) return null;

      const existingRecord = await findPaymentRecordForBooking({
        client: writeClient, paymentRecordId, paymentProvider: normalizedProvider,
        paypalOrderId: String(bookingDoc.paypalOrderId || paypalOrderId || "").trim(),
        razorpayOrderId: String(bookingDoc.razorpayOrderId || razorpayOrderId || "").trim(),
        razorpayPaymentId: String(bookingDoc.razorpayPaymentId || razorpayPaymentId || "").trim(),
      });
      const bookingSeedKey = buildBookingSeedKey({
        provider: normalizedProvider,
        packageTitle: bookingDoc.packageTitle || packageTitle || "",
        originalOrderId: bookingDoc.originalOrderId || originalOrderId || "",
        startTimeUTC: bookingDoc.startTimeUTC || resolvedStartTimeUTC || "",
        email: bookingDoc.email || bookingDoc.payerEmail || resolvedEmail || "",
      });
      const providerOrderId = String(bookingDoc.paypalOrderId || bookingDoc.razorpayOrderId || paypalOrderId || razorpayOrderId || "").trim();
      const providerPaymentId = String(bookingDoc.paymentRefundVerification?.providerPaymentId || bookingDoc.razorpayPaymentId || razorpayPaymentId || "").trim();
      const resolvedGrossAmount = Number(bookingDoc.grossAmount || toMoney(bookingDoc.packagePrice || packagePrice));
      const resolvedNetAmount = Number(bookingDoc.netAmount || toMoney(bookingDoc.packagePrice || packagePrice));
      const resolvedDiscountAmount = Number(bookingDoc.discountAmount || 0);
      const resolvedReferralCode = String(bookingDoc.referralCode || "").trim();
      const resolvedReferralId = String(bookingDoc.referral?._ref || bookingDoc.referralId || "").trim();
      const providerCurrency = normalizedProvider === "paypal" ? getPayPalCurrency() : getRazorpayCurrency();
      const pricingFingerprint = buildPricingFingerprint({
        provider: normalizedProvider,
        packageTitle: bookingDoc.packageTitle || packageTitle || "",
        originalOrderId: bookingDoc.originalOrderId || originalOrderId || "",
        startTimeUTC: bookingDoc.startTimeUTC || resolvedStartTimeUTC || "",
        email: bookingDoc.email || bookingDoc.payerEmail || resolvedEmail || "",
        grossAmount: resolvedGrossAmount, netAmount: resolvedNetAmount, discountAmount: resolvedDiscountAmount,
        referralId: resolvedReferralId, referralCode: resolvedReferralCode,
        couponCode: bookingDoc.couponCode || couponCode || "", currency: providerCurrency,
      });
      const resolvedEmailDispatch = emailDispatch || buildDeferredEmailDispatch({ booking: bookingDoc });
      const confirmationSuppressed = isBookingEmailSuppressed(resolvedEmailDispatch);
      const nextStatus = resolvedEmailDispatch?.allSent === false ? PAYMENT_STATUS_EMAIL_PARTIAL : PAYMENT_STATUS_BOOKED;
      const recordId = String(existingRecord?._id || paymentRecordId || "").trim() ||
        buildPaymentRecordId({ provider: normalizedProvider, providerOrderId, providerPaymentId, bookingSeedKey });
      const now = new Date().toISOString();
      const nextEvent = buildPaymentRecordEvent({
        status: nextStatus, source, data: { bookingId: normalizedBookingId, providerOrderId, providerPaymentId },
      });

      const doc = {
        _id: recordId, _type: PAYMENT_RECORD_TYPE, provider: normalizedProvider, status: nextStatus,
        bookingSeedKey, pricingFingerprint,
        bookingFinalizationKey: normalizedProvider === "paypal" ? `paypal:${providerOrderId}` : `razorpay-order:${providerOrderId}`,
        bookingPayload: {
          ...(existingRecord?.bookingPayload || {}),
          discord: String(bookingDoc.discord || resolvedDiscord || "").trim(),
          specs: String(bookingDoc.specs || resolvedSpecs || "").trim(),
          mainGame: String(bookingDoc.mainGame || resolvedMainGame || "").trim(),
          message: String(bookingDoc.message || resolvedMessage || "").trim(),
          ...refAttr.optionalAttributionField(bookingDoc.salesAttribution),
          packageTitle: String(bookingDoc.packageTitle || packageTitle || "").trim(),
          originalOrderId: String(bookingDoc.originalOrderId || originalOrderId || "").trim(),
          startTimeUTC: String(bookingDoc.startTimeUTC || resolvedStartTimeUTC || "").trim(),
          email: String(bookingDoc.email || bookingDoc.payerEmail || resolvedEmail || "").trim(),
          localTimeZone: String(bookingDoc.localTimeZone || resolvedLocalTimeZone || "").trim(),
          displayDate: String(bookingDoc.displayDate || resolvedDisplayDate || "").trim(),
          displayTime: String(bookingDoc.displayTime || resolvedDisplayTime || "").trim(),
          referralCode: resolvedReferralCode,
          couponCode: String(bookingDoc.couponCode || couponCode || "").trim(),
          slotHoldId: String(slotHoldId || "").trim(),
          slotHoldToken: String(slotHoldToken || "").trim(),
          slotHoldExpiresAt: String(slotHoldExpiresAt || "").trim(),
          paymentProvider: normalizedProvider,
        },
        pricingSnapshot: {
          grossAmount: resolvedGrossAmount, discountAmount: resolvedDiscountAmount,
          discountPercent: Number(bookingDoc.discountPercent || 0), netAmount: resolvedNetAmount,
          referralDiscountAmount: 0, referralDiscountPercent: 0,
          commissionPercent: Number(bookingDoc.commissionPercent || 0),
          couponDiscountPercent: Number(bookingDoc.couponDiscountPercent || 0),
          couponDiscountAmount: Number(bookingDoc.couponDiscountAmount || 0),
          couponDiscountType: String(bookingDoc.couponDiscountType || "").trim(),
          couponDiscountValue: Number(bookingDoc.couponDiscountValue || 0),
          canCombineWithReferral: false,
          effectiveReferralCode: resolvedReferralCode, effectiveReferralId: resolvedReferralId,
        },
        holdSnapshot: existingRecord?.holdSnapshot || {},
        providerOrderId, providerPaymentId,
        payerEmail: String(bookingDoc.payerEmail || payerEmail || resolvedEmail || "").trim(),
        verificationState: String(bookingDoc.paymentVerificationState || existingRecord?.verificationState || "").trim(),
        verificationWarning: String(bookingDoc.paymentVerificationWarning || existingRecord?.verificationWarning || "").trim(),
        bookingId: normalizedBookingId, recoveryReason: "",
        attemptCount: Number(existingRecord?.attemptCount || 0), lastAttemptAt: now, source,
        providerPublicData: existingRecord?.providerPublicData || (normalizedProvider === "paypal"
          ? { orderId: providerOrderId, currency: providerCurrency, clientId: String(availableProviders?.paypal?.clientId || "").trim() }
          : { orderId: providerOrderId, currency: providerCurrency, amount: toSubunits(resolvedNetAmount, providerCurrency), key: String(resolveRazorpayCredentials()?.keyId || "").trim() }),
        emailDispatch: resolvedEmailDispatch,
        emailDispatchToken: String(confirmationSuppressed ? "" : emailDispatchToken || "").trim(),
        ...(confirmationSuppressed ? {
          emailDispatchRequired: false,
          emailDeliveryReviewRequired: resolvedEmailDispatch.deliveryUnknown === true,
          recoveryReason: resolvedEmailDispatch.deliveryUnknown === true ? "booking_email_delivery_review_required" : "booking_inactive",
          nextRecoveryAt: "",
        } : {}),
        events: mergePaymentRecordEvents(existingRecord?.events || [], nextEvent),
        createdAt: existingRecord?.createdAt || now, updatedAt: now,
      };

      const partialRefund = bookingDoc.paymentRefundVerification;
      if (partialRefund?.refundStatus === "partial" && partialRefund.provider === normalizedProvider) {
        const currencies = new Set(partialRefund.refunds.map((r) => r.currency).filter(Boolean));
        if (currencies.size > 1) throw Object.assign(new Error("Refund currencies do not agree."), { status: 409, code: "refund_currency_mismatch" });
        const refundCurrency = resolvePaymentCurrency(existingRecord || {}, {
          booking: bookingDoc,
          refund: { currency: currencies.size ? [...currencies][0] : undefined },
          fallback: providerCurrency,
        });
        const refunds = new Map((existingRecord?.refunds || []).map((r) => [r.providerRefundId, r]));
        for (const refund of partialRefund.refunds) {
          const previous = refunds.get(refund.id);
          if (previous && (
            (previous.providerPaymentId && previous.providerPaymentId !== providerPaymentId) ||
            (previous.currency && previous.currency !== refund.currency) ||
            (Number(previous.amountInSubunits || 0) > 0 && previous.amountInSubunits !== refund.amountInSubunits)
          )) {
            throw Object.assign(new Error("Refund identity does not match stored accounting."), { status: 409 });
          }
          refunds.set(refund.id, {
            ...previous,
            _key: previous?._key || stableHash(`${normalizedProvider}:${refund.id}`),
            providerRefundId: refund.id, providerPaymentId, eventType: "provider_refund_snapshot",
            status: "processed", amount: refund.amountInSubunits / toSubunits(1, refund.currency),
            amountInSubunits: refund.amountInSubunits, currency: refund.currency, reversed: false,
            updatedAt: previous?.status === "processed" ? previous.updatedAt || now : now,
          });
        }
        const processed = [...refunds.values()].filter((r) => r.status === "processed");
        const missing = partialRefund.refundDetailsMissing === true || !partialRefund.refunds.length;
        const pending = missing || processed.some((r) => !(bookingDoc.processedRefundIds || []).includes(r.providerRefundId));
        Object.assign(doc, {
          refunds: [...refunds.values()], refundState: "partial", refundCurrency,
          refundProcessedAmountInSubunits: processed.reduce((sum, r) => sum + r.amountInSubunits, 0),
          providerRefundStatus: "partial",
          providerRefundObservedAmountInSubunits: Math.max(Number(existingRecord?.providerRefundObservedAmountInSubunits || 0), partialRefund.amountRefundedInSubunits),
          providerRefundDetailsMissing: missing, refundRequiresBookingSync: pending,
          recoveryReason: missing ? "provider_partial_refund_details_missing_owner_review" : pending ? "refund_requires_booking_sync" : "",
          ...(missing ? {
            providerRecoveryTerminal: true, reconciliationRecoveryTerminal: true,
            providerRecoveryTerminalReason: "provider_partial_refund_details_missing_owner_review", nextRecoveryAt: "",
          } : {}),
        });
        if (!doc.events.some((e) => e.reason === "provider_partial_refund_observed")) {
          doc.events = mergePaymentRecordEvents(doc.events, buildPaymentRecordEvent({
            status: nextStatus, source, reason: "provider_partial_refund_observed",
            data: { amountRefundedInSubunits: partialRefund.amountRefundedInSubunits, detailMissing: missing },
          }));
        }
      }

      let recordSet = { ...doc };
      delete recordSet._id;
      delete recordSet._type;
      if (existingRecord?.bookingPayload && typeof existingRecord.bookingPayload === "object" && !Array.isArray(existingRecord.bookingPayload)) {
        delete recordSet.bookingPayload;
      }
      if (isInternalPaymentFinalization || existingRecord?._id) {
        delete recordSet.pricingFingerprint;
        delete recordSet.pricingSnapshot;
      }

      const fetchRecord = (id) => writeClient.fetch(`*[_type == $type && _id == $id][0]`, { type: PAYMENT_RECORD_TYPE, id });
      if (existingRecord?._id) {
        const recordStatus = String(existingRecord.status || "").trim().toLowerCase();
        if (recordStatus === PAYMENT_STATUS_REFUNDED && !confirmationSuppressed) return existingRecord;
        if (confirmationSuppressed && [PAYMENT_STATUS_REFUNDED, PAYMENT_STATUS_FAILED, PAYMENT_STATUS_ABANDONED].includes(recordStatus)) {
          recordSet = {
            emailDispatch: resolvedEmailDispatch, emailDispatchRequired: false, emailDispatchToken: "",
            emailDeliveryReviewRequired: resolvedEmailDispatch.deliveryUnknown === true,
          };
        }
        try {
          await patchWithRevision(writeClient, existingRecord._id, existingRecord._rev)
            .set(recordSet).setIfMissing({ _type: PAYMENT_RECORD_TYPE, createdAt: existingRecord.createdAt || now }).commit();
        } catch (error) {
          if (Number(error?.statusCode || error?.status || 0) !== 409) throw error;
          if (partialRefund?.refundStatus === "partial") {
            throw Object.assign(new Error("Refund synchronization changed. Please retry."), { status: 409, code: "refund_booking_sync_conflict" });
          }
        }
        return fetchRecord(existingRecord._id);
      }

      try {
        await writeClient.create(doc);
      } catch (error) {
        if (Number(error?.statusCode || error?.status || 0) !== 409) throw error;
        if (partialRefund?.refundStatus === "partial") {
          throw Object.assign(new Error("Refund synchronization changed. Please retry."), { status: 409, code: "refund_booking_sync_conflict" });
        }
        const racedRecord = await fetchRecord(recordId);
        if (racedRecord?.status !== PAYMENT_STATUS_REFUNDED) {
          await patchWithRevision(writeClient, recordId, racedRecord?._rev)
            .set(recordSet).setIfMissing({ _type: PAYMENT_RECORD_TYPE, createdAt: now }).commit()
            .catch((patchError) => { if (Number(patchError?.statusCode || patchError?.status || 0) !== 409) throw patchError; });
        }
      }
      return fetchRecord(recordId);
    };

    const respondWithBookingEmails = async ({ booking, idempotent }) => {
      const sendResult = await sendBookingEmailsForBooking({ bookingId: booking._id, client: writeClient });
      if (sendResult.httpStatus === 404) return res.status(404).json(sendResult.body);
      const suppressed = isBookingEmailSuppressed(sendResult.body) ||
        (!isBookingBlockingStatus(booking.status) && sendResult.body?.deliveryUnknown === true);
      const emailDispatch = suppressed
        ? {
            ...sendResult.body?.emailDispatch, suppressed: true, deferred: false, allSent: false,
            deliveryUnknown: sendResult.body?.deliveryUnknown === true,
            client: { attempted: false, sent: false, skippedReason: "booking_inactive" },
            owner: { attempted: false, sent: false, skippedReason: "booking_inactive" },
          }
        : sendResult.body?.emailDispatch || null;
      await syncPaidPaymentRecordForBooking({ bookingId: booking._id, emailDispatch, source: idempotent ? "legacy-idempotent" : "legacy" });
      return res.status(suppressed ? 200 : sendResult.httpStatus).json({
        ...buildBookingSuccessResponse({ bookingId: booking._id, idempotent, emailDispatch }),
        ...(suppressed && sendResult.body?.deliveryUnknown === true ? { deliveryUnknown: true } : {}),
      });
    };

    const respondWithStoredBooking = async ({ bookingId, idempotent = false }) => {
      const normalizedBookingId = String(bookingId || "").trim();
      if (!normalizedBookingId) return res.status(200).json(buildBookingSuccessResponse({ bookingId, idempotent }));

      if (idempotent) {
        const storedBooking = await writeClient.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: normalizedBookingId });
        if (!storedBooking?._id) return res.status(409).json({ error: "Stored booking is no longer available." });
        const replayReferralFields = await refAttr.resolveReplayReferralFields({
          client: writeClient, referralId, isInternalPaymentFinalization,
          referralCode: internalPaymentRecord?.historicalBookingReconstruction === true ||
            internalPaymentRecord?.historicalAccountingPreserved === true ? "" : referralCode,
        });
        assertBookingReplayMatches({
          booking: storedBooking, partial: true,
          requested: {
            email: resolvedEmail, packageTitle, startTimeUTC: resolvedStartTimeUTC,
            originalOrderId: isInternalPaymentFinalization && originalBooking ? originalBooking.originalOrderId || originalBooking._id : originalOrderId,
            couponCode, paymentProvider,
            ...(isInternalPaymentFinalization ? {
              grossAmount: internalPaymentRecord?.pricingSnapshot?.grossAmount,
              netAmount: internalPaymentRecord?.pricingSnapshot?.netAmount,
            } : {}),
            ...(!isInternalPaymentFinalization && packagePrice !== undefined ? { grossAmount: toMoney(packagePrice) } : {}),
            ...(paymentRecordId ? { paymentRecordId } : {}),
            paypalOrderId, razorpayOrderId, razorpayPaymentId, dodoCheckoutSessionId, dodoPaymentId, ...replayReferralFields,
          },
        });
      }

      if (isLegacyPublicCompletion) {
        const refundBooking = await writeClient.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: normalizedBookingId });
        if (refundBooking?.paymentRefundVerification?.refundStatus === "partial") {
          const refundRecord = await syncPaidPaymentRecordForBooking({ bookingId: normalizedBookingId });
          if (refundRecord?.refundState === "partial" && refundRecord.refundRequiresBookingSync === true) {
            for (const refund of refundRecord.refunds.filter((e) => e.status === "processed")) {
              await applyBookingRefund({
                client: writeClient, paymentRecord: refundRecord,
                refund: { ...refund, id: refund.providerRefundId, full: false, amount: refund.amountInSubunits / toSubunits(1, refund.currency) },
              });
            }
          }
        }
      }

      const booking = await getBookingForEmailDispatch({ bookingId: normalizedBookingId, client: writeClient });
      if (!booking?._id) return res.status(200).json(buildBookingSuccessResponse({ bookingId, idempotent }));
      const allEmailsAlreadySent = Boolean(booking.emailDispatchClientSentAt && booking.emailDispatchOwnerSentAt);
      if (!isBookingBlockingStatus(booking.status)) return respondWithBookingEmails({ booking, idempotent });

      if (deferEmailDispatchRequested && canIssueBookingEmailDispatchToken() && !allEmailsAlreadySent) {
        let patchedBooking = booking;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const patchValues = {
            emailDispatchDeferred: true, emailDispatchStatus: "pending",
            emailDispatchQueuedAt: patchedBooking.emailDispatchQueuedAt || new Date().toISOString(),
            emailDispatchLastError: patchedBooking.emailDispatchLastError === "booking_inactive" ? "booking_inactive" : "",
          };
          try {
            patchedBooking = (await writeClient.patch(patchedBooking._id).ifRevisionId(patchedBooking._rev).set(patchValues).commit()) ||
              { ...patchedBooking, ...patchValues };
            break;
          } catch (error) {
            if (Number(error?.statusCode || error?.status || 0) !== 409) throw error;
            if (attempt === 1) break;
            patchedBooking = await getBookingForEmailDispatch({ bookingId: booking._id, client: writeClient });
            if (!patchedBooking?._id) return res.status(409).json({ error: "Stored booking is no longer available." });
            if (!isBookingBlockingStatus(patchedBooking.status) ||
                (patchedBooking.emailDispatchClientSentAt && patchedBooking.emailDispatchOwnerSentAt)) {
              return respondWithBookingEmails({ booking: patchedBooking, idempotent });
            }
          }
        }
        const deferredEmailDispatch = buildDeferredEmailDispatch({ booking: patchedBooking });
        const deferredEmailDispatchToken = issueBookingEmailDispatchToken({
          bookingId: booking._id,
          email: String(patchedBooking.email || patchedBooking.payerEmail || "").trim(),
          backend: resolveStoreBackend(patchedBooking.backendOwner),
          cutoverGeneration: Number(patchedBooking.cutoverGeneration || 0),
        });
        await syncPaidPaymentRecordForBooking({
          bookingId: booking._id, emailDispatch: deferredEmailDispatch,
          emailDispatchToken: deferredEmailDispatchToken, source: idempotent ? "legacy-idempotent" : "legacy",
        });
        return res.status(200).json(buildBookingSuccessResponse({
          bookingId: booking._id, idempotent, emailDispatch: deferredEmailDispatch, emailDispatchToken: deferredEmailDispatchToken,
        }));
      }
      return respondWithBookingEmails({ booking, idempotent });
    };

    if (normalizedStatus !== "captured") {
      return res.status(400).json({
        error: paymentProvider === "free" ? "Free bookings must have status 'captured'." : "Only captured payments can create bookings.",
      });
    }
    if (paymentProvider !== "free" && !paypalOrderId && !razorpayPaymentId && !(paymentProvider === "dodo" && dodoPaymentId)) {
      return res.status(400).json({ error: "Payment verification missing. Cannot mark booking as paid without a transaction ID." });
    }

    if (isInternalPaymentFinalization && internalPaymentRecord.bookingId) {
      return await respondWithStoredBooking({ bookingId: internalPaymentRecord.bookingId, idempotent: true });
    }
    if (paymentProvider === "paypal" && paypalOrderId) {
      const existing = await writeClient.fetch(`*[_type == "booking" && paypalOrderId == $paypalOrderId][0]{_id}`, { paypalOrderId });
      if (existing?._id) return await respondWithStoredBooking({ bookingId: existing._id, idempotent: true });
    }
    if (paymentProvider === "razorpay" && razorpayPaymentId) {
      const existing = await writeClient.fetch(
        `*[_type == "booking" && razorpayPaymentId == $razorpayPaymentId && razorpayPaymentId in $paymentIds][0]{_id}`,
        { razorpayPaymentId, paymentIds: [razorpayPaymentId] }
      );
      if (existing?._id) return await respondWithStoredBooking({ bookingId: existing._id, idempotent: true });
    }
    if (paymentProvider === "dodo" && dodoPaymentId) {
      const existing = await writeClient.fetch(
        `*[_type == "booking" && paymentProvider == "dodo" && dodoPaymentId == $dodoPaymentId && dodoCheckoutSessionId == $dodoCheckoutSessionId][0]{_id}`,
        { dodoPaymentId, dodoCheckoutSessionId }
      );
      if (existing?._id) return await respondWithStoredBooking({ bookingId: existing._id, idempotent: true });
    }

    const utcDate = parseUtcDate(resolvedStartTimeUTC);
    if (!utcDate) return res.status(400).json({ error: "Missing or invalid startTimeUTC." });
    const normalizedStartTimeUTC = utcDate.toISOString();
    if (!isExactWholeMinute(normalizedStartTimeUTC)) {
      return res.status(400).json({ error: "startTimeUTC must be an exact configured minute." });
    }
    const bookingDocId = buildDeterministicBookingId({
      paymentRecordId, paymentProvider,
      providerOrderId: paypalOrderId || razorpayOrderId || dodoCheckoutSessionId,
      providerPaymentId: razorpayPaymentId || dodoPaymentId,
      idempotencyKey: bookingRequestId, originalOrderId,
      startTimeUTC: normalizedStartTimeUTC, email: resolvedEmail, couponCode,
    });
    if (paymentProvider === "free" && !isUpgrade && !isInternalPaymentFinalization) {
      const storedBooking = await writeClient.fetch(`*[_type == "booking" && _id == $id][0]{_id}`, { id: bookingDocId });
      if (!storedBooking?._id) validateBookingContact(req.body || {});
    }

    const expectedHoldId = isUpgrade ? "" : buildSlotHoldId(normalizedStartTimeUTC);
    const bookingDate = formatOwnerDateLabel(utcDate, OWNER_TZ_NAME);
    const bookingTime = formatOwnerTimeLabel(utcDate, OWNER_TZ_NAME);
    if (!bookingDate || !bookingTime) return res.status(400).json({ error: "Missing booking date/time." });

    if (!isUpgrade) {
      const settings = await getBookingSettings({ client: writeClient });
      if (!isSlotAllowedForPackage({ settings, packageTitle, startTimeUTC: normalizedStartTimeUTC }).allowed) {
        return res.status(400).json({ error: "This time is not available for the selected package." });
      }
    }

    const clientDate = resolvedDisplayDate || (resolvedLocalTimeZone ? formatInTimeZone(utcDate, resolvedLocalTimeZone, {
      weekday: "long", month: "long", day: "numeric", year: "numeric",
    }) : "");
    const clientTime = resolvedDisplayTime || (resolvedLocalTimeZone ? formatInTimeZone(utcDate, resolvedLocalTimeZone, {
      hour: "numeric", minute: "2-digit",
    }) : "");
    if (!clientDate || !clientTime) return res.status(400).json({ error: "Missing client booking date/time." });

    let holdDoc = null, fetchActiveHold = null, holdUtcIso = "";
    let slotReservationState = isUpgrade ? "upgrade" : "hold_active";
    const isCapturedPaidPayment = normalizedStatus === "captured" && ["paypal", "razorpay", "dodo"].includes(paymentProvider);

    if (!isUpgrade) {
      const existingBookings = await writeClient.fetch(
        `*[_type == "booking" && startTimeUTC == $startTimeUTC]{_id,status}`,
        { startTimeUTC: normalizedStartTimeUTC }
      );
      if ((Array.isArray(existingBookings) ? existingBookings : []).some((b) => isBookingBlockingStatus(b?.status))) {
        return res.status(409).json({ error: "This slot is already booked." });
      }
      fetchActiveHold = () => writeClient.fetch(
        `*[_type == "slotHold" && hostDate == $date && hostTime == $time
          && (!defined(phase) || phase in ["active", "payment_pending"]) && expiresAt > now()][0]`,
        { date: bookingDate, time: bookingTime }
      );
      if (!slotHoldId || !slotHoldToken) return res.status(409).json({ error: "Your slot reservation expired." });
      holdDoc = await writeClient.fetch(`*[_type == "slotHold" && _id == $id][0]`, { id: slotHoldId });
      if (!holdDoc) {
        if (slotHoldId !== expectedHoldId) return res.status(400).json({ error: "Slot hold does not match selected time." });
      } else {
        const holdUtc = parseUtcDate(holdDoc.startTimeUTC);
        holdUtcIso = holdUtc ? holdUtc.toISOString() : "";
        if ((holdUtcIso && holdUtcIso !== normalizedStartTimeUTC) ||
            (!holdUtcIso && (holdDoc.hostDate !== bookingDate || holdDoc.hostTime !== bookingTime))) {
          return res.status(400).json({ error: "Slot hold does not match selected time." });
        }
      }
    }

    const livePricing = isInternalPaymentFinalization
      ? null
      : await resolveBookingPricing({
          packageTitle, originalOrderId, referralId, referralCode, couponCode, paymentProvider,
          currency: originalOrderId ? "" : paymentProvider === "razorpay" ? getRazorpayCurrency() : paymentProvider === "paypal" ? getPayPalCurrency() : "",
          client: writeClient, upgradeContext,
        });
    const frozenPricing = internalPaymentRecord?.pricingSnapshot;
    if (isInternalPaymentFinalization && (!frozenPricing || !Number.isFinite(Number(frozenPricing.grossAmount)) || !Number.isFinite(Number(frozenPricing.netAmount)))) {
      return res.status(409).json({ error: "Frozen payment pricing is unavailable." });
    }
    const resolvedPricing = isInternalPaymentFinalization
      ? {
          couponDiscountAmount: Number(frozenPricing.couponDiscountAmount || 0),
          couponDiscountPercent: Number(frozenPricing.couponDiscountPercent || 0),
          couponDiscountType: String(frozenPricing.couponDiscountType || "").trim(),
          couponDiscountValue: Number(frozenPricing.couponDiscountValue || 0),
          couponDoc: null,
          effectiveCommissionPercent: Number(frozenPricing.commissionPercent || 0),
          effectiveDiscountAmount: Number(frozenPricing.discountAmount || 0),
          effectiveDiscountPercent: Number(frozenPricing.discountPercent || 0),
          effectiveGrossAmount: Number(frozenPricing.grossAmount || 0),
          effectiveNetAmount: Number(frozenPricing.netAmount || 0),
          effectiveReferralCode: String(frozenPricing.effectiveReferralCode || "").trim(),
          effectiveReferralId: String(frozenPricing.effectiveReferralId || "").trim(),
          commissionAmount: calculateCreatorCommission(frozenPricing).amount,
        }
      : livePricing;
    const {
      couponDiscountAmount, couponDiscountPercent, couponDiscountType, couponDiscountValue, couponDoc,
      effectiveCommissionPercent, effectiveDiscountAmount, effectiveDiscountPercent,
      effectiveGrossAmount, effectiveNetAmount, effectiveReferralCode, effectiveReferralId, commissionAmount,
    } = resolvedPricing;
    if (paymentProvider === "free" && effectiveNetAmount > 0) {
      return res.status(400).json({ error: "The server quote still requires payment." });
    }
    const resolvedCurrency = String(
      frozenPricing?.currency || resolvedPricing?.currency ||
      (paymentProvider === "paypal" ? getPayPalCurrency() : paymentProvider === "razorpay" ? getRazorpayCurrency() : "USD")
    ).trim().toUpperCase() || "USD";
    const resolvedPackagePrice = resolvedCurrency === "USD"
      ? `$${effectiveGrossAmount.toFixed(2)}`
      : `${effectiveGrossAmount.toFixed(currencyDecimals(resolvedCurrency))} ${resolvedCurrency}`;

    let verifiedPayerEmail = payerEmail;
    if (paymentProvider === "razorpay") {
      const canUseServerVerifiedCapture = Boolean(trustedPaymentFinalizeSource && paymentRecordId && razorpayOrderId && razorpayPaymentId);
      if (!razorpayOrderId || !razorpayPaymentId || (!razorpaySignature && !canUseServerVerifiedCapture)) {
        return res.status(400).json({ error: "Missing payment verification fields." });
      }
      const razorpayCredentials = resolveRazorpayCredentials();
      const hasRazorpayCreds = Boolean(razorpayCredentials.keyId && razorpayCredentials.keySecret);
      if (!hasRazorpayCreds && !isTestEnv) return res.status(500).json({ error: "Payment verification is temporarily unavailable." });
      if (hasRazorpayCreds) {
        if (razorpaySignature && !verifyRazorpaySignature({
          orderId: razorpayOrderId, paymentId: razorpayPaymentId, signature: razorpaySignature, secret: razorpayCredentials.keySecret,
        })) return res.status(400).json({ error: "Payment verification failed." });
        const verification = await verifyRazorpayPayment({
          orderId: razorpayOrderId, paymentId: razorpayPaymentId,
          expectedAmount: effectiveNetAmount, expectedCurrency: resolvedCurrency || getRazorpayCurrency(),
        });
        if (!verification.ok) {
          logSafeError("Razorpay verification rejected", { name: "PaymentVerificationError", code: verification.reason || "razorpay_verification_rejected", status: 400 });
          return res.status(400).json({ error: "Payment verification failed." });
        }
        if (isLegacyPublicCompletion && verification.refundStatus === "partial") {
          verifiedPartialRefund = {
            provider: "razorpay", refundStatus: "partial", providerPaymentId: razorpayPaymentId,
            amountRefundedInSubunits: verification.amountRefundedInSubunits, refundDetailsMissing: false, refunds: verification.refunds,
          };
        }
      }
    }

    if (paymentProvider === "paypal") {
      if (!paypalOrderId) return res.status(400).json({ error: "Missing payment verification fields." });
      const { clientId: paypalClientId, clientSecret: paypalClientSecret } = getPayPalCredentials();
      const hasPayPalCreds = Boolean(paypalClientId && paypalClientSecret);
      if (!hasPayPalCreds && !isTestEnv) return res.status(500).json({ error: "Payment verification is temporarily unavailable." });
      if (hasPayPalCreds) {
        const verification = await verifyPayPalOrder({
          orderId: paypalOrderId, expectedAmount: effectiveNetAmount, expectedCurrency: resolvedCurrency || getPayPalCurrency(),
        });
        if (!verification.ok) {
          logSafeError("PayPal verification rejected", { name: "PaymentVerificationError", code: verification.reason || "paypal_verification_rejected", status: 400 });
          return res.status(400).json({ error: "Payment verification failed." });
        }
        if (isLegacyPublicCompletion && verification.refundStatus === "partial") {
          verifiedPartialRefund = {
            provider: "paypal", refundStatus: "partial", providerPaymentId: verification.providerPaymentId,
            amountRefundedInSubunits: verification.amountRefundedInSubunits,
            refundDetailsMissing: verification.refundDetailsMissing === true, refunds: verification.refunds,
          };
        }
        if (verification.payerEmail) verifiedPayerEmail = verification.payerEmail;
      }
    }

    if (!isUpgrade) {
      const holdCheckBase = {
        token: slotHoldToken, holdId: slotHoldId, startTimeUTC: holdUtcIso || normalizedStartTimeUTC,
        holdNonce: holdDoc?.holdNonce || "", backend: resolveStoreBackend(holdDoc?.backendOwner),
        cutoverGeneration: Number(holdDoc?.cutoverGeneration || 0),
      };
      const signedHoldToken = verifyHoldToken(holdCheckBase);
      const signedExpiredHoldToken = verifyHoldToken({ ...holdCheckBase, ignoreExpiry: true });
      const activeHold = fetchActiveHold ? await fetchActiveHold() : null;
      const holdExpired = Boolean(holdDoc?.expiresAt && new Date(holdDoc.expiresAt) <= new Date());
      if (signedHoldToken) {
        slotReservationState = "hold_active";
      } else if (isCapturedPaidPayment && signedExpiredHoldToken && !activeHold && (!holdDoc || holdExpired)) {
        slotReservationState = holdDoc ? "reconciled_after_expired_hold" : "reconciled_after_missing_hold";
      } else if (holdDoc && activeHold && activeHold._id === slotHoldId) {
        return res.status(409).json({ error: "This slot is temporarily reserved by another user." });
      } else if (holdExpired || !holdDoc) {
        return res.status(409).json({ error: "Your slot reservation expired." });
      } else {
        return res.status(403).json({ error: "This slot reservation is not valid for your session." });
      }
    }

    let paymentProofClaim = null;
    let paymentRecordForLease = null;
    if (paymentProofClaimId || paymentFinalizationLeaseId) {
      if (!paymentRecordId || !paymentFinalizationLeaseId || !paymentProofClaimId) {
        return res.status(409).json({ error: "Payment finalization authorization is incomplete." });
      }
      paymentProofClaim = preparedPaymentProofClaim?._id === paymentProofClaimId
        ? preparedPaymentProofClaim
        : await writeClient.fetch(`*[_type == "paymentProofClaim" && _id == $id][0]{...}`, { id: paymentProofClaimId });
      paymentRecordForLease = internalPaymentRecord;
      const expectedOrderId = paypalOrderId || razorpayOrderId || dodoCheckoutSessionId;
      const leaseExpiresAt = new Date(paymentRecordForLease?.finalizationLeaseExpiresAt || "").getTime();
      const invalidClaim =
        !paymentProofClaim?._id ||
        paymentProofClaim.paymentRecordId !== paymentRecordId ||
        paymentProofClaim.provider !== paymentProvider ||
        paymentProofClaim.providerOrderId !== expectedOrderId ||
        ((razorpayPaymentId || dodoPaymentId) && paymentProofClaim.providerPaymentId !== (razorpayPaymentId || dodoPaymentId)) ||
        (paymentProofClaim.bookingId && paymentProofClaim.bookingId !== bookingDocId);
      const invalidLease =
        !paymentRecordForLease?._id ||
        paymentRecordForLease.provider !== paymentProvider ||
        paymentRecordForLease.status !== "finalizing" ||
        paymentRecordForLease.paymentProofClaimId !== paymentProofClaimId ||
        paymentRecordForLease.finalizationLeaseId !== paymentFinalizationLeaseId ||
        !Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now();
      if (invalidClaim || invalidLease) {
        return res.status(409).json({ error: "Payment finalization authorization is no longer valid." });
      }
    }

    const upgradeFunding = isInternalPaymentFinalization && isUpgrade
      ? await resolveCapturedUpgradeFunding({ record: internalPaymentRecord, client: writeClient })
      : null;
    let couponReservation = null;
    if (couponCode && normalizedStatus === "captured" && !preserveHistoricalAccounting) {
      if (existingCouponReservationId) {
        const redemption = await writeClient.fetch(`*[_type == "couponRedemption" && _id == $id][0]{...}`, { id: existingCouponReservationId });
        if (!redemption?._id || redemption.status !== "reserved") {
          return res.status(409).json({ error: "Coupon reservation is no longer available." });
        }
        const reservedCoupon = await writeClient.fetch(`*[_type == "coupon" && _id == $id][0]{...}`, { id: redemption.coupon?._ref || couponDoc?._id });
        couponReservation = { coupon: reservedCoupon, redemption, idempotent: true };
      } else {
        couponReservation = await reserveCouponUse({
          client: writeClient, couponCode, ownerId: paymentRecordId || bookingDocId, bookingId: bookingDocId, paymentRecordId,
        });
      }
    }

    const bookingAttributionField = await refAttr.resolveBookingAttributionField({
      isInternalPaymentFinalization, internalPaymentRecord, req, client: writeClient,
    });
    const dodoTotalAmount = Number(internalPaymentRecord?.providerPublicData?.totalAmount || effectiveNetAmount * 100) / 100;
    const bookingDocument = {
      _id: bookingDocId, _type: "booking", backendOwner, cutoverGeneration, paymentRecordId,
      ...bookingAttributionField, paymentProofClaimId, paymentFinalizationLeaseId,
      date: bookingDate, time: bookingTime, discord: resolvedDiscord, email: resolvedEmail,
      specs: resolvedSpecs, mainGame: resolvedMainGame, message: resolvedMessage,
      packageTitle, packagePrice: resolvedPackagePrice, currency: resolvedCurrency, status: normalizedStatus,
      ...(verifiedPartialRefund ? { paymentRefundVerification: verifiedPartialRefund } : {}),
      paymentProvider,
      ...(paymentProvider === "dodo" ? { paymentVerificationState: internalPaymentRecord.verificationState, dodoTotalAmount } : {}),
      dodoCheckoutSessionId, dodoPaymentId, paypalOrderId, payerEmail: verifiedPayerEmail,
      razorpayOrderId, razorpayPaymentId,
      referralCode: preserveHistoricalAccounting && effectiveReferralId ? "" : effectiveReferralCode,
      discountPercent: effectiveDiscountPercent, discountAmount: effectiveDiscountAmount,
      grossAmount: effectiveGrossAmount, netAmount: effectiveNetAmount,
      commissionPercent: effectiveCommissionPercent,
      commissionBaseAmount: calculateCreatorCommission(resolvedPricing).baseAmount,
      commissionCalculationVersion: 2, commissionAmount,
      ...(paymentProvider === "dodo" && internalPaymentRecord.refundState === "partial" ? {
        dodoOriginalCommissionAmount: commissionAmount,
        refundedAmount: Number(internalPaymentRecord.refundProcessedAmountInSubunits || 0) / 100,
        refundStatus: "partial",
        commissionAmount: calculateCreatorCommission(resolvedPricing, {
          paidAmount: dodoTotalAmount,
          refundedAmount: Number(internalPaymentRecord.refundProcessedAmountInSubunits || 0) / 100,
        }).amount,
      } : {}),
      hostDate: bookingDate, hostTime: bookingTime, hostTimeZone: OWNER_TZ_NAME,
      localTimeZone: resolvedLocalTimeZone, localTimeLabel: clientTime,
      startTimeUTC: normalizedStartTimeUTC, displayDate: clientDate, displayTime: clientTime, slotReservationState,
      ...(isInternalPaymentFinalization && emailDispatchAlreadyComplete ? {
        emailDispatchStatus: "sent", emailDispatchDeferred: false,
        emailDispatchClientSentAt: emailDispatchCompletedAt || new Date().toISOString(),
        emailDispatchOwnerSentAt: emailDispatchCompletedAt || new Date().toISOString(),
      } : {}),
      ...(originalOrderId ? { originalOrderId: upgradeFunding?.rootOrderId || upgradeContext?.rootOrderId || originalOrderId } : {}),
      ...(couponCode ? { couponCode, couponDiscountPercent, couponDiscountAmount, couponDiscountType, couponDiscountValue } : {}),
      ...(effectiveReferralId ? { referral: { _type: "reference", _ref: effectiveReferralId } } : {}),
    };

    const committed = await commitBookingTransaction({
      client: writeClient, booking: bookingDocument, idempotencyKey: bookingRequestId,
      slot: isUpgrade ? null : { startTimeUTC: normalizedStartTimeUTC },
      hold: holdDoc, couponReservation,
      referralId: normalizedStatus === "captured" && !preserveHistoricalAccounting ? effectiveReferralId || "" : "",
      paymentProofClaim,
      paymentRecordMutation: paymentRecordForLease ? {
        id: paymentRecordForLease._id, revision: paymentRecordForLease._rev,
        set: { status: PAYMENT_STATUS_BOOKED, bookingId: bookingDocument._id, finalizationLeaseId: "", finalizationLeaseExpiresAt: "", recoveryReason: "" },
      } : null,
      creditSources: upgradeFunding?.creditSources || [],
      upgradeLockToCreate: upgradeFunding?.upgradeLockToCreate,
      allowMissingHold: ["reconciled_after_expired_hold", "reconciled_after_missing_hold"].includes(slotReservationState),
    });

    return await respondWithStoredBooking({ bookingId: committed.bookingId, idempotent: committed.idempotent });
  } catch (err) {
    const status = Number(err?.status) || 500;
    logSafeError("Booking creation failed", err);
    const codeField = refAttr.isExposedBookingErrorCode(status, err?.code) ? { code: err.code } : {};
    return res.status(status).json({ error: status < 500 ? (err?.message || "Server error") : "Booking could not be completed.", ...codeField });
  }
}
