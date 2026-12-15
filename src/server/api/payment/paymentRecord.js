import crypto from "crypto";
import { currencyDecimals } from "./providerClients.js";

export const PAYMENT_RECORD_TYPE = "paymentRecord";
export const PAYMENT_START_CLAIM_TYPE = "paymentStartClaim";
export const PAYMENT_UPGRADE_LOCK_TYPE = "paymentUpgradeLock";
export const PAYMENT_PROOF_CLAIM_TYPE = "paymentProofClaim";
export const PAYMENT_WEBHOOK_RECEIPT_TYPE = "paymentWebhookReceipt";
export const HOLD_PHASE_HOLDING = "holding";
export const HOLD_PHASE_PAYMENT_PENDING = "payment_pending";

export const PAYMENT_STATUS_STARTED = "started";
export const PAYMENT_STATUS_CAPTURED_CLIENT = "captured_client";
export const PAYMENT_STATUS_CAPTURED_WEBHOOK = "captured_webhook";
export const PAYMENT_STATUS_FINALIZING = "finalizing";
export const PAYMENT_STATUS_VERIFIED_SERVER = "verified_server";
export const PAYMENT_STATUS_BOOKED = "booked";
export const PAYMENT_STATUS_EMAIL_PARTIAL = "email_partial";
export const PAYMENT_STATUS_NEEDS_RECOVERY = "needs_recovery";
export const PAYMENT_STATUS_FAILED = "failed";
export const PAYMENT_STATUS_REFUNDED = "refunded";
export const PAYMENT_STATUS_ABANDONED = "abandoned";

export const PAYMENT_HOLD_MINUTES = 20;
export const PAYMENT_RECOVERY_MINUTES = 15;

const TERMINAL_STATUSES = new Set([
  PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_NEEDS_RECOVERY,
  PAYMENT_STATUS_FAILED, PAYMENT_STATUS_REFUNDED, PAYMENT_STATUS_ABANDONED,
]);
const PENDING_STATUSES = new Set([
  PAYMENT_STATUS_STARTED, PAYMENT_STATUS_CAPTURED_CLIENT, PAYMENT_STATUS_CAPTURED_WEBHOOK,
  PAYMENT_STATUS_FINALIZING, PAYMENT_STATUS_VERIFIED_SERVER,
]);

const trim = (value) => String(value || "").trim();
const lower = (value) => trim(value).toLowerCase();
const normalizeMoney = (value, currency = "USD") => {
  const decimals = currencyDecimals(currency);
  const parsed = Number(value);
  return (Number.isFinite(parsed) ? parsed : 0).toFixed(decimals);
};

export const stableHash = (value, length = 24) =>
  crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, Math.max(8, Number(length) || 24));

export const stringifyJson = (value) => {
  try { return JSON.stringify(value || {}); } catch { return "{}"; }
};

export const parseJson = (value, fallback = {}) => {
  if (!value || typeof value !== "string") return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
};

export const buildBookingSeedKey = ({
  provider = "", packageTitle = "", originalOrderId = "", startTimeUTC = "", email = "",
}) => [lower(provider), lower(packageTitle), trim(originalOrderId), trim(startTimeUTC), lower(email)].filter(Boolean).join(":");

export const buildPricingFingerprint = ({
  provider = "", packageTitle = "", originalOrderId = "", startTimeUTC = "", email = "",
  grossAmount = 0, netAmount = 0, discountAmount = 0, referralId = "", referralCode = "",
  couponCode = "", currency = "",
}) =>
  stringifyJson({
    provider: lower(provider),
    packageTitle: trim(packageTitle),
    originalOrderId: trim(originalOrderId),
    startTimeUTC: trim(startTimeUTC),
    email: lower(email),
    grossAmount: normalizeMoney(grossAmount, currency),
    netAmount: normalizeMoney(netAmount, currency),
    discountAmount: normalizeMoney(discountAmount, currency),
    referralId: trim(referralId),
    referralCode: lower(referralCode),
    couponCode: lower(couponCode),
    currency: trim(currency).toUpperCase(),
  });

export const buildQuoteFingerprint = ({ bookingPayload = {}, quote = {}, currency = "", legacy = false }) => {
  const isFree = lower(quote.paymentProvider) === "free";
  return stableHash(
    buildPricingFingerprint({
      provider: isFree ? "free" : "paid",
      packageTitle: bookingPayload.packageTitle || "",
      originalOrderId: bookingPayload.originalOrderId || "",
      startTimeUTC: bookingPayload.startTimeUTC || "",
      email: bookingPayload.email || "",
      grossAmount: Number(quote.effectiveGrossAmount || 0),
      netAmount: isFree ? 0 : Number(quote.effectiveNetAmount || 0),
      discountAmount: Number(quote.effectiveDiscountAmount || 0),
      referralId: trim(quote.effectiveReferralId),
      referralCode: trim(quote.effectiveReferralCode),
      couponCode: bookingPayload.couponCode || "",
      currency: legacy ? "QUOTE" : trim(currency || quote.currency || "USD").toUpperCase() || "USD",
    }),
    64
  );
};

export const buildPaymentSessionScope = ({ bookingPayload = {}, holdNonce = "" }) => {
  const holdId = trim(bookingPayload.slotHoldId);
  if (holdId) return `hold:${holdId}:${trim(holdNonce)}`;
  const originalOrderId = trim(bookingPayload.originalOrderId);
  if (originalOrderId) return ["upgrade", originalOrderId, lower(bookingPayload.packageTitle)].join(":");
  return ["booking", lower(bookingPayload.packageTitle), trim(bookingPayload.startTimeUTC), lower(bookingPayload.email)].join(":");
};

export const buildPaymentSessionRecordId = (scope = "") => `paymentRecord.session.${stableHash(scope, 40)}`;
export const buildPaymentStartClaimId = (scope = "") => `paymentStartClaim.${stableHash(scope, 40)}`;
export const buildPaymentUpgradeLockId = (scope = "") => `paymentUpgradeLock.${stableHash(scope, 40)}`;

export const buildPaymentProofClaimId = ({ provider = "", providerOrderId = "", providerPaymentId = "" }) => {
  const normalizedProvider = lower(provider) || "unknown";
  const proofId = ["razorpay", "dodo"].includes(normalizedProvider)
    ? trim(providerPaymentId)
    : trim(providerOrderId || providerPaymentId);
  return proofId ? `paymentProofClaim.${normalizedProvider}.${stableHash(proofId, 40)}` : "";
};

export const buildPaymentProviderIdempotencyKey = (paymentRecordId = "") => `roo_${stableHash(paymentRecordId, 32)}`;

export const buildWebhookReceiptId = ({ provider = "", eventId = "", eventType = "", rawBody = "" }) => {
  const normalizedProvider = lower(provider) || "unknown";
  const seed = normalizedProvider === "dodo" && eventId ? trim(eventId) : `${eventId || ""}:${eventType || ""}:${rawBody || ""}`;
  return `paymentWebhookReceipt.${normalizedProvider}.${stableHash(seed, 40)}`;
};

export const getPaymentRecoveryBackoffMinutes = (attemptCount = 0) => {
  const normalized = Math.max(0, Number(attemptCount) || 0);
  return normalized <= 1 ? 1 : normalized === 2 ? 5 : normalized === 3 ? 15 : 60;
};

export const getNextPaymentRecoveryAt = (attemptCount = 0, now = Date.now()) =>
  new Date(Number(now) + getPaymentRecoveryBackoffMinutes(attemptCount) * 60 * 1000).toISOString();

export const buildPaymentRecordId = ({ provider = "", providerOrderId = "", providerPaymentId = "", bookingSeedKey = "" }) => {
  const normalizedProvider = lower(provider) || "unknown";
  if (normalizedProvider === "paypal" && providerOrderId) return `paymentRecord.paypal.${trim(providerOrderId)}`;
  if (normalizedProvider === "razorpay" && providerPaymentId) return `paymentRecord.razorpay.payment.${trim(providerPaymentId)}`;
  if (normalizedProvider === "razorpay" && providerOrderId) return `paymentRecord.razorpay.order.${trim(providerOrderId)}`;
  const fallbackSeed = bookingSeedKey || `${normalizedProvider}:${providerOrderId}:${providerPaymentId}`;
  return `paymentRecord.${normalizedProvider}.${stableHash(fallbackSeed)}`;
};

export const buildPaymentRecordEvent = ({ status = "", source = "", reason = "", data = null }) => ({
  _key: stableHash(`${status}:${source}:${reason}:${Date.now()}:${Math.random()}`),
  at: new Date().toISOString(),
  status: trim(status),
  source: trim(source),
  reason: trim(reason),
  dataJson: data ? stringifyJson(data) : "",
});

export const mergePaymentRecordEvents = (existing = [], nextEvent = null) => {
  const list = Array.isArray(existing) ? [...existing] : [];
  if (nextEvent) list.push(nextEvent);
  return list.slice(-40);
};

export const isPaymentTerminalStatus = (status = "") => TERMINAL_STATUSES.has(lower(status));
export const isPaymentPendingStatus = (status = "") => PENDING_STATUSES.has(lower(status));
export const getPaymentHoldExpiryIso = (minutes = PAYMENT_HOLD_MINUTES) => new Date(Date.now() + minutes * 60 * 1000).toISOString();

export const getPaymentRecordById = async (client, id) =>
  id ? client.fetch(`*[_type == $type && _id == $id][0]`, { type: PAYMENT_RECORD_TYPE, id }) : null;

const hasPaymentRecordBookingPayload = (record = {}) => {
  const payload = record?.bookingPayload;
  return Boolean(
    payload && typeof payload === "object" && !Array.isArray(payload) &&
    (trim(payload.packageTitle) || trim(payload.originalOrderId) || trim(payload.startTimeUTC))
  );
};

export const findPaymentRecordByProviderData = async ({
  client, provider = "", providerOrderId = "", providerPaymentId = "",
}) => {
  const normalizedProvider = lower(provider);
  if (!normalizedProvider) return null;
  let byProviderPaymentId = null;
  if (providerPaymentId) {
    const byPaymentId = await client.fetch(
      `*[_type == $type && provider == $provider && providerPaymentId == $providerPaymentId][0]`,
      { type: PAYMENT_RECORD_TYPE, provider: normalizedProvider, providerPaymentId }
    );
    if (byPaymentId?._id && hasPaymentRecordBookingPayload(byPaymentId)) return byPaymentId;
    byProviderPaymentId = byPaymentId;
  }
  if (providerOrderId) {
    const byOrderId = await client.fetch(
      `*[_type == $type && provider == $provider && providerOrderId == $providerOrderId][0]`,
      { type: PAYMENT_RECORD_TYPE, provider: normalizedProvider, providerOrderId }
    );
    if (byOrderId?._id) return byOrderId;
  }
  return byProviderPaymentId || null;
};
