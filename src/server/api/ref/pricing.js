import { createDataClient as createClient } from "../../data/documentClient.js";
import packagePricing from "../../../lib/packagePricing.js";
import { resolvePaymentCurrency } from "./bookingRefunds.js";
import { parseMoneySubunits, currencyDecimals, toSubunits } from "../payment/providerClients.js";
import { logSafeError } from "../../safeErrorLog.js";
import { calculateCreatorCommission } from "../../referrals/commissionMoney.js";
import { isDisputeLost, isUnresolvedDispute } from "../../referrals/disputeAccounting.js";
import { buildPaymentUpgradeLockId } from "../payment/paymentRecord.js";
import { isKnownAdRefTag } from "../../../lib/refShape.js";

const { applyPackagePricing, getPackagePricePresentation, getPackageTitleAliases, normalizePackageTitleForMatch } = packagePricing;
const pricingClient = createClient({}, { domain: "commerce" });

const createApiError = (status, message, code = "") => Object.assign(new Error(message), { status, code });

const toMoney = (value, currency = "USD") => {
  const normalized = typeof value === "string"
    ? value.trim().replace(/,/g, "").replace(/[$€£₹]/g, "").replace(/\s+[A-Z]{3}$/i, "").trim()
    : value;
  if (typeof normalized === "string" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) return 0;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? +parsed.toFixed(currencyDecimals(currency)) : 0;
};

const clampPercent = (value) => Math.min(100, Math.max(0, toMoney(value)));
const normalizeDiscountType = (value) => (String(value || "").trim().toLowerCase() === "fixed" ? "fixed" : "percent");
const normalizeLower = (value) => String(value || "").trim().toLowerCase();

export const normalizePackageTitle = (value) => normalizePackageTitleForMatch(value);
export const getPaymentPackageTitleAliases = (value) => getPackageTitleAliases(value);

const fetchPackageByTitle = (client, packageTitle) =>
  client.fetch(`*[_type == "package" && title in $titles][0]{_id, title, price}`, { titles: getPackageTitleAliases(packageTitle) });

export const isCouponEligibleForPackage = ({ couponDoc, packageId = "", packageTitle = "" }) => {
  const eligiblePackages = Array.isArray(couponDoc?.eligiblePackages) ? couponDoc.eligiblePackages.filter(Boolean) : [];
  if (eligiblePackages.length === 0) return true;
  const normalizedPackageId = String(packageId || "").trim();
  const normalizedPackageTitle = normalizePackageTitle(packageTitle);
  return eligiblePackages.some((pkg) => {
    const eligibleId = String(pkg?._id || pkg?._ref || "").trim();
    const eligibleTitle = normalizePackageTitle(pkg?.title || pkg?.packageTitle);
    return (Boolean(normalizedPackageId) && eligibleId === normalizedPackageId) ||
      (Boolean(normalizedPackageTitle) && eligibleTitle === normalizedPackageTitle);
  });
};

const creditError = () => {
  const error = createApiError(
    409,
    "Please contact us to upgrade this booking. The original payment and refund amounts could not be verified.",
    "upgrade_credit_unverified"
  );
  logSafeError("Upgrade credit requires review", error);
  return error;
};

const creditSubunits = (value, currency = "USD") => {
  if (typeof value !== "number" && typeof value !== "string") throw creditError();
  const normalized = typeof value === "string" ? value.trim().replace(/^\$/, "").replace(/,/g, "") : value;
  if (/^0(?:\.0+)?$/.test(String(normalized))) return 0;
  const amount = parseMoneySubunits(normalized, currency);
  if (amount === null) throw creditError();
  return amount;
};

const refundSubunits = (refund, currency = "USD") => {
  const amount = refund.amount == null ? null : creditSubunits(refund.amount, currency);
  const subunits = refund.amountInSubunits;
  if (subunits == null) {
    if (amount === null) throw creditError();
    return amount;
  }
  if (!Number.isSafeInteger(subunits) || subunits < 0 || (amount !== null && amount !== subunits)) throw creditError();
  return subunits;
};

const getRetainedUpgradeCredit = async ({ booking, client, creditSources = null }) => {
  const records = booking.paymentRecordId
    ? [await client.fetch(`*[_type == "paymentRecord" && _id == $id][0]{...}`, { id: booking.paymentRecordId })]
    : await client.fetch(`*[_type == "paymentRecord" && bookingId == $bookingId]{...}`, { bookingId: booking._id });
  if (Array.isArray(creditSources) && Array.isArray(records)) creditSources.push(...records.filter((r) => r?._id));
  if (!Array.isArray(records) || records.length !== 1 || !records[0]?._id) throw creditError();
  const record = records[0];
  const provider = record.provider;
  if (
    record._type !== "paymentRecord" || record.bookingId !== booking._id || provider !== booking.paymentProvider ||
    !record.backendOwner || record.backendOwner !== booking.backendOwner ||
    Number(record.cutoverGeneration || 0) !== Number(booking.cutoverGeneration || 0) ||
    !["paypal", "razorpay", "dodo", "free"].includes(provider) ||
    record.dodoDisputeActive === true || booking.dodoDisputeActive === true ||
    (record.dodoDisputes != null && (!Array.isArray(record.dodoDisputes) ||
      record.dodoDisputes.some((d) => isUnresolvedDispute(d) || isDisputeLost(d)))) ||
    record.pricingSnapshot?.netAmount == null ||
    (provider !== "free" && record.verificationState !== "server_verified") ||
    !["booked", "email_partial", "refunded"].includes(record.status)
  ) throw creditError();

  let currency;
  try {
    currency = resolvePaymentCurrency(record, { fallback: "" });
    resolvePaymentCurrency(record, { booking, fallback: "" });
  } catch {
    throw creditError();
  }
  if (currency !== "USD") throw creditError();
  const paid = creditSubunits(record.pricingSnapshot.netAmount, currency);
  if (booking.netAmount != null && creditSubunits(booking.netAmount, currency) !== paid) throw creditError();
  const providerOrderId = provider === "dodo" ? booking.dodoCheckoutSessionId : provider === "paypal" ? booking.paypalOrderId : booking.razorpayOrderId;
  const providerPaymentId = provider === "dodo" ? booking.dodoPaymentId : provider === "razorpay" ? booking.razorpayPaymentId : "";
  if (provider !== "free" && (!providerOrderId || record.providerOrderId !== providerOrderId || !record.providerPaymentId ||
      (["dodo", "razorpay"].includes(provider) && (!providerPaymentId || record.providerPaymentId !== providerPaymentId)))) throw creditError();
  if (provider === "free" && paid !== 0) throw creditError();
  if (["full", "reversal"].includes(booking.refundStatus) || ["full", "reversal"].includes(record.refundState) || record.status === "refunded") {
    return null;
  }

  const bookingRefunded = booking.refundedAmount == null ? 0 : creditSubunits(booking.refundedAmount, currency);
  if (record.refunds != null && !Array.isArray(record.refunds)) throw creditError();
  const settled = new Map();
  const identified = new Map();
  for (const refund of record.refunds || []) {
    if (!refund || typeof refund !== "object" || !["processed", "pending", "review", "failed"].includes(refund.status) ||
        typeof refund.providerRefundId !== "string" || !refund.providerRefundId.trim() ||
        (refund.providerPaymentId && refund.providerPaymentId !== record.providerPaymentId)) throw creditError();
    const amount = refund.amount == null && refund.amountInSubunits == null ? null : refundSubunits(refund, currency);
    const previous = identified.get(refund.providerRefundId);
    if (previous != null && amount !== null && previous !== amount) throw creditError();
    if (amount !== null) identified.set(refund.providerRefundId, amount);
    if (refund.status !== "processed") continue;
    if (!refund.currency || String(refund.currency).trim().toUpperCase() !== currency ||
        !refund.providerPaymentId || refund.reversed === true || amount === null) throw creditError();
    settled.set(refund.providerRefundId, amount);
  }
  const refunded = [...settled.values()].reduce((sum, amount) => sum + amount, 0);
  if (
    !Number.isSafeInteger(refunded) || bookingRefunded > refunded ||
    (record.refundProcessedAmountInSubunits != null && record.refundProcessedAmountInSubunits !== refunded) ||
    record.providerRefundDetailsMissing === true ||
    ((booking.refundStatus === "partial" || record.refundState === "partial") && refunded === 0) ||
    (refunded > 0 && !["paypal", "razorpay", "dodo"].includes(provider))
  ) throw creditError();

  const publicData = record.providerPublicData || {};
  const tax = publicData.taxAmount ?? (provider === "dodo" ? null : 0);
  const total = publicData.totalAmount ?? (provider === "dodo" || tax !== 0 ? null : paid);
  if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(tax) || tax < 0 || tax > total) throw creditError();
  const taxInclusive = provider === "dodo" ? publicData.taxInclusive !== false : publicData.taxInclusive === true;
  const price = total - tax;
  if ((taxInclusive ? total : price) !== paid || refunded > total) throw creditError();
  if (total > 0 && refunded === total) return null;
  let refundedPrice = 0;
  for (const amount of settled.values()) {
    if (total <= 0) throw creditError();
    refundedPrice += Number((BigInt(amount) * BigInt(price) + BigInt(total) - 1n) / BigInt(total));
  }
  const retainedSubunits = Math.max(0, price - refundedPrice);
  return { amount: retainedSubunits / toSubunits(1, currency), subunits: retainedSubunits, currency };
};

export async function resolveUpgradeContext({ originalOrderId = "", packageTitle = "", client = pricingClient, forFinalization = false }) {
  const normalizedUpgradeTitle = String(packageTitle || "").replace(/\s*\(upgrade\)\s*$/i, "").trim();
  const normalizedTargetTitle = normalizePackageTitle(normalizedUpgradeTitle);
  let booking = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: originalOrderId });
  if (!booking?._id) throw createApiError(400, "Original booking could not be verified for this upgrade.", "original_booking_missing");
  if (!["captured", "completed"].includes(String(booking.status || "").toLowerCase())) {
    throw createApiError(400, "Only paid bookings can be upgraded.", "original_booking_unpaid");
  }

  const rootOrderId = booking.originalOrderId || booking._id;
  const paidBookings = typeof client?.upgradeBookingChain === "function"
    ? await client.upgradeBookingChain({ rootId: rootOrderId })
    : (await client.fetch(
        `*[_type == "booking" && status in ["captured", "completed"] && (_id == $rootId || originalOrderId == $rootId)]{...}`,
        { rootId: rootOrderId }
      )) || [];
  const targetPackage = await fetchPackageByTitle(client, normalizedUpgradeTitle);
  if (!targetPackage?.title) throw createApiError(500, "Target package not found in CMS.", "target_package_missing");

  const pricedTargetPackage = applyPackagePricing(targetPackage);
  if (!Array.isArray(paidBookings) || !paidBookings.some((entry) => entry?._id === booking._id)) throw creditError();
  let totalPaidSubunits = 0;
  let fundingCurrency = "";
  const retainedBookings = [];
  const creditSources = [];
  for (const entry of paidBookings) {
    const paidEntry = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: entry._id });
    if (!["captured", "completed"].includes(String(paidEntry?.status || "").toLowerCase())) {
      if (entry._id === booking._id) throw createApiError(400, "Only paid bookings can be upgraded.", "original_booking_unpaid");
      continue;
    }
    if (paidEntry._id !== rootOrderId && paidEntry.originalOrderId !== rootOrderId) throw creditError();
    creditSources.push(paidEntry);
    if (paidEntry._id === booking._id) booking = paidEntry;
    const credit = await getRetainedUpgradeCredit({ booking: paidEntry, client, creditSources });
    if (credit === null) {
      if (entry._id === booking._id) throw createApiError(400, "Only paid bookings can be upgraded.", "original_booking_unpaid");
      continue;
    }
    if (fundingCurrency && credit.currency !== fundingCurrency) throw creditError();
    fundingCurrency = credit.currency;
    retainedBookings.push(paidEntry);
    totalPaidSubunits += credit.subunits;
  }

  const currency = fundingCurrency || "USD";
  const totalPaid = toMoney(totalPaidSubunits / toSubunits(1, currency), currency);
  const targetPrice = toMoney(pricedTargetPackage.price, currency);
  const alreadyTarget = retainedBookings.find((e) => normalizePackageTitle(e?.packageTitle) === normalizedTargetTitle);
  if (alreadyTarget && !forFinalization) {
    throw Object.assign(createApiError(409, "This order already matches the target package.", "already_target"), {
      completedUpgrade: {
        bookingId: alreadyTarget._id, packageTitle: alreadyTarget.packageTitle, originalOrderId: alreadyTarget.originalOrderId || rootOrderId,
      },
    });
  }
  const upgradePrice = Math.max(0, toMoney(targetPrice - totalPaid, currency));
  if (upgradePrice <= 0 && !forFinalization) {
    throw createApiError(400, "Unable to resolve package pricing on server.", "package_pricing_missing");
  }
  return { booking, rootOrderId, paidBookings: retainedBookings, targetPackage: pricedTargetPackage, targetPrice, totalPaid, upgradePrice, currency, creditSources };
}

export const resolveCapturedUpgradeFunding = async ({ record, client }) => {
  let context;
  try {
    context = await resolveUpgradeContext({
      originalOrderId: record.bookingPayload.originalOrderId,
      packageTitle: record.bookingPayload.packageTitle,
      client, forFinalization: true,
    });
  } catch (error) {
    if (error.status === 400) {
      throw createApiError(409, "The original booking changed after checkout.", "upgrade_credit_changed_after_quote");
    }
    throw error;
  }
  const rootScope = `upgrade:${context.rootOrderId}`;
  const rootLockId = buildPaymentUpgradeLockId(rootScope);
  let lock = await client.fetch(`*[_type == "paymentUpgradeLock" && _id == $id][0]{...}`, { id: rootLockId });
  if (!lock && record.sessionScope && record.startClaimId === buildPaymentUpgradeLockId(record.sessionScope)) {
    const legacy = await client.fetch(`*[_type == "paymentUpgradeLock" && _id == $id][0]{...}`, { id: record.startClaimId });
    if (
      legacy?._rev && record.quoteFingerprint && legacy.paymentRecordId === record._id && legacy.scope === record.sessionScope &&
      legacy.backendOwner === record.backendOwner && legacy.provider === record.provider && legacy.quoteFingerprint === record.quoteFingerprint
    ) {
      lock = legacy;
      const createdAt = new Date().toISOString();
      context.upgradeLockToCreate = {
        _id: rootLockId, _type: "paymentUpgradeLock", backendOwner: record.backendOwner, scope: rootScope,
        paymentRecordId: record._id, provider: record.provider, quoteFingerprint: record.quoteFingerprint, createdAt, updatedAt: createdAt,
      };
    }
  }
  if (!lock?._rev || lock.paymentRecordId !== record._id) {
    throw createApiError(409, "This upgrade no longer owns the original booking credit.", "upgrade_credit_changed_after_quote");
  }
  context.creditSources.push(lock);
  if (context.paidBookings.some((b) => normalizePackageTitle(b.packageTitle) === normalizePackageTitle(record.bookingPayload.packageTitle))) {
    throw createApiError(409, "This booking already received the upgrade.", "upgrade_credit_changed_after_quote");
  }
  const currency = context.currency || "USD";
  if (resolvePaymentCurrency(record, { fallback: "" }) !== currency) {
    throw createApiError(409, "The retained upgrade credit changed after checkout.", "upgrade_credit_changed_after_quote");
  }
  const captured = creditSubunits(record.pricingSnapshot.netAmount, currency);
  const approvedDiscount = creditSubunits(record.pricingSnapshot.grossAmount, currency) - captured;
  const required = Math.max(0, creditSubunits(context.upgradePrice, currency) - approvedDiscount);
  if (required > captured) {
    const factor = toSubunits(1, currency);
    throw Object.assign(
      createApiError(409, "The retained upgrade credit changed after checkout.", "upgrade_credit_changed_after_quote"),
      { capturedAmount: captured / factor, requiredAmount: required / factor }
    );
  }
  return context;
};

export async function resolveBookingPricing({
  packageTitle, originalOrderId = "", referralId = "", referralCode = "", couponCode = "",
  paymentProvider = "", allowZeroPayable = false, currency = "", client = pricingClient,
  upgradeContext = null, pricingInputs = null,
}) {
  const isUpgrade = Boolean(originalOrderId);
  let resolvedUpgradeContext = null;
  const normalizedCouponCode = normalizeLower(couponCode);
  const normalizedReferralCode = normalizeLower(referralCode);
  let effectiveCurrency = String(currency || "").trim().toUpperCase() || "USD";
  let effectiveGrossAmount = 0;
  let effectivePackageId = "";
  let effectivePackageTitle = String(packageTitle || "").trim();

  if (!isUpgrade) {
    const packageDoc = pricingInputs && Object.prototype.hasOwnProperty.call(pricingInputs, "packageDoc")
      ? pricingInputs.packageDoc
      : await fetchPackageByTitle(client, packageTitle);
    const pricing = getPackagePricePresentation(packageTitle, packageDoc?.price);
    effectiveGrossAmount = toMoney(pricing.price, effectiveCurrency);
    effectivePackageId = packageDoc?._id || "";
    effectivePackageTitle = packageDoc?.title || effectivePackageTitle;
  } else {
    resolvedUpgradeContext = upgradeContext || (await resolveUpgradeContext({ originalOrderId, packageTitle, client }));
    effectiveCurrency = resolvedUpgradeContext.currency || "USD";
    effectiveGrossAmount = resolvedUpgradeContext.upgradePrice;
    effectivePackageId = resolvedUpgradeContext.targetPackage?._id || "";
    effectivePackageTitle = resolvedUpgradeContext.targetPackage?.title || effectivePackageTitle;
  }
  if (!effectiveGrossAmount || effectiveGrossAmount <= 0) {
    throw createApiError(400, "Unable to resolve package pricing on server.", "package_pricing_missing");
  }

  const safeReferralCode = isKnownAdRefTag(normalizedReferralCode) ? "" : normalizedReferralCode;
  const hasReferralInput = pricingInputs && Object.prototype.hasOwnProperty.call(pricingInputs, "referralDoc");
  let referralDoc = hasReferralInput ? pricingInputs.referralDoc : null;
  const refFields = `{_id, slug, currentCommissionPercent, currentDiscountPercent}`;
  if (!hasReferralInput && referralId) {
    referralDoc = await client.fetch(`*[_type == "referral" && registrationStatus != "pending_email" && _id == $id][0]${refFields}`, { id: referralId });
  }
  if (referralDoc && isKnownAdRefTag(referralDoc?.slug?.current)) referralDoc = null;
  if (!hasReferralInput && !referralDoc && safeReferralCode) {
    referralDoc = await client.fetch(`*[_type == "referral" && registrationStatus != "pending_email" && slug.current == $code][0]${refFields}`, { code: safeReferralCode });
  }

  const effectiveReferralId = referralDoc?._id || null;
  const effectiveReferralCode = referralDoc?.slug?.current || safeReferralCode || "";
  const referralDiscountPercent = clampPercent(referralDoc?.currentDiscountPercent || 0);
  const effectiveCommissionPercent = clampPercent(referralDoc?.currentCommissionPercent || 0);

  const hasCouponInput = pricingInputs && Object.prototype.hasOwnProperty.call(pricingInputs, "couponDoc");
  let couponDoc = hasCouponInput ? pricingInputs.couponDoc : null;
  if (!hasCouponInput && normalizedCouponCode) {
    couponDoc = await client.fetch(
      `*[_type == "coupon" && lower(code) == $code][0]{
        _id, code, isActive, timesUsed, maxUses, validFrom, validTo, canCombineWithReferral,
        discountType, discountPercent, discountAmount,
        eligiblePackages[]{ _ref, "_id": @->_id, "title": @->title }
      }`,
      { code: normalizedCouponCode }
    );
  }
  if (normalizedCouponCode) {
    if (!couponDoc || isKnownAdRefTag(normalizedCouponCode) || isKnownAdRefTag(couponDoc?.code)) {
      throw createApiError(400, "Coupon is invalid.", "coupon_invalid");
    }
    const now = new Date();
    const used = couponDoc.timesUsed ?? 0;
    const max = couponDoc.maxUses;
    if (
      couponDoc.isActive === false ||
      (couponDoc.validFrom && new Date(couponDoc.validFrom) > now) ||
      (couponDoc.validTo && new Date(couponDoc.validTo) < now) ||
      (typeof max === "number" && max > 0 && used >= max)
    ) {
      throw createApiError(400, "This coupon is inactive or expired.", "coupon_inactive");
    }
    if (!isCouponEligibleForPackage({ couponDoc, packageId: effectivePackageId, packageTitle: effectivePackageTitle })) {
      throw createApiError(400, "This coupon is not valid for the selected package.", "coupon_package_mismatch");
    }
  }

  const couponDiscountType = couponDoc ? normalizeDiscountType(couponDoc.discountType) : "";
  const configuredCouponPercent = couponDiscountType === "percent" ? clampPercent(couponDoc?.discountPercent || 0) : 0;
  const configuredCouponAmount = couponDiscountType === "fixed" ? Math.max(0, toMoney(couponDoc?.discountAmount || 0, effectiveCurrency)) : 0;
  const couponDiscountValue = couponDiscountType === "fixed" ? configuredCouponAmount : configuredCouponPercent;
  const rawCouponDiscountAmount = couponDiscountType === "fixed"
    ? configuredCouponAmount
    : toMoney(effectiveGrossAmount * (configuredCouponPercent / 100), effectiveCurrency);
  const couponDiscountAmount = couponDoc ? Math.min(effectiveGrossAmount, Math.max(0, rawCouponDiscountAmount)) : 0;
  const couponDiscountPercent = couponDiscountType === "fixed"
    ? (effectiveGrossAmount > 0 ? toMoney((couponDiscountAmount / effectiveGrossAmount) * 100) : 0)
    : configuredCouponPercent;
  const canCombineWithReferral = couponDoc?.canCombineWithReferral === true;
  if (couponDoc && referralDoc && !canCombineWithReferral) {
    throw createApiError(400, "This coupon can't be combined with a referral discount.", "coupon_referral_not_combinable");
  }

  const referralBaseAmount = toMoney(Math.max(0, effectiveGrossAmount - couponDiscountAmount), effectiveCurrency);
  const referralDiscountAmount = toMoney(referralBaseAmount * (referralDiscountPercent / 100), effectiveCurrency);
  const effectiveDiscountAmount = Math.min(effectiveGrossAmount, toMoney(couponDiscountAmount + referralDiscountAmount, effectiveCurrency));
  const effectiveNetAmount = Math.max(0, toMoney(effectiveGrossAmount - effectiveDiscountAmount, effectiveCurrency));
  if (paymentProvider === "free" && effectiveNetAmount > 0) {
    throw createApiError(400, "The server quote still requires payment.", "free_requires_zero");
  }
  if (paymentProvider !== "free" && !allowZeroPayable && effectiveNetAmount <= 0) {
    throw createApiError(400, "Payable amount resolved to zero. Use the free booking flow.", "payable_zero");
  }
  const effectiveDiscountPercent = effectiveGrossAmount > 0 ? toMoney((effectiveDiscountAmount / effectiveGrossAmount) * 100) : 0;
  const commissionAmount = calculateCreatorCommission(
    { grossAmount: effectiveGrossAmount, couponDiscountAmount, commissionPercent: effectiveCommissionPercent },
    { blocked: paymentProvider === "free" || effectiveNetAmount <= 0 }
  ).amount;

  return {
    ...(resolvedUpgradeContext ? { upgradeContext: resolvedUpgradeContext } : {}),
    currency: effectiveCurrency, canCombineWithReferral, couponDiscountAmount, couponDiscountPercent,
    couponDiscountType, couponDiscountValue, couponDoc, effectiveCommissionPercent, effectiveDiscountAmount,
    effectiveDiscountPercent, effectiveGrossAmount, effectiveNetAmount, effectiveReferralCode, effectiveReferralId,
    referralDiscountAmount, referralDiscountPercent, referralDoc, commissionAmount,
  };
}

export async function resolvePaymentQuote({
  packageTitle, originalOrderId = "", referralId = "", referralCode = "", couponCode = "",
  currency = "", client, pricingInputs = null,
}) {
  const quote = await resolveBookingPricing({
    packageTitle, originalOrderId, referralId, referralCode, couponCode, currency,
    paymentProvider: "", allowZeroPayable: true, client, pricingInputs,
  });
  return {
    ...quote,
    ...(quote.effectiveNetAmount <= 0 ? { effectiveCommissionPercent: 0, commissionAmount: 0 } : {}),
    paymentProvider: quote.effectiveNetAmount <= 0 ? "free" : "paid",
  };
}
