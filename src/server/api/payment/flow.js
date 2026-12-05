import { buildBrowserCompletionBody } from "./bookingSummary.js";
import { buildLockedSessionPayload as buildLockedSession, buildProviderPayloadForRecord as buildProviderPayloadFromRecord, buildStatusLockExtension, buildUpgradeLockConflictError } from "./lockedSession.js";
import {
  ALL_PENDING_AND_PARTIAL_DODO_STATES,
  computePaymentRecoveryFlags,
  hasExplicitOwnerReview,
  hasKnownCaptureRecord,
  hasPreservedOwnerReview,
  hasVerifiedReversal,
  isPendingDodoStateBlockingRelease,
  isCleanupPending,
  isCompletedTerminalOutcome,
  isManualReviewRequired,
  isUpgradeCreditReviewRecord as isUpgradeCreditReview,
  isWebhookLateWatchRecovery,
} from "./paymentRecoveryState.js";
import { ACTIVE_OR_PARTIAL_DODO_STATES, normalizePaymentFailureCount, PARTIAL_CAPTURE_DODO_STATES } from "./paymentFailureReason.js";
import {
  escalateDodoMismatchToOwnerReview,
  persistDodoInspectionEvidence,
  resumeExhaustedDodoRecord,
  resumeParkedDodoCaptureChecks,
  vetoDodoPendingCleanup,
} from "./dodoInspectionGuard.js";
import {
  commitDodoCancellationOutcome,
  commitDodoFailureOutcome,
  guardDodoCheckoutReuse,
  handleDodoCancelInspection,
  handleExhaustedCleanupWatchDeadline,
} from "./dodoFailureOutcome.js";
import { resolveCompatibleQuoteFingerprint, resolveQuoteRequestCurrency, validateUpgradeQuoteProvider } from "./quoteCompatibility.js";
import { commitAtomicDodoRequiresPaymentMethodCancel } from "./dodoCancel.js";
import envValue from "../../supabase/envValue.cjs";
import { calculateCreatorCommission, originalBookingCommission } from "../../referrals/commissionMoney.js";
import { isDisputeLost, isUnresolvedDispute, resolveDisputeReferralAccounting } from "../../referrals/disputeAccounting.js";
const { resolveStoreBackend, outsideSetting } = envValue;
import {
  createDodoCheckout,
  dodoLookupFailure,
  inspectDodoCheckout,
  isDodoObject,
  retrieveDodoPayment,
  retrieveDodoRefund,
  settledDodoPaymentState,
  validateDodoPayment,
  validateDodoReversalDetails,
  verifyDodoCapture,
  unwrapDodoWebhook,
} from "./dodoProvider.js";
import {
  observedProviderState,
  recordProviderPaymentState,
  refreshOwnerReviewDodoStates,
  unconfirmedProviderState,
} from "./providerPaymentState.js";
import crypto from "crypto";
import { sanitizeSalesAttribution } from "../../../lib/salesAttribution.ts";
import * as refAttr from "../ref/validateRefAttribution.js";
import * as retryFlow from "./startPrePricingRetry.js";
const { buildQuotePayload, buildQuotePayloadFromSnapshot } = retryFlow;
import { validateBookingContact } from "../../../lib/bookingContactValidation.js";
import { buildSalesReceipt } from "./salesReceipt.ts";
import { getSafeErrorCode, logSafeError } from "../../safeErrorLog.js";
import { authorizeCronRequest } from "../cronAuth.js";
import createBookingHandler from "../ref/createBooking.js";
import { createCommerceWriteClient } from "../ref/documentStore.js";
import { resolveCapturedUpgradeFunding, resolvePaymentQuote } from "../ref/pricing.js";
import { resolvePaymentCurrency } from "../ref/bookingRefunds.js";
import {
  freezeUpgradeIntent,
  verifyUpgradeIntentToken,
} from "../ref/upgradeIntentToken.js";
import { getBookingSettings, isSlotAllowedForPackage } from "../../booking/slotPolicy.js";
import { issueHoldToken, verifyHoldToken } from "../../booking/holdToken.js";
import { isBookingBlockingStatus } from "../../booking/bookingStatus.js";
import providerConfig from "./providerConfig.js";
import { assertRazorpayAmountIncrement, createPayPalOrder, createRazorpayOrder, getPayPalCurrency, getPayPalRefundCaptureId, getRazorpayCurrency, inspectPayPalCapture, inspectPayPalDispute, inspectPayPalOrder, inspectRazorpayOrder, inspectRazorpayPayment, parseMoneySubunits, toSubunits, verifyPayPalOrder, verifyPayPalWebhookSignature, verifyRazorpayPayment, verifyRazorpaySignature, verifyRazorpayWebhookSignature, getRazorpayWebhookSignatureFailure } from "./providerClients.js";
import {
  createPaymentAccessToken,
  isPaymentAccessTokenRecordMatch,
  isWithinPaymentAccessRecoveryWindow,
  verifyPaymentAccessToken,
} from "./accessToken.js";
import {
  buildBookingSeedKey,
  buildPaymentProofClaimId,
  buildPaymentProviderIdempotencyKey,
  buildPricingFingerprint,
  buildQuoteFingerprint,
  buildPaymentRecordEvent,
  buildPaymentRecordId,
  buildPaymentSessionRecordId,
  buildPaymentSessionScope,
  buildPaymentStartClaimId,
  buildPaymentUpgradeLockId,
  buildWebhookReceiptId,
  findPaymentRecordByProviderData,
  getPaymentHoldExpiryIso,
  getNextPaymentRecoveryAt,
  getPaymentRecordById,
  HOLD_PHASE_HOLDING,
  HOLD_PHASE_PAYMENT_PENDING,
  isPaymentPendingStatus,
  isPaymentTerminalStatus,
  mergePaymentRecordEvents,
  PAYMENT_HOLD_MINUTES,
  PAYMENT_RECOVERY_MINUTES,
  PAYMENT_RECORD_TYPE,
  PAYMENT_PROOF_CLAIM_TYPE,
  PAYMENT_START_CLAIM_TYPE,
  PAYMENT_UPGRADE_LOCK_TYPE,
  PAYMENT_WEBHOOK_RECEIPT_TYPE,
  PAYMENT_STATUS_ABANDONED,
  PAYMENT_STATUS_BOOKED,
  PAYMENT_STATUS_CAPTURED_CLIENT,
  PAYMENT_STATUS_CAPTURED_WEBHOOK,
  PAYMENT_STATUS_EMAIL_PARTIAL,
  PAYMENT_STATUS_FAILED,
  PAYMENT_STATUS_FINALIZING,
  PAYMENT_STATUS_NEEDS_RECOVERY,
  PAYMENT_STATUS_REFUNDED,
  PAYMENT_STATUS_STARTED,
} from "./paymentRecord.js";
import { selectPaymentAuthority, resolveWebhookBackend, createPaymentBackendClient } from "./backend.js";
import { resolveSupabaseRuntimePolicy } from "../../supabase/runtime.js";
import {
  buildWatchFailureState,
  boundToWatchDeadline,
  dodoCleanupAllowedGroq,
  exhaustedCleanupWatchActiveGroq,
  exhaustedLiveDodoStateGroq,
  exhaustedLiveDodoStateNeedsResume,
  exhaustedPendingCleanupGroq,
  exhaustedPendingCleanupNeedsResume,
  exhaustedResumeDueGroq,
  exhaustedWatchQuery,
  hasActiveLateCaptureWatch,
  hasKnownCapture,
  hasObservedCapture,
  holdLostToPayment,
  holdCapturedReleaseForReview,
  isCleanupPendingGroq,
  isExhaustedCleanupWatchActive,
  isExhaustedWatch,
  isTransientVerificationFailure,
  RECOVERY_RECORDS_GROQ,
  recordCapturedProviderState,
  RESUMABLE_WATCH_REASONS,
  webhookFinalizationResult,
} from "./lateCaptureRecovery.js";

import { getBookingForEmailDispatch, isBookingEmailSuppressed, isEmailDeliveryUnknown } from "../ref/bookingEmails.js";

export { authorizeCronRequest };

const { resolveDodoProductId, resolvePaymentProviders, resolveServerPaymentSessionsEnabled } =
  providerConfig;

const FINALIZATION_LEASE_SECONDS = 90;
const WEBHOOK_LEASE_SECONDS = 120;
const LATE_CAPTURE_WATCH_HOURS = 24;

const normalizeObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

const nowIso = () => new Date().toISOString();

const getDodoCaptureAmountUpdates = (record, { totalAmount, taxAmount }) => {
  const updates = {};
  for (const [field, amount] of Object.entries({ totalAmount, taxAmount })) {
    const previous = record.providerPublicData?.[field];
    if (!Number.isSafeInteger(amount) || amount < 0 || previous === amount) continue;
    if (Number.isSafeInteger(previous)) {
      const name = field === "taxAmount" ? "tax" : "total";
      logSafeError(`Dodo capture ${name} changed: ${record._id}`, Object.assign(new Error(), {
        code: `dodo_capture_${name}_changed`,
      }));
    }
    updates[field] = amount;
  }
  return updates;
};

const buildRecoveryFailureState = (record) => {
  const normalizeCount = (value) => {
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  };
  const recoveryAttemptCount = Math.min(12, normalizeCount(record.recoveryAttemptCount) + 1);
  const recoveryFailureCount = Math.min(12, normalizeCount(record.recoveryFailureCount) + 1);
  const stopped = recoveryFailureCount >= 12;
  if (stopped && isFutureIso(record.lateCaptureWatchUntil)) {
    return buildWatchFailureState({ recoveryAttemptCount, recoveryFailureCount });
  }
  return {
    recoveryAttemptCount,
    recoveryFailureCount,
    reconciliationRecoveryTerminal: stopped,
    nextRecoveryAt: stopped ? "9999-12-31T23:59:59.999Z" : getNextPaymentRecoveryAt(recoveryFailureCount),
  };
};

const buildRecoveryCompletionState = (record) => ({
  recoveryFailureCount: 0,
  reconciliationRecoveryTerminal: record.providerRefundDetailsMissing === true,
});

const logRecoveryExhaustion = (record, values) => {
  if (values.reconciliationRecoveryTerminal === true &&
      values.recoveryFailureCount === 12 && record.reconciliationRecoveryTerminal !== true) {
    logSafeError(`Payment recovery requires owner review: ${record._id}`, Object.assign(new Error(), {
      code: "payment_recovery_attempts_exhausted",
    }));
  }
};

const getFutureIso = (seconds) =>
  new Date(Date.now() + Math.max(1, Number(seconds) || 1) * 1000).toISOString();

const isConflictError = (error) =>
  Number(error?.statusCode || error?.status || 0) === 409;

const isFutureIso = (value) => {
  const timestamp = new Date(value || "").getTime();
  return Number.isFinite(timestamp) && timestamp > Date.now();
};

const fromSubunits = (value, currency = "USD") => {
  const factor = toSubunits(1, currency);
  return Number(value || 0) / factor;
};

const isLegacyCheckoutCompatibilityOpen = () => {
  const deadline = String(process.env.PAYMENT_LEGACY_CHECKOUT_UNTIL || "").trim();
  return !!deadline && isFutureIso(deadline);
};

const loadBookingRefundHandler = async () => {
  try {
    const module = await import("../ref/bookingRefunds.js");
    return module.applyBookingRefund || module.applyFullPaymentRefund || null;
  } catch (error) {
    if (String(error?.code || "") === "MODULE_NOT_FOUND") return null;
    throw error;
  }
};

const loadRequiresRescheduleHandler = async () => {
  try {
    const module = await import("../ref/bookingCommit.js");
    return module.createRequiresRescheduleBooking || null;
  } catch (error) {
    if (String(error?.code || "") === "MODULE_NOT_FOUND") return null;
    throw error;
  }
};

const loadCouponReservationHandlers = async () => {
  try {
    const module = await import("../ref/couponReservations.js");
    return {
      prepareCouponReservation: module.prepareCouponReservation || null,
      appendCouponReservation: module.appendCouponReservation || null,
      prepareCouponRelease: module.prepareCouponRelease || null,
      appendCouponRelease: module.appendCouponRelease || null,
      releaseCouponReservation: module.releaseCouponReservation || null,
    };
  } catch (error) {
    if (String(error?.code || "") === "MODULE_NOT_FOUND") return {};
    throw error;
  }
};

const loadRescheduleNotificationHandler = async () => {
  try {
    const module = await import("../ref/bookingEmails.js");
    return module.dispatchRescheduleNotifications || null;
  } catch (error) {
    if (String(error?.code || "") === "MODULE_NOT_FOUND") return null;
    throw error;
  }
};

const buildRefreshedHoldBody = (record = {}) => {
  const hold = normalizeObject(record.holdSnapshot);
  if (!String(hold.slotHoldId || "").trim()) return null;
  return {
    slotHoldId: String(hold.slotHoldId || "").trim(),
    slotHoldToken: String(hold.slotHoldToken || "").trim(),
    slotHoldExpiresAt: String(hold.slotHoldExpiresAt || "").trim(),
    phase: String(hold.phase || HOLD_PHASE_PAYMENT_PENDING).trim(),
  };
};

const createMemoryResponse = () => {
  const state = {
    statusCode: 200,
    body: null,
    headers: {},
  };

  return {
    status(code) {
      state.statusCode = Number(code) || 200;
      return this;
    },
    json(payload) {
      state.body = payload;
      return payload;
    },
    send(payload) {
      state.body = payload;
      return payload;
    },
    end(payload) {
      state.body = payload;
      return payload;
    },
    setHeader(name, value) {
      state.headers[String(name || "").toLowerCase()] = value;
      return this;
    },
    getHeader(name) {
      return state.headers[String(name || "").toLowerCase()];
    },
    __state: state,
  };
};

const invokeCreateBooking = async (payload, internalContext = {}) => {
  const req = {
    method: "POST",
    body: payload,
    headers: {},
    internalContext,
  };
  const res = createMemoryResponse();
  await createBookingHandler(req, res);
  return {
    status: res.__state.statusCode,
    body: normalizeObject(res.__state.body),
  };
};

const sanitizeBookingPayload = (payload = {}) => {
  const normalized = normalizeObject(payload);
  const cleanAttribution = sanitizeSalesAttribution(normalized.salesAttribution);
  const sanitized = {
    ...normalized,
    packageTitle: String(normalized.packageTitle || "").trim(),
    originalOrderId: String(normalized.originalOrderId || "").trim(),
    startTimeUTC: String(normalized.startTimeUTC || "").trim(),
    email: String(normalized.email || "").trim(),
    localTimeZone: String(normalized.localTimeZone || "").trim(),
    displayDate: String(normalized.displayDate || "").trim(),
    displayTime: String(normalized.displayTime || "").trim(),
    referralId: String(normalized.referralId || "").trim(),
    referralCode: String(normalized.referralCode || "").trim(),
    couponCode: String(normalized.couponCode || "").trim(),
    slotHoldId: String(normalized.slotHoldId || "").trim(),
    slotHoldToken: String(normalized.slotHoldToken || "").trim(),
    slotHoldExpiresAt: String(normalized.slotHoldExpiresAt || "").trim(),
  };
  if (cleanAttribution) sanitized.salesAttribution = cleanAttribution;
  else delete sanitized.salesAttribution;
  return sanitized;
};

const sanitizeProviderFinalizeData = (payload = {}) => {
  const normalized = normalizeObject(payload);
  return {
    dodoCheckoutSessionId: String(normalized.dodoCheckoutSessionId || "").trim(),
    dodoPaymentId: String(normalized.dodoPaymentId || "").trim(),
    paypalOrderId: String(normalized.paypalOrderId || "").trim(),
    paypalPaymentId: String(normalized.paypalPaymentId || "").trim(),
    payerEmail: String(normalized.payerEmail || "").trim(),
    razorpayOrderId: String(normalized.razorpayOrderId || "").trim(),
    razorpayPaymentId: String(normalized.razorpayPaymentId || "").trim(),
    razorpaySignature: String(normalized.razorpaySignature || "").trim(),
  };
};

const getLegacySuccessStatus = (emailDispatch = {}) =>
  emailDispatch?.allSent === false
    ? PAYMENT_STATUS_EMAIL_PARTIAL
    : PAYMENT_STATUS_BOOKED;

const isEmailDispatchComplete = (emailDispatch = {}) => {
  const dispatch = normalizeObject(emailDispatch);
  if (isBookingEmailSuppressed(dispatch)) return false;
  if (dispatch.allSent === true &&
      (dispatch.client?.sent === undefined || dispatch.client.sent === true) &&
      (dispatch.owner?.sent === undefined || dispatch.owner.sent === true)) return true;
  return dispatch.client?.sent === true && dispatch.owner?.sent === true;
};

const shouldRetryEmailPartialDispatch = ({ record, source = "", booking = null }) => {
  const status = String(record?.status || "").trim().toLowerCase();
  if (record?.requiresReschedule === true || record?.emailDeliveryReviewRequired === true) return false;
  if (isBookingEmailSuppressed(record?.emailDispatch) && (!booking || !isBookingBlockingStatus(booking.status))) return false;
  const emailRecoveryPending =
    status === PAYMENT_STATUS_EMAIL_PARTIAL ||
    (status === PAYMENT_STATUS_BOOKED && record?.emailDispatchRequired === true);
  if (!emailRecoveryPending) return false;
  if (String(source || "").trim().toLowerCase() === "client") return false;
  return !isEmailDispatchComplete(record?.emailDispatch);
};

const getHoldById = async (client, holdId) => {
  if (!holdId) return null;
  return client.fetch(`*[_type == "slotHold" && _id == $id][0]`, { id: holdId });
};

const resolveHoldSlot = async ({ client, bookingPayload }) => {
  const settings = await getBookingSettings({ client });
  return isSlotAllowedForPackage({
    settings,
    packageTitle: bookingPayload.packageTitle,
    startTimeUTC: bookingPayload.startTimeUTC,
  });
};

const assertStartableHold = async ({ client, bookingPayload }) => {
  if (bookingPayload.originalOrderId) {
    return {
      holdDoc: null,
      hostDate: "",
      hostTime: "",
    };
  }

  if (!bookingPayload.slotHoldId || !bookingPayload.slotHoldToken) {
    const error = new Error("Your slot reservation expired.");
    error.status = 409;
    throw error;
  }

  const holdDoc = await getHoldById(client, bookingPayload.slotHoldId);
  if (!holdDoc) {
    const error = new Error("Your slot reservation expired.");
    error.status = 409;
    throw error;
  }

  if (
    holdDoc.expiresAt &&
    new Date(holdDoc.expiresAt).getTime() <= Date.now() &&
    String(holdDoc.phase || HOLD_PHASE_HOLDING) !== HOLD_PHASE_PAYMENT_PENDING
  ) {
    const error = new Error("Your slot reservation expired.");
    error.status = 409;
    throw error;
  }

  const validToken = verifyHoldToken({
    token: bookingPayload.slotHoldToken,
    holdId: bookingPayload.slotHoldId,
    startTimeUTC: holdDoc.startTimeUTC || bookingPayload.startTimeUTC,
    holdNonce: holdDoc.holdNonce || "",
    backend: resolveStoreBackend(holdDoc.backendOwner),
    cutoverGeneration: Number(holdDoc.cutoverGeneration || 0),
  });

  if (!validToken) {
    const error = new Error("This slot reservation is not valid for your session.");
    error.status = 403;
    throw error;
  }

  const slotAllowance = await resolveHoldSlot({ client, bookingPayload });
  if (!slotAllowance.allowed) {
    const error = new Error("The selected slot is not available for this package.");
    error.status = 400;
    throw error;
  }

  if (
    holdDoc.startTimeUTC &&
    String(holdDoc.startTimeUTC) !== String(bookingPayload.startTimeUTC)
  ) {
    const error = new Error("Slot hold does not match selected time.");
    error.status = 400;
    throw error;
  }

  return {
    holdDoc,
    hostDate: slotAllowance.hostDate,
    hostTime: slotAllowance.hostTime,
  };
};

const buildPricingSnapshot = (quote = {}, currency = "USD") => ({
  currency,
  grossAmount: Number(quote.effectiveGrossAmount || 0),
  discountAmount: Number(quote.effectiveDiscountAmount || 0),
  discountPercent: Number(quote.effectiveDiscountPercent || 0),
  netAmount: Number(quote.effectiveNetAmount || 0),
  referralDiscountAmount: Number(quote.referralDiscountAmount || 0),
  referralDiscountPercent: Number(quote.referralDiscountPercent || 0),
  commissionPercent: Number(quote.effectiveCommissionPercent || 0),
  commissionAmount: Number(quote.commissionAmount || 0),
  couponDiscountPercent: Number(quote.couponDiscountPercent || 0),
  couponDiscountAmount: Number(quote.couponDiscountAmount || 0),
  couponDiscountType: String(quote.couponDiscountType || "").trim(),
  couponDiscountValue: Number(quote.couponDiscountValue || 0),
  canCombineWithReferral: quote.canCombineWithReferral === true,
  effectiveReferralCode: String(quote.effectiveReferralCode || "").trim(),
  effectiveReferralId: String(quote.effectiveReferralId || "").trim(),
});

const buildRecordPricingFingerprint = ({
  provider = "",
  bookingPayload,
  quote,
  currency = "",
}) =>
  buildPricingFingerprint({
    provider,
    packageTitle: bookingPayload?.packageTitle || "",
    originalOrderId: bookingPayload?.originalOrderId || "",
    startTimeUTC: bookingPayload?.startTimeUTC || "",
    email: bookingPayload?.email || "",
    grossAmount: Number(quote?.effectiveGrossAmount || 0),
    netAmount:
      String(provider || "").trim().toLowerCase() === "free"
        ? 0
        : Number(quote?.effectiveNetAmount || 0),
    discountAmount: Number(quote?.effectiveDiscountAmount || 0),
    referralId: String(quote?.effectiveReferralId || "").trim(),
    referralCode: String(quote?.effectiveReferralCode || "").trim(),
    couponCode: bookingPayload?.couponCode || "",
    currency:
      String(currency || "").trim().toUpperCase() ||
      (String(provider || "").trim().toLowerCase() === "paypal"
        ? getPayPalCurrency()
        : getRazorpayCurrency()),
  });

const getPublicRecoveryMessage = (record = {}) => {
  const status = String(record.status || "").trim().toLowerCase();
  if (isUpgradeCreditReview(record) && record.recoveryReason === "upgrade_credit_changed_after_quote") {
    return "Your payment was received. Roo Industries will contact you about your upgrade.";
  }
  if (hasPreservedOwnerReview(record) || (record.reconciliationRecoveryTerminal === true && isManualReviewRequired(record))) {
    return "This payment requires manual review. Please contact Roo Industries.";
  }
  if (status === PAYMENT_STATUS_REFUNDED) {
    return "This payment has been refunded.";
  }
  if (record.dodoDisputeActive === true) {
    return "This payment is under dispute. Please contact Roo Industries before proceeding.";
  }
  if (isManualReviewRequired(record)) {
    return "This payment requires manual review. Please contact Roo Industries.";
  }
  if (record.requiresReschedule === true) {
    return "Your payment is safe, but the original time needs to be rescheduled. Roo Industries will contact you.";
  }
  if (status === PAYMENT_STATUS_NEEDS_RECOVERY || status === PAYMENT_STATUS_FINALIZING || isCleanupPending(record)) {
    return "Payment confirmation is taking longer than expected. Please keep this session and try the status check again shortly.";
  }
  if (status === PAYMENT_STATUS_ABANDONED) {
    return "This payment session was released and is no longer payable.";
  }
  if (status === PAYMENT_STATUS_FAILED) {
    return String(record.paymentFailureMessage || "").trim() || "Payment could not be completed.";
  }
  return "";
};

const buildPublicEmailDispatch = (dispatch = {}) => ({
  allSent: dispatch?.allSent === true,
  client: { sent: dispatch?.client?.sent === true },
  owner: { sent: dispatch?.owner?.sent === true },
});

const buildPublicFailure = ({
  error,
  fallbackStatus = 500,
  fallbackMessage = "Payment service is temporarily unavailable.",
}) => {
  const suppliedStatus = Number(error?.status || 0);
  const httpStatus =
    suppliedStatus >= 400 && suppliedStatus <= 599
      ? suppliedStatus
      : fallbackStatus;
  const clientError = httpStatus >= 400 && httpStatus < 500;
  const normalizedCode = String(error?.code || "").trim();
  const publicServerCode =
    /^(paypal|razorpay|provider)_[a-z0-9_:-]{1,70}$/i.test(normalizedCode) &&
    !/(credential|secret|internal)/i.test(normalizedCode);
  return {
    httpStatus,
    body: {
      ok: false,
      error:
        clientError && String(error?.message || "").trim()
          ? error.message
          : fallbackMessage,
      ...((clientError || publicServerCode) && normalizedCode
        ? { code: normalizedCode }
        : {}),
      ...(clientError && error?.claimedSession ? { claimedSession: error.claimedSession } : {}),
      ...(clientError && error?.completedUpgrade ? { completedUpgrade: error.completedUpgrade } : {}),
      ...(clientError && error?.lockedSession ? { lockedSession: error.lockedSession } : {}),
    },
  };
};

const buildPublicStatusBody = (record = {}, { includeRefreshedHold = false } = {}) => {
  const status = String(record.status || "").trim();
  const isDodoFailed = status.toLowerCase() === PAYMENT_STATUS_FAILED && record.provider === "dodo";
  const snap = includeRefreshedHold
    ? (record?.refreshedHoldSnapshot?.slotHoldId ? record.refreshedHoldSnapshot : record?.cancelledHoldSnapshot?.slotHoldId ? record.cancelledHoldSnapshot : null)
    : null;
  const refreshedHold = snap?.slotHoldId && snap?.slotHoldToken && isFutureIso(snap.slotHoldExpiresAt)
    ? { refreshedHold: { slotHoldId: String(snap.slotHoldId), slotHoldToken: String(snap.slotHoldToken), slotHoldExpiresAt: String(snap.slotHoldExpiresAt), phase: String(snap.phase || "active") } }
    : {};
  return {
    ok: true,
    status,
    provider: String(record.provider || "").trim(),
    providerPaymentState: String(record.providerPaymentState || "").trim(),
    bookingId: String(record.bookingId || "").trim(),
    recoveryReason: getPublicRecoveryMessage(record),
    nextRecoveryAt: record.reconciliationRecoveryTerminal === true ? "" : String(record.nextRecoveryAt || "").trim(),
    sessionExpiresAt: String(record?.holdSnapshot?.slotHoldExpiresAt || record.sessionExpiresAt || "").trim(),
    refundState: String(record.refundState || "").trim(),
    refundRequiresBookingSync: record.refundRequiresBookingSync === true,
    emailDispatch: buildPublicEmailDispatch(record.emailDispatch),
    emailDispatchToken: String(record.emailDispatchToken || "").trim(),
    analyticsReceipt: buildSalesReceipt(record),
    ...computePaymentRecoveryFlags(record),
    attemptStarted: Boolean(record.providerPaymentId || record.providerPaymentState || record.dodoAttemptObserved === true),
    ...(isDodoFailed ? {
      paymentFailureCode: String(record.paymentFailureCode || "").trim(),
      paymentFailureMessage: String(record.paymentFailureMessage || "").trim(),
      holdRetained: record.holdRetained === true,
      slotReleased: record.slotReleased === true,
      retriesRemaining: normalizePaymentFailureCount(record.retriesRemaining),
    } : {}),
    ...refreshedHold,
  };
};

const buildUpgradeCreditReviewResult = (record) => {
  const unverified = record.recoveryReason === "upgrade_credit_unverified";
  return {
    ok: !unverified,
    httpStatus: unverified ? 409 : 200,
    paymentRecord: record,
    response: {
      ...buildPublicStatusBody(record),
      ...(unverified ? {
        ok: false,
        code: "upgrade_credit_unverified",
        error: "Please contact us to upgrade this booking. The original payment and refund amounts could not be verified.",
      } : {}),
    },
  };
};

const resolvePaymentRecordSuccessStatus = (emailDispatch = {}) =>
  emailDispatch?.allSent === false
    ? PAYMENT_STATUS_EMAIL_PARTIAL
    : PAYMENT_STATUS_BOOKED;

const resolvePaymentAccessTtlSeconds = () =>
  Math.min(
    (PAYMENT_HOLD_MINUTES + PAYMENT_RECOVERY_MINUTES) * 60,
    24 * 60 * 60
  );

const issuePaymentAccessTokenForRecord = (record = {}) =>
  createPaymentAccessToken({
    paymentRecordId: record._id,
    provider: record.provider,
    pricingFingerprint: record.pricingFingerprint,
    backend: record.backendOwner,
    cutoverGeneration: Number(record.cutoverGeneration || 0),
    expirySeconds: resolvePaymentAccessTtlSeconds(),
  });

const buildLockedSessionPayload = (record = {}, quoteCompatibility = null) =>
  buildLockedSession({ record, issueToken: issuePaymentAccessTokenForRecord, buildQuoteFromSnapshot: buildQuotePayloadFromSnapshot, quoteCompatibility });

const isTrustedRecoverySource = (source = "") =>
  source === "client" || source === "webhook" || source === "reconcile";

const canFinalizeAbandonedRecord = ({ status = "", source = "" }) =>
  [PAYMENT_STATUS_ABANDONED, PAYMENT_STATUS_FAILED].includes(String(status || "").trim().toLowerCase()) &&
  isTrustedRecoverySource(String(source || "").trim().toLowerCase());

const getLegacyBookingByProviderData = async ({
  client,
  provider = "",
  providerOrderId = "",
  providerPaymentId = "",
}) => {
  const normalizedProvider = String(provider || "").trim().toLowerCase();
  if (normalizedProvider === "paypal" && providerOrderId) {
    return client.fetch(
      `*[_type == "booking" && paypalOrderId == $paypalOrderId][0]`,
      { paypalOrderId: providerOrderId }
    );
  }

  if (normalizedProvider === "razorpay" && providerPaymentId) {
    return client.fetch(
      `*[_type == "booking" && razorpayPaymentId == $razorpayPaymentId][0]`,
      { razorpayPaymentId: providerPaymentId }
    );
  }

  if (normalizedProvider === "razorpay" && providerOrderId) {
    return client.fetch(
      `*[_type == "booking" && razorpayOrderId == $razorpayOrderId][0]`,
      { razorpayOrderId: providerOrderId }
    );
  }

  return null;
};

const buildEmailDispatchFromBooking = (booking = {}) => {
  const clientSent = !!booking.emailDispatchClientSentAt;
  const ownerSent = !!booking.emailDispatchOwnerSentAt;

  return {
    deliveryEnabled: true,
    deferred: !!booking.emailDispatchDeferred,
    client: {
      attempted:
        clientSent ||
        !!String(booking.emailDispatchStatus || "").trim(),
      sent: clientSent,
      skippedReason: clientSent ? "already_sent" : "",
    },
    owner: {
      attempted:
        ownerSent ||
        !!String(booking.emailDispatchStatus || "").trim(),
      sent: ownerSent,
      skippedReason: ownerSent ? "already_sent" : "",
    },
    allSent: clientSent && ownerSent,
  };
};

const mirrorLegacyBookingToPaymentRecord = async ({
  client,
  provider = "",
  providerOrderId = "",
  providerPaymentId = "",
  payerEmail = "",
  booking,
  source = "legacy",
  eventType = "",
  backendOwner = "supabase",
  cutoverGeneration = 0,
}) => {
  if (!booking?._id) return null;

  const normalizedProvider = String(provider || booking.paymentProvider || "")
    .trim()
    .toLowerCase();
  if (normalizedProvider !== "paypal" && normalizedProvider !== "razorpay") {
    return null;
  }
  const refunded = String(booking.status || "").trim().toLowerCase() === "refunded" ||
    String(booking.refundStatus || "").trim().toLowerCase() === "full";
  let currency;

  const bookingSeedKey = buildBookingSeedKey({
    provider: normalizedProvider,
    packageTitle: booking.packageTitle || "",
    originalOrderId: booking.originalOrderId || "",
    startTimeUTC: booking.startTimeUTC || "",
    email: booking.email || booking.payerEmail || "",
  });
  const emailDispatch = buildEmailDispatchFromBooking(booking);
  const status = refunded ? PAYMENT_STATUS_REFUNDED : resolvePaymentRecordSuccessStatus(emailDispatch);
  const paymentRecordId = buildPaymentRecordId({
    provider: normalizedProvider,
    providerOrderId:
      providerOrderId ||
      booking.paypalOrderId ||
      booking.razorpayOrderId ||
      "",
    providerPaymentId:
      providerPaymentId || booking.razorpayPaymentId || "",
    bookingSeedKey,
  });
  const existing = await getPaymentRecordById(client, paymentRecordId);
  try {
    currency = resolvePaymentCurrency(existing || {}, { booking,
      fallback: normalizedProvider === "paypal" ? getPayPalCurrency() : getRazorpayCurrency() });
  } catch {
    return null;
  }
  const pricingFingerprint = buildPricingFingerprint({
    provider: normalizedProvider,
    packageTitle: booking.packageTitle || "",
    originalOrderId: booking.originalOrderId || "",
    startTimeUTC: booking.startTimeUTC || "",
    email: booking.email || booking.payerEmail || "",
    grossAmount: Number(booking.grossAmount || booking.packagePrice || 0),
    netAmount: Number(booking.netAmount || booking.packagePrice || 0),
    discountAmount: Number(booking.discountAmount || 0),
    referralCode: booking.referralCode || "",
    couponCode: booking.couponCode || "",
    currency,
  });
  const refundedAmount = parseMoneySubunits(booking.refundedAmount, currency);
  const paidAmount = parseMoneySubunits(booking.netAmount ?? booking.packagePrice, currency);
  if (refunded && (!refundedAmount || refundedAmount !== paidAmount)) return null;

  const now = nowIso();
  const event = buildPaymentRecordEvent({
    status,
    source,
    reason: eventType ? "legacy_booking_mirrored_from_webhook" : "",
    data: {
      bookingId: booking._id,
      providerOrderId:
        providerOrderId ||
        booking.paypalOrderId ||
        booking.razorpayOrderId ||
        "",
      providerPaymentId:
        providerPaymentId || booking.razorpayPaymentId || "",
      eventType,
    },
  });

  const doc = {
    _id: paymentRecordId,
    _type: PAYMENT_RECORD_TYPE,
    backendOwner: resolveStoreBackend(backendOwner),
    provider: normalizedProvider,
    status,
    bookingSeedKey,
    pricingFingerprint,
    bookingFinalizationKey:
      normalizedProvider === "paypal"
        ? `paypal:${providerOrderId || booking.paypalOrderId || ""}`
        : `razorpay-order:${providerOrderId || booking.razorpayOrderId || ""}`,
    bookingPayload: {
      packageTitle: String(booking.packageTitle || "").trim(),
      ...refAttr.optionalAttributionField(booking.salesAttribution),
      originalOrderId: String(booking.originalOrderId || "").trim(),
      startTimeUTC: String(booking.startTimeUTC || "").trim(),
      email: String(booking.email || booking.payerEmail || "").trim(),
      localTimeZone: String(booking.localTimeZone || "").trim(),
      displayDate: String(booking.displayDate || "").trim(),
      displayTime: String(booking.displayTime || "").trim(),
      referralCode: String(booking.referralCode || "").trim(),
      couponCode: String(booking.couponCode || "").trim(),
      paymentProvider: normalizedProvider,
    },
    pricingSnapshot: {
      currency,
      grossAmount: Number(booking.grossAmount || booking.packagePrice || 0),
      discountAmount: Number(booking.discountAmount || 0),
      discountPercent: Number(booking.discountPercent || 0),
      netAmount: Number(booking.netAmount || booking.packagePrice || 0),
      referralDiscountAmount: 0,
      referralDiscountPercent: 0,
      commissionPercent: Number(booking.commissionPercent || 0),
      couponDiscountPercent: Number(booking.couponDiscountPercent || 0),
      couponDiscountAmount: Number(booking.couponDiscountAmount || 0),
      couponDiscountType: String(booking.couponDiscountType || "").trim(),
      couponDiscountValue: Number(booking.couponDiscountValue || 0),
      canCombineWithReferral: false,
      effectiveReferralCode: String(booking.referralCode || "").trim(),
      effectiveReferralId: "",
    },
    holdSnapshot: existing?.holdSnapshot || {},
    providerOrderId: String(
      providerOrderId || booking.paypalOrderId || booking.razorpayOrderId || ""
    ).trim(),
    providerPaymentId: String(
      providerPaymentId || booking.razorpayPaymentId || ""
    ).trim(),
    payerEmail: String(payerEmail || booking.payerEmail || booking.email || "").trim(),
    verificationState: String(booking.paymentVerificationState || "").trim(),
    verificationWarning: String(booking.paymentVerificationWarning || "").trim(),
    bookingId: String(booking._id || "").trim(),
    recoveryReason: "",
    attemptCount: Number(existing?.attemptCount || 0),
    lastAttemptAt: now,
    source,
    providerPublicData: {
      ...(existing?.providerPublicData ||
        (normalizedProvider === "paypal"
          ? {
              orderId: String(providerOrderId || booking.paypalOrderId || "").trim(),
              currency: getPayPalCurrency(),
              clientId: String(resolvePaymentProviders()?.paypal?.clientId || "").trim(),
            }
          : {
              orderId: String(providerOrderId || booking.razorpayOrderId || "").trim(),
              currency: getRazorpayCurrency(),
            })),
      currency,
    },
    emailDispatch,
    ...(refunded ? {
      refundState: "full",
      refundCurrency: currency,

      refundProcessedAmountInSubunits: refundedAmount,
      refundRequiresBookingSync: false,
      emailDispatchRequired: false,
      refundBookingSync: {
        refundAccountingAppliedAt: booking.refundAccountingAppliedAt || "",
        lastRefundId: booking.lastRefundId || "",
        lastRefundAt: booking.lastRefundAt || "",
      },
    } : {}),
    emailDispatchToken: "",
    events: mergePaymentRecordEvents(existing?.events || [], event),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  return upsertPaymentRecord({ client, doc });
};

const resolveRecordFromAccessToken = async ({
  client,
  paymentAccessToken = "",
  allowRecoveryExtension = false,
  allowStatusReadExtension = false,
  allowCompletedReplayExtension = false,
}) => {
  const tokenResult = verifyPaymentAccessToken({ token: paymentAccessToken });
  if (!tokenResult.ok && !tokenResult.expired) {
    const error = new Error("Invalid payment session.");
    error.status = 401;
    error.code = tokenResult.reason || "payment_access_token_invalid";
    throw error;
  }

  const payload = tokenResult.payload || {};
  const authority = selectPaymentAuthority({
    backendOwner: payload.backend,
    cutoverGeneration: payload.cutoverGeneration,
  });
  const resolvedClient =
    client ||
    createCommerceWriteClient({
      backendOverride: authority,
    });
  const record = await getPaymentRecordById(
    resolvedClient,
    payload.paymentRecordId
  );
  if (!record?._id) {
    const error = new Error("Payment session not found.");
    error.status = 404;
    error.code = "payment_record_not_found";
    throw error;
  }

  if (!isPaymentAccessTokenRecordMatch({ payload, record })) {
    const error = new Error("Payment session does not match the current record.");
    error.status = 403;
    error.code = "payment_access_token_mismatch";
    throw error;
  }

  if (tokenResult.expired) {
    const status = String(record.status || "").trim().toLowerCase();
    const withinHardCap = isWithinPaymentAccessRecoveryWindow({ payload });
    const recoveryMutationAllowed =
      allowRecoveryExtension && status === PAYMENT_STATUS_NEEDS_RECOVERY;
    const completedReplayAllowed =
      allowCompletedReplayExtension &&
      [PAYMENT_STATUS_FAILED, PAYMENT_STATUS_ABANDONED].includes(status) &&
      isCompletedTerminalOutcome(record);
    if (
      !withinHardCap ||
      (!allowStatusReadExtension && !recoveryMutationAllowed && !completedReplayAllowed)
    ) {
      const error = new Error("Payment session expired.");
      error.status = 401;
      error.code = tokenResult.reason || "payment_access_token_expired";
      throw error;
    }
  }

  return { payload, record, client: resolvedClient, tokenExpired: tokenResult.expired === true };
};

const getSubmittedProviderIdentifiers = ({ record = {}, providerData = {} }) => {
  if (record.provider === "dodo") return { providerOrderId: String(providerData.dodoCheckoutSessionId || "").trim(), providerPaymentId: String(providerData.dodoPaymentId || "").trim() };
  const provider = String(record.provider || "").trim().toLowerCase();
  if (provider === "razorpay") {
    return {
      providerOrderId: String(providerData.razorpayOrderId || "").trim(),
      providerPaymentId: String(providerData.razorpayPaymentId || "").trim(),
    };
  }
  if (provider === "paypal") {
    return {
      providerOrderId: String(providerData.paypalOrderId || "").trim(),
      providerPaymentId: String(providerData.paypalPaymentId || "").trim(),
    };
  }
  return { providerOrderId: "", providerPaymentId: "" };
};

const validateImmutableProviderBinding = ({ record = {}, providerData = {} }) => {
  const submitted = getSubmittedProviderIdentifiers({ record, providerData });
  const storedOrderId = String(record.providerOrderId || "").trim();
  const storedPaymentId = String(record.providerPaymentId || "").trim();

  if (
    submitted.providerOrderId &&
    storedOrderId &&
    submitted.providerOrderId !== storedOrderId
  ) {
    return { ok: false, reason: "provider_order_id_mismatch" };
  }
  if (
    submitted.providerPaymentId &&
    storedPaymentId &&
    submitted.providerPaymentId !== storedPaymentId
  ) {
    return { ok: false, reason: "provider_payment_id_mismatch" };
  }
  return { ok: true, ...submitted };
};

const verifyProviderCapture = async ({
  record,
  source = "client",
  providerData = {},
}) => {
  const provider = String(record?.provider || "").trim().toLowerCase();
  if (provider === "free") {
    return { ok: true, trustedCapture: false, payerEmail: "" };
  }

  let currency;
  try {
    currency = resolvePaymentCurrency(record, { fallback: provider === "paypal" ? getPayPalCurrency() : provider === "razorpay" ? getRazorpayCurrency() : "USD" });
  } catch (error) {
    return { ok: false, retryable: false, reason: error.code };
  }

  const binding = validateImmutableProviderBinding({ record, providerData });
  if (!binding.ok) {
    return { ok: false, retryable: false, reason: binding.reason };
  }

  if (provider === "dodo") return verifyDodoCapture({ record, payment: source !== "client" ? providerData.verifiedDodoPayment : undefined });

  if (provider === "razorpay") {
    const orderId = String(record.providerOrderId || binding.providerOrderId || "").trim();
    const paymentId = String(
      binding.providerPaymentId || record.providerPaymentId || ""
    ).trim();
    const signature = String(providerData.razorpaySignature || "").trim();

    if (!orderId || !paymentId) {
      return { ok: false, retryable: false, reason: "razorpay_payment_fields_missing" };
    }

    if (source === "client") {
      const validSignature = verifyRazorpaySignature({
        orderId,
        paymentId,
        signature,
        secret: outsideSetting("RAZORPAY_KEY_SECRET"),
      });
      if (!validSignature) {
        return { ok: false, retryable: false, reason: "razorpay_signature_invalid" };
      }
    }

    const verification = await verifyRazorpayPayment({
      orderId,
      paymentId,
      expectedAmount: Number(record?.pricingSnapshot?.netAmount || 0),
      expectedCurrency: currency,
    });
    if (!verification.ok) {
      return {
        ...verification,
        ok: false,
        captured: verification.captured === true,
        retryable: isTransientVerificationFailure(verification.reason),
        reason: verification.reason || "razorpay_verification_failed",
      };
    }

    return {
      ...verification,
      ok: true,
      trustedCapture: true,
      payerEmail: "",
      providerOrderId: orderId,
      providerPaymentId: paymentId,
    };
  }

  if (provider === "paypal") {
    const orderId = String(record.providerOrderId || binding.providerOrderId || "").trim();
    if (!orderId) {
      return { ok: false, retryable: false, reason: "paypal_order_id_missing" };
    }

    const verification = await verifyPayPalOrder({
      orderId,
      expectedPaymentId: binding.providerPaymentId || record.providerPaymentId || "",
      expectedAmount: Number(record?.pricingSnapshot?.netAmount || 0),
      expectedCurrency: currency,
    });
    if (!verification.ok) {
      return {
        ...verification,
        ok: false,
        captured: verification.captured === true,
        retryable: isTransientVerificationFailure(verification.reason),
        reason: verification.reason || "paypal_verification_failed",
      };
    }

    return {
      ...verification,
      ok: true,
      trustedCapture: true,
      payerEmail: String(verification.payerEmail || "").trim(),
      providerOrderId: orderId,
      providerPaymentId: String(
        verification.providerPaymentId || binding.providerPaymentId || ""
      ).trim(),
    };
  }

  return { ok: false, retryable: false, reason: "payment_provider_unsupported" };
};

const requirePaymentRevision = (record) => {
  if (typeof record?._rev !== "string" || !record._rev.trim()) {
    throw Object.assign(new Error("Payment storage revision is unavailable."), {
      status: 503,
      code: "payment_revision_unavailable",
    });
  }
  return record._rev;
};

const guardPaymentRevision = (patch, record) => {
  const revision = requirePaymentRevision(record);
  if (typeof patch?.ifRevisionId !== "function") {
    throw Object.assign(new Error("Payment storage revision guard is unavailable."), {
      status: 503,
      code: "payment_revision_guard_unavailable",
    });
  }
  return patch.ifRevisionId(revision);
};

const currentPaymentOperation = async ({
  client,
  record,
  leaseField = "finalizationLeaseId",
}) => {
  requirePaymentRevision(record);
  const current = await getPaymentRecordById(client, record._id);
  if (!current) {
    throw Object.assign(new Error("Payment record is unavailable."), {
      status: 404,
      code: "payment_record_not_found",
    });
  }
  requirePaymentRevision(current);
  const leaseId = String(record[leaseField] || "").trim();
  return {
    owned: current._rev === record._rev &&
      (!leaseId || String(current[leaseField] || "").trim() === leaseId),
    record: current,
  };
};

const currentPaymentOperationResult = (record, reason = "payment_record_changed") => {
  if (!record?._id) {
    throw Object.assign(new Error("Payment record is unavailable."), {
      status: 404,
      code: "payment_record_not_found",
    });
  }
  const terminal = isPaymentTerminalStatus(record.status) &&
    record.status !== PAYMENT_STATUS_NEEDS_RECOVERY;
  return {
    ok: terminal,
    httpStatus: terminal ? 200 : 202,
    ...(terminal ? {} : { reason }),
    paymentRecord: record,
    response: buildPublicStatusBody(record),
  };
};

const completeRefundBookingSync = async ({ client, record, sync = null }) => {
  const operation = await currentPaymentOperation({ client, record });
  if (!operation.owned) return operation.record;
  const preserveOwnerReview = hasExplicitOwnerReview(operation.record);
  try {
    return await patchPaymentRecord({
      client,
      record: operation.record,
      set: {
        refundRequiresBookingSync: operation.record.providerRefundDetailsMissing === true,
        recoveryReason: operation.record.providerRecoveryTerminal === true || operation.record.providerRefundDetailsMissing === true
          ? operation.record.providerRecoveryTerminalReason || operation.record.recoveryReason || "" : "",
        nextRecoveryAt: "",
        ...(operation.record.providerRefundDetailsMissing !== true ? {
          recoveryAttemptCount: 0,
          recoveryFailureCount: 0,
          reconciliationRecoveryTerminal: false,
        } : {}),
        ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
        ...(sync ? { refundBookingSync: normalizeObject(sync) } : {}),
      },
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return (await currentPaymentOperation({ client, record })).record;
  }
};

const patchPaymentRecord = async ({
  client,
  record,
  set = {},
  event = null,
}) => {
  const existingEvents = Array.isArray(record?.events) ? record.events : [];
  const mergedEvents = event
    ? mergePaymentRecordEvents(existingEvents, event)
    : existingEvents;
  const values = boundToWatchDeadline(record, {
    ...set,
    ...unconfirmedProviderState(record, set),
    ...(event ? { events: mergedEvents } : {}),
    updatedAt: nowIso(),
  });
  const patch = guardPaymentRevision(client.patch(record._id), record).set(values);
  const committed = await patch.commit();
  logRecoveryExhaustion(record, values);

  return {
    ...record,
    ...normalizeObject(committed),
    ...values,
    ...(event ? { events: mergedEvents } : {}),
    updatedAt: nowIso(),
  };
};

const upsertPaymentRecord = async ({ client, doc }) => {
  const existing = await getPaymentRecordById(client, doc._id);
  if (existing?._id) return existing;

  try {
    await client.create({
      ...doc,
      _type: PAYMENT_RECORD_TYPE,
    });
  } catch (error) {
    const status = Number(error?.statusCode || error?.status || 0) || 0;
    if (status !== 409) throw error;
  }

  return getPaymentRecordById(client, doc._id);
};

const getDocumentById = async ({ client, id, type }) => {
  if (!id) return null;
  return client.fetch(`*[_type == $type && _id == $id][0]`, { type, id });
};

const createStartClaimAndRecord = async ({
  client,
  claim,
  record,
  holdDoc = null,
  holdPatch = {},
  couponReservationPlan = null,
  appendCouponReservation = null,
  previousClaim = null,
  creditSources = [],
}) => {
  if (typeof client?.transaction !== "function") {
    const error = new Error("Atomic payment storage is unavailable.");
    error.status = 503;
    error.code = "payment_transaction_unavailable";
    throw error;
  }
  if (holdDoc?._id) requirePaymentRevision(holdDoc);

  try {
    let transaction = client.transaction().create(record);
    if (previousClaim) {
      transaction.patch(claim._id, patch => guardPaymentRevision(patch, previousClaim).set(claim));
    } else {
      transaction.create(claim);
    }
    for (const source of new Map(creditSources.map(source => [source._id, source])).values()) {
      transaction.patch(source._id, patch => guardPaymentRevision(patch, source).set({}));
    }
    if (couponReservationPlan && typeof appendCouponReservation === "function") {
      transaction = appendCouponReservation({
        transaction,
        ...couponReservationPlan,
      });
    }
    if (holdDoc?._id) {
      transaction = transaction.patch(holdDoc._id, (patch) => {
        return guardPaymentRevision(patch, holdDoc).set(holdPatch);
      });
    }
    if (client?.backend === "supabase") {
      await transaction.commit({ commandId: `payment-start:${claim._id}:${record._id}` });
    } else {
      await transaction.commit();
    }
    return getPaymentRecordById(client, record._id);
  } catch (error) {
    if (!isConflictError(error)) throw error;
    const existingClaim = await getDocumentById({
      client,
      id: claim._id,
      type: claim._type || PAYMENT_START_CLAIM_TYPE,
    });
    const existingRecordId = String(existingClaim?.paymentRecordId || "").trim();
    const existingRecord = await getPaymentRecordById(client, existingRecordId);
    if (!existingRecord?._id) throw error;
    return existingRecord;
  }
};

const attachImmutableProviderOrder = async ({ client, record, providerPayload }) => {
  resolvePaymentCurrency(record, { refund: { currency: providerPayload?.currency } });
  const providerOrderId = String(providerPayload?.orderId || "").trim();
  if (!providerOrderId) {
    const error = new Error("Provider order creation did not return an order ID.");
    error.status = 502;
    error.code = "provider_order_id_missing";
    throw error;
  }

  const existingOrderId = String(record?.providerOrderId || "").trim();
  if (existingOrderId) {
    if (existingOrderId !== providerOrderId) {
      const error = new Error("Payment provider order is already bound to this session.");
      error.status = 409;
      error.code = "provider_order_immutable";
      throw error;
    }
    return record;
  }

  try {
    return await patchPaymentRecord({
      client,
      record,
      set: {
        providerOrderId,
        providerPublicData: providerPayload,
        bookingFinalizationKey:
          record.provider === "paypal"
            ? `paypal:${providerOrderId}`
            : record.provider === "dodo" ? `dodo:${providerOrderId}` : `razorpay-order:${providerOrderId}`,
        orderState: "created",
        orderCreationLeaseId: "",
        orderCreationLeaseExpiresAt: "",
      },
      event: buildPaymentRecordEvent({
        status: PAYMENT_STATUS_STARTED,
        source: "start",
        reason: "provider_order_created",
        data: { providerOrderId },
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    const current = await getPaymentRecordById(client, record._id);
    if (String(current?.providerOrderId || "").trim() === providerOrderId) {
      return current;
    }
    const conflict = new Error("Payment session changed while creating the order.");
    conflict.status = 409;
    conflict.code = "provider_order_bind_conflict";
    throw conflict;
  }
};

const getPaymentProofClaimIdForRecord = ({
  record,
  providerOrderId = "",
  providerPaymentId = "",
}) => {
  const provider = String(record?.provider || "").trim().toLowerCase();
  return (
    provider === "free"
      ? `paymentProofClaim.free.${crypto
          .createHash("sha256")
          .update(String(record._id || ""))
          .digest("hex")
          .slice(0, 40)}`
      : buildPaymentProofClaimId({
          provider: record.provider,
          providerOrderId,
          providerPaymentId,
        })
  );
};

const preparePaymentProofClaim = async ({
  client,
  record,
  providerOrderId = "",
  providerPaymentId = "",
}) => {
  const claimId = getPaymentProofClaimIdForRecord({
    record,
    providerOrderId,
    providerPaymentId,
  });
  if (!claimId) {
    const error = new Error("Captured payment proof is incomplete.");
    error.status = 400;
    error.code = "payment_proof_missing";
    throw error;
  }

  const existing = await getDocumentById({
    client,
    id: claimId,
    type: PAYMENT_PROOF_CLAIM_TYPE,
  });
  if (existing?._id) {
    if (String(existing.paymentRecordId || "") !== String(record._id || "")) {
      const error = new Error("This payment has already been used for another booking.");
      error.status = 409;
      error.code = "payment_proof_already_claimed";
      throw error;
    }
    return existing;
  }

  const claim = {
    _id: claimId,
    _type: PAYMENT_PROOF_CLAIM_TYPE,
    backendOwner: resolveStoreBackend(record.backendOwner),
    paymentRecordId: record._id,
    provider: record.provider,
    providerOrderId: String(providerOrderId || "").trim(),
    providerPaymentId: String(providerPaymentId || "").trim(),
    claimedAt: nowIso(),
  };
  return claim;
};

const normalizeMarkedDuplicatePaymentRecord = async ({
  client,
  record,
  providerOrderId = "",
  providerPaymentId = "",
  error = null,
}) => {
  if (String(error?.code || "") !== "payment_proof_already_claimed") return null;
  const canonicalPaymentRecordId = String(
    record?.canonicalPaymentRecordId || ""
  ).trim();
  if (record?.duplicatePaymentRecord !== true || !canonicalPaymentRecordId) {
    return null;
  }

  const claimId =
    String(record.paymentProofClaimId || "").trim() ||
    getPaymentProofClaimIdForRecord({
      record,
      providerOrderId,
      providerPaymentId,
    });
  const claim = await getDocumentById({
    client,
    id: claimId,
    type: PAYMENT_PROOF_CLAIM_TYPE,
  });
  if (
    !claim?._id ||
    String(claim.paymentRecordId || "").trim() !== canonicalPaymentRecordId
  ) {
    return null;
  }

  const canonical = await getPaymentRecordById(client, canonicalPaymentRecordId);
  if (!canonical?._id) return null;
  const bookingId = String(claim.bookingId || canonical.bookingId || "").trim();
  const canonicalStatus = String(canonical.status || "").trim().toLowerCase();
  const recoveryAttemptCount = Number(record.recoveryAttemptCount || 0) + 1;
  const status = bookingId
    ? canonicalStatus === PAYMENT_STATUS_REFUNDED
      ? PAYMENT_STATUS_REFUNDED
      : PAYMENT_STATUS_BOOKED
    : PAYMENT_STATUS_NEEDS_RECOVERY;
  const set = {
    canonicalPaymentRecordId,
    duplicatePaymentRecord: true,
    paymentProofClaimId: claim._id,
    bookingId,
    status,
    recoveryReason: bookingId ? "" : "canonical_payment_pending",
    recoveryAttemptCount,
    nextRecoveryAt: bookingId
      ? ""
      : getNextPaymentRecoveryAt(recoveryAttemptCount),
    emailDispatchRequired: false,
    finalizationLeaseId: "",
    finalizationLeaseExpiresAt: "",
  };

  try {
    return await patchPaymentRecord({
      client,
      record,
      set,
      event: buildPaymentRecordEvent({
        status,
        source: "reconcile",
        reason: bookingId
          ? "duplicate_payment_record_linked"
          : "duplicate_payment_record_waiting_for_canonical",
        data: { canonicalPaymentRecordId, bookingId },
      }),
    });
  } catch (patchError) {
    if (!isConflictError(patchError)) throw patchError;
    return getPaymentRecordById(client, record._id);
  }
};

const acquireFinalizationLease = async ({ client, record, source }) => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = (await getPaymentRecordById(client, record._id)) || record;
    const currentStatus = String(current.status || "").trim().toLowerCase();
    if (current.dodoDisputeActive === true || (!isWebhookLateWatchRecovery(current, source) && hasPreservedOwnerReview(current))) {
      return {
        acquired: false,
        terminal: false,
        ownerReviewBlocked: true,
        record: current,
        leaseId: "",
        previousStatus: currentStatus,
      };
    }
    const abandonedCaptureRecovery = canFinalizeAbandonedRecord({
      status: currentStatus,
      source,
    });
    const emailRecoveryPending = shouldRetryEmailPartialDispatch({
      record: current,
      source,
    });
    if (
      isPaymentTerminalStatus(currentStatus) &&
      currentStatus !== PAYMENT_STATUS_NEEDS_RECOVERY &&
      !abandonedCaptureRecovery &&
      !emailRecoveryPending
    ) {
      return {
        acquired: false,
        terminal: true,
        record: current,
        leaseId: "",
        previousStatus: currentStatus,
      };
    }
    if (
      currentStatus === PAYMENT_STATUS_FINALIZING &&
      isFutureIso(current.finalizationLeaseExpiresAt)
    ) {
      return {
        acquired: false,
        record: current,
        leaseId: "",
        previousStatus: currentStatus,
      };
    }

    const leaseId = crypto.randomUUID();
    try {
      const leased = await patchPaymentRecord({
        client,
        record: current,
        set: {
          status: PAYMENT_STATUS_FINALIZING,
          source,
          finalizationLeaseId: leaseId,
          finalizationLeaseExpiresAt: getFutureIso(FINALIZATION_LEASE_SECONDS),
          attemptCount: Number(current.attemptCount || 0) + 1,
          lastAttemptAt: nowIso(),
        },
        event: buildPaymentRecordEvent({
          status: PAYMENT_STATUS_FINALIZING,
          source,
          reason: "finalization_lease_acquired",
        }),
      });
      return {
        acquired: true,
        record: leased,
        leaseId,
        previousStatus: currentStatus,
      };
    } catch (error) {
      if (!isConflictError(error)) throw error;
      if (attempt < 2) continue;
      const fresh = (await getPaymentRecordById(client, record._id)) || current;
      const freshStatus = String(fresh.status || "").trim().toLowerCase();
      const freshEmailRecovery = shouldRetryEmailPartialDispatch({
        record: fresh,
        source,
      });
      const freshAbandonedCaptureRecovery = canFinalizeAbandonedRecord({
        status: freshStatus,
        source,
      });
      return {
        acquired: false,
        conflictExhausted: true,
        terminal:
          isPaymentTerminalStatus(freshStatus) &&
          freshStatus !== PAYMENT_STATUS_NEEDS_RECOVERY &&
          !freshAbandonedCaptureRecovery &&
          !freshEmailRecovery,
        record: fresh,
        leaseId: "",
        previousStatus: freshStatus,
      };
    }
  }
};

const getWebhookReceipt = ({ client, id }) =>
  getDocumentById({ client, id, type: PAYMENT_WEBHOOK_RECEIPT_TYPE });

const claimWebhookReceipt = async ({
  client,
  provider,
  eventId,
  eventType,
  rawBody,
  backendOwner = "supabase",
  providerPaymentId = "",
  paymentRecordId = "",
}) => {
  const receiptId = buildWebhookReceiptId({ provider, eventId, eventType, rawBody });
  const providerStateHash = provider === "dodo"
    ? crypto.createHash("sha256").update(rawBody).digest("hex") : "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing = (await getWebhookReceipt({ client, id: receiptId })) ||
      (eventId ? await client.fetch(
        `*[_type == $type && provider == $provider && eventId == $eventId][0]`,
        { type: PAYMENT_WEBHOOK_RECEIPT_TYPE, provider, eventId }
      ) : null);
    if (existing?._id && (existing.provider !== provider ||
        existing.eventId !== eventId || existing.eventType !== eventType ||
        (provider !== "dodo" && existing._id !== receiptId) ||
        (providerPaymentId && existing.providerPaymentId && existing.providerPaymentId !== providerPaymentId) ||
        (paymentRecordId && existing.paymentRecordId && existing.paymentRecordId !== paymentRecordId))) {
      return { acquired: false, processed: false, bindingConflict: true, receipt: existing };
    }
    if (existing?._id && existing.status === "processed" &&
        (!providerStateHash || existing.providerStateHash === providerStateHash)) {
      return { acquired: false, processed: true, receipt: existing };
    }
    if (existing?._id && existing.status === "processing" &&
        isFutureIso(existing.leaseExpiresAt)) {
      return { acquired: false, processed: false, receipt: existing };
    }
    const lease = {
      status: "processing",
      leaseId: crypto.randomUUID(),
      leaseExpiresAt: getFutureIso(WEBHOOK_LEASE_SECONDS),
      updatedAt: nowIso(),
      ...(providerStateHash ? { providerStateHash, providerPaymentId, paymentRecordId } : {}),
    };
    try {
      const receipt = existing?._id
        ? await patchPaymentRecord({ client, record: existing, set: lease })
        : await client.create({
          _id: receiptId,
          _type: PAYMENT_WEBHOOK_RECEIPT_TYPE,
          backendOwner: resolveStoreBackend(backendOwner),
          provider, eventId, eventType, createdAt: nowIso(), ...lease,
        });
      return { acquired: true, processed: false, receipt };
    } catch (error) {
      if (!isConflictError(error)) throw error;
    }
  }
  return { acquired: false, processed: false, receipt: null };
};

const webhookReceiptRetryReason = (claim) =>
  claim.bindingConflict ? "webhook_receipt_binding_mismatch"
    : claim.receipt ? "webhook_receipt_processing" : "webhook_receipt_claim_conflict";

const completeWebhookReceipt = async ({ client, receipt, result }) => {
  if (!receipt?._id) return;
  const current = await getWebhookReceipt({ client, id: receipt._id });
  if (!current || current.leaseId !== receipt.leaseId) return;
  try {
    await patchPaymentRecord({ client, record: current,
      set: { status: "processed", httpStatus: Number(result?.httpStatus || 200),
        processedAt: nowIso(), updatedAt: nowIso() } });
  } catch (error) { if (!isConflictError(error)) throw error; }
};

const releaseWebhookReceiptForRetry = async ({ client, receipt, result }) => {
  if (!receipt?._id) return;
  try {
    await patchPaymentRecord({
      client,
      record: receipt,
      set: {
        status: "retryable",
        httpStatus: Number(result?.httpStatus || 503),
        leaseId: "",
        leaseExpiresAt: "",
        processedAt: "",
      },
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
  }
};

const releasePendingHold = async ({ client, record }) => {
  const holdId = String(record?.holdSnapshot?.slotHoldId || "").trim();
  if (!holdId) return;
  const holdDoc = await getHoldById(client, holdId);
  if (!holdDoc?._id) return;
  if (String(holdDoc.paymentRecordId || "").trim() !== String(record._id || "").trim()) {
    return;
  }
  try {
    const patch = guardPaymentRevision(client.patch(holdId), holdDoc).set({
      phase: "released",
      expiresAt: nowIso(),
      paymentRecordId: "",
      paymentProvider: "",
      releaseReason: "payment_session_released",
    });
    await patch.commit();
  } catch (error) {
    if (!isConflictError(error)) throw error;
  }
};

const releaseCouponForPaymentRecord = async ({
  client,
  record,
  reason,
  releaseCouponReservation = null,
}) => {
  const redemptionId = String(record?.couponReservationId || "").trim();
  if (!redemptionId) return null;
  const handler =
    releaseCouponReservation ||
    (await loadCouponReservationHandlers()).releaseCouponReservation;
  if (typeof handler !== "function") {
    throw new Error("Coupon reservation release service is unavailable.");
  }
  return handler({ client, redemptionId, reason });
};

const releaseUpgradeLockForPaymentRecord = async ({ client, record }) => {
  const lockId = String(record?.startClaimId || "").trim();
  if (!lockId.startsWith("paymentUpgradeLock.")) return;
  const lock = await getDocumentById({
    client,
    id: lockId,
    type: PAYMENT_UPGRADE_LOCK_TYPE,
  });
  if (String(lock?.paymentRecordId || "").trim() !== String(record?._id || "").trim()) {
    return;
  }
  await client.delete({
    query: `*[_type == $type && _id == $id && _rev == $revision && paymentRecordId == $paymentRecordId]`,
    params: {
      type: PAYMENT_UPGRADE_LOCK_TYPE,
      id: lockId,
      revision: lock._rev,
      paymentRecordId: record._id,
    },
  });
};

const canReleasePaymentResources = (
  current = {},
  { allowRefunded = false, verifiedPriorPendingState = "" } = {}
) => {
  if (!current?._id) return false;
  const st = String(current.status || "").trim().toLowerCase();
  const ps = String(current.providerPaymentState || "").trim().toLowerCase();
  if (allowRefunded) {
    return (
      st === PAYMENT_STATUS_REFUNDED &&
      current.refundState === "full" &&
      !String(current.bookingId || "").trim() &&
      !hasExplicitOwnerReview(current) &&
      (String(current.provider || "").trim().toLowerCase() !== "dodo" || hasVerifiedReversal(current))
    );
  }
  return (
    !hasKnownCaptureRecord(current) &&
    !hasPreservedOwnerReview(current) &&
    !isPendingDodoStateBlockingRelease(ps, verifiedPriorPendingState)
  );
};

const extractCommittedTransactionDoc = (committed, id) => {
  const list = Array.isArray(committed?.results) ? committed.results : Array.isArray(committed) ? committed : null;
  if (!list) return null;
  for (const entry of list) {
    const doc = entry?.document || entry;
    if (String(doc?._id || entry?.id || "").trim() === String(id || "").trim() && doc?._rev) return doc;
  }
  return null;
};

const releasePaymentResources = async ({
  client,
  record,
  reason,
  releaseCouponReservation = null,
  allowRefunded = false,
  verifiedPriorPendingState = "",
}) => {
  const current = (await getPaymentRecordById(client, record._id)) || null;
  if (!current?._id) return { ok: false, refused: true, errors: ["payment_record_not_found"], paymentRecord: record };
  if (!canReleasePaymentResources(current, { allowRefunded, verifiedPriorPendingState })) {
    return { ok: false, refused: true, errors: ["resource_release_ineligible"], paymentRecord: current };
  }
  if (typeof client?.transaction === "function") {
    let committedPaymentRecord = current;
    try {
      await requirePaymentResourceRevisions({ client, record: current });
      const holdId = String(current?.holdSnapshot?.slotHoldId || "").trim();
      const holdDoc = holdId ? await getHoldById(client, holdId) : null;
      const ownedHold = holdDoc?._id && String(holdDoc.paymentRecordId || "").trim() === current._id ? holdDoc : null;
      const redemptionId = String(current?.couponReservationId || "").trim();
      const couponHandlers = redemptionId ? await loadCouponReservationHandlers() : null;
      const isCustomCouponRelease =
        typeof releaseCouponReservation === "function" &&
        releaseCouponReservation !== couponHandlers?.releaseCouponReservation;
      const couponPrepared =
        redemptionId && !isCustomCouponRelease && typeof couponHandlers?.prepareCouponRelease === "function"
          ? await couponHandlers.prepareCouponRelease({ client, redemptionId })
          : null;
      const lockId = String(current?.startClaimId || "").trim();
      const lock = lockId.startsWith("paymentUpgradeLock.")
        ? await getDocumentById({ client, id: lockId, type: PAYMENT_UPGRADE_LOCK_TYPE })
        : null;
      const ownedLock = lock?._id && String(lock.paymentRecordId || "").trim() === current._id ? lock : null;
      if (ownedLock) requirePaymentRevision(ownedLock);

      const tx = client.transaction();
      tx.patch(current._id, (patch) => guardPaymentRevision(patch, current).set({ updatedAt: nowIso() }));
      if (ownedHold) {
        tx.patch(ownedHold._id, (patch) =>
          guardPaymentRevision(patch, ownedHold).set({
            phase: "released",
            expiresAt: nowIso(),
            paymentRecordId: "",
            paymentProvider: "",
            releaseReason: "payment_session_released",
          })
        );
      }
      if (couponPrepared?.redemption?._id && !couponPrepared.idempotent && typeof couponHandlers?.appendCouponRelease === "function") {
        couponHandlers.appendCouponRelease({ transaction: tx, prepared: couponPrepared, reason });
      }
      if (ownedLock) {
        tx.delete(ownedLock._id, { ifRevisionId: ownedLock._rev });
      }
      const committed = await tx.commit();
      const committedPayment = extractCommittedTransactionDoc(committed, current._id);
      if (!committedPayment?._rev) {
        return { ok: false, errors: ["release_commit_revision_missing"], paymentRecord: current };
      }
      committedPaymentRecord = { ...current, ...committedPayment };
      if (redemptionId && isCustomCouponRelease) {
        await releaseCouponReservation({ client, redemptionId, reason });
      }
      return { ok: true, errors: [], paymentRecord: committedPaymentRecord };
    } catch (error) {
      if (isConflictError(error)) {
        const fresh = (await getPaymentRecordById(client, current._id)) || current;
        return {
          ok: false,
          refused: !canReleasePaymentResources(fresh, { allowRefunded, verifiedPriorPendingState }),
          errors: [String(error?.message || "resource_release_conflict")],
          paymentRecord: fresh,
        };
      }
      return { ok: false, errors: [String(error?.message || "resource_release_failed")], paymentRecord: committedPaymentRecord };
    }
  }
  await requirePaymentResourceRevisions({ client, record: current });
  const results = await Promise.allSettled([
    releasePendingHold({ client, record: current }),
    releaseCouponForPaymentRecord({ client, record: current, reason, releaseCouponReservation }),
    releaseUpgradeLockForPaymentRecord({ client, record: current }),
  ]);
  const errors = results
    .filter((result) => result.status === "rejected")
    .map((result) => String(result.reason?.message || "resource_release_failed"));
  return { ok: errors.length === 0, errors, paymentRecord: current };
};

const requirePaymentResourceRevisions = async ({ client, record }) => {
  requirePaymentRevision(record);
  const holdId = String(record?.holdSnapshot?.slotHoldId || "").trim();
  if (!holdId) return;
  const hold = await getHoldById(client, holdId);
  if (hold?._id && String(hold.paymentRecordId || "").trim() === record._id) {
    requirePaymentRevision(hold);
  }
};

const buildLegacyBookingPayload = ({
  record,
  providerData = {},
  source = "client",
}) => {
  const bookingPayload = sanitizeBookingPayload(record.bookingPayload);
  const holdSnapshot = normalizeObject(record.holdSnapshot);
  const normalizedSource = String(source || "client").trim().toLowerCase();

  return {
    ...bookingPayload,
    paymentProvider: record.provider,
    dodoCheckoutSessionId: record.provider === "dodo" ? record.providerOrderId : "",
    dodoPaymentId: record.provider === "dodo" ? record.providerPaymentId : "",
    status: "captured",
    deferEmailsUntilConfirmation:
      normalizedSource === "client" &&
      String(record.provider || "").trim().toLowerCase() !== "free",
    paypalOrderId:
      record.provider === "dodo" ? "" : String(record.providerOrderId || providerData.paypalOrderId || "").trim(),
    payerEmail:
      String(providerData.payerEmail || record.payerEmail || "").trim(),
    razorpayOrderId:
      record.provider === "dodo" ? "" : String(record.providerOrderId || providerData.razorpayOrderId || "").trim(),
    razorpayPaymentId:
      record.provider === "dodo" ? "" : String(record.providerPaymentId || providerData.razorpayPaymentId || "").trim(),
    razorpaySignature:
      String(providerData.razorpaySignature || record.providerSignature || "").trim(),
    slotHoldId:
      String(holdSnapshot.slotHoldId || bookingPayload.slotHoldId || "").trim(),
    slotHoldToken:
      String(holdSnapshot.slotHoldToken || bookingPayload.slotHoldToken || "").trim(),
    slotHoldExpiresAt: String(
      holdSnapshot.slotHoldExpiresAt || bookingPayload.slotHoldExpiresAt || ""
    ).trim(),
    paymentRecordId: record._id,
    recoverySource: normalizedSource === "client" ? "" : normalizedSource,
    recoveredAt: normalizedSource === "client" ? "" : nowIso(),
  };
};

const getVerificationFailureHttpStatus = (reason = "") => {
  const normalized = String(reason || "").trim().toLowerCase();
  if (
    normalized.includes("credentials") ||
    normalized.includes("token") ||
    normalized.includes("auth")
  ) {
    return 503;
  }
  if (isTransientVerificationFailure(normalized)) {
    return 503;
  }
  return 400;
};

const markRetryableFinalizeFailure = async ({
  client,
  record,
  source,
  reason,
  details = {},
  keepWatch = false,
  watchUntil = "",
  lastSeenState = "",
  priorStatus = "",
  lookupFailure = "",
}) => {
  const operation = await currentPaymentOperation({ client, record });
  const current = operation.record;
  if (!operation.owned) return currentPaymentOperationResult(current);
  const currentStatus = String(current.status || "").trim().toLowerCase();
  if (
    isPaymentTerminalStatus(currentStatus) &&
    currentStatus !== PAYMENT_STATUS_NEEDS_RECOVERY &&
    !shouldRetryEmailPartialDispatch({ record: current, source })
  ) {
    return {
      ok: true,
      httpStatus: 200,
      paymentRecord: current,
      response: buildPublicStatusBody(current),
    };
  }
  await requirePaymentResourceRevisions({ client, record: current });
  const normalizedPrior = String(priorStatus || "").trim().toLowerCase();
  const preserveLateWatchReview = isWebhookLateWatchRecovery(current, source, normalizedPrior);
  const restoreFailedStatus =
    normalizedPrior === PAYMENT_STATUS_FAILED &&
    !hasKnownCaptureRecord({ ...current, status: PAYMENT_STATUS_FAILED });
  const targetStatus = preserveLateWatchReview
    ? normalizedPrior === PAYMENT_STATUS_ABANDONED
      ? PAYMENT_STATUS_ABANDONED
      : PAYMENT_STATUS_NEEDS_RECOVERY
    : restoreFailedStatus
      ? PAYMENT_STATUS_FAILED
      : PAYMENT_STATUS_NEEDS_RECOVERY;
  const watch = current.lateCaptureWatchUntil || watchUntil;
  const failureScheduling = preserveLateWatchReview
    ? {
        reconciliationRecoveryTerminal: current.reconciliationRecoveryTerminal === true,
        nextRecoveryAt: String(current.nextRecoveryAt || "").trim() || "9999-12-31T23:59:59.999Z",
      }
    : isFutureIso(watch) && (keepWatch || isTransientVerificationFailure(reason))
      ? buildWatchFailureState(buildRecoveryFailureState(current))
      : buildRecoveryFailureState(current);
  let nextRecord;
  try {
    nextRecord = await patchPaymentRecord({
      client,
      record: current,
      set: {
        status: targetStatus,
        recoveryReason: preserveLateWatchReview ? current.recoveryReason : reason,
        ...(watchUntil && !current.lateCaptureWatchUntil ? { lateCaptureWatchUntil: watchUntil } : {}),
        ...(lastSeenState ? { providerOrderLastSeenState: lastSeenState } : {}),
        ...failureScheduling,
        finalizationLeaseId: "",
        finalizationLeaseExpiresAt: "",
        source,
        ...(Number(details?.createBookingStatus || 0) > 0
          ? {
              recoveryCategory: "booking_finalize",
              recoveryHttpStatus: Number(details.createBookingStatus),
            }
          : {}),
      },
      event: buildPaymentRecordEvent({
        status: targetStatus,
        source,
        reason,
        data: details,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    nextRecord = (await getPaymentRecordById(client, current._id)) || current;
  }

  return {
    ok: false,
    httpStatus: 202,
    paymentRecord: nextRecord,
    reason: lookupFailure || (Number(details?.createBookingStatus || 0) > 0 ? `booking_commit_failed_${details.createBookingStatus}` : reason),
    ...(preserveLateWatchReview &&
    nextRecord?.reconciliationRecoveryTerminal === true &&
    isTransientVerificationFailure(reason)
      ? { retryWebhook: true }
      : {}),
    response: {
      ...buildPublicStatusBody(nextRecord),
    },
  };
};

const holdCapturedUpgradeForReview = async ({ client, record, source, error }) => {
  const operation = await currentPaymentOperation({ client, record });
  const current = operation.record;
  if (isUpgradeCreditReview(current)) return buildUpgradeCreditReviewResult(current);
  if (!operation.owned || (isPaymentTerminalStatus(current.status) && current.status !== PAYMENT_STATUS_NEEDS_RECOVERY)) {
    return currentPaymentOperationResult(current);
  }
  let held;
  try {
    held = await patchPaymentRecord({ client, record: current, set: {
      status: PAYMENT_STATUS_NEEDS_RECOVERY,
      recoveryReason: error.code,
      recoveryCategory: "booking_finalize",
      recoveryHttpStatus: 409,
      providerRecoveryTerminal: true,
      providerRecoveryTerminalReason: error.code,
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: "",
      finalizationLeaseId: "",
      finalizationLeaseExpiresAt: "",
      source,
    }, event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_NEEDS_RECOVERY, source,
      reason: error.code, data: { capturedAmount: error.capturedAmount, requiredAmount: error.requiredAmount } }) });
  } catch (conflict) {
    if (!isConflictError(conflict)) throw conflict;
    const current = await getPaymentRecordById(client, record._id);
    return isUpgradeCreditReview(current) ? buildUpgradeCreditReviewResult(current) : currentPaymentOperationResult(current);
  }
  logSafeError(`Captured upgrade requires owner review: ${held._id}`, error);
  return buildUpgradeCreditReviewResult(held);
};

const rejectUntrustedFinalizeAttempt = async ({
  client,
  record,
  previousStatus = PAYMENT_STATUS_STARTED,
  source,
  reason,
  details = {},
  httpStatus = 400,
}) => {
  const safeStatus =
    String(previousStatus || "").trim().toLowerCase() === PAYMENT_STATUS_FINALIZING
      ? PAYMENT_STATUS_STARTED
      : String(previousStatus || PAYMENT_STATUS_STARTED).trim().toLowerCase();
  let nextRecord;
  try {
    nextRecord = await patchPaymentRecord({
      client,
      record,
      set: {
        status: safeStatus,
        source,
        finalizationLeaseId: "",
        finalizationLeaseExpiresAt: "",
      },
      event: buildPaymentRecordEvent({
        status: safeStatus,
        source,
        reason,
        data: details,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    nextRecord = (await getPaymentRecordById(client, record._id)) || record;
    const currentStatus = String(nextRecord.status || "").trim().toLowerCase();
    const terminal =
      isPaymentTerminalStatus(currentStatus) &&
      currentStatus !== PAYMENT_STATUS_NEEDS_RECOVERY;
    return {
      ok: terminal,
      httpStatus: terminal ? 200 : 202,
      paymentRecord: nextRecord,
      response: {
        ...buildPublicStatusBody(nextRecord),
        ok: terminal,
        ...(terminal
          ? {}
          : {
              error: "Payment state changed while verification was running.",
              code: "payment_state_changed",
            }),
      },
    };
  }
  return {
    ok: false,
    httpStatus,
    paymentRecord: nextRecord,
    response: {
      ...buildPublicStatusBody(nextRecord),
      ok: false,
      error: "Payment could not be verified.",
      code: reason,
    },
  };
};

const markTerminalFinalizeFailure = async ({
  client,
  record,
  source,
  reason,
  details = {},
  httpStatus = 400,
  extraTerminalSet = {},
  verifiedPriorPendingState = "",
}) => {
  const operation = await currentPaymentOperation({ client, record });
  if (!operation.owned) return currentPaymentOperationResult(operation.record);
  if (hasKnownCaptureRecord(operation.record)) {
    const retained = await holdCapturedReleaseForReview({ client, record: operation.record,
      patchRecord: patchPaymentRecord });
    return { ok: false, httpStatus: 202, paymentRecord: retained, response: buildPublicStatusBody(retained) };
  }
  const opState = String(operation.record.providerPaymentState || "").trim().toLowerCase();
  if (
    hasPreservedOwnerReview(operation.record) ||
    isPendingDodoStateBlockingRelease(opState, verifiedPriorPendingState)
  ) {
    return { ok: false, httpStatus: 202, paymentRecord: operation.record, response: buildPublicStatusBody(operation.record) };
  }
  await requirePaymentResourceRevisions({ client, record: operation.record });
  const stagedVerifiedTerminalState =
    verifiedPriorPendingState && ["failed", "cancelled"].includes(String(extraTerminalSet?.providerPaymentState || "").trim().toLowerCase())
      ? {
          providerPaymentState: extraTerminalSet.providerPaymentState,
          ...(extraTerminalSet.providerPaymentId ? { providerPaymentId: extraTerminalSet.providerPaymentId } : {}),
        }
      : {};
  let stagedRecord = operation.record;
  if (
    stagedRecord.status !== PAYMENT_STATUS_FAILED ||
    stagedRecord.resourceReleasePending !== true ||
    (stagedVerifiedTerminalState.providerPaymentState &&
      stagedRecord.providerPaymentState !== stagedVerifiedTerminalState.providerPaymentState)
  ) {
    try {
      stagedRecord = await patchPaymentRecord({
        client,
        record: stagedRecord,
        set: {
          status: PAYMENT_STATUS_FAILED,
          resourceReleasePending: true,
          resourceReleaseTargetStatus: PAYMENT_STATUS_FAILED,
          resourceReleaseReason: reason,
          finalizationLeaseId: "",
          finalizationLeaseExpiresAt: "",
          source,
          ...stagedVerifiedTerminalState,
        },
      });
    } catch (error) {
      if (!isConflictError(error)) throw error;
      return currentPaymentOperationResult(await getPaymentRecordById(client, record._id));
    }
  }
  const release = await releasePaymentResources({
    client,
    record: stagedRecord,
    reason,
    verifiedPriorPendingState,
  });
  if (!release.ok) {
    if (release.refused) return currentPaymentOperationResult(release.paymentRecord || stagedRecord);
    let pendingRecord;
    try {
      pendingRecord = await patchPaymentRecord({
        client,
        record: release.paymentRecord || stagedRecord,
        set: {
          status: PAYMENT_STATUS_NEEDS_RECOVERY,
          recoveryReason: "resource_release_pending",
          ...buildRecoveryFailureState(release.paymentRecord || stagedRecord),
          resourceReleasePending: true,
          resourceReleaseTargetStatus: PAYMENT_STATUS_FAILED,
          resourceReleaseReason: reason,
          source,
          finalizationLeaseId: "",
          finalizationLeaseExpiresAt: "",
        },
        event: buildPaymentRecordEvent({
          status: PAYMENT_STATUS_NEEDS_RECOVERY,
          source,
          reason: "resource_release_pending",
          data: { errors: release.errors },
        }),
      });
    } catch (error) {
      if (!isConflictError(error)) throw error;
      pendingRecord = (await getPaymentRecordById(client, record._id)) || release.paymentRecord || stagedRecord;
    }
    return {
      ok: false,
      httpStatus: 202,
      paymentRecord: pendingRecord,
      response: buildPublicStatusBody(pendingRecord),
    };
  }
  const releasedRecord = release.paymentRecord || stagedRecord;
  let nextRecord;
  try {
    nextRecord = await patchPaymentRecord({
      client,
      record: releasedRecord,
      set: {
        status: PAYMENT_STATUS_FAILED,
        recoveryReason: reason,
        source,
        resourceReleasePending: false,
        resourceReleaseTargetStatus: "",
        resourceReleaseReason: "",
        recoveryFailureCount: 0,
        reconciliationRecoveryTerminal: false,
        finalizationLeaseId: "",
        finalizationLeaseExpiresAt: "",
        ...extraTerminalSet,
      },
      event: buildPaymentRecordEvent({
        status: PAYMENT_STATUS_FAILED,
        source,
        reason,
        data: details,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return currentPaymentOperationResult(await getPaymentRecordById(client, record._id));
  }

  return {
    ok: false,
    httpStatus,
    paymentRecord: nextRecord,
    response: {
      ...buildPublicStatusBody(nextRecord),
      ok: false,
      error: "Payment finalization failed.",
    },
  };
};

const resolveClientSourceStatus = (source = "") => {
  const normalized = String(source || "").trim().toLowerCase();
  if (normalized === "webhook") return PAYMENT_STATUS_CAPTURED_WEBHOOK;
  return PAYMENT_STATUS_CAPTURED_CLIENT;
};

const finalizePaymentRecordInternal = async ({
  client,
  record,
  source = "client",
  providerData = {},
  providerCaptureObserved = false,
}) => {
  const normalizedSource = String(source || "client").trim().toLowerCase();

  if (!record?._id) {
    return {
      ok: false,
      httpStatus: 404,
      reason: "payment_record_not_found",
      response: {
        ok: false,
        error: "Payment record not found.",
      },
    };
  }
  if (isUpgradeCreditReview(record)) return buildUpgradeCreditReviewResult(record);

  const shouldRetryEmailDispatch = shouldRetryEmailPartialDispatch({
    record,
    source: normalizedSource,
  });
  const abandonedCaptureRecovery = canFinalizeAbandonedRecord({
    status: record.status,
    source: normalizedSource,
  });

  if (
    isPaymentTerminalStatus(record.status) &&
    String(record.status || "").trim().toLowerCase() !== PAYMENT_STATUS_NEEDS_RECOVERY &&
    !abandonedCaptureRecovery &&
    !shouldRetryEmailDispatch
  ) {
    return {
      ok: true,
      httpStatus: 200,
      paymentRecord: record,
      response: buildPublicStatusBody(record),
    };
  }

  const bookingPayload = sanitizeBookingPayload(record.bookingPayload);
  if (
    !abandonedCaptureRecovery &&
    (!String(bookingPayload.packageTitle || "").trim() ||
      (!String(bookingPayload.originalOrderId || "").trim() &&
        !String(bookingPayload.startTimeUTC || "").trim()))
  ) {
    return markRetryableFinalizeFailure({
      client,
      record,
      source: normalizedSource,
      reason: "payment_record_missing_booking_payload",
      details: providerData,
    });
  }

  const binding = validateImmutableProviderBinding({ record, providerData });
  if (!binding.ok) {
    return {
      ok: false,
      httpStatus: 409,
      paymentRecord: record,
      response: {
        ...buildPublicStatusBody(record),
        ok: false,
        error: "Payment proof does not belong to this checkout session.",
        code: binding.reason,
      },
    };
  }

  if (providerCaptureObserved && ["refunded", "disputed"].includes(record.providerPaymentState)) {
    const reason = "provider_capture_conflicts_with_settled_state";
    if (String(record.status || "").trim().toLowerCase() === PAYMENT_STATUS_ABANDONED) {
      const retained = await scheduleProviderRecoveryCheck({ client, record, failed: true, reason });
      return { ok: false, httpStatus: 202, reason, paymentRecord: retained, response: buildPublicStatusBody(retained) };
    }
    return markRetryableFinalizeFailure({ client, record, source: normalizedSource, reason, keepWatch: true });
  }

  if (!shouldRetryEmailDispatch && providerCaptureObserved) {
    const verifiedDodo = providerData?.verifiedDodoPayment || null;
    const result = await recordCapturedProviderState({
      client,
      record,
      currentOperation: currentPaymentOperation,
      patchRecord: patchPaymentRecord,
      source: normalizedSource,
      providerPaymentId:
        providerData?.dodoPaymentId ||
        providerData?.razorpayPaymentId ||
        providerData?.paypalPaymentId ||
        "",
      captureAmountUpdates:
        record.provider === "dodo" && verifiedDodo
          ? (cur) => getDodoCaptureAmountUpdates(cur, { totalAmount: verifiedDodo.total_amount, taxAmount: verifiedDodo.tax })
          : null,
      validateBinding:
        record.provider === "dodo" && verifiedDodo
          ? (cur) => validateDodoPayment({ record: cur, payment: verifiedDodo })
          : null,
    });
    if (!result.owned) {
      if (result.bindingError) {
        return { ok: false, httpStatus: 409, paymentRecord: result.record, response: { ok: false, code: result.bindingError.reason } };
      }
      if (result.conflictExhausted) {
        return { ok: false, httpStatus: 202, reason: "payment_record_update_conflict", paymentRecord: result.record, response: buildPublicStatusBody(result.record) };
      }
      return currentPaymentOperationResult(result.record, result.reason);
    }
    record = result.record;
  }

  const lease = await acquireFinalizationLease({
    client,
    record,
    source: normalizedSource,
  });
  if (!lease.acquired) {
    if (lease.ownerReviewBlocked) {
      return {
        ok: false,
        httpStatus: 202,
        reason: "payment_owner_review_required",
        paymentRecord: lease.record,
        response: buildPublicStatusBody(lease.record),
      };
    }
    if (lease.terminal) {
      return {
        ok: true,
        httpStatus: 200,
        paymentRecord: lease.record,
        response: buildPublicStatusBody(lease.record),
      };
    }
    return {
      ok: false,
      httpStatus: 202,
      reason: lease.conflictExhausted ? "payment_record_update_conflict" : "payment_finalization_in_progress",
      paymentRecord: lease.record,
      response: {
        ...buildPublicStatusBody(lease.record),
        status: PAYMENT_STATUS_FINALIZING,
      },
    };
  }
  let workingRecord = lease.record;
  const lateCaptureFromAbandoned =
    lease.previousStatus === PAYMENT_STATUS_ABANDONED;
  const lateCaptureFromFailed =
    lease.previousStatus === PAYMENT_STATUS_FAILED;

  const verification = await verifyProviderCapture({
    record: workingRecord,
    source: normalizedSource,
    providerData,
  });
  const operation = await currentPaymentOperation({ client, record: workingRecord });
  if (!operation.owned) return currentPaymentOperationResult(operation.record);
  if (verification.refunded === true) {
    const refunded = await recordVerifiedFullRefund({ client, record: workingRecord, verification, source: normalizedSource });
    return { ok: true, httpStatus: refunded.refundRequiresBookingSync ? 202 : 200,
      ...(refunded.refundRequiresBookingSync ? { reason: "refund_requires_booking_sync" } : {}),
      paymentRecord: refunded, response: buildPublicStatusBody(refunded) };
  }
  if (!verification.ok) {
    if (
      (verification.retryable ||
        verification.captured === true ||
        normalizedSource === "webhook") &&
      String(workingRecord.provider || "").trim().toLowerCase() !== "free" &&
      isTrustedRecoverySource(normalizedSource)
    ) {
      return markRetryableFinalizeFailure({
        client,
        record: workingRecord,
        source: normalizedSource,
        reason: verification.reason,
        details: providerData,
        keepWatch: verification.retryable === true || verification.captured === true,
        priorStatus: lease.previousStatus,
        lookupFailure: verification.lookupFailure,
      });
    }

    return rejectUntrustedFinalizeAttempt({
      client,
      record: workingRecord,
      previousStatus: record.status,
      source: normalizedSource,
      reason: verification.reason,
      details: providerData,
      httpStatus: getVerificationFailureHttpStatus(verification.reason),
    });
  }

  if (
    verification.trustedCapture === true &&
    String(workingRecord.provider || "").trim().toLowerCase() !== "free"
  ) {
    const verifiedDodo = providerData?.verifiedDodoPayment || null;
    const claimed = await recordCapturedProviderState({
      client,
      record: workingRecord,
      currentOperation: currentPaymentOperation,
      patchRecord: patchPaymentRecord,
      source: normalizedSource,
      priorStatus: lease.previousStatus,
      providerPaymentId:
        verification.providerPaymentId ||
        providerData?.dodoPaymentId ||
        providerData?.razorpayPaymentId ||
        providerData?.paypalPaymentId ||
        "",
      captureAmountUpdates:
        workingRecord.provider === "dodo"
          ? (cur) => getDodoCaptureAmountUpdates(cur, verifiedDodo ? { totalAmount: verifiedDodo.total_amount, taxAmount: verifiedDodo.tax } : verification)
          : null,
      validateBinding:
        workingRecord.provider === "dodo" && verifiedDodo
          ? (cur) => validateDodoPayment({ record: cur, payment: verifiedDodo })
          : null,
    });
    if (!claimed.owned) {
      if (claimed.bindingError) {
        return { ok: false, httpStatus: 409, paymentRecord: claimed.record, response: { ok: false, code: claimed.bindingError.reason } };
      }
      if (claimed.conflictExhausted) {
        return { ok: false, httpStatus: 202, reason: "payment_record_update_conflict", paymentRecord: claimed.record, response: buildPublicStatusBody(claimed.record) };
      }
      return currentPaymentOperationResult(claimed.record, claimed.reason);
    }
    workingRecord = claimed.record;
  }

  if (["paypal", "razorpay"].includes(workingRecord.provider) && verification.refundStatus === "partial") {
    workingRecord = await recordVerifiedPartialRefunds({ client, record: workingRecord, verification, source: normalizedSource });
    const current = await currentPaymentOperation({ client, record: workingRecord });
    if (!current.owned) return currentPaymentOperationResult(current.record);
  }

  let proofClaim;
  try {
    proofClaim = await preparePaymentProofClaim({
      client,
      record: workingRecord,
      providerOrderId:
        verification.providerOrderId || workingRecord.providerOrderId || "",
      providerPaymentId:
        verification.providerPaymentId || workingRecord.providerPaymentId || "",
    });
  } catch (error) {
    const duplicate = await normalizeMarkedDuplicatePaymentRecord({
      client,
      record: workingRecord,
      providerOrderId:
        verification.providerOrderId || workingRecord.providerOrderId || "",
      providerPaymentId:
        verification.providerPaymentId || workingRecord.providerPaymentId || "",
      error,
    });
    if (duplicate?._id) {
      const linked = !!String(duplicate.bookingId || "").trim();
      return {
        ok: linked,
        httpStatus: linked ? 200 : 202,
        ...(linked ? {} : { reason: "payment_proof_claimed_by_duplicate" }),
        paymentRecord: duplicate,
        response: buildPublicStatusBody(duplicate),
      };
    }
    return markRetryableFinalizeFailure({
      client,
      record: workingRecord,
      source: normalizedSource,
      reason: error?.code || "payment_proof_claim_failed",
      details: providerData,
    });
  }

  const captureStatus = resolveClientSourceStatus(normalizedSource);
  const captureAmountUpdates = workingRecord.provider === "dodo"
    ? getDodoCaptureAmountUpdates(workingRecord, verification) : {};
  try {
    workingRecord = await patchPaymentRecord({
      client,
      record: workingRecord,
      set: {
        status: PAYMENT_STATUS_FINALIZING,
        providerPaymentId: String(
          workingRecord.providerPaymentId || verification.providerPaymentId || ""
        ).trim(),
        providerSignature: String(
          workingRecord.providerSignature || providerData.razorpaySignature || ""
        ).trim(),
        payerEmail: String(
          verification.payerEmail || providerData.payerEmail || workingRecord.payerEmail || ""
        ).trim(),
        verificationState:
          String(workingRecord.provider || "").trim().toLowerCase() === "free"
            ? String(workingRecord.verificationState || "").trim()
            : "server_verified",
        verificationWarning: "",
        ...(workingRecord.provider !== "free" && workingRecord.verificationState !== "server_verified" ? {
          recoveryAttemptCount: 0,
          recoveryFailureCount: 0,
          reconciliationRecoveryTerminal: false,
          nextRecoveryAt: "",
        } : {}),
        paymentProofClaimId: String(proofClaim?._id || "").trim(),
        ...(Object.keys(captureAmountUpdates).length ? {
          providerPublicData: { ...workingRecord.providerPublicData, ...captureAmountUpdates },
        } : {}),
      },
      event: buildPaymentRecordEvent({
        status: captureStatus,
        source: normalizedSource,
        reason: "provider_capture_verified",
        data: {
          providerOrderId: workingRecord.providerOrderId || "",
          providerPaymentId:
            workingRecord.providerPaymentId || verification.providerPaymentId || "",
        },
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    const current = await getPaymentRecordById(client, workingRecord._id);
    return {
      ok: false,
      httpStatus: isPaymentTerminalStatus(current?.status) ? 200 : 202,
      ...(isPaymentTerminalStatus(current?.status) ? {} : { reason: "payment_record_update_conflict" }),
      paymentRecord: current || workingRecord,
      response: buildPublicStatusBody(current || workingRecord),
    };
  }

  const holdId = workingRecord.holdSnapshot?.slotHoldId || workingRecord.bookingPayload?.slotHoldId;
  const hold = await getHoldById(client, holdId);
  const lateCaptureLineage =
    lateCaptureFromAbandoned ||
    lateCaptureFromFailed ||
    workingRecord.capturedAfterFailure === true ||
    workingRecord.capturedAfterAbandonment === true;
  if (lateCaptureLineage || holdLostToPayment(hold, workingRecord)) {
    try {
      const recovered = await recoverCapturedPaymentAsReschedule({
        client,
        record: workingRecord,
        reason: lateCaptureFromFailed || workingRecord.capturedAfterFailure === true
          ? "captured_after_failure"
          : lateCaptureLineage
            ? "captured_after_abandonment"
            : "captured_after_hold_released",
        source: normalizedSource,
        providerData: {
          ...providerData,
          providerOrderId:
            verification.providerOrderId || workingRecord.providerOrderId || "",
          providerPaymentId:
            verification.providerPaymentId || workingRecord.providerPaymentId || "",
          payerEmail:
            verification.payerEmail || providerData.payerEmail || workingRecord.payerEmail || "",
        },
        paymentProofClaim: proofClaim,
      });
      if (recovered?._id) {
        if (isUpgradeCreditReview(recovered)) return buildUpgradeCreditReviewResult(recovered);
        return {
          ok: true,
          httpStatus: 200,
          paymentRecord: recovered,
          response: buildPublicStatusBody(recovered),
        };
      }
    } catch (error) {
      const current = await getPaymentRecordById(client, workingRecord._id);
      if (
        String(current?.status || "").trim().toLowerCase() ===
        PAYMENT_STATUS_REFUNDED
      ) {
        return {
          ok: true,
          httpStatus: 200,
          paymentRecord: current,
          response: buildPublicStatusBody(current),
        };
      }
      return markRetryableFinalizeFailure({
        client,
        record: workingRecord,
        source: normalizedSource,
        reason: error?.code || "late_capture_reschedule_failed",
        details: {
          code: getSafeErrorCode(error, "late_capture_reschedule_failed"),
        },
      });
    }

    return markRetryableFinalizeFailure({
      client,
      record: workingRecord,
      source: normalizedSource,
      reason: "late_capture_reschedule_incomplete",
    });
  }

  const createPayload = buildLegacyBookingPayload({
    record: workingRecord,
    providerData,
    source: normalizedSource,
  });
  const result = await invokeCreateBooking(createPayload, {
    documentClient: client,
    backendOwner: workingRecord.backendOwner,
    cutoverGeneration: Number(workingRecord.cutoverGeneration || 0),
    paymentFinalizeSource: normalizedSource,
    paymentProofClaim: proofClaim,
    paymentProofClaimId: String(proofClaim?._id || "").trim(),
    paymentFinalizationLeaseId: lease.leaseId,
    couponReservationId: String(workingRecord.couponReservationId || "").trim(),
    emailDispatchAlreadyComplete: isEmailDispatchComplete(
      workingRecord.emailDispatch
    ),
    emailDispatchCompletedAt: String(
      workingRecord.lastEmailDispatchAt ||
        workingRecord.updatedAt ||
        workingRecord.createdAt ||
        ""
    ).trim(),
    preserveHistoricalAccounting:
      workingRecord.historicalBookingReconstruction === true,
  });
  if (["upgrade_credit_changed_after_quote", "upgrade_credit_unverified"].includes(result.body?.code)) {
    return holdCapturedUpgradeForReview({ client, record: workingRecord, source: normalizedSource,
      error: Object.assign(new Error(result.body.error), { code: result.body.code }) });
  }

  if (result.body?.bookingId && (
    (result.status >= 200 && result.status < 300) ||
    (result.status === 503 && result.body.emailDispatch?.allSent === false) ||
    isBookingEmailSuppressed(result.body)
  )) {
    const deliveryUnknown = isEmailDeliveryUnknown(result.body);
    const bookingInactive = !deliveryUnknown && isBookingEmailSuppressed(result.body);
    const nextStatus = deliveryUnknown ? PAYMENT_STATUS_BOOKED : getLegacySuccessStatus(result.body?.emailDispatch);
    const bookingId = String(result.body.bookingId || "").trim();
    const bookingDoc = await client.fetch(
      `*[_type == "booking" && _id == $id][0]{
        paymentVerificationState,
        paymentVerificationWarning
      }`,
      { id: bookingId }
    );

    let nextRecord = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await getPaymentRecordById(client, workingRecord._id);
      const currentStatus = String(current?.status || "").trim().toLowerCase();
      if (
        current?._id &&
        [
          PAYMENT_STATUS_REFUNDED,
          PAYMENT_STATUS_FAILED,
          PAYMENT_STATUS_ABANDONED,
        ].includes(currentStatus)
      ) {
        nextRecord = current;
        break;
      }
      requirePaymentRevision(current);
      const completionOwned = resolveStoreBackend(current.backendOwner) === resolveStoreBackend(workingRecord.backendOwner) &&
        Number(current.cutoverGeneration || 0) === Number(workingRecord.cutoverGeneration || 0) &&
        String(current.bookingId || "").trim() === bookingId &&
        [String(lease.leaseId || ""), ""].includes(String(current.finalizationLeaseId || "").trim()) &&
        [PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_FINALIZING].includes(currentStatus);
      if (!completionOwned) {
        nextRecord = current;
        break;
      }
      const complete = !bookingInactive && isEmailDispatchComplete(current.emailDispatch);
      const completionDispatch = complete ? current.emailDispatch : normalizeObject(result.body?.emailDispatch);
      const completionUnknown = !complete && (current.emailDeliveryReviewRequired === true || deliveryUnknown);
      const completionSuppressed = !complete && !completionUnknown && bookingInactive;
      const completionStatus = complete || completionUnknown ? PAYMENT_STATUS_BOOKED : nextStatus;
      try {
        nextRecord = await patchPaymentRecord({
          client,
          record: current,
          set: {
            status: completionStatus,
            bookingId,
            recoveryReason: completionSuppressed ? "booking_inactive"
              : current.providerRefundDetailsMissing === true ? "provider_partial_refund_details_missing_owner_review"
              : completionUnknown ? "booking_email_delivery_review_required" : "",
            recoveryAttemptCount: 0,
            ...buildRecoveryCompletionState(current),
            nextRecoveryAt: "",
            finalizationLeaseId: "",
            finalizationLeaseExpiresAt: "",
            emailDispatch: completionDispatch,
            emailDispatchToken: String(
              complete || completionUnknown || completionSuppressed ? "" : result.body?.emailDispatchToken || ""
            ).trim(),
            emailDispatchRequired: completionStatus === PAYMENT_STATUS_EMAIL_PARTIAL && !completionSuppressed,
            emailDeliveryReviewRequired: completionUnknown,
            verificationState: String(
              bookingDoc?.paymentVerificationState || workingRecord.verificationState || ""
            ).trim(),
            verificationWarning: String(
              bookingDoc?.paymentVerificationWarning || ""
            ).trim(),
            ...(workingRecord.historicalBookingReconstruction === true
              ? {
                  historicalBookingReconstruction: false,
                  historicalBookingReconstructedAt: nowIso(),
                  historicalAccountingPreserved: true,
                }
              : {}),
          },
          event: buildPaymentRecordEvent({
            status: completionStatus,
            source: normalizedSource,
            data: {
              bookingId,
              emailDispatch: completionDispatch,
            },
          }),
        });
        break;
      } catch (error) {
        if (!isConflictError(error) || attempt === 4) throw error;
      }
    }

    if (nextRecord?.bookingId === bookingId && nextRecord.refundState === "partial" && nextRecord.refundRequiresBookingSync === true &&
        resolveStoreBackend(nextRecord.backendOwner) === resolveStoreBackend(workingRecord.backendOwner) && Number(nextRecord.cutoverGeneration || 0) === Number(workingRecord.cutoverGeneration || 0)) {
      const effects = await applyRefundEffects({ client, record: nextRecord,
        refund: { full: false, processedAmountInSubunits: nextRecord.refundProcessedAmountInSubunits },
        applyBookingRefund: await loadBookingRefundHandler() });
      if (effects.ok) nextRecord = await completeRefundBookingSync({ client, record: nextRecord, sync: effects.sync });
    }
    return {
      ok: true,
      httpStatus: 200,
      paymentRecord: nextRecord,
      response: buildPublicStatusBody(nextRecord),
    };
  }

  const reason =
    String(result.body?.error || result.body?.message || "").trim() ||
    `finalize_failed_${result.status}`;
  const currentAfterBookingAttempt = await getPaymentRecordById(
    client,
    workingRecord._id
  );
  if (
    currentAfterBookingAttempt?._id &&
    isPaymentTerminalStatus(currentAfterBookingAttempt.status) &&
    String(currentAfterBookingAttempt.status || "").trim().toLowerCase() !==
      PAYMENT_STATUS_NEEDS_RECOVERY
  ) {
    return {
      ok: true,
      httpStatus: 200,
      paymentRecord: currentAfterBookingAttempt,
      response: buildPublicStatusBody(currentAfterBookingAttempt),
    };
  }
  if (
    String(workingRecord.provider || "").trim().toLowerCase() !== "free" &&
    isTrustedRecoverySource(normalizedSource)
  ) {
    return markRetryableFinalizeFailure({
      client,
      record: workingRecord,
      source: normalizedSource,
      reason,
      details: {
        createBookingStatus: result.status,
        createBookingBody: result.body,
      },
    });
  }

  return markTerminalFinalizeFailure({
    client,
    record: workingRecord,
    source: normalizedSource,
    reason,
    details: {
      createBookingStatus: result.status,
      createBookingBody: result.body,
    },
    httpStatus: result.status >= 400 ? result.status : 400,
  });
};

const abandonStartedPaymentRecord = async ({
  client,
  record,
  reason,
  releaseCouponReservation = null,
  lastSeenState = "",
  extraTerminalSet = {},
  verifiedPriorPendingState = "",
}) => {
  const current = (await getPaymentRecordById(client, record._id)) || record;
  const currentStatus = String(current.status || "").trim().toLowerCase();
  if (hasKnownCaptureRecord(current)) {
    const retained = await holdCapturedReleaseForReview({ client, record: current, patchRecord: patchPaymentRecord });
    return { ok: false, httpStatus: 202, reason: "captured_payment_release_requires_review", paymentRecord: retained, response: buildPublicStatusBody(retained) };
  }
  const curState = String(current.providerPaymentState || "").trim().toLowerCase();
  if (
    hasPreservedOwnerReview(current) ||
    isPendingDodoStateBlockingRelease(curState, verifiedPriorPendingState)
  ) {
    return { ok: false, httpStatus: 202, reason: hasPreservedOwnerReview(current) ? "payment_owner_review_required" : "dodo_payment_still_live",
      paymentRecord: current, response: buildPublicStatusBody(current) };
  }
  const canStageAbandonment =
    currentStatus === PAYMENT_STATUS_STARTED ||
    currentStatus === PAYMENT_STATUS_NEEDS_RECOVERY ||
    (currentStatus === PAYMENT_STATUS_ABANDONED &&
      current.resourceReleasePending === true);

  if (!canStageAbandonment) {
    return {
      ok: currentStatus === PAYMENT_STATUS_ABANDONED,
      httpStatus: isPaymentTerminalStatus(currentStatus) ? 200 : 202,
      ...(isPaymentTerminalStatus(currentStatus) ? {} : { reason: "payment_not_abandonable" }),
      paymentRecord: current,
      response: buildPublicStatusBody(current),
    };
  }

  await requirePaymentResourceRevisions({ client, record: current });
  const stagedVerifiedTerminalState =
    verifiedPriorPendingState && ["failed", "cancelled"].includes(String(extraTerminalSet?.providerPaymentState || "").trim().toLowerCase())
      ? {
          providerPaymentState: extraTerminalSet.providerPaymentState,
          ...(extraTerminalSet.providerPaymentId ? { providerPaymentId: extraTerminalSet.providerPaymentId } : {}),
        }
      : {};
  let stagedRecord = current;
  if (
    currentStatus !== PAYMENT_STATUS_ABANDONED ||
    (stagedVerifiedTerminalState.providerPaymentState &&
      current.providerPaymentState !== stagedVerifiedTerminalState.providerPaymentState)
  ) {
    const recoveryAttemptCount = Number(current.recoveryAttemptCount || 0) + 1;
    try {
      stagedRecord = await patchPaymentRecord({
        client,
        record: current,
        set: {
          status: PAYMENT_STATUS_ABANDONED,
          recoveryReason: reason,
          recoveryAttemptCount,
          nextRecoveryAt: getNextPaymentRecoveryAt(recoveryAttemptCount),
          resourceReleasePending: true,
          resourceReleaseTargetStatus: PAYMENT_STATUS_ABANDONED,
          resourceReleaseReason: reason,
          finalizationLeaseId: "",
          finalizationLeaseExpiresAt: "",
          ...stagedVerifiedTerminalState,
        },
        event: buildPaymentRecordEvent({
          status: PAYMENT_STATUS_ABANDONED,
          source: "reconcile",
          reason: `${reason}_release_staged`,
        }),
      });
    } catch (error) {
      if (!isConflictError(error)) throw error;
      const fresh = (await getPaymentRecordById(client, current._id)) || current;
      return {
        ok:
          String(fresh.status || "").trim().toLowerCase() ===
          PAYMENT_STATUS_ABANDONED,
        httpStatus: 202,
        reason: "payment_record_update_conflict",
        paymentRecord: fresh,
        response: buildPublicStatusBody(fresh),
      };
    }
  }

  const release = await releasePaymentResources({
    client,
    record: stagedRecord,
    reason,
    releaseCouponReservation,
    verifiedPriorPendingState,
  });
  if (!release.ok) {
    if (release.refused) return currentPaymentOperationResult(release.paymentRecord || stagedRecord);
    let pendingRecord;
    try {
      pendingRecord = await patchPaymentRecord({
        client,
        record: release.paymentRecord || stagedRecord,
        set: {
          status: PAYMENT_STATUS_ABANDONED,
          recoveryReason: "resource_release_pending",
          ...buildRecoveryFailureState(release.paymentRecord || stagedRecord),
          resourceReleasePending: true,
          resourceReleaseTargetStatus: PAYMENT_STATUS_ABANDONED,
          resourceReleaseReason: reason,
        },
        event: buildPaymentRecordEvent({
          status: PAYMENT_STATUS_ABANDONED,
          source: "reconcile",
          reason: "resource_release_pending",
          data: { errors: release.errors },
        }),
      });
    } catch (error) {
      if (!isConflictError(error)) throw error;
      pendingRecord =
        (await getPaymentRecordById(client, stagedRecord._id)) || stagedRecord;
    }
    return {
      ok: false,
      httpStatus: 202,
      reason: "resource_release_pending",
      paymentRecord: pendingRecord,
      response: buildPublicStatusBody(pendingRecord),
    };
  }
  const releasedRecord = release.paymentRecord || stagedRecord;
  const shouldWatchForLateCapture = !!String(
    releasedRecord.providerOrderId || ""
  ).trim();
  const watchUntil = shouldWatchForLateCapture
    ? releasedRecord.lateCaptureWatchUntil || getFutureIso(LATE_CAPTURE_WATCH_HOURS * 60 * 60) : "";
  let nextRecord;
  try {
    nextRecord = await patchPaymentRecord({
      client,
      record: releasedRecord,
      set: {
        status: PAYMENT_STATUS_ABANDONED,
        recoveryReason: reason,
        resourceReleasePending: false,
        resourceReleaseTargetStatus: "",
        resourceReleaseReason: "",
        recoveryFailureCount: 0,
        reconciliationRecoveryTerminal: false,
        ...(lastSeenState ? { providerOrderLastSeenState: lastSeenState } : {}),
        lateCaptureWatchUntil: watchUntil,
        nextRecoveryAt: isFutureIso(watchUntil) ? getFutureIso(60 * 60) : "",
        ...extraTerminalSet,
      },
      event: buildPaymentRecordEvent({
        status: PAYMENT_STATUS_ABANDONED,
        source: "reconcile",
        reason,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    nextRecord =
      (await getPaymentRecordById(client, releasedRecord._id)) || releasedRecord;
  }

  return {
    ok:
      String(nextRecord.status || "").trim().toLowerCase() ===
      PAYMENT_STATUS_ABANDONED,
    httpStatus: 200,
    paymentRecord: nextRecord,
    response: buildPublicStatusBody(nextRecord),
  };
};

const createProviderOrderForRecord = async (
  record = {},
  { allowProviderCreate = false } = {}
) => {
  const provider = String(record.provider || "").trim().toLowerCase();
  const bookingPayload = sanitizeBookingPayload(record.bookingPayload);
  const pricing = normalizeObject(record.pricingSnapshot);
  const amount = Number(pricing.netAmount || 0);
  const currency = resolvePaymentCurrency(record, { fallback: provider === "paypal" ? getPayPalCurrency() : provider === "razorpay" ? getRazorpayCurrency() : "USD" });
  const idempotencyKey = String(record.providerIdempotencyKey || "").trim();

  if (provider === "dodo") {
    if (currency !== "USD") throw Object.assign(new Error("Dodo checkout currency is invalid."), { status: 409, code: "dodo_currency_mismatch" });
    return createDodoCheckout({ record, lookupOnly: !allowProviderCreate });
  }

  if (provider === "razorpay") {
    return createRazorpayOrder({
      amount,
      currency,
      receipt: idempotencyKey,
      lookupOnly: !allowProviderCreate,
      notes: {
        paymentRecordId: record._id,
        bookingSeedKey: record.bookingSeedKey || "",
        holdId: bookingPayload.slotHoldId || "",
        startTimeUTC: bookingPayload.startTimeUTC || "",
        packageTitle: bookingPayload.packageTitle || "",
        originalOrderId: bookingPayload.originalOrderId || "",
        referralCode: bookingPayload.referralCode || "",
        couponCode: bookingPayload.couponCode || "",
      },
    });
  }

  if (provider === "paypal") {
    const providerPayload = await createPayPalOrder({
      amount,
      currency,
      description: `${bookingPayload.packageTitle} booking`,
      customId: record._id,
      requestId: idempotencyKey,
    });
    return {
      ...providerPayload,
      clientId: resolvePaymentProviders()?.paypal?.clientId || "",
    };
  }

  throw Object.assign(new Error("Unsupported payment provider."), {
    status: 400,
    code: "unsupported_payment_provider",
  });
};

const createOrReusePaymentRecordForStart = async ({
  client,
  provider,
  bookingPayload,
  rawBookingPayload,
  holdDoc,
  quote,
  quoteFingerprint,
  upgradeIntentSnapshot = null,
  prepareCouponReservation = null,
  appendCouponReservation = null,
  backendOwner = "supabase",
  cutoverGeneration = 0,
}) => {
  const bookingSeedKey = buildBookingSeedKey({
    provider,
    packageTitle: bookingPayload.packageTitle,
    originalOrderId: bookingPayload.originalOrderId,
    startTimeUTC: bookingPayload.startTimeUTC,
    email: bookingPayload.email,
  });
  const pricingFingerprint = buildRecordPricingFingerprint({
    provider,
    bookingPayload,
    quote,
    currency: quote.currency,
  });

  const baseSessionScope = buildPaymentSessionScope({
    bookingPayload,
    holdNonce: holdDoc?.holdNonce || "",
  });
  const isUpgrade = !!String(bookingPayload.originalOrderId || "").trim();
  const upgradeIntentId = String(upgradeIntentSnapshot?.intentId || "").trim();
  if (isUpgrade && !upgradeIntentId) {
    const error = new Error("Upgrade authorization is missing its stable intent ID.");
    error.status = 409;
    error.code = "upgrade_intent_id_missing";
    throw error;
  }
  const sessionScope = isUpgrade
    ? `${baseSessionScope}:${upgradeIntentId}`
    : baseSessionScope;
  const paymentRecordId = buildPaymentSessionRecordId(sessionScope);
  const startClaimId = isUpgrade
    ? buildPaymentUpgradeLockId(`upgrade:${quote.upgradeContext.rootOrderId}`)
    : buildPaymentStartClaimId(sessionScope);
  let previousClaim = null;
  if (isUpgrade) {
    const claim = await getDocumentById({
      client,
      id: startClaimId,
      type: PAYMENT_UPGRADE_LOCK_TYPE,
    });
    const existing = claim?.paymentRecordId
      ? await getPaymentRecordById(client, claim.paymentRecordId)
      : null;
    if (!claim) {
      const legacyPayments = await client.fetch(
        `*[_type == "paymentRecord" && bookingPayload.originalOrderId in $ids && status in $statuses][0]{_id}`,
        { ids: [quote.upgradeContext.rootOrderId, ...quote.upgradeContext.paidBookings.map(booking => booking._id)],
          statuses: [PAYMENT_STATUS_STARTED, PAYMENT_STATUS_CAPTURED_CLIENT, PAYMENT_STATUS_CAPTURED_WEBHOOK,
            PAYMENT_STATUS_FINALIZING, PAYMENT_STATUS_NEEDS_RECOVERY, "verified_server"] }
      );
      if (legacyPayments?._id) {
        throw Object.assign(new Error("Another upgrade is already using this booking's credit."), {
          status: 409, code: "upgrade_already_in_progress",
        });
      }
    }
    if (existing?.bookingId && [PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL].includes(existing.status)) {
      if (!quote.upgradeContext.paidBookings.some(booking => booking._id === existing.bookingId)) {
        throw Object.assign(new Error("The original booking changed. Please review the upgrade again."), {
          status: 409, code: "upgrade_credit_changed_after_quote",
        });
      }
      previousClaim = claim;
    }
    if (!existing?._id || previousClaim) {
      const fields = ["discord", "specs", "mainGame", "message", "localTimeZone"].filter(
        field => Object.hasOwn(rawBookingPayload, field) &&
          (typeof rawBookingPayload[field] !== "string" || rawBookingPayload[field].trim())
      );
      Object.assign(bookingPayload, validateBookingContact(rawBookingPayload, { fields }));
    }
  }
  const providerIdempotencyKey = buildPaymentProviderIdempotencyKey(paymentRecordId);
  const orderCreationLeaseId =
    provider === "free" ? "" : crypto.randomUUID();
  const expiresAt = getPaymentHoldExpiryIso(PAYMENT_HOLD_MINUTES);
  let couponReservationPlan = null;
  if (holdDoc?._id) requirePaymentRevision(holdDoc);
  let appendReservation = appendCouponReservation;
  if (String(bookingPayload.couponCode || "").trim()) {
    const loadedHandlers =
      typeof prepareCouponReservation === "function" &&
      typeof appendCouponReservation === "function"
        ? {}
        : await loadCouponReservationHandlers();
    const prepare =
      prepareCouponReservation || loadedHandlers.prepareCouponReservation;
    appendReservation =
      appendReservation || loadedHandlers.appendCouponReservation;
    if (typeof prepare !== "function" || typeof appendReservation !== "function") {
      const error = new Error("Coupon reservation service is unavailable.");
      error.status = 503;
      error.code = "coupon_reservation_unavailable";
      throw error;
    }
    couponReservationPlan = await prepare({
      client,
      couponCode: bookingPayload.couponCode,
      ownerId: paymentRecordId,
      expiresAt,
      paymentRecordId,
    });
  }
  const refreshedHoldToken = holdDoc?._id
    ? issueHoldToken({
        holdId: holdDoc._id,
        startTimeUTC: holdDoc.startTimeUTC || bookingPayload.startTimeUTC,
        expiresAt,
        holdNonce: holdDoc.holdNonce || "",
        backend: backendOwner,
        cutoverGeneration,
      })
    : "";
  const createdAt = nowIso();
  const doc = {
    _id: paymentRecordId,
    _type: PAYMENT_RECORD_TYPE,
    backendOwner: resolveStoreBackend(backendOwner),
    cutoverGeneration: Math.max(0, Number(cutoverGeneration) || 0),
    provider,
    status: PAYMENT_STATUS_STARTED,
    bookingSeedKey,
    pricingFingerprint,
    quoteFingerprint,
    quoteFingerprintVersion: 2,
    sessionScope,
    startClaimId,
    providerIdempotencyKey,
    couponReservationId: String(
      couponReservationPlan?.redemption?._id || ""
    ).trim(),
    bookingFinalizationKey: provider === "free" ? bookingSeedKey : "",
    bookingPayload: {
      ...bookingPayload,
      paymentProvider: provider,
      slotHoldToken: refreshedHoldToken || bookingPayload.slotHoldToken || "",
      slotHoldExpiresAt: expiresAt,
    },
    pricingSnapshot: buildPricingSnapshot(quote, resolvePaymentCurrency({ bookingPayload,
      pricingSnapshot: { currency: quote.currency },
      providerPublicData: { currency: provider === "free" ? (quote.currency || "USD") : provider === "paypal" ? getPayPalCurrency() : provider === "razorpay" ? getRazorpayCurrency() : "USD" } })),
    ...(upgradeIntentSnapshot ? { upgradeIntentSnapshot } : {}),
    holdSnapshot: {
      slotHoldId: bookingPayload.slotHoldId || "",
      slotHoldToken: refreshedHoldToken || bookingPayload.slotHoldToken || "",
      slotHoldExpiresAt: expiresAt,
      hostDate: holdDoc?.hostDate || "",
      hostTime: holdDoc?.hostTime || "",
      phase: holdDoc?._id ? HOLD_PHASE_PAYMENT_PENDING : HOLD_PHASE_HOLDING,
    },
    providerOrderId: "",
    providerPaymentId: "",
    payerEmail: String(bookingPayload.email || "").trim(),
    verificationState: "",
    verificationWarning: "",
    bookingId: "",
    recoveryReason: "",
    attemptCount: 0,
    lastAttemptAt: "",
    source: "start",
    providerPublicData: provider === "dodo" ? {
      currency: "USD",
      productId: resolveDodoProductId(bookingPayload.packageTitle),
      taxInclusive: false,
      environment: outsideSetting("DODO_PAYMENTS_ENVIRONMENT"),
    } : {},
    orderState: provider === "free" ? "not_required" : "creating",
    orderCreationLeaseId,
    orderCreationLeaseExpiresAt:
      provider === "free" ? "" : getFutureIso(FINALIZATION_LEASE_SECONDS),
    sessionExpiresAt: expiresAt,
    emailDispatch: {},
    emailDispatchRequired: true,
    events: [
      buildPaymentRecordEvent({
        status: PAYMENT_STATUS_STARTED,
        source: "start",
        reason: "payment_session_claimed",
        data: {
          slotHoldId: bookingPayload.slotHoldId || "",
          startClaimId,
        },
      }),
    ],
    createdAt,
    updatedAt: createdAt,
  };
  const claim = {
    _id: startClaimId,
    _type: isUpgrade ? PAYMENT_UPGRADE_LOCK_TYPE : PAYMENT_START_CLAIM_TYPE,
    backendOwner: resolveStoreBackend(backendOwner),
    scope: sessionScope,
    paymentRecordId,
    provider,
    quoteFingerprint,
    createdAt,
    updatedAt: createdAt,
  };
  const holdPatch = holdDoc?._id
    ? {
        backendOwner: resolveStoreBackend(backendOwner),
        cutoverGeneration: Math.max(0, Number(cutoverGeneration) || 0),
        phase: HOLD_PHASE_PAYMENT_PENDING,
        paymentRecordId,
        paymentProvider: provider,
        packageTitle: bookingPayload.packageTitle || holdDoc.packageTitle || "",
        expiresAt,
      }
    : {};
  let record = await createStartClaimAndRecord({
    client,
    claim,
    record: doc,
    holdDoc,
    holdPatch,
    couponReservationPlan,
    appendCouponReservation: appendReservation,
    previousClaim,
    creditSources: isUpgrade ? quote.upgradeContext.creditSources : [],
  });

  const reusedClaim = record._id && record.startClaimId && record.createdAt !== createdAt
    ? await getDocumentById({ client, id: record.startClaimId, type: record.startClaimId.startsWith("paymentUpgradeLock.") ? PAYMENT_UPGRADE_LOCK_TYPE : PAYMENT_START_CLAIM_TYPE })
    : null;
  const recordCompat = resolveCompatibleQuoteFingerprint({ record, claim: reusedClaim });
  if (isUpgrade) {
    const conflict = buildUpgradeLockConflictError({
      record, bookingPayload, sessionScope,
      buildLockedSession: (rec) => buildLockedSessionPayload(rec, recordCompat),
      allowedReuseStatuses: [PAYMENT_STATUS_STARTED, PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL],
    });
    if (conflict) throw conflict;
  }
  if (!recordCompat.quoteFingerprintValid) {
    throw Object.assign(new Error("This payment session cannot be resumed. Check its status instead."), {
      status: 409, code: "quote_fingerprint_invalid", lockedSession: buildLockedSessionPayload(record, recordCompat),
    });
  }

  retryFlow.assertMatchingClaimedSession({
    record, provider, quoteFingerprint, recordCompat,
    buildProviderPayloadFromRecord, buildRefreshedHoldBody, issuePaymentAccessTokenForRecord,
    buildLockedSession: buildLockedSessionPayload,
  });
  if (provider === "free" || String(record.providerOrderId || "").trim()) {
    return { record, checkoutCreated: false };
  }
  if (
    !orderCreationLeaseId ||
    String(record.orderCreationLeaseId || "").trim() !== orderCreationLeaseId
  ) {
    const current = (await getPaymentRecordById(client, record._id)) || record;
    if (String(current.providerOrderId || "").trim()) return { record: current, checkoutCreated: false };
    const error = new Error("This payment session is already creating its provider order.");
    error.status = 409;
    error.code = "provider_order_creation_in_progress";
    error.lockedSession = buildLockedSessionPayload(current, recordCompat);
    throw error;
  }

  let providerPayload;
  try {
    providerPayload = await createProviderOrderForRecord(record, {
      allowProviderCreate: true,
    });
  } catch (error) {
    const operation = await currentPaymentOperation({
      client, record, leaseField: "orderCreationLeaseId",
    });
    if (!operation.owned) {
      if (String(operation.record.providerOrderId || "").trim()) {
        return { record: operation.record, checkoutCreated: false };
      }
      error.status = Number(error?.status) >= 400 ? Number(error.status) : 503;
      throw error;
    }
    await patchPaymentRecord({
      client,
      record,
      set: {
        status: PAYMENT_STATUS_NEEDS_RECOVERY,
        orderState: "creation_ambiguous",
        recoveryReason: "provider_order_creation_ambiguous",
        ...buildRecoveryFailureState(record),
        orderCreationLeaseId: "",
        orderCreationLeaseExpiresAt: "",
      },
      event: buildPaymentRecordEvent({
        status: PAYMENT_STATUS_NEEDS_RECOVERY,
        source: "start",
        reason: "provider_order_creation_ambiguous",
        data: { provider, code: String(error?.code || "").trim() },
      }),
    }).catch(() => null);
    error.status = Number(error?.status) >= 400 ? Number(error.status) : 503;
    error.code = error?.code || "provider_order_creation_ambiguous";
    throw error;
  }

  record = await attachImmutableProviderOrder({ client, record, providerPayload });
  return { record, checkoutCreated: true };
};

export const startPaymentSession = async ({
  body,
  client = createCommerceWriteClient(),
  backend = resolveStoreBackend(client?.backend),
  cutoverGeneration = 0,
  prepareCouponReservation = null,
  appendCouponReservation = null,
  authorizedFreeCheckout = false,
  cookieHeader = "",
}) => {
  const serverSessionsEnabled = resolveServerPaymentSessionsEnabled();
  if (!serverSessionsEnabled) {
    return {
      httpStatus: 503,
      body: {
        ok: false,
        error: "Server payment sessions are disabled.",
      },
    };
  }

  const requestBody = normalizeObject(body);
  const rawBookingPayload = normalizeObject(requestBody.bookingPayload);
  const requestedProvider = String(requestBody.provider || "").trim().toLowerCase();
  let pinnedCutoverGeneration = Math.max(
    0,
    Number(cutoverGeneration) || 0
  );

  if (!String(rawBookingPayload.packageTitle || "").trim()) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        error: "Package details are required to start payment.",
      },
    };
  }

  try {
    let contact = {};
    let hold = null, scope = "", existing = null, existingClaim = null;
    if (!String(rawBookingPayload.originalOrderId || "").trim()) {
      const holdId = String(rawBookingPayload.slotHoldId || "").trim();
      hold = holdId ? await getHoldById(client, holdId) : null;
      scope = buildPaymentSessionScope({
        bookingPayload: rawBookingPayload,
        holdNonce: hold?.holdNonce || "",
      });
      existingClaim = await getDocumentById({
        client,
        id: buildPaymentStartClaimId(scope),
        type: PAYMENT_START_CLAIM_TYPE,
      });
      existing = existingClaim?.paymentRecordId
        ? await getPaymentRecordById(client, existingClaim.paymentRecordId)
        : null;
      if (!existing?._id) contact = validateBookingContact(rawBookingPayload);
    }
    const bookingPayload = sanitizeBookingPayload({ ...rawBookingPayload, ...contact });
    let upgradeIntentSnapshot = null;
    if (bookingPayload.originalOrderId) {
      if (!String(bookingPayload.email || "").trim()) {
        return {
          httpStatus: 400,
          body: {
            ok: false,
            code: "upgrade_email_required",
            error: "The original booking email is required to start an upgrade.",
          },
        };
      }
      const verifiedUpgradeIntent = verifyUpgradeIntentToken({
        token: bookingPayload.upgradeIntentToken,
        bookingId: bookingPayload.originalOrderId,
        email: bookingPayload.email,
        targetPackageTitle: bookingPayload.packageTitle,
        backend,
        cutoverGeneration: pinnedCutoverGeneration,
      });
      if (!verifiedUpgradeIntent) {
        return {
          httpStatus: 403,
          body: {
            ok: false,
            code: "upgrade_intent_invalid",
            error: "Upgrade authorization expired or no longer matches.",
          },
        };
      }
      upgradeIntentSnapshot = freezeUpgradeIntent({
        payload: verifiedUpgradeIntent,
      });
      const baseScope = buildPaymentSessionScope({ bookingPayload, holdNonce: "" });
      scope = `${baseScope}:${String(upgradeIntentSnapshot.intentId || "").trim()}`;
      existing = await getPaymentRecordById(client, buildPaymentSessionRecordId(scope));
      existingClaim = existing?.startClaimId
        ? await getDocumentById({ client, id: existing.startClaimId, type: PAYMENT_UPGRADE_LOCK_TYPE })
        : null;
    }

    const submittedQuoteFingerprint = String(requestBody.quoteFingerprint || "").trim();
    const providers = resolvePaymentProviders();
    const prePricingRetry = await retryFlow.tryPrePricingRetryStart({
      client, existing, claim: existingClaim, scope, submittedQuoteFingerprint, requestedProvider, bookingPayload, hold, providers,
      assertStartableHold, buildRefreshedHoldBody, buildProviderPayloadFromRecord, buildPublicStatusBody,
      buildBrowserCompletionBody, buildLockedSession: buildLockedSessionPayload,
      issuePaymentAccessTokenForRecord, finalizePaymentRecordInternal,
      guardDodoCheckoutReuse, inspectDodoCheckout, patchRecord: patchPaymentRecord, getHoldById,
    });
    if (prePricingRetry) return prePricingRetry;

    const { currency: requestedCurrency } = resolveQuoteRequestCurrency({ providers, requestedProvider, originalOrderId: bookingPayload.originalOrderId });
    const quote = authorizedFreeCheckout
      ? {
          paymentProvider: "free",
          effectiveGrossAmount: 0,
          effectiveDiscountAmount: 0,
          effectiveDiscountPercent: 0,
          effectiveNetAmount: 0,
          referralDiscountAmount: 0,
          referralDiscountPercent: 0,
          effectiveCommissionPercent: 0,
          commissionAmount: 0,
          couponDiscountAmount: 0,
          couponDiscountPercent: 0,
          couponDiscountType: "",
          couponDiscountValue: 0,
          canCombineWithReferral: false,
          effectiveReferralCode: "",
          effectiveReferralId: "",
        }
      : await resolvePaymentQuote({
          packageTitle: bookingPayload.packageTitle,
          originalOrderId: bookingPayload.originalOrderId || "",
          referralId: bookingPayload.referralId || "",
          referralCode: bookingPayload.referralCode || "",
          couponCode: bookingPayload.couponCode || "",
          currency: requestedCurrency,
          client,
        });
    const quoteProvider = String(quote.paymentProvider || "").trim().toLowerCase();
    const quoteCurrency = bookingPayload.originalOrderId
      ? String(quote.currency || "USD").trim().toUpperCase() || "USD"
      : String(quote.currency || requestedCurrency || "USD").trim().toUpperCase() || "USD";
    const pricedQuote = { ...quote, currency: quoteCurrency };
    const upgradeProvErr = bookingPayload.originalOrderId && quoteProvider !== "free"
      ? validateUpgradeQuoteProvider({ providers, requestedProvider, quoteCurrency }) : null;
    if (upgradeProvErr) return { httpStatus: upgradeProvErr.status, body: { ok: false, code: upgradeProvErr.code, error: upgradeProvErr.error } };
    const currentQuoteFingerprint = buildQuoteFingerprint({ bookingPayload, quote: pricedQuote, currency: quoteCurrency });
    if (
      !authorizedFreeCheckout &&
      ((!submittedQuoteFingerprint && !isLegacyCheckoutCompatibilityOpen()) ||
        (submittedQuoteFingerprint && submittedQuoteFingerprint !== currentQuoteFingerprint))
    ) {
      return {
        httpStatus: 409,
        body: {
          ok: false, error: "The checkout price changed. Please review the updated total.",
          code: submittedQuoteFingerprint ? "quote_fingerprint_mismatch" : "quote_fingerprint_required",
          currency: quoteCurrency, quote: buildQuotePayload(pricedQuote), quoteFingerprint: currentQuoteFingerprint, providers,
        },
      };
    }
    let provider = "";
    if (quoteProvider === "free") {
      if (requestedProvider && requestedProvider !== "free") return { httpStatus: 400, body: { ok: false, error: "Free checkout cannot be started with a paid provider." } };
      provider = "free";
    } else {
      if (requestedProvider === "free") return { httpStatus: 400, body: { ok: false, error: "Paid quotes cannot be forced into the free checkout path." } };
      provider = requestedProvider || "";
    }
    if (!provider) return { httpStatus: 400, body: { ok: false, error: "A payment provider is required to start checkout." } };

    if (provider !== "free" && provider !== "paypal" && provider !== "razorpay" && provider !== "dodo") {
      return {
        httpStatus: 400,
        body: { ok: false, error: "Unsupported payment provider." },
      };
    }

    if (
      provider === "paypal" &&
      (!providers?.paypal?.enabled || !providers?.paypal?.clientId)
    ) {
      return {
        httpStatus: 400,
        body: { ok: false, error: "PayPal is not available in this environment." },
      };
    }

    if (provider === "razorpay" && !providers?.razorpay?.enabled) {
      return {
        httpStatus: 400,
        body: { ok: false, error: "Razorpay is not available in this environment." },
      };
    }

    if (provider === "dodo" && !providers?.dodo?.enabled) {
      return { httpStatus: 400, body: { ok: false, error: "Dodo Payments is not available in this environment." } };
    }
    if (provider === "razorpay" && quoteProvider !== "free") assertRazorpayAmountIncrement(pricedQuote.effectiveNetAmount, quoteCurrency);

    const { holdDoc } = await assertStartableHold({ client, bookingPayload });
    const validatedAttribution = await refAttr.resolveValidatedServerSalesAttribution({
      salesAttribution: rawBookingPayload.salesAttribution, cookieHeader, client,
    });
    if (validatedAttribution) bookingPayload.salesAttribution = validatedAttribution;
    else delete bookingPayload.salesAttribution;
    const { record, checkoutCreated } = await createOrReusePaymentRecordForStart({
      client,
      provider,
      bookingPayload,
      rawBookingPayload,
      holdDoc,
      quote: pricedQuote,
      quoteFingerprint: currentQuoteFingerprint,
      upgradeIntentSnapshot,
      prepareCouponReservation,
      appendCouponReservation,
      backendOwner: backend,
      cutoverGeneration: pinnedCutoverGeneration,
    });
    const refreshed = record?._id
      ? record
      : await getPaymentRecordById(client, record._id);
    const paymentAccessToken = authorizedFreeCheckout
      ? ""
      : issuePaymentAccessTokenForRecord(refreshed);
    const refreshedStatus = String(refreshed.status || "").trim().toLowerCase();
    if (
      provider !== "free" &&
      [
        PAYMENT_STATUS_BOOKED,
        PAYMENT_STATUS_EMAIL_PARTIAL,
        PAYMENT_STATUS_REFUNDED,
      ].includes(refreshedStatus)
    ) {
      return {
        httpStatus: 200,
        body: {
          ...await buildBrowserCompletionBody({ client, record: refreshed, body: buildPublicStatusBody(refreshed) }),
          provider,
          currency: quoteCurrency,
          quote: buildQuotePayload(pricedQuote),
          quoteFingerprint: currentQuoteFingerprint,
          providerPayload: {},
          paymentAccessToken,
          sessionExpiresAt: String(refreshed.sessionExpiresAt || "").trim(),
          refreshedHold: buildRefreshedHoldBody(refreshed),
        },
      };
    }
    if (provider !== "free" && refreshedStatus !== PAYMENT_STATUS_STARTED) {
      return retryFlow.buildNotPayableStartResponse({
        client, record: refreshed, buildBrowserCompletionBody, buildPublicStatusBody, getPublicRecoveryMessage,
        buildProviderPayloadFromRecord, buildRefreshedHoldBody, issuePaymentAccessTokenForRecord,
      });
    }
    if (provider === "free") {
      const finalized = await finalizePaymentRecordInternal({
        client,
        record: refreshed,
        source: "start",
        providerData: {},
      });
      return {
        httpStatus: finalized.httpStatus,
        body: {
          ...await buildBrowserCompletionBody({ client, record: refreshed, body: finalized.response }),
          provider,
          currency: quoteCurrency,
          quote: buildQuotePayload(pricedQuote),
          quoteFingerprint: currentQuoteFingerprint,
          sessionExpiresAt: String(refreshed.sessionExpiresAt || "").trim(),
          refreshedHold: buildRefreshedHoldBody(refreshed),
          paymentAccessToken,
        },
      };
    }

    if (provider === "dodo" && !checkoutCreated && String(refreshed.providerOrderId || "").trim() && refreshedStatus === PAYMENT_STATUS_STARTED) {
      return await guardDodoCheckoutReuse({
        client, existing: refreshed, inspectDodoCheckout, patchRecord: patchPaymentRecord,
        buildProviderPayloadFromRecord, paymentAccessToken, getHoldById,
        shared: {
          bookingSummary: null, provider, currency: quoteCurrency, quote: buildQuotePayload(pricedQuote),
          quoteFingerprint: currentQuoteFingerprint, providerOrderReady: true,
          sessionExpiresAt: String(refreshed.sessionExpiresAt || "").trim(), refreshedHold: buildRefreshedHoldBody(refreshed),
        },
      });
    }

    return {
      httpStatus: 200,
      body: {
        ok: true,
        status: refreshed.status || PAYMENT_STATUS_STARTED,
        checkoutCreated,
        bookingSummary: null,
        provider,
        currency: quoteCurrency,
        quote: buildQuotePayload(pricedQuote),
        quoteFingerprint: currentQuoteFingerprint,
        providerOrderReady: Boolean(String(refreshed.providerOrderId || "").trim()),
        providerPayload: buildProviderPayloadFromRecord(refreshed),
        paymentAccessToken,
        sessionExpiresAt: String(refreshed.sessionExpiresAt || "").trim(),
        refreshedHold: buildRefreshedHoldBody(refreshed),
      },
    };
  } catch (error) {
    return buildPublicFailure({
      error,
      fallbackMessage: "Failed to start payment.",
    });
  }
};

const loadPaymentRecordForFinalize = async ({
  client,
  paymentRecordId = "",
  provider = "",
  providerOrderId = "",
  providerPaymentId = "",
}) => {
  if (paymentRecordId) {
    const byId = await getPaymentRecordById(client, paymentRecordId);
    if (byId?._id) return byId;
  }

  return findPaymentRecordByProviderData({
    client,
    provider,
    providerOrderId,
    providerPaymentId,
  });
};

export const finalizePaymentSession = async ({
  body,
  paymentAccessToken = "",
  allowLegacyTokenFallback = true,
  client = null,
}) => {
  const requestBody = normalizeObject(body);
  const flatProviderData = sanitizeProviderFinalizeData({
    ...normalizeObject(requestBody.providerData),
    ...requestBody,
  });
  let resolved = null;
  try {
    resolved = await resolveRecordFromAccessToken({
      client,
      paymentAccessToken: String(
        paymentAccessToken ||
          (allowLegacyTokenFallback ? requestBody.paymentAccessToken : "") ||
          ""
      ).trim(),
      allowRecoveryExtension: true,
      allowCompletedReplayExtension: true,
    });
    client = resolved.client;
  } catch (error) {
    return buildPublicFailure({
      error,
      fallbackStatus: 503,
      fallbackMessage: "Payment status is temporarily unavailable.",
    });
  }

  const record = resolved?.record;
  const binding = validateImmutableProviderBinding({ record, providerData: flatProviderData });
  if (!binding.ok) return { httpStatus: 409, body: { ok: false, code: binding.reason } };
  const terminalStatus = String(record?.status || "").trim().toLowerCase();
  const activeDodoLateCaptureWatch =
    record.provider === "dodo" &&
    !resolved.tokenExpired &&
    isFutureIso(record?.lateCaptureWatchUntil) &&
    record?.providerRecoveryTerminal !== true;
  if (
    isCompletedTerminalOutcome(record) &&
    [PAYMENT_STATUS_FAILED, PAYMENT_STATUS_ABANDONED].includes(terminalStatus) &&
    !activeDodoLateCaptureWatch
  ) {
    const isDodo = record.provider === "dodo";
    const baseBody = buildPublicStatusBody(record, { includeRefreshedHold: isDodo });
    return retryFlow.runBrowserCompletion({
      client,
      record,
      httpStatus: isDodo ? 200 : 409,
      body: isDodo ? baseBody : { ...baseBody, ok: false, error: "Payment session is already terminal." },
      buildBrowserCompletionBody,
    });
  }
  if (record.provider === "dodo") {
    const result = await refreshDodoPayment({ client, record, source: "reconcile", includeRefreshedHold: true });
    return retryFlow.runBrowserCompletion({ client, record, body: result.body, result, buildBrowserCompletionBody });
  }

  if (
    isPaymentTerminalStatus(record?.status) &&
    terminalStatus !== PAYMENT_STATUS_NEEDS_RECOVERY &&
    terminalStatus !== PAYMENT_STATUS_ABANDONED
  ) {
    const completed = [
      PAYMENT_STATUS_BOOKED,
      PAYMENT_STATUS_EMAIL_PARTIAL,
      PAYMENT_STATUS_REFUNDED,
    ].includes(terminalStatus);
    return {
      httpStatus: completed ? 200 : 409,
      body: {
        ...await buildBrowserCompletionBody({ client, record, body: buildPublicStatusBody(record) }),
        ok: completed,
        ...(completed ? {} : { error: "Payment session is already terminal." }),
      },
    };
  }

  const finalized = await finalizePaymentRecordInternal({
    client,
    record,
    source: "client",
    providerData: flatProviderData,
  });

  return retryFlow.runBrowserCompletion({
    client, record, body: finalized.response, httpStatus: finalized.httpStatus, buildBrowserCompletionBody,
  });
};

export const cancelPaymentSession = async ({
  paymentAccessToken = "",
  client = null,
  releaseCouponReservation = null,
  prepareCouponRelease = null,
  appendCouponRelease = null,
}) => {
  let resolved;
  try {
    resolved = await resolveRecordFromAccessToken({
      client,
      paymentAccessToken: String(paymentAccessToken || "").trim(),
      allowRecoveryExtension: false,
      allowCompletedReplayExtension: true,
    });
    client = resolved.client;
  } catch (error) {
    return buildPublicFailure({
      error,
      fallbackStatus: 503,
      fallbackMessage: "Payment status is temporarily unavailable.",
    });
  }

  let record = resolved.record;
  const abandonedReply = () => retryFlow.buildAbandonedCancelResponse({
    client, record, buildBrowserCompletionBody, buildPublicStatusBody,
  });
  const status = String(record.status || "").trim().toLowerCase();
  const storedDodoState = String(record.providerPaymentState || "").trim().toLowerCase();
  const cancelBody = (includeRefreshedHold = false) =>
    buildBrowserCompletionBody({ client, record, body: buildPublicStatusBody(record, { includeRefreshedHold }) });
  if (status === PAYMENT_STATUS_BOOKED || status === PAYMENT_STATUS_EMAIL_PARTIAL) {
    return { httpStatus: 200, body: { ...await cancelBody(), cancelled: false, captured: true } };
  }
  if (record.provider === "dodo" && ACTIVE_OR_PARTIAL_DODO_STATES.includes(storedDodoState)) {
    return { httpStatus: 409, body: { ok: false, status, code: "provider_pending", error: "Payment is still processing. Check its status before changing methods." } };
  }
  if (status === PAYMENT_STATUS_ABANDONED && isCompletedTerminalOutcome(record)) {
    if (record.provider !== "dodo" && resolved.tokenExpired) {
      return retryFlow.runBrowserCompletion({
        client,
        record,
        httpStatus: 409,
        body: { ...buildPublicStatusBody(record), ok: false, cancelled: false, error: getPublicRecoveryMessage(record) || "This payment session can no longer be changed." },
        buildBrowserCompletionBody,
      });
    }
    return abandonedReply();
  }
  if (status === PAYMENT_STATUS_FAILED && isCompletedTerminalOutcome(record)) {
    if (record.provider === "dodo") {
      return retryFlow.runBrowserCompletion({
        client,
        record,
        httpStatus: 200,
        body: { ...buildPublicStatusBody(record, { includeRefreshedHold: true }), ok: true, cancelled: false },
        buildBrowserCompletionBody,
      });
    }
    return retryFlow.runBrowserCompletion({
      client,
      record,
      httpStatus: 409,
      body: { ...buildPublicStatusBody(record), ok: false, error: getPublicRecoveryMessage(record) || "This payment session can no longer be changed." },
      buildBrowserCompletionBody,
    });
  }
  if (record.provider === "dodo" && isCleanupPending(record) && [PAYMENT_STATUS_FAILED, PAYMENT_STATUS_ABANDONED, PAYMENT_STATUS_NEEDS_RECOVERY].includes(status)) {
    return retryFlow.runBrowserCompletion({
      client,
      record,
      httpStatus: 202,
      body: { ...buildPublicStatusBody(record, { includeRefreshedHold: true }), ok: false, cancelled: false },
      buildBrowserCompletionBody,
    });
  }
  if (isPaymentTerminalStatus(status) || status !== PAYMENT_STATUS_STARTED) {
    return {
      httpStatus: 409,
      body: {
        ...await buildBrowserCompletionBody({ client, record, body: buildPublicStatusBody(record) }),
        ok: false,
        error: getPublicRecoveryMessage(record) || "This payment session can no longer be changed.",
      },
    };
  }

  if (hasKnownCapture(record)) {
    return {
      httpStatus: 409,
      body: { ok: false, error: "Payment state changed before it could be released." },
    };
  }

  const inspectedRev = record._rev;
  const inspection = await inspectProviderOrderForRecovery(record);
  if (record.provider === "dodo") {
    const dodoOutcome = await handleDodoCancelInspection({
      client, record, status, inspection, prepareCouponRelease, appendCouponRelease, loadCouponReservationHandlers,
      patchRecord: patchPaymentRecord, getNextPaymentRecoveryAt, buildPublicStatusBody, buildBrowserCompletionBody, refreshDodoPayment,
    });
    if (dodoOutcome.handled) return dodoOutcome.result;
    record = dodoOutcome.record;
  }
  if (inspection.state === "captured") {
    const finalized = await finalizePaymentRecordInternal({
      client,
      record,
      source: "reconcile",
      providerData: inspection.providerData || {},
      providerCaptureObserved: hasObservedCapture(inspection),
    });
    return {
      httpStatus: finalized.httpStatus,
      body: {
        ...await buildBrowserCompletionBody({ client, record, body: finalized.response }),
        cancelled: false,
        captured: true,
      },
    };
  }
  if (inspection.state !== "unpaid") {
    return {
      httpStatus: inspection.state === "unavailable" ? 503 : 409,
      body: {
        ok: false,
        status,
        code: `provider_${inspection.state || "unknown"}`,
        error:
          inspection.state === "unavailable"
            ? "The payment provider could not confirm the order status. Please try again."
            : record.provider === "dodo"
              ? "Payment is still processing. Check its status before changing methods."
            : "Payment approval is already in progress. Close the provider checkout before changing methods.",
      },
    };
  }

  if (record.provider === "dodo" && String(inspection.payment?.status || "").trim().toLowerCase() === "requires_payment_method") {
    return commitAtomicDodoRequiresPaymentMethodCancel({
      client, record, inspectedRev: record._rev || inspectedRev, inspection, getHoldById, getPaymentRecordById, getDocumentById,
      loadCouponReservationHandlers, prepareCouponRelease, appendCouponRelease, isFutureIso,
      lateCaptureWatchUntil: getFutureIso(LATE_CAPTURE_WATCH_HOURS * 60 * 60),
      nextRecoveryAt: getFutureIso(60 * 60), now: nowIso(), hasKnownCapture, isConflictError, buildPublicStatusBody,
    });
  }

  const holdId = String(record?.bookingPayload?.slotHoldId || "").trim();
  if (!holdId) {
    const abandoned = await abandonStartedPaymentRecord({
      client,
      record,
      reason: "customer_changed_payment_method",
      releaseCouponReservation,
    });
    return {
      httpStatus: abandoned.httpStatus,
      body: { ...abandoned.response, ok: abandoned.ok, cancelled: abandoned.ok },
    };
  }

  const loadedCouponHandlers = record.couponReservationId
    ? await loadCouponReservationHandlers()
    : {};
  const releaseCoupon =
    releaseCouponReservation || loadedCouponHandlers.releaseCouponReservation;
  const prepareAtomicCouponRelease =
    prepareCouponRelease || loadedCouponHandlers.prepareCouponRelease;
  const appendAtomicCouponRelease =
    appendCouponRelease || loadedCouponHandlers.appendCouponRelease;
  if (
    record.couponReservationId &&
    (typeof releaseCoupon !== "function" ||
      typeof prepareAtomicCouponRelease !== "function" ||
      typeof appendAtomicCouponRelease !== "function")
  ) {
    return {
      httpStatus: 503,
      body: { ok: false, error: "Coupon release is temporarily unavailable." },
    };
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    record = (await getPaymentRecordById(client, record._id)) || record;
    const currentStatus = String(record.status || "").trim().toLowerCase();
    const rereadState = String(record.providerPaymentState || "").trim().toLowerCase();
    if (hasKnownCaptureRecord(record) || hasPreservedOwnerReview(record) || ACTIVE_OR_PARTIAL_DODO_STATES.includes(rereadState)) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          cancelled: false,
          status: currentStatus,
          code: ACTIVE_OR_PARTIAL_DODO_STATES.includes(rereadState) ? "provider_pending" : "payment_state_changed",
          error: "Payment state changed before it could be released.",
        },
      };
    }
    if (currentStatus === PAYMENT_STATUS_ABANDONED && isCompletedTerminalOutcome(record)) {
      return record.provider === "dodo"
        ? { httpStatus: 200, body: { ...await cancelBody(true), ok: true, cancelled: true } }
        : abandonedReply();
    }
    if (currentStatus !== PAYMENT_STATUS_STARTED) {
      const captured = [
        PAYMENT_STATUS_BOOKED,
        PAYMENT_STATUS_EMAIL_PARTIAL,
        PAYMENT_STATUS_CAPTURED_CLIENT,
        PAYMENT_STATUS_CAPTURED_WEBHOOK,
      ].includes(currentStatus);
      return {
        httpStatus: captured ? 200 : 409,
        body: {
          ...await buildBrowserCompletionBody({ client, record, body: buildPublicStatusBody(record) }),
          ok: captured,
          captured,
          cancelled: false,
          ...(captured
            ? {}
            : { error: "Payment state changed before it could be released." }),
        },
      };
    }
    const hold = await getHoldById(client, holdId);
    if (
      !hold?._id ||
      String(hold.paymentRecordId || "").trim() !== String(record._id).trim()
    ) {
      record = (await getPaymentRecordById(client, record._id)) || record;
      const latestStatus = String(record.status || "").trim().toLowerCase();
      if (latestStatus === PAYMENT_STATUS_ABANDONED) return abandonedReply();
      if (latestStatus !== PAYMENT_STATUS_STARTED && attempt < 3) continue;
      return {
        httpStatus: 409,
        body: { ok: false, error: "The slot reservation is no longer owned by this payment." },
      };
    }
    const expiresAt = String(hold.expiresAt || "").trim();
    if (!isFutureIso(expiresAt)) {
      const abandoned = await abandonStartedPaymentRecord({
        client,
        record,
        reason: "customer_cancelled_expired_payment",
        releaseCouponReservation: releaseCoupon,
      });
      return {
        httpStatus: abandoned.httpStatus,
        body: {
          ...abandoned.response,
          ok: abandoned.ok,
          cancelled: abandoned.ok,
          slotReleased: true,
        },
      };
    }

    const holdNonce = crypto.randomUUID();
    const holdToken = issueHoldToken({
      holdId,
      startTimeUTC: hold.startTimeUTC,
      expiresAt,
      holdNonce,
      backend: record.backendOwner,
      cutoverGeneration: Number(record.cutoverGeneration || 0),
    });
    const refreshedHold = {
      slotHoldId: holdId,
      slotHoldToken: holdToken,
      slotHoldExpiresAt: expiresAt,
      phase: HOLD_PHASE_HOLDING,
    };
    const startClaimId = String(record.startClaimId || "").trim();
    const claim = startClaimId
      ? await getDocumentById({
          client,
          id: startClaimId,
          type: startClaimId.startsWith("paymentUpgradeLock.")
            ? PAYMENT_UPGRADE_LOCK_TYPE
            : PAYMENT_START_CLAIM_TYPE,
        })
      : null;
    const couponReleasePlan = record.couponReservationId
      ? await prepareAtomicCouponRelease({
          client,
          redemptionId: record.couponReservationId,
        })
      : null;
    if (record.couponReservationId && !couponReleasePlan?.redemption?._id) {
      return {
        httpStatus: 503,
        body: { ok: false, error: "Coupon release is temporarily unavailable." },
      };
    }
    if (
      couponReleasePlan?.redemption?.status === "consumed" ||
      couponReleasePlan?.redemption?.status === "refunded"
    ) {
      return {
        httpStatus: 409,
        body: {
          ok: false,
          error: "Payment state changed before it could be released.",
        },
      };
    }
    const now = nowIso();
    let transaction = client.transaction();
    transaction = transaction.patch(record._id, (patch) =>
      patch
        .ifRevisionId(record._rev)
        .set({
          status: PAYMENT_STATUS_ABANDONED,
          recoveryReason: "customer_changed_payment_method",
          resourceReleasePending: false,
          lateCaptureWatchUntil: getFutureIso(LATE_CAPTURE_WATCH_HOURS * 60 * 60),
          nextRecoveryAt: getFutureIso(60 * 60),
          cancelledHoldSnapshot: refreshedHold,
          updatedAt: now,
          events: mergePaymentRecordEvents(
            record.events,
            buildPaymentRecordEvent({
              status: PAYMENT_STATUS_ABANDONED,
              source: "client",
              reason: "customer_changed_payment_method",
            })
          ),
        })
    );
    transaction = transaction.patch(hold._id, (patch) =>
      patch
        .ifRevisionId(hold._rev)
        .set({
          phase: HOLD_PHASE_HOLDING,
          holdNonce,
          paymentRecordId: "",
          paymentProvider: "",
          expiresAt,
          paymentFailureCount: normalizePaymentFailureCount(hold.paymentFailureCount),
        })
    );
    if (couponReleasePlan?.redemption?._id) {
      transaction = appendAtomicCouponRelease({
        transaction,
        prepared: couponReleasePlan,
        reason: "customer_changed_payment_method",
        releasedAt: now,
      });
    }
    if (
      claim?._id &&
      String(claim.paymentRecordId || "").trim() === String(record._id).trim()
    ) {
      transaction = transaction.delete(claim._id, { ifRevisionId: claim._rev });
    }
    try {
      await transaction.commit();
      return {
        httpStatus: 200,
        body: {
          ...buildPublicStatusBody({ ...record, status: PAYMENT_STATUS_ABANDONED, resourceReleasePending: false }),
          ok: true,
          status: PAYMENT_STATUS_ABANDONED,
          cancelled: true,
          refreshedHold,
        },
      };
    } catch (error) {
      if (!isConflictError(error) || attempt === 3) throw error;
    }
  }

  return { httpStatus: 409, body: { ok: false, error: "Payment state changed. Try again." } };
};

const getPaymentAgeMinutes = (record = {}) => {
  const reference = record.lastAttemptAt || record.updatedAt || record.createdAt;
  if (!reference) return 0;
  const diffMs = Date.now() - new Date(reference).getTime();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 0;
  return diffMs / (60 * 1000);
};

const getPaymentCreatedAgeMinutes = (record = {}) => {
  const reference = record.createdAt || record.updatedAt || record.lastAttemptAt;
  if (!reference) return 0;
  const diffMs = Date.now() - new Date(reference).getTime();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 0;
  return diffMs / (60 * 1000);
};

const getNewLateCaptureWatchUntil = (record, createdAgeMinutes) =>
  createdAgeMinutes >= PAYMENT_HOLD_MINUTES && record.providerOrderId && !record.lateCaptureWatchUntil
    ? getFutureIso(LATE_CAPTURE_WATCH_HOURS * 60 * 60) : "";

const isRecoveryAttemptDue = (record = {}) => {
  const next = new Date(record.nextRecoveryAt || "").getTime();
  return !Number.isFinite(next) || next <= Date.now();
};

const scheduleProviderRecoveryCheck = async ({
  client, record, reason, failed = false, lastSeenState = "", nextStatus = "",
}) => {
  const operation = await currentPaymentOperation({ client, record });
  if (!operation.owned) return operation.record;
  await requirePaymentResourceRevisions({ client, record });
  const recoveryAttemptCount = Number(record.recoveryAttemptCount || 0) + 1;
  const targetStatus = String(nextStatus || record.status || PAYMENT_STATUS_STARTED).trim().toLowerCase();
  try {
    return await patchPaymentRecord({
      client,
      record,
      set: {
        ...(nextStatus ? { status: targetStatus } : {}),
        recoveryReason: String(reason || "provider_status_pending").trim(),
        ...(lastSeenState ? { providerOrderLastSeenState: lastSeenState } : {}),
        recoveryAttemptCount,
        lastAttemptAt: nowIso(),
        nextRecoveryAt: getNextPaymentRecoveryAt(recoveryAttemptCount),
        ...(failed && isFutureIso(record.lateCaptureWatchUntil)
          ? buildWatchFailureState(buildRecoveryFailureState(record)) : failed ? buildRecoveryFailureState(record) : {
          recoveryFailureCount: 0,
          reconciliationRecoveryTerminal: false,
        }),
        source: "reconcile",
      },
      event: buildPaymentRecordEvent({
        status: targetStatus,
        source: "reconcile",
        reason,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return (await currentPaymentOperation({ client, record })).record;
  }
};

const sendExpiredWatchToOwnerReview = async ({ client, record, providerReason }) => {
  const operation = await currentPaymentOperation({ client, record });
  if (!operation.owned) return operation.owned;
  try {
    await patchPaymentRecord({ client, record, set: {
      recoveryReason: "late_capture_watch_unverified_owner_review",
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: "9999-12-31T23:59:59.999Z",
    }, event: buildPaymentRecordEvent({
      status: String(record.status || "").trim().toLowerCase(), source: "reconcile",
      reason: "late_capture_watch_unverified_owner_review",
      data: { providerReason },
    }) });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return false;
  }
  logSafeError("Late payment status requires owner review", Object.assign(new Error(), {
    code: "late_capture_watch_unverified_owner_review",
  }));
  return operation.owned;
};

const closeExpiredLateCaptureWatch = async ({ client, record }) => {
  const reason = "provider_confirmed_unpaid_after_late_capture_watch";
  try {
    return await patchPaymentRecord({
      client,
      record,
      set: {
        recoveryReason: reason,
        lateCaptureWatchUntil: "",
        nextRecoveryAt: "",
        providerRecoveryTerminal: true,
        providerRecoveryTerminalAt: nowIso(),
        providerRecoveryTerminalReason: reason,
      },
      event: buildPaymentRecordEvent({
        status: String(record.status || PAYMENT_STATUS_ABANDONED).trim().toLowerCase(),
        source: "reconcile",
        reason,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return (await getPaymentRecordById(client, record._id)) || record;
  }
};

const inspectProviderOrderForRecovery = async (record = {}) => {
  const provider = String(record.provider || "").trim().toLowerCase();
  const providerOrderId = String(record.providerOrderId || "").trim();
  if (provider === "free") return { state: "captured", providerData: {} };
  if (provider === "dodo") {
    const inspection = await inspectDodoCheckout({ record });
    return { ...inspection, providerData: { dodoCheckoutSessionId: record.providerOrderId, dodoPaymentId: inspection.providerPaymentId || "" } };
  }
  if (!providerOrderId) {
    return { state: "unavailable", reason: "provider_order_id_missing" };
  }

  const result =
    provider === "paypal"
      ? await inspectPayPalOrder({ orderId: providerOrderId })
      : await inspectRazorpayOrder({ orderId: providerOrderId });
  if (!["captured", "refunded"].includes(result?.state)) return result || { state: "unavailable" };
  return {
    ...result,
    providerData:
      provider === "paypal"
        ? {
            paypalOrderId: providerOrderId,
            paypalPaymentId: String(result.providerPaymentId || "").trim(),
            payerEmail: String(result.payerEmail || "").trim(),
          }
        : {
            razorpayOrderId: providerOrderId,
            razorpayPaymentId: String(result.providerPaymentId || "").trim(),
            payerEmail: String(result.payerEmail || "").trim(),
          },
  };
};

const hasRecoverableBookingPayload = (record = {}) => {
  const payload = normalizeObject(record.bookingPayload);
  return !!(
    String(payload.packageTitle || "").trim() &&
    (String(payload.originalOrderId || "").trim() ||
      String(payload.startTimeUTC || "").trim())
  );
};

const recoverCapturedPaymentAsReschedule = async ({
  client,
  record,
  reason,
  source = "reconcile",
  createRequiresRescheduleBooking,
  dispatchRescheduleNotifications = null,
  providerData = {},
  paymentProofClaim = null,
}) => {
  const callerOperation = await currentPaymentOperation({ client, record });
  if (!callerOperation.owned) return callerOperation.record;
  const initialFresh = callerOperation.record || record;
  if (isUpgradeCreditReview(initialFresh) || (!isWebhookLateWatchRecovery(initialFresh, source) && hasPreservedOwnerReview(initialFresh))) {
    return initialFresh;
  }
  record = initialFresh;
  let upgradeFunding = null;
  if (String(record.bookingPayload?.originalOrderId || "").trim()) {
    try {
      upgradeFunding = await resolveCapturedUpgradeFunding({ record, client });
    } catch (error) {
      if (!["upgrade_credit_changed_after_quote", "upgrade_credit_unverified"].includes(error.code)) throw error;
      const held = await holdCapturedUpgradeForReview({ client, record, source: "reconcile", error });
      return held.paymentRecord;
    }
  }
  const handler =
    createRequiresRescheduleBooking || (await loadRequiresRescheduleHandler());
  if (typeof handler !== "function") return null;

  const recoveredProviderOrderId = String(
    providerData.providerOrderId ||
      providerData.paypalOrderId ||
      providerData.razorpayOrderId ||
      record.providerOrderId ||
      ""
  ).trim();
  const recoveredProviderPaymentId = String(
    providerData.providerPaymentId ||
      providerData.paypalPaymentId ||
      providerData.razorpayPaymentId ||
      record.providerPaymentId ||
      ""
  ).trim();
  const recoveryRecord = {
    ...record,
    ...(upgradeFunding ? { bookingPayload: { ...record.bookingPayload, originalOrderId: upgradeFunding.rootOrderId } } : {}),
    providerOrderId: recoveredProviderOrderId,
    providerPaymentId: recoveredProviderPaymentId,
    payerEmail: String(
      providerData.payerEmail || record.payerEmail || ""
    ).trim(),
  };
  const proofClaim =
    paymentProofClaim ||
    (await preparePaymentProofClaim({
      client,
      record: recoveryRecord,
      providerOrderId: recoveredProviderOrderId,
      providerPaymentId: recoveredProviderPaymentId,
    }));
  const preserveHistoricalAccounting =
    record.historicalBookingReconstruction === true ||
    record.historicalAccountingPreserved === true;
  const couponRedemptionId = preserveHistoricalAccounting
    ? ""
    : String(record.couponReservationId || "").trim();
  const holdId = String(record?.holdSnapshot?.slotHoldId || "").trim();
  const [couponRedemption, candidateHold] = await Promise.all([
    couponRedemptionId
      ? getDocumentById({
          client,
          id: couponRedemptionId,
          type: "couponRedemption",
        })
      : null,
    holdId ? getHoldById(client, holdId) : null,
  ]);
  if (couponRedemptionId && !couponRedemption?._id) {
    const error = new Error("Coupon accounting record is missing.");
    error.code = "coupon_redemption_missing";
    throw error;
  }
  const coupon = couponRedemption?.coupon?._ref
    ? await getDocumentById({
        client,
        id: couponRedemption.coupon._ref,
        type: "coupon",
      })
    : null;
  if (couponRedemption?._id && !coupon?._id) {
    const error = new Error("Coupon definition is missing.");
    error.code = "coupon_definition_missing";
    throw error;
  }
  const couponReservation = couponRedemption?._id
    ? { coupon, redemption: couponRedemption, idempotent: false }
    : null;
  const paymentHold =
    candidateHold?._id && ["payment_pending", "consumed"].includes(candidateHold.phase) &&
    String(candidateHold.paymentRecordId || "").trim() === String(record._id)
      ? candidateHold
      : null;
  const referralId = String(
    preserveHistoricalAccounting
      ? ""
      : record?.pricingSnapshot?.effectiveReferralId || ""
  ).trim();
  const normalizedReason = reason || "captured_payment_requires_reschedule";
  const recoveryAttemptCount = Number(record.recoveryAttemptCount || 0) + 1;
  const pendingSet = {
    status: PAYMENT_STATUS_EMAIL_PARTIAL,
    providerPaymentId: recoveredProviderPaymentId,
    payerEmail: recoveryRecord.payerEmail,
    verificationState: "server_verified",
    verificationWarning: "",
    paymentProofClaimId: String(proofClaim?._id || "").trim(),
    requiresReschedule: true,
    recoveryReason: "reschedule_notification_pending",
    recoveryNotificationRequired: true,
    emailDispatchRequired: false,
    recoveryAttemptCount,
    ...buildRecoveryCompletionState(record),
    resourceReleasePending: false,
    resourceReleaseTargetStatus: "",
    resourceReleaseReason: "",
    lateCaptureWatchUntil: "",
    finalizationLeaseId: "",
    finalizationLeaseExpiresAt: "",
    ...(holdId
      ? {
          holdSnapshot: {
            ...normalizeObject(record.holdSnapshot),
            phase: paymentHold ? "consumed" : "released",
            slotHoldExpiresAt: nowIso(),
          },
        }
      : {}),
    couponAccountingRecoveredAfterRelease:
      couponRedemption?.status === "released",
    referralAccountingApplied: preserveHistoricalAccounting
      ? record.referralAccountingApplied === true
      : !!referralId,
    ...(record.historicalBookingReconstruction === true
      ? {
          historicalBookingReconstruction: false,
          historicalBookingReconstructedAt: nowIso(),
          historicalAccountingPreserved: true,
        }
      : {}),
    nextRecoveryAt: getNextPaymentRecoveryAt(recoveryAttemptCount),
  };
  const rescheduleEvent = buildPaymentRecordEvent({
    status: PAYMENT_STATUS_EMAIL_PARTIAL,
    source: "reconcile",
    reason: normalizedReason,
    data: {
      providerOrderId: recoveredProviderOrderId,
      providerPaymentId: recoveredProviderPaymentId,
    },
  });

  const preCommitOperation = await currentPaymentOperation({ client, record });
  if (!preCommitOperation.owned) return preCommitOperation.record;
  const preCommitRecord = preCommitOperation.record || record;
  const preCommitStatus = String(preCommitRecord.status || "").trim().toLowerCase();
  if (
    [PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_REFUNDED].includes(preCommitStatus) ||
    preCommitRecord.dodoDisputeActive === true ||
    (!isWebhookLateWatchRecovery(preCommitRecord, source) && hasPreservedOwnerReview(preCommitRecord))
  ) {
    return preCommitRecord;
  }
  const preCommitPendingSet = {
    ...pendingSet,
    events: mergePaymentRecordEvents(preCommitRecord.events, rescheduleEvent),
  };
  let recovery;
  try {
    recovery = await handler({
      client,
      paymentRecord: { ...recoveryRecord, _rev: preCommitRecord._rev },
      creditSources: upgradeFunding?.creditSources || [],
      upgradeLockToCreate: upgradeFunding?.upgradeLockToCreate,
      reason: normalizedReason,
      notify: false,
      paymentProofClaim: proofClaim,
      paymentRecordMutation: {
        id: preCommitRecord._id,
        revision: preCommitRecord._rev,
        set: preCommitPendingSet,
      },
      couponReservation,
      referralId,
      paymentHold,
      preserveHistoricalAccounting,
    });
  } catch (error) {
    const current = await getPaymentRecordById(client, record._id);
    if (
      String(current?.status || "").trim().toLowerCase() ===
      PAYMENT_STATUS_REFUNDED
    ) {
      return current;
    }
    throw error;
  }
  const bookingId = String(recovery?.bookingId || recovery?.booking?._id || "").trim();
  if (!bookingId) return null;

  let linkedRecord = await getPaymentRecordById(client, record._id);
  if (String(linkedRecord?.bookingId || "").trim() !== bookingId) {
    const linkedStatus = String(linkedRecord?.status || "").trim().toLowerCase();
    if (
      linkedRecord?._id &&
      [PAYMENT_STATUS_REFUNDED, PAYMENT_STATUS_FAILED].includes(linkedStatus)
    ) {
      return linkedRecord;
    }
    linkedRecord = await patchPaymentRecord({
      client,
      record: linkedRecord || record,
      set: {
        ...pendingSet,
        events: mergePaymentRecordEvents((linkedRecord || preCommitRecord).events, rescheduleEvent),
        bookingId,
      },
    });
  }

  const notificationHandler =
    dispatchRescheduleNotifications ||
    (await loadRescheduleNotificationHandler());
  let notification = {
    ok: false,
    notificationRequired: true,
    reason: "notification_handler_unavailable",
  };
  if (typeof notificationHandler === "function") {
    try {
      notification = await notificationHandler({
        client,
        bookingId,
        booking: recovery?.booking || null,
      });
    } catch (error) {
      notification = {
        ok: false,
        notificationRequired: true,
        reason: getSafeErrorCode(error, "notification_dispatch_failed"),
      };
    }
  }
  const deliveryUnknown = isEmailDeliveryUnknown(notification);
  const notificationComplete =
    notification?.ok === true && notification?.notificationRequired !== true;

  const current = (await getPaymentRecordById(client, record._id)) || linkedRecord;
  if (
    String(current?.status || "").trim().toLowerCase() ===
    PAYMENT_STATUS_REFUNDED
  ) {
    return current;
  }

  try {
    return await patchPaymentRecord({
      client,
      record: current,
      set: {
        status: notificationComplete || deliveryUnknown
          ? PAYMENT_STATUS_BOOKED
          : PAYMENT_STATUS_EMAIL_PARTIAL,
        bookingId,
        requiresReschedule: true,
        recoveryReason: deliveryUnknown ? "reschedule_delivery_review_required" : notificationComplete
          ? "requires_reschedule"
          : "reschedule_notification_pending",
        recoveryCaseId: String(recovery?.recoveryCaseId || "").trim(),
        recoveryNotificationRequired: !notificationComplete && !deliveryUnknown,
        emailDeliveryReviewRequired: deliveryUnknown,
        emailDispatchRequired: false,
        recoveryNotification: normalizeObject(notification),
        recoveryAttemptCount,
        ...buildRecoveryCompletionState(current),
        finalizationLeaseId: "",
        finalizationLeaseExpiresAt: "",
        nextRecoveryAt: notificationComplete || deliveryUnknown
          ? ""
          : getNextPaymentRecoveryAt(recoveryAttemptCount),
      },
      event: buildPaymentRecordEvent({
        status: notificationComplete || deliveryUnknown
          ? PAYMENT_STATUS_BOOKED
          : PAYMENT_STATUS_EMAIL_PARTIAL,
        source: "reconcile",
        reason: normalizedReason,
        data: {
          bookingId,
          recoveryCaseId: String(recovery?.recoveryCaseId || "").trim(),
        },
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return (await getPaymentRecordById(client, record._id)) || current;
  }
};

const retryRescheduleNotification = async ({
  client,
  record,
  dispatchRescheduleNotifications = null,
}) => {
  const handler =
    dispatchRescheduleNotifications ||
    (await loadRescheduleNotificationHandler());
  if (typeof handler !== "function" || !record?.bookingId) return null;

  let notification;
  try {
    notification = await handler({ client, bookingId: record.bookingId });
  } catch (error) {
    notification = {
      ok: false,
      notificationRequired: true,
      reason: getSafeErrorCode(error, "notification_dispatch_failed"),
    };
  }
  const deliveryUnknown = isEmailDeliveryUnknown(notification);
  const complete =
    notification?.ok === true && notification?.notificationRequired !== true;
  const recoveryAttemptCount = Number(record.recoveryAttemptCount || 0) + 1;
  const current = (await getPaymentRecordById(client, record._id)) || record;
  const currentStatus = String(current.status || "").trim().toLowerCase();
  if (
    [PAYMENT_STATUS_REFUNDED, PAYMENT_STATUS_FAILED].includes(currentStatus)
  ) {
    return current;
  }
  try {
    return await patchPaymentRecord({
      client,
      record: current,
      set: {
        status: complete || deliveryUnknown ? PAYMENT_STATUS_BOOKED : PAYMENT_STATUS_EMAIL_PARTIAL,
        recoveryReason: deliveryUnknown ? "reschedule_delivery_review_required" : complete
          ? "requires_reschedule"
          : "reschedule_notification_pending",
        recoveryNotificationRequired: !complete && !deliveryUnknown,
        emailDeliveryReviewRequired: deliveryUnknown,
        emailDispatchRequired: false,
        recoveryNotification: normalizeObject(notification),
        recoveryAttemptCount,
        ...(complete || deliveryUnknown ? buildRecoveryCompletionState(current) : {}),
        nextRecoveryAt: complete || deliveryUnknown
          ? ""
          : getNextPaymentRecoveryAt(recoveryAttemptCount),
      },
      event: buildPaymentRecordEvent({
        status: complete || deliveryUnknown ? PAYMENT_STATUS_BOOKED : PAYMENT_STATUS_EMAIL_PARTIAL,
        source: "reconcile",
        reason: complete
          ? "reschedule_notification_sent"
          : "reschedule_notification_pending",
        data: notification,
      }),
    });
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return (await getPaymentRecordById(client, record._id)) || current;
  }
};

export const getPaymentStatus = async ({
  query,
  paymentAccessToken: suppliedPaymentAccessToken = "",
  allowLegacyTokenFallback = true,
  client = null,
}) => {
  const paymentAccessToken = String(
    suppliedPaymentAccessToken ||
      (allowLegacyTokenFallback
        ? query?.paymentAccessToken || query?.payment
        : "") ||
      ""
  ).trim();
  if (!paymentAccessToken) {
    return {
      httpStatus: 401,
      body: {
        ok: false,
        error: "Missing payment access token.",
      },
    };
  }

  let resolved = null;
  try {
    resolved = await resolveRecordFromAccessToken({
      client,
      paymentAccessToken,
      allowRecoveryExtension: false,
      allowStatusReadExtension: true,
    });
    client = resolved.client;
  } catch (error) {
    return buildPublicFailure({
      error,
      fallbackStatus: 503,
      fallbackMessage: "Payment status is temporarily unavailable.",
    });
  }
  const startClaimId = String(resolved.record.startClaimId || "").trim();
  const claim = startClaimId ? await getDocumentById({ client, id: startClaimId, type: startClaimId.startsWith("paymentUpgradeLock.") ? PAYMENT_UPGRADE_LOCK_TYPE : PAYMENT_START_CLAIM_TYPE }) : null;
  const compat = resolveCompatibleQuoteFingerprint({ record: resolved.record, claim });
  return retryFlow.buildPaymentStatusResponse({
    client, record: resolved.record,
    buildPublicStatusBody: (rec) => buildPublicStatusBody(rec, { includeRefreshedHold: true }),
    buildProviderPayloadFromRecord, buildBrowserCompletionBody,
    statusExtra: {
      ...buildStatusLockExtension(resolved.record),
      quote: buildQuotePayloadFromSnapshot(resolved.record),
      quoteFingerprint: compat.quoteFingerprint,
      quoteFingerprintValid: compat.quoteFingerprintValid,
    },
  });
};

export const reconcilePaymentSessions = async ({
  req,
  client = createCommerceWriteClient(),
  backend = resolveStoreBackend(client?.backend),
  createRequiresRescheduleBooking = null,
  applyBookingRefund = null,
  releaseCouponReservation = null,
  dispatchRescheduleNotifications = null,
}) => {
  try {
    authorizeCronRequest(req);
  } catch (error) {
    return buildPublicFailure({
      error,
      fallbackMessage: "Payment reconciliation is temporarily unavailable.",
    });
  }

  const policy = resolveSupabaseRuntimePolicy();
  const currentGeneration = Math.max(
    0,
    Number(policy.commerceFailoverGeneration) || 0
  );
  const primaryBackend =
    resolveStoreBackend(policy.commercePrimaryBackend);
  const ownsRecord = (current) => selectPaymentAuthority({ backendOwner: current.backendOwner,
    cutoverGeneration: current.cutoverGeneration, policy }) === backend &&
    Number(current.cutoverGeneration || 0) <= currentGeneration;
  const dodoEnabled = resolvePaymentProviders()?.dodo?.enabled === true;
  const fetchRecoveryRecords = (runId = null) => client.fetch(
    RECOVERY_RECORDS_GROQ,
    {
      type: PAYMENT_RECORD_TYPE,
      terminalCurrencyReasons: ["payment_currency_mismatch", "payment_currency_invalid"],
      resumableWatchReasons: RESUMABLE_WATCH_REASONS,
      backend: resolveStoreBackend(backend),
      dodoEnabled,
      primaryBackend,
      currentGeneration,
      statuses: [
        PAYMENT_STATUS_STARTED,
        PAYMENT_STATUS_CAPTURED_CLIENT,
        PAYMENT_STATUS_CAPTURED_WEBHOOK,
        PAYMENT_STATUS_FINALIZING,
        PAYMENT_STATUS_EMAIL_PARTIAL,
        PAYMENT_STATUS_NEEDS_RECOVERY,
      ],
      refundedStatus: PAYMENT_STATUS_REFUNDED,
      emailPartialStatus: PAYMENT_STATUS_EMAIL_PARTIAL,
      bookedStatus: PAYMENT_STATUS_BOOKED,
      abandonedStatus: PAYMENT_STATUS_ABANDONED,
      now: nowIso(),
      ...(runId ? { runId } : {}),
    }
  );

  const summary = {
    scanned: 0,
    finalized: 0,
    abandoned: 0,
    recovery: 0,
    pending: 0,
    providerUnavailable: 0,
    refundsSynced: 0,
    failed: 0,
    normalizedEmailCompletions: 0,
    reconcileRunCompleted: true,
  };

  let runId = null;
  try {
  if (typeof client?.startReconcileCleanupRun === "function") {
    const startedRun = await client.startReconcileCleanupRun({ leaseSeconds: 180 });
    runId = startedRun?.run_id || null;
    if (!runId) throw Object.assign(new Error("Unable to start reconcile cleanup run."), { code: "reconcile_run_start_failed", status: 503 });
  }
  if (dodoEnabled) await resumeParkedDodoCaptureChecks({ client, patchRecord: patchPaymentRecord, ownsRecord });
  const records = await fetchRecoveryRecords(runId);

  for (const record of Array.isArray(records) ? records : []) {
    let recordFailed = false;
    let conclusiveProviderEvidence = false;
    let expectedCaptureProtection = false;
    try {
      if (isEmailDispatchComplete(record.emailDispatch)) {
        let normalized = null;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            const current = await getPaymentRecordById(client, record._id);
            if (!current || String(current.status || "").trim().toLowerCase() !== PAYMENT_STATUS_BOOKED || current.emailDispatchRequired !== true ||
                !isEmailDispatchComplete(current.emailDispatch) ||
                selectPaymentAuthority({ backendOwner: current.backendOwner,
                  cutoverGeneration: current.cutoverGeneration, policy }) !== backend) break;
            normalized = await patchPaymentRecord({ client, record: current, set: {
              emailDispatchRequired: false,
              recoveryAttemptCount: 0,
              ...buildRecoveryCompletionState(current),
              nextRecoveryAt: "",
            }, event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_BOOKED, source: "reconcile",
              reason: "completed_email_recovery_normalized" }) });
            summary.normalizedEmailCompletions += 1;
            break;
          } catch (error) {
            if (isConflictError(error) && attempt < 4) continue;
            logSafeError("Completed payment email recovery normalization failed", error);
            break;
          }
        }
        if (normalized) {
          Object.assign(record, normalized);
          if (record.refundRequiresBookingSync !== true && record.resourceReleasePending !== true) continue;
        }
      }
      if (record.providerRecoveryTerminal === true &&
          ["payment_currency_mismatch", "payment_currency_invalid"].includes(record.providerRecoveryTerminalReason)) continue;
      const localStatus = String(record.status || "").trim().toLowerCase();
      const confirmationPending = record.requiresReschedule !== true &&
        (localStatus === PAYMENT_STATUS_EMAIL_PARTIAL ||
          (localStatus === PAYMENT_STATUS_BOOKED && record.emailDispatchRequired === true));
      const confirmationBooking = confirmationPending && record.bookingId
        ? await getBookingForEmailDispatch({ client, bookingId: record.bookingId }) : null;
      const inactiveConfirmation = !!confirmationBooking && !isBookingBlockingStatus(confirmationBooking.status);
      if (inactiveConfirmation && isBookingEmailSuppressed(record.emailDispatch) &&
          record.emailDispatchRequired !== true && record.refundRequiresBookingSync !== true &&
          record.resourceReleasePending !== true) continue;
      const pendingRefundBookingSync =
        record.refundRequiresBookingSync === true &&
        (record.refundState !== "partial" || !!String(record.bookingId || "").trim());
      const emailOnlyRecovery =
        (localStatus === PAYMENT_STATUS_EMAIL_PARTIAL && record.requiresReschedule === true) ||
        inactiveConfirmation ||
        shouldRetryEmailPartialDispatch({ record, source: "reconcile", booking: confirmationBooking });
      const exhaustedLiveResume = exhaustedLiveDodoStateNeedsResume(record, { dodoEnabled });
      const exhaustedCleanupResume = exhaustedPendingCleanupNeedsResume(record, { dodoEnabled });
      const localRecovery = pendingRefundBookingSync || isCleanupPending(record) || emailOnlyRecovery;
      const dodoDeps = { client, loadCouponReservationHandlers, patchRecord: patchPaymentRecord, getNextPaymentRecoveryAt, buildPublicStatusBody };
      const bumpOutcome = (rec) => {
        if (String(rec?.status || "").trim().toLowerCase() === PAYMENT_STATUS_ABANDONED && rec?.resourceReleasePending !== true) summary.abandoned += 1;
        else summary.recovery += 1;
      };
      if (record.provider === "dodo" && !localRecovery && !exhaustedLiveResume && !exhaustedCleanupResume && (!dodoEnabled || record.providerRecoveryTerminal === true)) {
        continue;
      }
      if (record.provider !== "dodo" && record.dodoDisputeActive === true && !localRecovery) continue;
      const exhaustedWatch = isExhaustedWatch(record);
      if (exhaustedLiveResume) {
        const resumed = await resumeExhaustedDodoRecord({ client, record, mode: "live", dodoEnabled, patchRecord: patchPaymentRecord });
        if (!resumed.ok) continue;
        Object.assign(record, resumed.record);
      } else if (exhaustedCleanupResume && !(hasActiveLateCaptureWatch(record) && !isFutureIso(record.lateCaptureWatchUntil))) {
        const resumed = await resumeExhaustedDodoRecord({ client, record, mode: "cleanup", dodoEnabled, patchRecord: patchPaymentRecord });
        if (!resumed.ok) continue;
        Object.assign(record, resumed.record);
      } else if (exhaustedWatch) {
        const operation = await currentPaymentOperation({ client, record });
        if (!operation.owned) continue;
        let resumed;
        try {
          resumed = await patchPaymentRecord({ client, record, set: {
            reconciliationRecoveryTerminal: false,
            recoveryAttemptCount: 0,
            recoveryFailureCount: 0,
            nextRecoveryAt: "",
          }, event: buildPaymentRecordEvent({
            status: exhaustedWatch ? PAYMENT_STATUS_ABANDONED : record.status,
            source: "reconcile",
            reason: exhaustedWatch ? "late_capture_watch_resumed" : "dodo_exhausted_recovery_resumed",
            data: { previousReason: record.recoveryReason },
          }) });
        } catch (error) {
          if (!isConflictError(error)) throw error;
          continue;
        }
        Object.assign(record, resumed);
      }
      summary.scanned += 1;
      const ageMinutes = getPaymentAgeMinutes(record);
      let dodoInspection = null;
      const isExhaustedDeadline = record.provider === "dodo" && isCleanupPending(record) &&
        hasActiveLateCaptureWatch(record) && !isFutureIso(record.lateCaptureWatchUntil) &&
        (record.reconciliationRecoveryTerminal === true || Number(record.recoveryFailureCount || 0) >= 12);
      if (record.provider === "dodo" && record.providerOrderId && dodoEnabled && record.providerRecoveryTerminal !== true && !pendingRefundBookingSync && !emailOnlyRecovery) {
        if (runId && typeof client?.beginReconcileRecordInspection === "function") {
          const begun = await client.beginReconcileRecordInspection({ runId, paymentRecordId: record._id });
          if (!begun?.ok) throw Object.assign(new Error("Reconcile run is no longer active."), { code: "reconcile_run_not_active", status: 503 });
        }
        dodoInspection = await inspectDodoCheckout({ record });
        if (dodoInspection.retryable === false) {
          const isExplicitMismatch = dodoInspection.reason === "dodo_session_mismatch" || dodoInspection.reason === "dodo_payment_binding_mismatch";
          if (dodoInspection.state !== "disabled") {
            await escalateDodoMismatchToOwnerReview({ client, record, reason: dodoInspection.reason, source: "reconcile", providerPaymentState: dodoInspection.providerPaymentState || "", patchRecord: patchPaymentRecord });
          } else {
            await patchPaymentRecord({ client, record, set: {
              status: PAYMENT_STATUS_NEEDS_RECOVERY, recoveryReason: dodoInspection.reason,
              providerRecoveryTerminal: true, providerRecoveryTerminalReason: dodoInspection.reason,
              nextRecoveryAt: "", ...observedProviderState(record, dodoInspection.providerPaymentState),
            } });
          }
          conclusiveProviderEvidence = isExplicitMismatch || (dodoInspection.coreValidated === true && dodoInspection.normalizedStatus === "succeeded");
          summary.recovery += 1;
          continue;
        }
        const liveSt = String(dodoInspection.payment?.status || "").trim().toLowerCase();
        const liveCaptured = liveSt === "succeeded" || dodoInspection.state === "captured";
        if (isExhaustedDeadline && !liveCaptured) {
          const deadlineRes = await handleExhaustedCleanupWatchDeadline({ ...dodoDeps, record, dodoEnabled, inspection: dodoInspection });
          Object.assign(record, deadlineRes.paymentRecord || {});
          conclusiveProviderEvidence = dodoInspection.noPaymentId === true || (dodoInspection.coreValidated === true && dodoInspection.recognizedStatus === true);
          bumpOutcome(record);
          continue;
        }
        Object.assign(record, await persistDodoInspectionEvidence({
          client, record, inspection: dodoInspection, patchRecord: patchPaymentRecord,
          recordState: Boolean(record.providerPaymentState) || PARTIAL_CAPTURE_DODO_STATES.includes(liveSt),
        }));
        if (dodoInspection.noPaymentId === true) {
          conclusiveProviderEvidence = true;
        } else if (dodoInspection.payment) {
          if (dodoInspection.coreValidated && dodoInspection.normalizedStatus === "succeeded") expectedCaptureProtection = true;
          if (liveSt === "succeeded" && dodoInspection.coreValidated && (!dodoInspection.reversalValidated || dodoInspection.hasUnresolvedDispute)) {
            const capPatch = observedProviderState(record, "succeeded");
            if (Object.keys(capPatch).length || record.providerReversalVerified !== false) {
              Object.assign(record, await patchPaymentRecord({ client, record, set: { ...capPatch, providerReversalVerified: false } }));
            }
            const refreshRes = await refreshDodoPayment({ client, record, payment: dodoInspection.payment, source: "reconcile", applyBookingRefund, deferFinalization: true });
            Object.assign(record, await getPaymentRecordById(client, record._id));
            const freshStatus = String(record?.status || "").trim().toLowerCase();
            if (
              refreshRes.httpStatus >= 400 &&
              ![PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_REFUNDED].includes(freshStatus) &&
              !dodoInspection.hasUnresolvedDispute &&
              !record.dodoDisputeActive &&
              record.providerRecoveryTerminal !== true
            ) {
              const rawCode = String(refreshRes.body?.code || "").trim();
              const reason = !rawCode || rawCode === "dodo_refund_details_pending"
                ? "dodo_refund_requires_reconciliation"
                : rawCode;
              Object.assign(record, await patchPaymentRecord({
                client,
                record,
                set: {
                  status: PAYMENT_STATUS_NEEDS_RECOVERY,
                  recoveryReason: reason,
                  finalizationLeaseId: "",
                  finalizationLeaseExpiresAt: "",
                  ...buildRecoveryFailureState(record),
                },
                event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_NEEDS_RECOVERY, source: "reconcile", reason }),
              }));
            }
            conclusiveProviderEvidence = hasKnownCaptureRecord(record);
            summary.recovery += 1;
            continue;
          }
          if (ACTIVE_OR_PARTIAL_DODO_STATES.includes(liveSt) && record.resourceReleasePending === true) {
            const vetoed = await vetoDodoPendingCleanup({
              client, record, observedState: liveSt, providerPaymentId: dodoInspection.payment.payment_id,
              targetStatus: String(record.resourceReleaseTargetStatus || "").trim().toLowerCase(), source: "reconcile",
              reason: PARTIAL_CAPTURE_DODO_STATES.includes(liveSt) ? "dodo_partial_capture_requires_recovery" : "dodo_payment_still_live",
              patchRecord: patchPaymentRecord,
            });
            Object.assign(record, vetoed.paymentRecord || {});
            conclusiveProviderEvidence = dodoInspection.coreValidated === true;
            summary.recovery += 1;
            continue;
          }
          if (["failed", "cancelled"].includes(liveSt) && (record.resourceReleasePending === true || [PAYMENT_STATUS_STARTED, PAYMENT_STATUS_NEEDS_RECOVERY].includes(String(record.status || "").trim().toLowerCase()))) {
            const outcomeFn = liveSt === "cancelled" ? commitDodoCancellationOutcome : commitDodoFailureOutcome;
            const outcome = await outcomeFn({ ...dodoDeps, record, payment: dodoInspection.payment, source: "reconcile", reason: String(record.resourceReleaseReason || `dodo_payment_${liveSt}`).trim() });
            Object.assign(record, outcome.paymentRecord || {});
            conclusiveProviderEvidence = dodoInspection.coreValidated === true;
            bumpOutcome(record);
            continue;
          }
          if (
            liveSt === "succeeded" &&
            dodoInspection.coreValidated &&
            dodoInspection.settledState === "succeeded" &&
            record.dodoDisputeActive !== true &&
            ![PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_REFUNDED].includes(String(record.status || "").trim().toLowerCase())
          ) {
            const gate = await recordCapturedProviderState({
              client, record, currentOperation: currentPaymentOperation, patchRecord: patchPaymentRecord,
              source: "reconcile", providerPaymentId: dodoInspection.payment.payment_id,
              captureAmountUpdates: (cur) => getDodoCaptureAmountUpdates(cur, { totalAmount: dodoInspection.payment.total_amount, taxAmount: dodoInspection.payment.tax }),
              validateBinding: (cur) => validateDodoPayment({ record: cur, payment: dodoInspection.payment }),
            });
            if (!gate.owned) { summary.recovery += 1; continue; }
            Object.assign(record, gate.record);
          }
          const result = await refreshDodoPayment({ client, record, payment: dodoInspection.payment,
            source: "reconcile", applyBookingRefund, deferFinalization: true });
          Object.assign(record, await getPaymentRecordById(client, record._id));
          if (result.httpStatus >= 500 && expectedCaptureProtection && !hasKnownCaptureRecord(record) && !hasVerifiedReversal(record)) {
            throw Object.assign(new Error("Captured payment refresh failed."), { code: result.body?.code || "dodo_capture_refresh_failed", status: 503 });
          }
          dodoInspection = result.httpStatus >= 400
            ? { state: "unavailable", reason: result.body?.code || "dodo_refund_reconciliation_failed", coreValidated: false }
            : { ...dodoInspection, providerData: {
                dodoCheckoutSessionId: record.providerOrderId,
                dodoPaymentId: dodoInspection.payment.payment_id,
                verifiedDodoPayment: dodoInspection.payment,
              } };
          const persistedState = String(record.providerPaymentState || "").trim().toLowerCase();
          const pendingOrPartial = ALL_PENDING_AND_PARTIAL_DODO_STATES.has(dodoInspection.normalizedStatus);
          const statePersisted = !pendingOrPartial || persistedState === dodoInspection.normalizedStatus || hasKnownCaptureRecord(record);
          if (dodoInspection.coreValidated && dodoInspection.recognizedStatus && !expectedCaptureProtection && statePersisted) {
            conclusiveProviderEvidence = true;
          }
        }
      } else if (isExhaustedDeadline) {
        const deadlineRes = await handleExhaustedCleanupWatchDeadline({ ...dodoDeps, record, dodoEnabled: false, inspection: null });
        Object.assign(record, deadlineRes.paymentRecord || {});
        bumpOutcome(record);
        continue;
      }
      const createdAgeMinutes = getPaymentCreatedAgeMinutes(record);
      const status = String(record.status || "").trim().toLowerCase();

      const partialRefund = record.refundState === "partial";
      if (record.refundRequiresBookingSync && (status === PAYMENT_STATUS_REFUNDED ||
          (partialRefund && !!String(record.bookingId || "").trim()))) {
        const refundHandler = applyBookingRefund || (await loadBookingRefundHandler());
        const sideEffects = await applyRefundEffects({
          client,
          record,
          refund: {
            full: !partialRefund,
            type: partialRefund ? "partial" : record.refundState === "reversal" ? "reversal" : "full",
            state: record.refundState || "full",
            processedAmountInSubunits: Number(
              record.refundProcessedAmountInSubunits || 0
            ),
          },
          applyBookingRefund: refundHandler,
        });
        if (sideEffects.ok) {
          try {
            const synced = await completeRefundBookingSync({
              client,
              record: sideEffects.paymentRecord || record,
              sync: sideEffects.sync,
            });
            if (synced.refundRequiresBookingSync === true) {
              summary.recovery += 1;
              continue;
            }
          } catch (error) {
            if (!partialRefund || !isConflictError(error)) throw error;
            summary.recovery += 1;
            continue;
          }
          summary.refundsSynced += 1;
        } else {
          const targetRecord = sideEffects.paymentRecord || record;
          const preserveOwnerReview = hasExplicitOwnerReview(targetRecord);
          if (["payment_currency_mismatch", "payment_currency_invalid"].includes(sideEffects.reason)) {
            await patchPaymentRecord({ client, record: targetRecord, set: {
              recoveryReason: sideEffects.reason,
              providerRecoveryTerminal: true,
              providerRecoveryTerminalReason: sideEffects.reason,
              nextRecoveryAt: "",
              ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
            } });
            logSafeError("Refund currency requires manual review", Object.assign(new Error(sideEffects.reason), { code: sideEffects.reason }));
            summary.recovery += 1;
            continue;
          }
          await patchPaymentRecord({
            client,
            record: targetRecord,
            set: {
              recoveryReason: sideEffects.reason || "refund_side_effect_pending",
              ...buildRecoveryFailureState(targetRecord),
              ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
            },
          });
          summary.recovery += 1;
        }
        continue;
      }

      if (record.resourceReleasePending === true) {
        const targetStatus = String(record.resourceReleaseTargetStatus || "").trim().toLowerCase();
        const reason = String(record.resourceReleaseReason || "resource_release_retry").trim();
        const storedState = String(record.providerPaymentState || "").trim().toLowerCase();
        const released = record.provider === "dodo"
          ? await (targetStatus === PAYMENT_STATUS_FAILED ? commitDodoFailureOutcome : commitDodoCancellationOutcome)({
              ...dodoDeps, record, payment: dodoInspection?.payment || null, source: "reconcile", reason,
              allowStoredTerminalRelease: !dodoEnabled && ["failed", "cancelled"].includes(storedState),
              allowUnattemptedRelease: dodoEnabled
                ? dodoInspection?.noPaymentId === true
                : status === PAYMENT_STATUS_ABANDONED && !storedState && !hasKnownCapture(record) && record.dodoAttemptObserved !== true,
            })
          : targetStatus === PAYMENT_STATUS_FAILED
            ? await markTerminalFinalizeFailure({ client, record, source: "reconcile", reason })
            : await abandonStartedPaymentRecord({ client, record, reason, releaseCouponReservation });
        bumpOutcome(released?.paymentRecord);
        continue;
      }

      if (
        status === PAYMENT_STATUS_ABANDONED ||
        (status === PAYMENT_STATUS_FAILED &&
          (isExhaustedCleanupWatchActive(record) || hasActiveLateCaptureWatch(record)))
      ) {
        const inspection = dodoInspection || await inspectProviderOrderForRecovery(record);
        const conflictingCapture = inspection.state === "unpaid" && hasKnownCapture(record);
        if (["captured", "refunded"].includes(inspection.state)) {
          const recovered = await finalizePaymentRecordInternal({
            client,
            record,
            source: "reconcile",
            providerData: inspection.providerData || {},
            providerCaptureObserved: hasObservedCapture(inspection),
          });
          const recoveredStatus = String(recovered?.paymentRecord?.status || "")
            .trim()
            .toLowerCase();
          if (
            recoveredStatus === PAYMENT_STATUS_BOOKED ||
            recoveredStatus === PAYMENT_STATUS_EMAIL_PARTIAL ||
            recoveredStatus === PAYMENT_STATUS_REFUNDED
          ) {
            summary.finalized += 1;
          } else {
            summary.recovery += 1;
          }
        } else if (conflictingCapture && isFutureIso(record.lateCaptureWatchUntil)) {
          await scheduleProviderRecoveryCheck({ client, record, failed: true, lastSeenState: "unpaid",
            reason: "provider_unpaid_after_capture_observed" });
          summary.recovery += 1;
        } else if ((conflictingCapture || inspection.state === "pending" || (inspection.state === "unavailable" &&
            /^(paypal|razorpay|dodo)_lookup_failed_404$/.test(inspection.reason || "") &&
            !(record.provider === "paypal" && record.providerOrderLastSeenState === "unpaid" && !hasKnownCapture(record)))) &&
            !isFutureIso(record.lateCaptureWatchUntil)) {
          const owned = await sendExpiredWatchToOwnerReview({ client, record,
            providerReason: conflictingCapture ? "provider_unpaid_after_capture_observed"
              : inspection.reason || "provider_status_unavailable" });
          if (!owned) continue;
          summary.recovery += 1;
        } else if (
          !isFutureIso(record.lateCaptureWatchUntil) && !hasKnownCapture(record) &&
          (inspection.state === "unpaid" || (record.provider === "paypal" &&
            inspection.reason === "paypal_lookup_failed_404" && record.providerOrderLastSeenState === "unpaid"))
        ) {
          await closeExpiredLateCaptureWatch({ client, record });
          summary.abandoned += 1;
        } else if (inspection.state === "unavailable" && !isFutureIso(record.lateCaptureWatchUntil) &&
            buildRecoveryFailureState(record).reconciliationRecoveryTerminal) {
          const owned = await sendExpiredWatchToOwnerReview({ client, record,
            providerReason: inspection.reason || "abandoned_provider_status_unavailable" });
          if (!owned) continue;
          summary.recovery += 1;
        } else {
          await scheduleProviderRecoveryCheck({
            client,
            record,
            failed: inspection.state === "unavailable",
            lastSeenState: ["unpaid", "pending"].includes(inspection.state) ? inspection.state : "",
            reason:
              inspection.state === "unavailable"
                ? inspection.reason || "abandoned_provider_status_unavailable"
                : `abandoned_provider_${inspection.state || "pending"}`,
          });
          if (inspection.state === "unavailable") {
            summary.providerUnavailable += 1;
          } else {
            summary.pending += 1;
          }
        }
        continue;
      }

      const shouldRetryEmailDispatch = shouldRetryEmailPartialDispatch({
        record,
        source: "reconcile",
        booking: confirmationBooking,
      });

      if (
        !isPaymentPendingStatus(status) &&
        status !== PAYMENT_STATUS_NEEDS_RECOVERY &&
        !(
          status === PAYMENT_STATUS_EMAIL_PARTIAL &&
          record.requiresReschedule === true
        ) &&
        !shouldRetryEmailDispatch && !inactiveConfirmation
      ) {
        continue;
      }

      if (!isRecoveryAttemptDue(record)) {
        continue;
      }

      if (
        status === PAYMENT_STATUS_EMAIL_PARTIAL &&
        record.requiresReschedule === true
      ) {
        const notified = await retryRescheduleNotification({
          client,
          record,
          dispatchRescheduleNotifications,
        });
        if (String(notified?.status || "").toLowerCase() === PAYMENT_STATUS_BOOKED) {
          summary.finalized += 1;
        } else {
          summary.recovery += 1;
        }
        continue;
      }

      if ((record.provider === "dodo" && shouldRetryEmailDispatch) || inactiveConfirmation) {
        const { sendBookingEmailsForBooking } = await import("../ref/bookingEmails.js");
        const emailed = await sendBookingEmailsForBooking({ bookingId: record.bookingId, client });
        const complete = isEmailDispatchComplete(emailed.body?.emailDispatch);
        const deliveryUnknown = isEmailDeliveryUnknown(emailed.body);
        const bookingInactive = !deliveryUnknown && isBookingEmailSuppressed(emailed.body);
        const settled = complete || deliveryUnknown || bookingInactive;
        const recoveryAttemptCount = bookingInactive ? Number(record.recoveryAttemptCount || 0)
          : settled ? 0 : Number(record.recoveryAttemptCount || 0) + 1;
        try {
          await patchPaymentRecord({ client, record, set: {
            status: complete || deliveryUnknown ? PAYMENT_STATUS_BOOKED : PAYMENT_STATUS_EMAIL_PARTIAL,
            emailDispatchRequired: !settled,
            emailDeliveryReviewRequired: deliveryUnknown,
            emailDispatchToken: settled ? "" : record.emailDispatchToken || "",
            ...(emailed.body?.emailDispatch ? { emailDispatch: emailed.body.emailDispatch } : {}),
            recoveryAttemptCount,
            ...(settled ? buildRecoveryCompletionState(record) : {}),
            recoveryReason: bookingInactive ? "booking_inactive" : deliveryUnknown ? "booking_email_delivery_review_required" : complete ? "" : "booking_email_retry_pending",
            nextRecoveryAt: settled ? "" : getNextPaymentRecoveryAt(recoveryAttemptCount),
          } });
        } catch (error) {
          if (!isConflictError(error)) throw error;
          const current = await getPaymentRecordById(client, record._id);
          if (shouldRetryEmailPartialDispatch({ record: current, source: "reconcile" })) summary.recovery += 1;
          continue;
        }
        if (complete) summary.finalized += 1;
        else summary.recovery += 1;
        continue;
      }

      if (
        ageMinutes < 1 &&
        status !== PAYMENT_STATUS_FINALIZING &&
        status !== PAYMENT_STATUS_EMAIL_PARTIAL &&
        status !== PAYMENT_STATUS_NEEDS_RECOVERY &&
        !expectedCaptureProtection
      ) {
        continue;
      }

      let providerData = dodoInspection?.providerData || {};
      let providerCaptureObserved = false;
      if (
        String(record.provider || "").trim().toLowerCase() !== "free" &&
        (status === PAYMENT_STATUS_STARTED ||
          status === PAYMENT_STATUS_NEEDS_RECOVERY)
      ) {
        if (!String(record.providerOrderId || "").trim()) {
          if (createdAgeMinutes >= PAYMENT_HOLD_MINUTES) {
            const abandoned = await abandonStartedPaymentRecord({
              client,
              record,
              reason: "provider_order_was_never_exposed",
              releaseCouponReservation,
            });
            if (
              String(abandoned?.paymentRecord?.status || "").trim().toLowerCase() ===
                PAYMENT_STATUS_ABANDONED &&
              abandoned?.paymentRecord?.resourceReleasePending !== true
            ) {
              summary.abandoned += 1;
            } else {
              summary.recovery += 1;
            }
            continue;
          }
          try {
            const providerPayload = await createProviderOrderForRecord(record);
            const recoveredRecord = await attachImmutableProviderOrder({
              client,
              record,
              providerPayload,
            });
            Object.assign(record, recoveredRecord, {
              recoveryReason: "",
              orderState: "created",
            });
          } catch (error) {
            await markRetryableFinalizeFailure({
              client,
              record,
              source: "reconcile",
              reason: "provider_order_creation_unavailable",
              details: { code: String(error?.code || "").trim() },
            });
            summary.providerUnavailable += 1;
            summary.recovery += 1;
            continue;
          }
        }
        const inspection = dodoInspection || await inspectProviderOrderForRecovery(record);
        if (["captured", "refunded"].includes(inspection.state)) {
          providerData = inspection.providerData || {};
          providerCaptureObserved = hasObservedCapture(inspection);
          if (inspection.state === "refunded") {
            const verification = await verifyProviderCapture({ record, source: "reconcile", providerData });
            const operation = await currentPaymentOperation({ client, record });
            if (!operation.owned) { summary.recovery += 1; continue; }
            if (verification.refunded === true) {
              const refunded = await recordVerifiedFullRefund({ client, record, verification, source: "reconcile" });
              if (refunded.refundRequiresBookingSync) summary.recovery += 1;
              else summary.refundsSynced += 1;
              continue;
            }
            if (!verification.ok) {
              await markRetryableFinalizeFailure({ client, record, source: "reconcile", reason: verification.reason });
              summary.recovery += 1;
              continue;
            }
            if (verification.refundStatus === "partial") {
              Object.assign(record, await recordVerifiedPartialRefunds({ client, record, verification, source: "reconcile" }));
            }
          }
          if (!hasRecoverableBookingPayload(record)) {
            if (providerCaptureObserved) {
              const verifiedDodo = providerData?.verifiedDodoPayment || null;
              const gate = await recordCapturedProviderState({
                client,
                record,
                currentOperation: currentPaymentOperation,
                patchRecord: patchPaymentRecord,
                source: "reconcile",
                providerPaymentId:
                  providerData.dodoPaymentId ||
                  providerData.providerPaymentId ||
                  providerData.razorpayPaymentId ||
                  providerData.paypalPaymentId ||
                  "",
                captureAmountUpdates:
                  record.provider === "dodo" && verifiedDodo
                    ? (cur) =>
                        getDodoCaptureAmountUpdates(cur, {
                          totalAmount: verifiedDodo.total_amount,
                          taxAmount: verifiedDodo.tax,
                        })
                    : null,
                validateBinding:
                  record.provider === "dodo" && verifiedDodo
                    ? (cur) => validateDodoPayment({ record: cur, payment: verifiedDodo })
                    : null,
              });
              if (!gate.owned) {
                summary.recovery += 1;
                continue;
              }
              Object.assign(record, gate.record);
            }
            let recovered;
            try {
              recovered = await recoverCapturedPaymentAsReschedule({
                client,
                record,
                reason: "captured_payment_missing_booking_payload",
                createRequiresRescheduleBooking,
                dispatchRescheduleNotifications,
                providerData,
              });
            } catch (error) {
              const duplicate = await normalizeMarkedDuplicatePaymentRecord({
                client,
                record,
                providerOrderId: record.providerOrderId,
                providerPaymentId:
                  providerData.providerPaymentId ||
                  providerData.razorpayPaymentId ||
                  providerData.paypalPaymentId ||
                  record.providerPaymentId,
                error,
              });
              if (!duplicate?._id) throw error;
              recovered = duplicate;
            }
            if (recovered?.bookingId && recovered.refundState === "partial" && recovered.refundRequiresBookingSync === true) {
              const effects = await applyRefundEffects({ client, record: recovered,
                refund: { full: false, processedAmountInSubunits: recovered.refundProcessedAmountInSubunits },
                applyBookingRefund: applyBookingRefund || await loadBookingRefundHandler() });
              if (effects.ok) recovered = await completeRefundBookingSync({ client, record: recovered, sync: effects.sync });
            }
            if (recovered?._id) {
              if (String(recovered.bookingId || "").trim()) {
                summary.finalized += 1;
              } else {
                summary.recovery += 1;
              }
            } else {
              summary.recovery += 1;
            }
            continue;
          }
        } else if (inspection.state === "unpaid") {
          if (hasKnownCapture(record)) {
            await markRetryableFinalizeFailure({ client, record, source: "reconcile",
              reason: "provider_unpaid_after_capture_observed", keepWatch: true, lastSeenState: "unpaid",
              watchUntil: getNewLateCaptureWatchUntil(record, createdAgeMinutes) });
            summary.recovery += 1;
            continue;
          }
          if (createdAgeMinutes >= PAYMENT_HOLD_MINUTES) {
            const abandoned = await abandonStartedPaymentRecord({
              client,
              record,
              reason: "provider_confirmed_unpaid",
              lastSeenState: "unpaid",
              releaseCouponReservation,
            });
            if (
              String(abandoned?.paymentRecord?.status || "").trim().toLowerCase() ===
                PAYMENT_STATUS_ABANDONED &&
              abandoned?.paymentRecord?.resourceReleasePending !== true
            ) {
              summary.abandoned += 1;
            } else {
              summary.recovery += 1;
            }
          } else {
            const restoredStatus = status === PAYMENT_STATUS_NEEDS_RECOVERY &&
              hasRecoverableBookingPayload(record) && retryFlow.canRestoreUnpaidRecovery(record, inspection)
              ? PAYMENT_STATUS_STARTED : "";
            await scheduleProviderRecoveryCheck({
              client,
              record,
              reason: "provider_confirmed_unpaid_before_expiry",
              lastSeenState: "unpaid",
              nextStatus: restoredStatus,
            });
            summary.pending += 1;
          }
          continue;
        } else if (inspection.state === "pending") {
          if (record.lateCaptureWatchUntil && !isFutureIso(record.lateCaptureWatchUntil)) {
            const owned = await sendExpiredWatchToOwnerReview({ client, record,
              providerReason: inspection.reason || "provider_payment_pending" });
            if (owned) summary.recovery += 1;
            continue;
          }
          await scheduleProviderRecoveryCheck({
            client,
            record,
            reason: "provider_payment_pending",
            lastSeenState: "pending",
          });
          summary.pending += 1;
          continue;
        } else {
          await markRetryableFinalizeFailure({
            client,
            record,
            source: "reconcile",
            reason: inspection.reason || "provider_status_unavailable",
            keepWatch: true,
            watchUntil: getNewLateCaptureWatchUntil(record, createdAgeMinutes),
          });
          summary.providerUnavailable += 1;
          summary.recovery += 1;
          continue;
        }
      }

      const result = await finalizePaymentRecordInternal({
        client,
        record,
        source: "reconcile",
        providerData,
        providerCaptureObserved,
      });
      const nextStatus = String(result?.response?.status || "").trim().toLowerCase();
      if (nextStatus === PAYMENT_STATUS_BOOKED || nextStatus === PAYMENT_STATUS_EMAIL_PARTIAL) {
        summary.finalized += 1;
      } else if (nextStatus === PAYMENT_STATUS_NEEDS_RECOVERY) {
        const recoveryHttpStatus = Number(result?.paymentRecord?.recoveryHttpStatus || 0);
        if (
          result?.paymentRecord?.recoveryCategory === "booking_finalize" &&
          recoveryHttpStatus >= 400 &&
          recoveryHttpStatus < 500
        ) {
          let recovered;
          try {
            recovered = await recoverCapturedPaymentAsReschedule({
              client,
              record: result.paymentRecord,
              reason: result.paymentRecord.recoveryReason,
              createRequiresRescheduleBooking,
              dispatchRescheduleNotifications,
              providerData,
            });
          } catch (error) {
            const duplicate = await normalizeMarkedDuplicatePaymentRecord({
              client,
              record: result.paymentRecord,
              providerOrderId: result.paymentRecord.providerOrderId,
              providerPaymentId:
                providerData.providerPaymentId ||
                providerData.razorpayPaymentId ||
                providerData.paypalPaymentId ||
                result.paymentRecord.providerPaymentId,
              error,
            });
            if (!duplicate?._id) throw error;
            recovered = duplicate;
          }
          if (recovered?._id) {
            if (String(recovered.bookingId || "").trim()) {
              summary.finalized += 1;
            } else {
              summary.recovery += 1;
            }
          } else {
            summary.recovery += 1;
          }
        } else {
          summary.recovery += 1;
        }
      }
      if (expectedCaptureProtection) {
        const finalRec = result?.paymentRecord || (await getPaymentRecordById(client, record._id));
        if (hasKnownCaptureRecord(finalRec) || hasVerifiedReversal(finalRec)) {
          conclusiveProviderEvidence = true;
        } else {
          throw Object.assign(new Error("Captured payment protection was not durably recorded."), {
            code: "capture_protection_not_recorded",
            status: 503,
          });
        }
      }
    } catch (error) {
      recordFailed = true;
      summary.failed += 1;
      logSafeError("Payment record reconciliation failed", error);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const current = await getPaymentRecordById(client, record._id);
          if (!current || !ownsRecord(current) ||
              (isPaymentTerminalStatus(current.status) &&
              current.status !== PAYMENT_STATUS_NEEDS_RECOVERY &&
              !shouldRetryEmailPartialDispatch({ record: current, source: "reconcile" }) &&
              current.resourceReleasePending !== true && current.refundRequiresBookingSync !== true)) break;
          const retry = buildRecoveryFailureState(current);
          await patchPaymentRecord({ client, record: current, set: {
            ...retry,
            recoveryReason: getSafeErrorCode(error, "payment_reconciliation_record_failed"),
          }, event: buildPaymentRecordEvent({ status: current.status, source: "reconcile",
            reason: retry.reconciliationRecoveryTerminal ? "payment_reconciliation_owner_review_required" : "payment_reconciliation_record_failed" }) });
          break;
        } catch (recoveryError) {
          if (isConflictError(recoveryError) && attempt < 4) continue;
          logSafeError("Payment reconciliation failure checkpoint failed", recoveryError);
          break;
        }
      }
    } finally {
      if (!recordFailed && runId && typeof client?.clearReconcileCleanupBlock === "function") {
        let allowClear = true;
        if (expectedCaptureProtection && !conclusiveProviderEvidence) {
          const latest = await getPaymentRecordById(client, record._id).catch(() => null);
          if (latest && (hasKnownCaptureRecord(latest) || hasVerifiedReversal(latest))) {
            conclusiveProviderEvidence = true;
          } else {
            summary.failed += 1;
            allowClear = false;
          }
        }
        if (allowClear) {
          const cleared = await client.clearReconcileCleanupBlock({
            runId,
            paymentRecordId: record._id,
            conclusiveProviderEvidence,
          });
          if (!cleared?.ok) summary.failed += 1;
        }
      }
    }
  }

  if (dodoEnabled) {
    try {
      summary.ownerReviewStatesChecked = await refreshOwnerReviewDodoStates({
        client,
        patchRecord: patchPaymentRecord,
        runId,
      });
    } catch (error) {
      summary.failed += 1;
      logSafeError("Owner review payment state check failed", error);
    }
  }

  if (runId) {
    if (summary.failed > 0) {
      if (typeof client?.failReconcileCleanupRun === "function") {
        await client.failReconcileCleanupRun({ runId }).catch(() => {});
      }
      summary.reconcileRunCompleted = false;
    } else if (typeof client?.completeReconcileCleanupRun === "function") {
      const done = await client.completeReconcileCleanupRun({ runId });
      summary.reconcileRunCompleted = done?.completed === true;
      if (!summary.reconcileRunCompleted) summary.failed += 1;
    }
  }
  } catch (fatalError) {
    if (runId && typeof client?.failReconcileCleanupRun === "function") {
      await client.failReconcileCleanupRun({ runId }).catch(() => {});
    }
    summary.failed += 1;
    summary.reconcileRunCompleted = false;
    logSafeError("Payment reconciliation failed", fatalError);
  }

  return {
    httpStatus: summary.failed ? 503 : 200,
    body: {
      ok: summary.failed === 0,
      summary,
    },
  };
};

const PAYPAL_CATCH_UP_MS = 182 * 24 * 60 * 60 * 1000;
const PAYPAL_CATCH_UP_WINDOW_MS = 60 * 60 * 60 * 1000;
const PAYPAL_CATCH_UP_READS = 5;

export const catchUpPayPalRefunds = async ({ client, now }) => {
  if (resolvePaymentProviders()?.paypal?.enabled !== true) return { skipped: true };
  const backend = resolveStoreBackend(client.backend);
  const policy = resolveSupabaseRuntimePolicy();
  const currentGeneration = Math.max(0, Number(policy.commerceFailoverGeneration) || 0);
  const run = Math.floor(now / 300000);
  const windows = Math.ceil(PAYPAL_CATCH_UP_MS / PAYPAL_CATCH_UP_WINDOW_MS) + 1;
  const bucket = Math.floor(now / PAYPAL_CATCH_UP_WINDOW_MS) - (run % windows);
  const records = (await client.fetch(
    `*[_type == $type && provider == $provider && status in $statuses && updatedAt >= $since && createdAt >= $from && createdAt < $to]`,
    { type: PAYMENT_RECORD_TYPE, provider: "paypal",
      statuses: [PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_NEEDS_RECOVERY],
      since: new Date(now - PAYPAL_CATCH_UP_MS).toISOString(),
      from: new Date(run % windows === windows - 1 ? 0 : bucket * PAYPAL_CATCH_UP_WINDOW_MS).toISOString(),
      to: new Date((bucket + 1) * PAYPAL_CATCH_UP_WINDOW_MS).toISOString() }
  )).filter((record) => record.providerOrderId &&
    (record.status !== PAYMENT_STATUS_NEEDS_RECOVERY || record.dodoDisputeActive === true) &&
    selectPaymentAuthority({ backendOwner: record.backendOwner, cutoverGeneration: record.cutoverGeneration, policy }) === backend &&
    Number(record.cutoverGeneration || 0) <= currentGeneration);
  const page = Math.floor(run / windows) % Math.max(1, Math.ceil(records.length / PAYPAL_CATCH_UP_READS));
  const batch = records.slice(page * PAYPAL_CATCH_UP_READS, (page + 1) * PAYPAL_CATCH_UP_READS);
  const lookups = await Promise.all(batch.map((record) => inspectPayPalOrder({ orderId: record.providerOrderId })));
  const refundHandler = await loadBookingRefundHandler();
  const summary = { checked: batch.length, applied: 0, failed: 0 };
  const fail = (code) => {
    summary.failed += 1;
    logSafeError("PayPal refund catch-up failed", Object.assign(new Error(code), { code }));
  };
  for (const [index, record] of batch.entries()) {
    const lookup = lookups[index];
    if (!["captured", "refunded"].includes(lookup.state) ||
        (record.providerPaymentId && lookup.providerPaymentId !== record.providerPaymentId)) {
      fail(lookup.reason || "paypal_payment_id_mismatch");
      continue;
    }
    try {
      const refunds = (lookup.details.purchase_units[0].payments?.refunds || []).filter((refund) =>
        String(refund?.status || "").trim().toUpperCase() === "COMPLETED");
      if (lookup.state === "refunded" && !refunds.length) {
        fail("paypal_refund_entry_missing");
        continue;
      }
      for (const refund of refunds) {
        const result = await processPaymentRefund({ client, provider: "paypal",
          providerOrderId: record.providerOrderId, providerPaymentId: lookup.providerPaymentId,
          providerRefundId: String(refund.id || "").trim(), eventType: "provider_refund_snapshot", refundStatus: refund.status,
          amount: refund.amount?.value ?? 0, currency: String(refund.amount?.currency_code || "").trim(),
          applyBookingRefund: refundHandler, backendOwner: record.backendOwner, paypalCapture: lookup.capture });
        if (result.httpStatus >= 400) {
          fail(result.body?.code || "paypal_refund_catch_up_refused");
          break;
        }
        if (!result.alreadyProcessed) summary.applied += 1;
      }
    } catch (error) {
      fail(getSafeErrorCode(error, "paypal_refund_catch_up_failed"));
    }
  }
  return summary;
};

const findOrCreateWebhookRecoveryRecord = async ({
  client,
  provider,
  providerOrderId = "",
  providerPaymentId = "",
  payerEmail = "",
  eventType = "",
  backendOwner = "supabase",
}) => {
  const existing = await loadPaymentRecordForFinalize({
    client,
    provider,
    providerOrderId,
    providerPaymentId,
  });
  if (existing?._id) return existing;

  const existingBooking = await getLegacyBookingByProviderData({
    client,
    provider,
    providerOrderId,
    providerPaymentId,
  });
  if (existingBooking?._id) {
    return mirrorLegacyBookingToPaymentRecord({
      client,
      provider,
      providerOrderId,
      providerPaymentId,
      payerEmail,
      booking: existingBooking,
      source: "webhook",
      eventType,
      backendOwner,
    });
  }

  const paymentRecordId = buildPaymentRecordId({
    provider,
    providerOrderId,
    providerPaymentId,
    bookingSeedKey: `${provider}:${providerOrderId}:${providerPaymentId}:${eventType}`,
  });

  return upsertPaymentRecord({
    client,
    doc: {
      _id: paymentRecordId,
      backendOwner: resolveStoreBackend(backendOwner),
      provider,
      status: PAYMENT_STATUS_NEEDS_RECOVERY,
      bookingSeedKey: "",
      bookingFinalizationKey: "",
      bookingPayload: {},
      pricingSnapshot: {},
      holdSnapshot: {},
      providerOrderId,
      providerPaymentId,
      payerEmail,
      verificationState: "",
      verificationWarning: "",
      bookingId: "",
      recoveryReason: "missing_payment_record_for_webhook_event",
      attemptCount: 1,
      lastAttemptAt: nowIso(),
      source: "webhook",
      providerPublicData: {},
      emailDispatch: {},
      events: [
        buildPaymentRecordEvent({
          status: PAYMENT_STATUS_NEEDS_RECOVERY,
          source: "webhook",
          reason: "missing_payment_record_for_webhook_event",
          data: { eventType, providerOrderId, providerPaymentId },
        }),
      ],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    },
  });
};

const normalizeRefundStatus = (value = "") => {
  const status = String(value || "").trim().toLowerCase();
  if (["processed", "completed", "refunded", "reversed", "succeeded"].includes(status)) {
    return "processed";
  }
  if (status === "review") return "review";
  if (["failed", "denied", "cancelled", "canceled"].includes(status)) {
    return "failed";
  }
  return "pending";
};

const getRefundArrayKey = (provider, refundKey) => crypto
  .createHash("sha256")
  .update(`${provider}:${refundKey}`)
  .digest("hex")
  .slice(0, 24);

const matchesRefundIdentity = (refund, refundKey, arrayKey) =>
  String(refund?.providerRefundId || "").trim() === refundKey ||
  [refundKey, arrayKey].includes(String(refund?._key || "").trim());

const buildRefundMutation = ({
  record,
  provider,
  providerOrderId,
  providerPaymentId,
  providerRefundId,
  eventType,
  refundStatus,
  amount,
  amountInSubunits,
  currency,
  reversed,
  expectedAmountInSubunits = 0,
  expectedCurrency = "",
  dodoReversalVerified = false,
}) => {
  const normalizedStatus = normalizeRefundStatus(
    reversed ? "reversed" : refundStatus
  );
  const refundKey =
    String(providerRefundId || "").trim() ||
    `${eventType}:${providerPaymentId || providerOrderId}`;
  const arrayKey = getRefundArrayKey(provider, refundKey);
  const existingRefunds = Array.isArray(record.refunds) ? record.refunds : [];
  const matchingRefunds = existingRefunds.filter(
    (entry) => matchesRefundIdentity(entry, refundKey, arrayKey)
  );
  const previousRefund = matchingRefunds.find((entry) => entry.status === "processed") || matchingRefunds[0];
  const resolvedExpectedCurrency = resolvePaymentCurrency(record, { refund: { currency }, fallback: expectedCurrency || "USD" });
  const nextAmountInSubunits = provider === "paypal" ? parseMoneySubunits(amount, resolvedExpectedCurrency) || 0 : Number(amountInSubunits || 0);
  const previousAmountInSubunits = Number(previousRefund?.amountInSubunits || 0) || parseMoneySubunits(previousRefund?.amount, resolvedExpectedCurrency) || 0;
  const retainedAmountInSubunits = Math.max(previousAmountInSubunits, nextAmountInSubunits);
  const nextRefund = {
    _key: arrayKey,
    providerRefundId: String(providerRefundId || "").trim(),
    providerPaymentId: String(providerPaymentId || "").trim(),
    eventType: String(eventType || "").trim(),
    status:
      previousRefund?.status === "processed" ? "processed" : normalizedStatus,
    amount: fromSubunits(retainedAmountInSubunits, resolvedExpectedCurrency),
    amountInSubunits: retainedAmountInSubunits,
    currency: String(currency || "").trim().toUpperCase(),
    reversed: reversed === true,
    updatedAt: nowIso(),
  };
  const refunds = [
    ...existingRefunds.filter(
      (entry) => !matchesRefundIdentity(entry, refundKey, arrayKey)
    ),
    nextRefund,
  ];
  const storedExpectedAmount = Number(record?.pricingSnapshot?.netAmount || 0);
  const processedAmount = refunds
    .filter((entry) => entry.status === "processed")
    .reduce((sum, entry) => {
      if (Number(entry.amountInSubunits || 0) > 0) {
        return sum + Number(entry.amountInSubunits || 0);
      }
      return sum + toSubunits(entry.amount || 0, resolvedExpectedCurrency);
    }, 0);
  const expectedSubunits =
    provider === "dodo" && Number(record.providerPublicData?.totalAmount) > 0
      ? Number(record.providerPublicData.totalAmount)
      : storedExpectedAmount > 0
      ? toSubunits(storedExpectedAmount, resolvedExpectedCurrency)
      : Number(expectedAmountInSubunits || 0);
  const wasFullRefund =
    String(record.refundState || "").trim().toLowerCase() === "full" ||
    String(record.status || "").trim().toLowerCase() === PAYMENT_STATUS_REFUNDED;
  const isFullRefund =
    wasFullRefund ||
    reversed === true ||
    (expectedSubunits > 0 && processedAmount >= expectedSubunits);
  const refundState = isFullRefund
    ? "full"
    : processedAmount > 0
    ? "partial"
    : normalizedStatus;
  const refundRequiresBookingSync = isFullRefund
    ? wasFullRefund
      ? record.refundRequiresBookingSync === true
      : true
    : refundState === "partial" && (record.refundRequiresBookingSync === true ||
      (nextRefund.status === "processed" && previousRefund?.status !== "processed"));
  const newRefundWork = refundRequiresBookingSync &&
    nextRefund.status === "processed" && previousRefund?.status !== "processed";
  const preserveOwnerReview = hasExplicitOwnerReview(record);
  return {
    isFullRefund,
    nextRefund,
    processedAmount,
    refundState,
    set: {
      refunds,
      refundState,
      refundProcessedAmountInSubunits: processedAmount,
      refundCurrency: resolvedExpectedCurrency,
      ...(storedExpectedAmount <= 0 && expectedSubunits > 0
        ? {
            pricingSnapshot: {
              ...normalizeObject(record.pricingSnapshot),
              currency: resolvedExpectedCurrency,
              netAmount: fromSubunits(expectedSubunits, resolvedExpectedCurrency),
            },
            providerPublicData: {
              ...normalizeObject(record.providerPublicData),
              currency: resolvedExpectedCurrency,
            },
          }
        : {}),
      refundRequiresBookingSync,
      ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
      ...(newRefundWork ? {
        recoveryAttemptCount: 0,
        recoveryFailureCount: 0,
        reconciliationRecoveryTerminal: false,
        nextRecoveryAt: "",
      } : {}),
      ...(isFullRefund
        ? {
            status: PAYMENT_STATUS_REFUNDED,
            ...(provider === "dodo"
              ? { providerPaymentState: "refunded", ...(dodoReversalVerified ? { providerReversalVerified: true } : {}) }
              : {}),
            ...(record.providerRefundDetailsMissing === true ? { providerRefundDetailsMissing: false,
              ...(record.providerRecoveryTerminalReason === "provider_partial_refund_details_missing_owner_review"
                ? { providerRecoveryTerminal: false, providerRecoveryTerminalReason: "", reconciliationRecoveryTerminal: false } : {}) } : {}),
            recoveryReason: "refund_requires_booking_sync",
          }
        : {}),
    },
  };
};

const applyRefundEffects = async ({
  client,
  record,
  refund,
  applyBookingRefund,
}) => {
  try {
    const currency = resolvePaymentCurrency(record, { refund });
    if (String(record?.bookingId || "").trim()) {
      if (typeof applyBookingRefund !== "function") {
        return { ok: false, reason: "booking_refund_handler_unavailable" };
      }
      const fullRefundSubunits = Number(refund.processedAmountInSubunits || 0);
      const bookingRefund = refund.full === true && Number.isSafeInteger(fullRefundSubunits) && fullRefundSubunits > 0
        ? { ...refund, amount: fromSubunits(fullRefundSubunits, currency) }
        : record.provider === "dodo" && refund.full === false && Number.isSafeInteger(fullRefundSubunits) && fullRefundSubunits > 0
          ? { ...refund, totalRefundedAmount: fromSubunits(fullRefundSubunits, currency) }
          : refund;
      let sync;
      if (refund.full === false && record.provider !== "dodo") {
        const refunds = (Array.isArray(record.refunds) ? record.refunds : []).filter(entry => entry.status === "processed");
        if (!refunds.length) return { ok: false, reason: "booking_refund_details_missing" };
        for (const entry of refunds) {
          const amount = Number(entry.amountInSubunits) > 0
            ? fromSubunits(entry.amountInSubunits, currency) : Number(entry.amount);
          sync = await applyBookingRefund({ client, paymentRecord: record,
            refund: { ...entry, id: entry.providerRefundId, full: false, amount, currency } });
          if (!String(sync?.bookingId || "").trim()) return { ok: false, reason: "booking_refund_sync_incomplete", sync };
        }
      } else {
        sync = await applyBookingRefund({ client, paymentRecord: record, refund: bookingRefund });
      }
      return String(sync?.bookingId || "").trim()
        ? { ok: true, sync }
        : { ok: false, reason: "booking_refund_sync_incomplete", sync };
    }

    if (refund.full === false) return { ok: false, reason: "booking_refund_sync_incomplete" };
    const release = await releasePaymentResources({
      client,
      record,
      reason: "full_refund_before_booking",
      allowRefunded: true,
    });
    return release.ok
      ? {
          ok: true,
          paymentRecord: release.paymentRecord,
          sync: {
            bookingId: "",
            releasedUnbookedPaymentResources: true,
          },
        }
      : {
          ok: false,
          refused: release.refused === true,
          paymentRecord: release.paymentRecord,
          reason: release.refused
            ? "refund_resource_release_refused"
            : "refund_resource_release_pending",
          errors: release.errors,
        };
  } catch (error) {
    return {
      ok: false,
      reason: getSafeErrorCode(error, "refund_side_effect_failed"),
    };
  }
};

const processPaymentRefund = async ({
  client,
  provider,
  providerOrderId = "",
  providerPaymentId = "",
  providerRefundId = "",
  eventType = "",
  refundStatus = "",
  amount = 0,
  amountInSubunits = 0,
  currency = "",
  reversed = false,
  applyBookingRefund = null,
  backendOwner = "supabase",
  dodoReversalVerified = false,
  paypalCapture = null,
}) => {
  let resolvedProviderOrderId = String(providerOrderId || "").trim();
  let razorpayPaymentLookup = null;
  let paypalCaptureLookup = paypalCapture;
  const refuseRefund = (code, httpStatus = 409) => ({
    httpStatus,
    ...(httpStatus >= 500 ? { retryWebhook: true } : {}),
    body: { ok: false, code, error: "Refund details do not match the captured payment." },
  });
  if (!String(providerPaymentId || "").trim() || !String(providerRefundId || "").trim()) {
    return refuseRefund("refund_identity_missing");
  }
  let record = await loadPaymentRecordForFinalize({
    client,
    provider,
    providerOrderId: resolvedProviderOrderId,
    providerPaymentId,
  });
  if (provider === "paypal" && (!record?._id || !hasRecoverableBookingPayload(record))) {
    paypalCaptureLookup ||= await inspectPayPalCapture({ paymentId: providerPaymentId });
    if (paypalCaptureLookup.state !== "found" || !paypalCaptureLookup.providerOrderId) {
      return refuseRefund(paypalCaptureLookup.reason || "paypal_refund_order_resolution_failed", 503);
    }
    if (resolvedProviderOrderId && resolvedProviderOrderId !== paypalCaptureLookup.providerOrderId) {
      return refuseRefund("refund_order_id_mismatch");
    }
    resolvedProviderOrderId = paypalCaptureLookup.providerOrderId;
    const canonicalRecord = await loadPaymentRecordForFinalize({
      client, provider, providerOrderId: resolvedProviderOrderId, providerPaymentId,
    });
    if (canonicalRecord?._id) record = canonicalRecord;
  }
  if (
    String(provider || "").trim().toLowerCase() === "razorpay" &&
    String(providerPaymentId || "").trim() &&
    (!record?._id || !hasRecoverableBookingPayload(record))
  ) {
    razorpayPaymentLookup = await inspectRazorpayPayment({
      paymentId: String(providerPaymentId || "").trim(),
    });
    if (
      razorpayPaymentLookup.state !== "found" ||
      !razorpayPaymentLookup.providerOrderId
    ) {
      return {
        httpStatus: 503,
        retryWebhook: true,
        body: {
          ok: false,
          error: "Razorpay payment details are temporarily unavailable.",
          code:
            razorpayPaymentLookup.reason ||
            "razorpay_refund_order_resolution_failed",
        },
      };
    }
    if (resolvedProviderOrderId && resolvedProviderOrderId !== razorpayPaymentLookup.providerOrderId) {
      return refuseRefund("refund_order_id_mismatch");
    }
    resolvedProviderOrderId = String(
      razorpayPaymentLookup.providerOrderId
    ).trim();
    const canonicalRecord = await loadPaymentRecordForFinalize({
      client,
      provider,
      providerOrderId: resolvedProviderOrderId,
      providerPaymentId,
    });
    if (canonicalRecord?._id) record = canonicalRecord;
  }
  if (!record?._id) {
    record = await findOrCreateWebhookRecoveryRecord({
      client,
      provider,
      providerOrderId: resolvedProviderOrderId,
      providerPaymentId,
      eventType,
      backendOwner,
    });
  }

  let expectedAmountInSubunits = 0;
  let expectedCurrency = String(
    record?.providerPublicData?.currency || currency || ""
  )
    .trim()
    .toUpperCase();
  if (Number(record?.pricingSnapshot?.netAmount || 0) <= 0) {
    if (String(provider || "").trim().toLowerCase() === "razorpay") {
      if (!razorpayPaymentLookup) {
        razorpayPaymentLookup = await inspectRazorpayPayment({
          paymentId: String(providerPaymentId || "").trim(),
        });
      }
      if (
        razorpayPaymentLookup.state !== "found" ||
        Number(razorpayPaymentLookup.amountInSubunits || 0) <= 0
      ) {
        return {
          httpStatus: 503,
          retryWebhook: true,
          body: {
            ok: false,
            error: "Razorpay refund amount could not be verified.",
            code:
              razorpayPaymentLookup.reason ||
              "razorpay_refund_baseline_unavailable",
          },
        };
      }
      expectedAmountInSubunits = Number(
        razorpayPaymentLookup.amountInSubunits || 0
      );
      expectedCurrency = String(
        razorpayPaymentLookup.currency || expectedCurrency || "USD"
      )
        .trim()
        .toUpperCase();
    } else if (String(provider || "").trim().toLowerCase() === "paypal") {
      paypalCaptureLookup ||= await inspectPayPalCapture({ paymentId: providerPaymentId });
      if (paypalCaptureLookup.state !== "found" || !paypalCaptureLookup.amountInSubunits ||
          !["COMPLETED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(paypalCaptureLookup.status)) {
        return refuseRefund(paypalCaptureLookup.reason || "paypal_refund_baseline_unavailable", 503);
      }
      expectedCurrency = paypalCaptureLookup.currency;
      expectedAmountInSubunits = paypalCaptureLookup.amountInSubunits;
    }
  }

  const normalizedRefundCurrency = String(currency || "").trim().toUpperCase();
  const normalizedExpectedCurrency = String(expectedCurrency || "")
    .trim()
    .toUpperCase();
  if (
    !reversed &&
    normalizeRefundStatus(refundStatus) === "processed" &&
    normalizedRefundCurrency &&
    normalizedExpectedCurrency &&
    normalizedRefundCurrency !== normalizedExpectedCurrency
  ) {
    return {
      httpStatus: 409,
      body: {
        ok: false,
        code: "refund_currency_mismatch",
        error: "Refund currency does not match the captured payment.",
      },
    };
  }

  let mutation = null;
  let nextRecord = null;
  let alreadyProcessed = false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const storedOrderId = String(record?.providerOrderId || "").trim();
    const storedPaymentId = String(record?.providerPaymentId || "").trim();
    if (record.provider !== provider ||
        (storedOrderId && resolvedProviderOrderId && storedOrderId !== resolvedProviderOrderId) ||
        (storedPaymentId && storedPaymentId !== String(providerPaymentId).trim())) {
      return refuseRefund("refund_payment_binding_mismatch");
    }
    let currentCurrency;
    try {
      currentCurrency = resolvePaymentCurrency(record, { refund: { currency }, fallback: expectedCurrency || "USD" });
    } catch (error) {
      return refuseRefund(error.code);
    }
    const refundSubunits = provider === "paypal"
      ? parseMoneySubunits(amount, currency) : Number(amountInSubunits);
    const currentExpectedSubunits = provider === "dodo" && Number(record.providerPublicData?.totalAmount) > 0
      ? Number(record.providerPublicData.totalAmount)
      : parseMoneySubunits(record.pricingSnapshot?.netAmount, currentCurrency) || expectedAmountInSubunits;
    if (!Number.isSafeInteger(currentExpectedSubunits) || currentExpectedSubunits <= 0) {
      return refuseRefund("refund_baseline_unavailable");
    }
    if (!reversed && (!Number.isSafeInteger(refundSubunits) || refundSubunits <= 0 ||
        refundSubunits > currentExpectedSubunits)) return refuseRefund("refund_amount_mismatch");
    if (!/^[A-Z]{3}$/.test(currentCurrency) ||
        ((!reversed || String(currency || "").trim()) && String(currency || "").trim().toUpperCase() !== currentCurrency)) {
      return refuseRefund("refund_currency_mismatch");
    }
    const refundKey = String(providerRefundId).trim();
    const arrayKey = getRefundArrayKey(provider, refundKey);
    const previousRefunds = (Array.isArray(record.refunds) ? record.refunds : [])
      .filter((entry) => matchesRefundIdentity(entry, refundKey, arrayKey));
    for (const previousRefund of previousRefunds) {
      const previousSubunits = provider === "paypal"
        ? parseMoneySubunits(previousRefund.amount, previousRefund.currency)
        : Number(previousRefund.amountInSubunits);
      if ((previousRefund.providerRefundId && String(previousRefund.providerRefundId).trim() !== refundKey) ||
          (previousRefund.providerPaymentId && previousRefund.providerPaymentId !== providerPaymentId) ||
          (previousRefund.currency && previousRefund.currency !== String(currency || "").trim().toUpperCase()) ||
          (!reversed && previousSubunits > 0 && previousSubunits !== refundSubunits)) {
        return refuseRefund("refund_identity_content_mismatch");
      }
    }
    expectedCurrency = currentCurrency;
    mutation = buildRefundMutation({
      record,
      provider,
      providerOrderId: resolvedProviderOrderId,
      providerPaymentId,
      providerRefundId,
      eventType,
      refundStatus,
      amount,
      amountInSubunits,
      currency,
      reversed,
      expectedAmountInSubunits,
      expectedCurrency,
      dodoReversalVerified,
    });
    if (!reversed && mutation.processedAmount > currentExpectedSubunits) {
      return refuseRefund("refund_total_exceeds_capture");
    }
    alreadyProcessed = previousRefunds.some((entry) => entry.status === "processed") &&
      !(dodoReversalVerified && mutation.isFullRefund && record.providerReversalVerified !== true);
    if (alreadyProcessed) {
      nextRecord = record;
      break;
    }
    try {
      nextRecord = await patchPaymentRecord({
        client,
        record,
        set: mutation.set,
        event: buildPaymentRecordEvent({
          status: mutation.isFullRefund
            ? PAYMENT_STATUS_REFUNDED
            : record.status,
          source: "webhook",
          reason: `refund_${mutation.refundState}`,
          data: mutation.nextRefund,
        }),
      });
      break;
    } catch (error) {
      if (!isConflictError(error) || attempt === 4) throw error;
      record = await getPaymentRecordById(client, record._id);
      if (!record?._id) throw error;
    }
  }
  const {
    isFullRefund,
    nextRefund,
    processedAmount,
    refundState,
  } = mutation;

  if (nextRecord.refundRequiresBookingSync === true && (isFullRefund || nextRecord.bookingId)) {
    const sideEffects = await applyRefundEffects({
      client,
      record: nextRecord,
      refund: {
        ...nextRefund,
        state: refundState,
        type: reversed ? "reversal" : refundState,
        full: isFullRefund,
        processedAmountInSubunits: processedAmount,
      },
      applyBookingRefund,
    });
    if (sideEffects.ok) {
      nextRecord = await completeRefundBookingSync({
        client,
        record: sideEffects.paymentRecord || nextRecord,
        sync: sideEffects.sync,
      });
    }
  }

  return {
    httpStatus: isFullRefund && nextRecord.refundRequiresBookingSync ? 202 : 200,
    alreadyProcessed,
    body: {
      ...buildPublicStatusBody(nextRecord),
      refundState,
    },
  };
};

const recordVerifiedPartialRefunds = async ({ client, record, verification, source }) => {
  for (const refund of verification.refunds || []) {
    const result = await processPaymentRefund({ client, provider: record.provider,
      providerOrderId: verification.providerOrderId, providerPaymentId: verification.providerPaymentId,
      providerRefundId: refund.id, eventType: "provider_refund_snapshot", refundStatus: refund.status,
      amount: refund.amount, amountInSubunits: refund.amountInSubunits, currency: refund.currency,
      applyBookingRefund: await loadBookingRefundHandler(), backendOwner: record.backendOwner });
    if (result.httpStatus >= 400) throw Object.assign(new Error(result.body.code), { code: result.body.code, status: result.httpStatus });
    record = await getPaymentRecordById(client, record._id);
  }
  const missing = verification.refundDetailsMissing === true || !(verification.refunds || []).length;
  if (!record.events?.some(event => event.reason === "provider_partial_refund_observed") || record.providerRefundDetailsMissing !== missing ||
      record.providerRefundObservedAmountInSubunits !== verification.amountRefundedInSubunits) {
    const preserveOwnerReview = hasExplicitOwnerReview(record);
    record = await patchPaymentRecord({ client, record, set: {
      refundState: "partial", refundRequiresBookingSync: true, providerRefundStatus: "partial",
      providerRefundDetailsMissing: missing, providerRefundObservedAmountInSubunits: verification.amountRefundedInSubunits,
      ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
      ...(missing ? { providerRecoveryTerminal: true, reconciliationRecoveryTerminal: true,
        providerRecoveryTerminalReason: "provider_partial_refund_details_missing_owner_review", nextRecoveryAt: "" } : {}),
    }, event: buildPaymentRecordEvent({ status: record.status, source, reason: "provider_partial_refund_observed",
      data: { amountRefundedInSubunits: verification.amountRefundedInSubunits, detailMissing: missing } }) });
  }
  return record;
};

const recordVerifiedFullRefund = async ({ client, record, verification, source }) => {
  const newRefundWork = record.refundState !== "full" ||
    Number(record.refundProcessedAmountInSubunits) !== verification.amountRefundedInSubunits ||
    record.providerRefundDetailsMissing === true;
  const preserveOwnerReview = hasExplicitOwnerReview(record);
  record = await patchPaymentRecord({ client, record, set: {
    ...(newRefundWork ? {
      recoveryAttemptCount: 0, recoveryFailureCount: 0, reconciliationRecoveryTerminal: false,
    } : {}),
    ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
    status: PAYMENT_STATUS_REFUNDED, refundState: "full", providerRefundStatus: "full",
    ...(record.providerRefundDetailsMissing === true ? { providerRefundDetailsMissing: false,
      ...(record.providerRecoveryTerminalReason === "provider_partial_refund_details_missing_owner_review"
        ? { providerRecoveryTerminal: false, providerRecoveryTerminalReason: "", reconciliationRecoveryTerminal: false } : {}) } : {}),
    providerPaymentId: verification.providerPaymentId, refundCurrency: verification.currency,
    refundProcessedAmountInSubunits: verification.amountRefundedInSubunits, refundRequiresBookingSync: true,
    recoveryReason: "refund_requires_booking_sync", nextRecoveryAt: "", lateCaptureWatchUntil: "",
    finalizationLeaseId: "", finalizationLeaseExpiresAt: "", emailDispatchRequired: false,
  }, event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_REFUNDED, source,
    reason: "provider_full_refund_observed", data: { providerPaymentId: verification.providerPaymentId,
      amountRefundedInSubunits: verification.amountRefundedInSubunits, currency: verification.currency } }) });
  const effects = await applyRefundEffects({ client, record,
    refund: { full: true, processedAmountInSubunits: verification.amountRefundedInSubunits, currency: verification.currency },
    applyBookingRefund: await loadBookingRefundHandler() });
  return effects.ok
    ? completeRefundBookingSync({ client, record: effects.paymentRecord || record, sync: effects.sync })
    : record;
};

export const handleRazorpayWebhook = async ({
  req,
  client = createCommerceWriteClient(),
  applyBookingRefund = null,
  backendOwner = resolveStoreBackend(client?.backend),
}) => {
  const signature = String(req?.headers?.["x-razorpay-signature"] || "").trim();
  const verified = verifyRazorpayWebhookSignature({
    rawBody: String(req?.rawBody || ""),
    signature,
  });
  if (!verified) {
    return {
      httpStatus: 401,
      reason: getRazorpayWebhookSignatureFailure({ rawBody: String(req?.rawBody || ""), signature }),
      body: {
        ok: false,
        error: "Invalid Razorpay webhook signature.",
      },
    };
  }

  const event = normalizeObject(req?.body);
  const eventType = String(event?.event || "").trim();
  const rawBody = String(req?.rawBody || "");
  const eventId = String(event?.id || "").trim();
  const receiptClaim = await claimWebhookReceipt({
    client,
    provider: "razorpay",
    eventId,
    eventType,
    rawBody,
    backendOwner,
  });
  if (!receiptClaim.acquired) {
    return {
      httpStatus: receiptClaim.processed ? 200 : 503,
      ...(!receiptClaim.processed ? { reason: webhookReceiptRetryReason(receiptClaim) } : {}),
      body: {
        ok: receiptClaim.processed,
        duplicate: true,
        processing: !receiptClaim.processed,
        ...(!receiptClaim.processed
          ? { error: "Webhook processing is still in progress. Please retry." }
          : {}),
      },
    };
  }

  const payment = normalizeObject(event?.payload?.payment?.entity);
  const refund = normalizeObject(event?.payload?.refund?.entity);
  let result;
  if (!eventType) {
    result = {
      httpStatus: 200,
      body: { ok: true, ignored: true },
    };
  } else if (["refund.created", "refund.processed", "refund.failed"].includes(eventType)) {
    const refundHandler = applyBookingRefund || (await loadBookingRefundHandler());
    result = await processPaymentRefund({
      client,
      provider: "razorpay",
      providerPaymentId: String(refund.payment_id || "").trim(),
      providerRefundId: String(refund.id || "").trim(),
      eventType,
      refundStatus: String(refund.status || eventType.split(".")[1] || "").trim(),
      amountInSubunits: Number(refund.amount || 0),
      currency: String(refund.currency || "").trim(),
      applyBookingRefund: refundHandler,
      backendOwner,
    });
  } else if (
    (eventType !== "payment.captured" && eventType !== "order.paid") ||
    !payment?.id
  ) {
    result = {
      httpStatus: 200,
      body: { ok: true, ignored: true },
    };
  } else {
    const record = await findOrCreateWebhookRecoveryRecord({
      client,
      provider: "razorpay",
      providerOrderId: String(payment.order_id || "").trim(),
      providerPaymentId: String(payment.id || "").trim(),
      payerEmail: String(payment.email || "").trim(),
      eventType,
      backendOwner,
    });
    const finalized = await finalizePaymentRecordInternal({
      client,
      record,
      source: "webhook",
      providerData: {
        razorpayOrderId: String(payment.order_id || "").trim(),
        razorpayPaymentId: String(payment.id || "").trim(),
        payerEmail: String(payment.email || "").trim(),
      },
    });
    result = webhookFinalizationResult(finalized);
  }

  if (result?.retryWebhook === true) {
    await releaseWebhookReceiptForRetry({
      client,
      receipt: receiptClaim.receipt,
      result,
    });
  } else {
    await completeWebhookReceipt({ client, receipt: receiptClaim.receipt, result });
  }
  return result;
};

const payPalTime = (value) => {
  const [, seconds, fraction = "", zone] = String(value || "").toUpperCase()
    .match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/) || [];
  const at = seconds ? Date.parse(`${seconds}${zone}`) : NaN;
  return Number.isFinite(at) ? { at, fraction: fraction.replace(/0+$/, "") } : null;
};

const disputeSnapshotOrder = (stored, incoming) => {
  if (!stored) return 1;
  const [was, now] = [stored.updatedAt, incoming.updatedAt].map(payPalTime);
  const order = was && now
    ? Math.sign(now.at - was.at) || (now.fraction > was.fraction) - (now.fraction < was.fraction) : NaN;
  return order === 0 && Object.entries(incoming).some(([key, value]) => key !== "updatedAt" && stored[key] !== value) ? NaN : order;
};

const processPayPalDispute = async ({ client, disputeId }) => {
  const unavailable = (code) => ({ httpStatus: 503, retryWebhook: true,
    body: { ok: false, code, error: "PayPal dispute details are temporarily unavailable." } });
  let lookup = await inspectPayPalDispute({ disputeId });
  if (lookup.state !== "found") return unavailable(lookup.reason);
  let result = { httpStatus: 200, body: { ok: true, ignored: true } };
  for (const captureId of lookup.captureIds) {
    let record = await loadPaymentRecordForFinalize({ client, provider: "paypal", providerPaymentId: captureId });
    if (!record?._id) {
      const capture = await inspectPayPalCapture({ paymentId: captureId });
      if (capture.state === "missing") continue;
      if (capture.state !== "found") return unavailable(capture.reason);
      record = capture.providerOrderId
        ? await loadPaymentRecordForFinalize({ client, provider: "paypal", providerOrderId: capture.providerOrderId }) : null;
      if (!record?._id || (record.providerPaymentId && record.providerPaymentId !== captureId)) continue;
    }
    const snapshot = () => ({ _key: getRefundArrayKey("paypal", disputeId), provider: "paypal", disputeId,
      paymentId: captureId, status: lookup.status, outcome: lookup.outcome,
      amount: lookup.amount, currency: lookup.currency, createdAt: lookup.createdAt, updatedAt: lookup.updatedAt });
    let dispute = snapshot();
    for (let attempt = 0; record; attempt += 1) {
      const stored = (record.dodoDisputes || []).find((entry) => entry.disputeId === disputeId);
      let order = disputeSnapshotOrder(stored, dispute);
      if (Number.isNaN(order)) {
        lookup = await inspectPayPalDispute({ disputeId });
        if (lookup.state !== "found") return unavailable(lookup.reason);
        dispute = snapshot();
        order = disputeSnapshotOrder(stored, dispute);
      }
      if (order < 0) break;
      const disputes = [...(record.dodoDisputes || []).filter((entry) => entry.disputeId !== disputeId), dispute];
      try {
        record = await applyPaymentDisputes({ client, record, disputes,
          disputed: disputes.some((entry) => isUnresolvedDispute(entry) || isDisputeLost(entry)),
          providerPaymentState: "succeeded", source: "webhook" });
        break;
      } catch (error) {
        if (!isConflictError(error) || attempt === 4) throw error;
        record = await getPaymentRecordById(client, record._id);
      }
    }
    if (!record) {
      return { httpStatus: 503, retryWebhook: true,
        body: { ok: false, code: "payment_record_unavailable", error: "Payment details are temporarily unavailable." } };
    }
    result = { httpStatus: 200, body: buildPublicStatusBody(record) };
  }
  return result;
};

export const handlePayPalWebhook = async ({
  req,
  client = createCommerceWriteClient(),
  applyBookingRefund = null,
  backendOwner = resolveStoreBackend(client?.backend),
}) => {
  const verified = await verifyPayPalWebhookSignature({
    rawBody: String(req?.rawBody || ""),
    headers: normalizeObject(req?.headers),
  });
  if (!verified.ok) {
    return {
      httpStatus: verified.retryable ? 503 : 401,
      reason: verified.reason,
      body: {
        ok: false,
        error: verified.error || verified.reason || "Invalid PayPal webhook signature.",
      },
    };
  }

  const event = normalizeObject(req?.body);
  const eventType = String(event?.event_type || "").trim();
  const rawBody = String(req?.rawBody || "");
  const receiptClaim = await claimWebhookReceipt({
    client,
    provider: "paypal",
    eventId:
      String(event?.id || "").trim() ||
      String(req?.headers?.["paypal-transmission-id"] || "").trim(),
    eventType,
    rawBody,
    backendOwner,
  });
  if (!receiptClaim.acquired) {
    return {
      httpStatus: receiptClaim.processed ? 200 : 503,
      ...(!receiptClaim.processed ? { reason: webhookReceiptRetryReason(receiptClaim) } : {}),
      body: {
        ok: receiptClaim.processed,
        duplicate: true,
        processing: !receiptClaim.processed,
        ...(!receiptClaim.processed
          ? { error: "Webhook processing is still in progress. Please retry." }
          : {}),
      },
    };
  }

  const resource = normalizeObject(event?.resource);
  const relatedIds = normalizeObject(resource?.supplementary_data?.related_ids);
  let result;
  if (
    eventType === "PAYMENT.CAPTURE.REFUNDED" ||
    eventType === "PAYMENT.CAPTURE.REVERSED" ||
    eventType === "PAYMENT.REFUND.PENDING" ||
    eventType === "PAYMENT.REFUND.FAILED"
  ) {
    const refundHandler = applyBookingRefund || (await loadBookingRefundHandler());
    result = await processPaymentRefund({
      client,
      provider: "paypal",
      providerOrderId: String(relatedIds.order_id || "").trim(),
      providerPaymentId: String(getPayPalRefundCaptureId(resource) ||
        (eventType === "PAYMENT.CAPTURE.REVERSED" ? resource.id : "") || "").trim(),
      providerRefundId: String(resource.id || "").trim(),
      eventType,
      refundStatus: String(
        resource.status ||
          (eventType === "PAYMENT.REFUND.PENDING"
            ? "PENDING"
            : eventType === "PAYMENT.REFUND.FAILED"
            ? "FAILED"
            : "COMPLETED")
      ).trim(),
      amount: resource?.amount?.value ?? 0,
      currency: String(resource?.amount?.currency_code || "").trim(),
      reversed: eventType === "PAYMENT.CAPTURE.REVERSED",
      applyBookingRefund: refundHandler,
      backendOwner,
    });
  } else if (["CUSTOMER.DISPUTE.CREATED", "CUSTOMER.DISPUTE.UPDATED", "CUSTOMER.DISPUTE.RESOLVED"].includes(eventType)) {
    try {
      result = await processPayPalDispute({ client, disputeId: String(resource.dispute_id || "").trim() });
    } catch (error) {
      result = { httpStatus: 503, retryWebhook: true, reason: getSafeErrorCode(error, "paypal_dispute_processing_failed"),
        body: { ok: false, error: "PayPal dispute processing will be retried." } };
    }
  } else if (eventType !== "PAYMENT.CAPTURE.COMPLETED") {
    result = {
      httpStatus: 200,
      body: { ok: true, ignored: true },
    };
  } else {
    const orderId = String(relatedIds.order_id || "").trim();
    const captureId = String(resource.id || "").trim();
    const payerEmail = String(resource?.payer?.email_address || "").trim();
    const record = await findOrCreateWebhookRecoveryRecord({
      client,
      provider: "paypal",
      providerOrderId: orderId,
      providerPaymentId: captureId,
      payerEmail,
      eventType,
      backendOwner,
    });
    const finalized = await finalizePaymentRecordInternal({
      client,
      record,
      source: "webhook",
      providerData: {
        paypalOrderId: orderId,
        paypalPaymentId: captureId,
        payerEmail,
      },
    });
    result = webhookFinalizationResult(finalized);
  }

  if (result?.retryWebhook === true) {
    await releaseWebhookReceiptForRetry({
      client,
      receipt: receiptClaim.receipt,
      result,
    });
  } else {
    await completeWebhookReceipt({ client, receipt: receiptClaim.receipt, result });
  }
  return result;
};

const applyPaymentDisputes = async ({ client, record, disputes, disputed, providerPaymentState, source }) => {
  const hasUnresolvedDispute = disputes.some(isUnresolvedDispute);
  const terminalDispute = hasUnresolvedDispute ? null : disputes.find(isDisputeLost);
  let disputeBooking;
  if ((disputed || record.dodoDisputeActive === true) && record.bookingId) {
    disputeBooking = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: record.bookingId });
    if (disputeBooking && disputeBooking.status !== "refunded" && !disputeBooking.refundAccountingAppliedAt) {
      requirePaymentRevision(disputeBooking);
    }
  }
  const terminalReason = terminalDispute
    ? `${record.provider}_${String(terminalDispute.outcome || terminalDispute.status).toLowerCase()}_owner_review` : "";
  const retainedDisputes = record.dodoDisputes || [];
  const sameDisputes = retainedDisputes.length === disputes.length && disputes.every(dispute => {
    const previous = retainedDisputes.find(entry => entry.disputeId === dispute.disputeId);
    return previous && Object.entries(dispute).every(([key, value]) => previous[key] === value);
  });
  const missingReferralAccounting = !!terminalDispute && disputeBooking &&
    disputeBooking.status !== "refunded" && !disputeBooking.refundAccountingAppliedAt &&
    disputeBooking.dodoReferralDisputeAccounted !== true;
  const disputeVerified = Boolean(terminalDispute && !hasUnresolvedDispute);
  const alreadyFullRefund =
    record.status === PAYMENT_STATUS_REFUNDED ||
    String(record.refundState || "").trim().toLowerCase() === "full";
  const disputeReversalNeedsUpdate = !alreadyFullRefund && (disputeVerified
    ? record.providerPaymentState !== "disputed" || record.providerReversalVerified !== true
    : record.providerReversalVerified === true || record.providerPaymentState === "disputed");
  const status = alreadyFullRefund
    ? PAYMENT_STATUS_REFUNDED
    : disputed || !record.bookingId ? PAYMENT_STATUS_NEEDS_RECOVERY
      : record.emailDispatchRequired || record.recoveryNotificationRequired ? PAYMENT_STATUS_EMAIL_PARTIAL : PAYMENT_STATUS_BOOKED;
  const unchanged = record.dodoDisputeActive === disputed && sameDisputes &&
    record.providerRecoveryTerminal === !!terminalDispute && !missingReferralAccounting &&
    !disputeReversalNeedsUpdate && (!disputed || record.status === status) &&
    (!hasUnresolvedDispute || (record.providerPaymentState === "succeeded" && record.providerReversalVerified === false));
  if (unchanged) return record;
  const booking = disputeBooking || (record.bookingId
    ? await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: record.bookingId })
    : null);
  const transaction = client.transaction();
  if (booking && booking.status !== "refunded" && !booking.refundAccountingAppliedAt) {
    const originalStatus = booking.dodoDisputeActive
      ? booking.dodoDisputeBookingStatus : booking.status;
    const preserveLegacyCommission = String(booking.commissionCalculationVersion) !== "2" &&
      !Number(booking.refundedAmount || 0);
    const commission = calculateCreatorCommission(booking, {
      originalAmount: originalBookingCommission(booking),
      paidAmount: booking.dodoTotalAmount || booking.netAmount,
      refundedAmount: booking.refundedAmount,
      blocked: disputed,
      preserveOriginalPrecision: preserveLegacyCommission,
    });
    const referralId = booking.referral?._ref;
    const accounting = resolveDisputeReferralAccounting(booking, record);
    let referralReversed = accounting.reversed;
    let referralDisputeAccounted = accounting.consumed;
    const reverseReferral = !!terminalDispute && !!referralId &&
      booking.referralAccountingApplied !== false && booking.referralReversedAfterRefund !== true &&
      !referralDisputeAccounted;
    const restoreReferral = !disputed && !!referralId &&
      referralReversed &&
      ["captured", "completed"].includes(originalStatus) &&
      (booking.status === "pending" || ["captured", "completed"].includes(booking.status));
    if (reverseReferral || restoreReferral) {
      const referral = await client.fetch(`*[_type == "referral" && _id == $id][0]{_id,_rev,successfulReferrals}`, { id: referralId });
      if (referral?._id) requirePaymentRevision(referral);
      if (referral?._id && (restoreReferral || Number(referral.successfulReferrals || 0) > 0)) {
        transaction.patch(referral._id, (patch) => {
          const guarded = guardPaymentRevision(patch, referral);
          return restoreReferral
            ? guarded.inc({ successfulReferrals: 1 })
            : guarded.dec({ successfulReferrals: 1 });
        });
        referralReversed = !restoreReferral;
      }
    }
    if (terminalDispute) referralDisputeAccounted = true;
    else if (restoreReferral && !referralReversed) referralDisputeAccounted = false;
    transaction.patch(booking._id, (patch) => {
      const guarded = guardPaymentRevision(patch, booking);
      return guarded.set({
        status: disputed && ["captured", "completed"].includes(booking.status)
          ? "pending"
          : !disputed && booking.dodoDisputeActive && booking.status === "pending"
            ? originalStatus : booking.status,
        dodoDisputeActive: disputed,
        dodoReferralDisputeAccounted: referralDisputeAccounted,
        dodoReferralReversedAfterDispute: referralReversed,
        dodoDisputeBookingStatus: originalStatus,
        dodoOriginalCommissionAmount: commission.originalAmount,
        ...(preserveLegacyCommission ? {} : { commissionCalculationVersion: 2 }),
        commissionAmount: commission.amount,
        paymentVerificationState: disputed ? "disputed" : "server_verified",
      });
    });
  }
  transaction.patch(record._id, (patch) => {
    const guarded = guardPaymentRevision(patch, record);
    const preserveOwnerReview = hasExplicitOwnerReview(record);
    return guarded.set(boundToWatchDeadline(record, {
      dodoDisputeActive: disputed,
      dodoDisputes: disputes,
      ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}),
      ...(hasUnresolvedDispute && !alreadyFullRefund
        ? { providerPaymentState: "succeeded", providerReversalVerified: false }
        : !alreadyFullRefund && disputeVerified
          ? { providerPaymentState: "disputed", providerReversalVerified: true }
          : !alreadyFullRefund && (record.providerReversalVerified === true || record.providerPaymentState === "disputed")
            ? {
                providerPaymentState,
                providerReversalVerified: false,
              }
            : {}),
      ...(record.dodoDisputeActive === true && !disputed ? {
        recoveryAttemptCount: 0,
        recoveryFailureCount: 0,
        reconciliationRecoveryTerminal: false,
      } : {}),
      providerRecoveryTerminal: !!terminalDispute,
      providerRecoveryTerminalReason: terminalReason,
      verificationState: disputed ? "disputed" : "server_verified",
      status,
      recoveryReason: alreadyFullRefund
        ? String(record.recoveryReason || "").trim()
        : terminalReason || (disputed ? `${record.provider}_payment_disputed` : ""),
      nextRecoveryAt: alreadyFullRefund ? "" : disputed && !terminalDispute ? getNextPaymentRecoveryAt(record.attemptCount || 0) : "",
      events: terminalDispute ? mergePaymentRecordEvents(record.events,
        buildPaymentRecordEvent({ status: alreadyFullRefund ? PAYMENT_STATUS_REFUNDED : PAYMENT_STATUS_NEEDS_RECOVERY, source, reason: terminalReason, data: terminalDispute })) : record.events || [],
      updatedAt: nowIso(),
    }));
  });
  await transaction.commit();
  return getPaymentRecordById(client, record._id);
};

export const refreshDodoPayment = async ({
  client,
  record,
  payment = null,
  source = "reconcile",
  applyBookingRefund = null,
  deferFinalization = false,
  includeRefreshedHold = false,
}) => {
  const inspection = payment ? { payment } : await inspectDodoCheckout({ record });
  payment = inspection.payment;
  if (!payment) {
    if (inspection.state === "disabled") {
      return { httpStatus: 409, body: { ok: false, code: "dodo_configuration_unavailable", error: "Dodo Payments is not available in this environment." } };
    }
    if (inspection.retryable === false) {
      await recordProviderPaymentState({ client, record, patchRecord: patchPaymentRecord,
        providerPaymentState: inspection.providerPaymentState });
      return { httpStatus: 409, body: { ok: false, code: inspection.reason, error: "The payment does not match this checkout." } };
    }
    if (inspection.state === "unpaid" && !isFutureIso(record.sessionExpiresAt)) {
      const result = await abandonStartedPaymentRecord({ client, record, reason: "dodo_checkout_expired" });
      return { httpStatus: 200, body: buildPublicStatusBody(result.paymentRecord || record, { includeRefreshedHold }) };
    }
    return { httpStatus: inspection.state === "unavailable" ? 503 : 202,
      body: { ...buildPublicStatusBody(record, { includeRefreshedHold }), ...(inspection.state === "unavailable" ? { ok: false, error: "Dodo payment status is temporarily unavailable." } : {}) } };
  }
  const validation = validateDodoPayment({ record, payment });
  if (!validation.ok) {
    if (validation.reason !== "dodo_payment_binding_mismatch") {
      await recordProviderPaymentState({ client, record, patchRecord: patchPaymentRecord,
        providerPaymentState: payment.status === "succeeded" ? "succeeded" : String(payment.status || "").trim() });
      if (payment.status === "succeeded" && record.providerReversalVerified !== false) {
        const latest = (await getPaymentRecordById(client, record._id)) || record;
        await patchPaymentRecord({ client, record: latest, set: { providerReversalVerified: false } }).catch(() => {});
      }
    }
    return {
      httpStatus: 409,
      body: { ok: false, code: validation.reason, error: "The payment does not match this checkout." },
    };
  }
  requirePaymentRevision(record);
  const persistCaptureBeforeReject = async () => {
    if (payment.status !== "succeeded") return;
    const capPatch = observedProviderState(record, "succeeded");
    if (Object.keys(capPatch).length || record.providerReversalVerified !== false) {
      try {
        record = await patchPaymentRecord({
          client,
          record,
          set: { ...capPatch, providerReversalVerified: false },
        });
      } catch (error) {
        if (!isConflictError(error)) throw error;
        record = (await getPaymentRecordById(client, record._id)) || record;
      }
    }
  };
  const disputes = Array.isArray(payment.disputes) ? payment.disputes : [];
  if (disputes.length > 0 && payment.status !== "succeeded") {
    return { httpStatus: 409, body: { ok: false, code: "dodo_dispute_mismatch" } };
  }
  const seenDisputeIds = new Set();
  for (const dispute of disputes) {
    const disputeId = String(dispute?.dispute_id || "").trim();
    const amountValid = typeof dispute?.amount === "string" && /^\d+(\.\d+)?$/.test(dispute.amount.trim()) && Number(dispute.amount.trim()) > 0;
    const paymentMismatch = dispute?.payment_id != null && String(dispute.payment_id).trim() !== String(payment.payment_id || "").trim();
    const currencyMismatch = dispute?.currency != null && String(dispute.currency).trim() !== String(payment.currency || "USD").trim();
    if (!disputeId || seenDisputeIds.has(disputeId) || paymentMismatch || currencyMismatch ||
        !["dispute_opened", "dispute_expired", "dispute_accepted", "dispute_cancelled", "dispute_challenged", "dispute_won", "dispute_lost"].includes(dispute.dispute_status) ||
        !["pre_dispute", "dispute", "pre_arbitration"].includes(dispute.dispute_stage) || !amountValid) {
      await persistCaptureBeforeReject();
      return { httpStatus: 409, body: { ok: false, code: "dodo_dispute_mismatch" } };
    }
    seenDisputeIds.add(disputeId);
  }
  const dodoDisputes = disputes.length ? disputes.map(dispute => ({
    _key: getRefundArrayKey("dodo", dispute.dispute_id), disputeId: dispute.dispute_id,
    paymentId: dispute.payment_id, status: dispute.dispute_status, stage: dispute.dispute_stage,
    amount: dispute.amount, currency: dispute.currency, businessId: dispute.business_id,
    createdAt: dispute.created_at, isResolvedByRdr: dispute.is_resolved_by_rdr ?? null, remarks: dispute.remarks ?? null,
  })) : record.dodoDisputes || [];
  const hasUnresolvedDispute = dodoDisputes.some(isUnresolvedDispute);
  const terminalDispute = hasUnresolvedDispute ? null : dodoDisputes.find(isDisputeLost);
  const disputed = disputes.length
    ? dodoDisputes.some((dispute) => isUnresolvedDispute(dispute) || isDisputeLost(dispute))
    : record.dodoDisputeActive === true;
  if (payment.status === "succeeded" && (disputes.length > 0 || record.dodoDisputeActive === true)) {
    const reversalCheck = await validateDodoReversalDetails({ payment, hydrateRefund: retrieveDodoRefund });
    if (!reversalCheck.ok) {
      await persistCaptureBeforeReject();
      return {
        httpStatus: reversalCheck.retryable ? 503 : 409,
        reason: reversalCheck.lookupFailure,
        body: { ok: false, code: reversalCheck.reason || "dodo_refund_details_incomplete" },
      };
    }
    for (const r of [...(payment.refunds || []), ...(reversalCheck.settledRefunds || [])]) {
      const existing = (record.refunds || []).find((entry) => entry.providerRefundId === r?.refund_id);
      if (!existing) continue;
      if (
        (existing.providerPaymentId && r?.payment_id && existing.providerPaymentId !== r.payment_id) ||
        (existing.amountInSubunits != null && r?.amount != null && existing.amountInSubunits !== r.amount) ||
        (existing.currency && r?.currency && existing.currency !== r.currency)
      ) {
        await persistCaptureBeforeReject();
        return { httpStatus: 409, body: { ok: false, code: "refund_identity_content_mismatch" } };
      }
    }
  }
  if (disputed || record.dodoDisputeActive === true || disputes.length) {
    record = await applyPaymentDisputes({ client, record, disputes: dodoDisputes, disputed,
      providerPaymentState: String(payment.status || "").trim() || "succeeded", source });
    if (!record) return { httpStatus: 503, body: { ok: false, code: "payment_record_unavailable", error: "Payment details are temporarily unavailable." } };
  }
  const alreadyFullyRefunded =
    record.status === PAYMENT_STATUS_REFUNDED ||
    String(record.refundState || "").trim().toLowerCase() === "full";
  if (hasUnresolvedDispute && !alreadyFullyRefunded) {
    await persistCaptureBeforeReject();
    const webhook = source === "webhook";
    return {
      httpStatus: webhook ? 200 : 409,
      body: {
        ...buildPublicStatusBody(record, { includeRefreshedHold }),
        ok: webhook,
        code: "dodo_payment_disputed",
        error: getPublicRecoveryMessage(record),
      },
    };
  }
  const succeededRefunds = [];
  const seenRefundIds = new Set();
  for (const summary of payment.refunds) {
    const rid = String(summary?.refund_id || "").trim();
    if (!rid || seenRefundIds.has(rid)) {
      await persistCaptureBeforeReject();
      return { httpStatus: 409, body: { ok: false, code: "dodo_refund_mismatch" } };
    }
    seenRefundIds.add(rid);
    if (summary.status !== "succeeded") {
      if (!["failed", "pending", "review"].includes(summary.status) || summary.payment_id !== payment.payment_id ||
          (summary.amount != null && (!Number.isSafeInteger(summary.amount) || summary.amount <= 0 || summary.amount > payment.total_amount)) ||
          (summary.currency != null && summary.currency !== payment.currency)) {
        await persistCaptureBeforeReject();
        return { httpStatus: 409, body: { ok: false, code: "dodo_refund_mismatch" } };
      }
      const existing = (record.refunds || []).find(entry => entry.providerRefundId === summary.refund_id);
      if (existing && ((existing.providerPaymentId && existing.providerPaymentId !== summary.payment_id) ||
          (existing.amountInSubunits != null && summary.amount != null && existing.amountInSubunits !== summary.amount) ||
          (existing.currency && summary.currency && existing.currency !== summary.currency))) {
        await persistCaptureBeforeReject();
        return { httpStatus: 409, body: { ok: false, code: "refund_identity_content_mismatch" } };
      }
      if (existing?.status === "processed") continue;
      const next = { _key: getRefundArrayKey("dodo", summary.refund_id), providerRefundId: summary.refund_id,
        providerPaymentId: summary.payment_id, eventType: `refund.${summary.status}`, status: summary.status,
        amountInSubunits: summary.amount ?? existing?.amountInSubunits ?? null,
        amount: summary.amount == null ? existing?.amount ?? null : fromSubunits(summary.amount, payment.currency),
        currency: summary.currency ?? existing?.currency ?? null, reversed: false };
      if (existing && Object.keys(next).every(key => existing[key] === next[key])) continue;
      next.updatedAt = nowIso();
      const refunds = [...(record.refunds || []).filter(entry => entry.providerRefundId !== summary.refund_id), next];
      const processedAmount = refunds.filter(entry => entry.status === "processed").reduce((sum, entry) => sum + Number(entry.amountInSubunits || 0), 0);
      record = await patchPaymentRecord({ client, record, set: { refunds, refundProcessedAmountInSubunits: processedAmount,
        refundState: record.refundState === "full" ? "full" : processedAmount > 0 ? "partial" : summary.status },
        event: buildPaymentRecordEvent({ status: record.status, source, reason: `refund_${summary.status}`, data: next }) });
      continue;
    }
    let refund = summary;
    if (refund.amount == null || !refund.currency) {
      try { refund = await retrieveDodoRefund(refund.refund_id); }
      catch (error) {
        await persistCaptureBeforeReject();
        return { httpStatus: 503, reason: dodoLookupFailure("refund", error), body: { ok: false, code: "dodo_refund_lookup_pending" } };
      }
      if (refund.refund_id !== summary.refund_id || refund.payment_id !== payment.payment_id || refund.status !== "succeeded") {
        await persistCaptureBeforeReject();
        return { httpStatus: 503, ...(isDodoObject(refund, "refund_id") ? {} : { reason: "dodo_refund_lookup_response_invalid" }),
          body: { ok: false, code: "dodo_refund_details_pending" } };
      }
      if (refund.amount == null || !refund.currency) {
        const reason = "dodo_refund_details_incomplete";
        const preserveOwnerReview = hasExplicitOwnerReview(record);
        record = await patchPaymentRecord({ client, record,
          set: { status: PAYMENT_STATUS_NEEDS_RECOVERY, providerRecoveryTerminal: true,
            providerRecoveryTerminalReason: reason, recoveryReason: reason, nextRecoveryAt: "",
            ...observedProviderState(record, "succeeded"), providerReversalVerified: false,
            ...(preserveOwnerReview ? { recoveryOwnerReviewRequired: true } : {}) },
          event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_NEEDS_RECOVERY, source, reason,
            data: { providerRefundId: refund.refund_id } }) });
        logSafeError("Dodo refund details require manual review", Object.assign(new Error(reason), { code: reason }));
        return { httpStatus: 200, body: { ...buildPublicStatusBody(record, { includeRefreshedHold }), manualReviewRequired: true } };
      }
    }
    if (refund.payment_id !== payment.payment_id || !refund.refund_id ||
        !Number.isSafeInteger(refund.amount) || refund.amount <= 0 ||
        refund.amount > payment.total_amount || refund.currency !== payment.currency) {
      await persistCaptureBeforeReject();
      return { httpStatus: 409, body: { ok: false, code: "dodo_refund_mismatch", error: "The refund does not match this payment." } };
    }
    succeededRefunds.push(refund);
  }
  const rawRefundStatus = payment.refund_status === undefined ? null : payment.refund_status;
  if (![null, "", "partial", "full"].includes(rawRefundStatus)) {
    await persistCaptureBeforeReject();
    return { httpStatus: 409, body: { ok: false, code: "dodo_refund_mismatch" } };
  }
  const succeededRefundAmount = succeededRefunds.reduce((sum, refund) => sum + refund.amount, 0);
  if ((rawRefundStatus === "full" && succeededRefundAmount < payment.total_amount) ||
      (rawRefundStatus === "partial" && succeededRefundAmount === 0)) {
    await persistCaptureBeforeReject();
    return { httpStatus: 503, body: { ok: false, code: "dodo_refund_details_pending",
      error: "Refund details are temporarily unavailable." } };
  }
  const incomingRefundIds = new Set(succeededRefunds.map((refund) => refund.refund_id));
  const priorProcessedAmount = (Array.isArray(record.refunds) ? record.refunds : [])
    .filter((entry) => entry?.status === "processed" && !incomingRefundIds.has(entry.providerRefundId))
    .reduce((sum, entry) => sum + Number(entry.amountInSubunits || 0), 0);
  if ((rawRefundStatus === "full" && (succeededRefundAmount !== payment.total_amount || priorProcessedAmount + succeededRefundAmount !== payment.total_amount)) ||
      (rawRefundStatus === "partial" && (!(succeededRefundAmount > 0 && succeededRefundAmount < payment.total_amount) ||
        priorProcessedAmount + succeededRefundAmount >= payment.total_amount)) ||
      succeededRefundAmount > payment.total_amount ||
      ((rawRefundStatus === null || rawRefundStatus === "") && succeededRefundAmount !== 0)) {
    await persistCaptureBeforeReject();
    return { httpStatus: 409, body: { ok: false, code: "dodo_refund_mismatch",
      error: "The refund status does not match the settled refunds." } };
  }
  if (payment.status !== "succeeded" && (rawRefundStatus === "full" || rawRefundStatus === "partial" || succeededRefunds.length > 0 || disputes.length > 0)) {
    return { httpStatus: 409, body: { ok: false, code: "dodo_refund_mismatch" } };
  }
  let captureAmountUpdates =
    payment.status === "succeeded" && (succeededRefunds.length > 0 || disputed || hasKnownCaptureRecord(record))
      ? getDodoCaptureAmountUpdates(record, { totalAmount: payment.total_amount, taxAmount: payment.tax })
      : {};
  if (Object.keys(captureAmountUpdates).length) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        record = await patchPaymentRecord({ client, record, set: {
          providerPublicData: { ...record.providerPublicData, ...captureAmountUpdates },
        } });
        break;
      } catch (error) {
        if (!isConflictError(error)) throw error;
        const current = await getPaymentRecordById(client, record._id);
        if (!current) throw error;
        record = current;
        const currentValidation = validateDodoPayment({ record, payment });
        if (!currentValidation.ok) return { httpStatus: 409, body: { ok: false, code: currentValidation.reason } };
        captureAmountUpdates = getDodoCaptureAmountUpdates(record,
          { totalAmount: payment.total_amount, taxAmount: payment.tax });
        if (!Object.keys(captureAmountUpdates).length) break;
        if (attempt === 2) return { httpStatus: 202, reason: "payment_record_update_conflict", body: buildPublicStatusBody(record, { includeRefreshedHold }) };
      }
    }
  }
  if (record.providerRecoveryTerminal === true && payment.status === "succeeded" && !terminalDispute && !isUpgradeCreditReview(record)) {
    record = await patchPaymentRecord({ client, record, set: { providerRecoveryTerminal: false } });
  }

  const refundHandler = applyBookingRefund || (await loadBookingRefundHandler());
  for (const refund of succeededRefunds) {
    const result = await processPaymentRefund({
      client, provider: "dodo", providerOrderId: record.providerOrderId,
      providerPaymentId: payment.payment_id, providerRefundId: refund.refund_id,
      eventType: `refund.${refund.status}`, refundStatus: refund.status,
      amountInSubunits: refund.amount, amount: fromSubunits(refund.amount, refund.currency), currency: refund.currency,
      applyBookingRefund: refundHandler, backendOwner: record.backendOwner,
      dodoReversalVerified: rawRefundStatus === "full" && succeededRefundAmount === payment.total_amount,
    });
    if (result.httpStatus >= 400) return result;
    record = await getPaymentRecordById(client, record._id);
    if (!record) return { httpStatus: 503, body: { ok: false, code: "payment_record_unavailable", error: "Payment details are temporarily unavailable." } };
  }
  if (["failed", "cancelled"].includes(payment.status)) {
    const outcome = await (payment.status === "cancelled" ? commitDodoCancellationOutcome : commitDodoFailureOutcome)({
      client, record, payment, source, reason: `dodo_payment_${payment.status}`,
      loadCouponReservationHandlers, patchRecord: patchPaymentRecord, getNextPaymentRecoveryAt, buildPublicStatusBody, includeRefreshedHold,
    });
    return { httpStatus: outcome.httpStatus, reason: outcome.reason, body: outcome.response };
  }
  if (record.status === PAYMENT_STATUS_REFUNDED) {
    return { httpStatus: record.refundRequiresBookingSync ? 503 : 200,
      ...(record.refundRequiresBookingSync ? { reason: "refund_requires_booking_sync" } : {}),
      body: buildPublicStatusBody(record, { includeRefreshedHold }) };
  }
  if (disputed) {
    const webhook = source === "webhook";
    return { httpStatus: webhook ? 200 : 409, body: {
      ...buildPublicStatusBody(record, { includeRefreshedHold }), ok: webhook,
      code: "dodo_payment_disputed", error: getPublicRecoveryMessage(record),
    } };
  }
  if (payment.status === "succeeded") {
    if (deferFinalization) return { httpStatus: 200, body: buildPublicStatusBody(record, { includeRefreshedHold }) };
    const finalized = await finalizePaymentRecordInternal({ client, record, source,
      providerCaptureObserved: settledDodoPaymentState(payment) === "succeeded",
      providerData: { dodoCheckoutSessionId: payment.checkout_session_id,
        dodoPaymentId: payment.payment_id, verifiedDodoPayment: payment } });
    return { httpStatus: finalized.httpStatus, reason: finalized.reason, body: finalized.response };
  }
  if ([PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_REFUNDED].includes(record.status)) {
    return { httpStatus: 200, body: buildPublicStatusBody(record, { includeRefreshedHold }) };
  }
  if (payment.status === "requires_payment_method" && !isFutureIso(record.sessionExpiresAt)) {
    const result = await abandonStartedPaymentRecord({ client, record, reason: "dodo_checkout_expired",
      verifiedPriorPendingState: payment.status,
      extraTerminalSet: { providerPaymentState: "cancelled", providerPaymentId: payment.payment_id } });
    return { httpStatus: result.httpStatus, reason: result.reason, body: buildPublicStatusBody(result.paymentRecord || record, { includeRefreshedHold }) };
  }
  if (source !== "webhook" && ALL_PENDING_AND_PARTIAL_DODO_STATES.has(String(payment.status || "").trim())) {
    await recordProviderPaymentState({
      client,
      record,
      patchRecord: patchPaymentRecord,
      providerPaymentState: payment.status,
    });
    record = (await getPaymentRecordById(client, record._id)) || record;
  }
  return { httpStatus: 202, reason: `dodo_payment_${payment.status}`,
    body: { ...buildPublicStatusBody(record, { includeRefreshedHold }), providerPaymentState: payment.status } };
};

export const handleDodoWebhook = async ({ req, client = null, applyBookingRefund = null }) => {
  let event;
  try {
    event = unwrapDodoWebhook({ rawBody: String(req?.rawBody || ""), headers: req?.headers || {} });
  } catch (error) {
    return { httpStatus: error.retryable === false ? 409 : error.status === 503 ? 503 : 401,
      reason: error.code || "dodo_webhook_verification_failed",
      body: { ok: false, error: error.retryable === false ? "Dodo webhook is not configured." : "Dodo webhook verification failed." } };
  }
  const eventId = String(req?.headers?.["webhook-id"] || "").trim();
  if (!eventId) return { httpStatus: 401, reason: "dodo_webhook_id_missing", body: { ok: false, error: "Missing webhook ID." } };
  if (!["payment.succeeded", "payment.failed", "payment.processing", "payment.cancelled", "refund.succeeded", "refund.failed"].includes(event.type) && !String(event.type).startsWith("dispute.")) {
    return { httpStatus: 200, body: { ok: true, ignored: true } };
  }
  const backend = client?.backend || await resolveWebhookBackend({ provider: "dodo", body: event });
  client ||= createPaymentBackendClient(backend);
  const paymentId = String(event.data?.payment_id || "");
  if (!paymentId) return { httpStatus: 400, reason: "dodo_payment_id_missing", body: { ok: false, error: "Missing payment ID." } };
  let payment;
  let record;
  try {
    payment = await retrieveDodoPayment(paymentId);
    record = await getPaymentRecordById(client, String(payment.metadata?.paymentRecordId || ""));
  } catch (error) {
    if (error.retryable === false) return { httpStatus: 409, reason: error.code || "dodo_configuration_unavailable", body: { ok: false, code: "dodo_configuration_unavailable", error: "Dodo Payments is not available in this environment." } };
    return { httpStatus: 503, reason: payment === undefined ? dodoLookupFailure("payment", error)
      : isDodoObject(payment, "payment_id") ? "payment_record_lookup_failed" : "dodo_payment_lookup_response_invalid",
      body: { ok: false, error: "Payment lookup is temporarily unavailable." } };
  }
  if (payment.payment_id !== paymentId) {
    return { httpStatus: 409, ...(isDodoObject(payment, "payment_id") ? {} : { reason: "dodo_payment_lookup_response_invalid" }),
      body: { ok: false, code: "dodo_payment_binding_mismatch" } };
  }
  if (!record?._id || record.provider !== "dodo") return { httpStatus: 200, body: { ok: true, ignored: true } };
  if (!record.providerOrderId && payment.checkout_session_id) {
    const validation = validateDodoPayment({ record: { ...record, providerOrderId: payment.checkout_session_id }, payment });
    if (!validation.ok) return { httpStatus: 409, body: { ok: false, code: validation.reason } };
    record = await attachImmutableProviderOrder({ client, record,
      providerPayload: { ...record.providerPublicData, orderId: payment.checkout_session_id } });
  }
  const claim = await claimWebhookReceipt({ client, provider: "dodo", eventId,
    eventType: event.type, rawBody: JSON.stringify(payment), backendOwner: record.backendOwner,
    providerPaymentId: paymentId, paymentRecordId: record._id });
  if (claim.bindingConflict) {
    return { httpStatus: 409, body: { ok: false, code: "webhook_receipt_binding_mismatch" } };
  }
  if (!claim.acquired) return { httpStatus: claim.processed ? 200 : 503,
    ...(!claim.processed ? { reason: webhookReceiptRetryReason(claim) } : {}),
    body: { ok: claim.processed, duplicate: true, processing: !claim.processed } };
  let result;
  try {
    result = await refreshDodoPayment({ client, record, payment, source: "webhook", applyBookingRefund });
    if (result.httpStatus === 409 && result.body?.code === "dodo_payment_binding_mismatch") {
      result = { httpStatus: 200, body: { ok: true, rejected: true, code: "dodo_payment_binding_mismatch" } };
      await completeWebhookReceipt({ client, receipt: claim.receipt, result });
      return result;
    }
    if (result.httpStatus !== 200) {
      await releaseWebhookReceiptForRetry({ client, receipt: claim.receipt, result });
      return { ...result, httpStatus: result.httpStatus === 202 ? 503 : result.httpStatus };
    }
    await completeWebhookReceipt({ client, receipt: claim.receipt, result });
    return result;
  } catch {
    result = { httpStatus: 503, reason: "webhook_processing_exception", body: { ok: false, error: "Dodo webhook processing will be retried." } };
    await releaseWebhookReceiptForRetry({ client, receipt: claim.receipt, result });
    return result;
  }
};
