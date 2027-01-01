import envValue from "../../supabase/envValue.cjs";
import { buildBookingSlotId, buildDeterministicBookingId, normalizeStartTimeUTC } from "../../booking/slotIdentity.js";
import { normalizeBookingStatus } from "../../booking/bookingStatus.js";
import { resolveValidatedServerSalesAttribution } from "./validateRefAttribution.js";
import { isKnownAdRefTag } from "../../../lib/refShape.js";
import { appendCouponConsumption } from "./couponReservations.js";
import { dispatchRescheduleNotifications } from "./bookingEmails.js";
import { getSafeErrorCode } from "../../safeErrorLog.js";
import { calculateCreatorCommission } from "../../referrals/commissionMoney.js";

const { resolveStoreBackend } = envValue;
const normalize = (value) => String(value || "").trim();
const bookingConflict = (message, code = "booking_conflict") => Object.assign(new Error(message), { status: 409, code });

const REPLAY_FIELDS = [
  "email", "packageTitle", "originalOrderId", "couponCode", "paymentRecordId",
  "paymentProvider", "paypalOrderId", "razorpayOrderId", "razorpayPaymentId",
  "dodoCheckoutSessionId", "dodoPaymentId", "referralCode",
];
const LOWER_REPLAY_FIELDS = new Set(["email", "couponCode", "referralCode"]);

export const assertBookingReplayMatches = ({ booking, requested, partial = false }) => {
  for (const field of REPLAY_FIELDS) {
    if (partial && !Object.hasOwn(requested, field)) continue;
    const norm = (v) => (LOWER_REPLAY_FIELDS.has(field) ? normalize(v).toLowerCase() : normalize(v));
    if (norm(booking[field]) !== norm(requested[field])) {
      throw bookingConflict("Booking request changed for this payment or request key.", "booking_request_changed");
    }
  }
  if ((!partial || Object.hasOwn(requested, "referral")) && normalize(booking.referral?._ref) !== normalize(requested.referral?._ref)) {
    throw bookingConflict("Booking referral changed for this request key.", "booking_request_changed");
  }
  const requestedTime = requested.startTimeUTC || requested.requestedStartTimeUTC || requested.originalRequestedStartTimeUTC;
  if (
    (!partial || Object.hasOwn(requested, "startTimeUTC") || Object.hasOwn(requested, "requestedStartTimeUTC") || Object.hasOwn(requested, "originalRequestedStartTimeUTC")) &&
    normalizeStartTimeUTC(requestedTime) !== normalizeStartTimeUTC(booking.startTimeUTC || booking.requestedStartTimeUTC || booking.originalRequestedStartTimeUTC)
  ) {
    throw bookingConflict("Booking time changed for this request key.", "booking_request_changed");
  }
  for (const field of ["grossAmount", "netAmount"]) {
    if ((!partial || Object.hasOwn(requested, field)) &&
        (!Number.isFinite(Number(booking[field])) || !Number.isFinite(Number(requested[field])) || Number(booking[field]) !== Number(requested[field]))) {
      throw bookingConflict("Booking price changed for this request key.", "booking_request_changed");
    }
  }
};

const assertBookingHoldMatches = ({ doc, hold, startTimeUTC, allowMissingHold }) => {
  if (!hold?._id) return;
  const phase = normalize(hold.phase || "active").toLowerCase();
  const expiresAt = new Date(hold.expiresAt || "").getTime();
  const timeMatches = hold.startTimeUTC
    ? normalizeStartTimeUTC(hold.startTimeUTC) === startTimeUTC
    : normalize(doc.hostDate) && normalize(doc.hostTime) && normalize(hold.hostDate) === normalize(doc.hostDate) && normalize(hold.hostTime) === normalize(doc.hostTime);
  if (
    !["active", "payment_pending"].includes(phase) || !Number.isFinite(expiresAt) || (!allowMissingHold && expiresAt <= Date.now()) ||
    !timeMatches || (normalize(hold.packageTitle) && normalize(hold.packageTitle) !== normalize(doc.packageTitle)) ||
    (phase === "payment_pending" && (!normalize(doc.paymentRecordId) || normalize(hold.paymentRecordId) !== normalize(doc.paymentRecordId))) ||
    resolveStoreBackend(hold.backendOwner) !== resolveStoreBackend(doc.backendOwner) ||
    Number(hold.cutoverGeneration || 0) !== Number(doc.cutoverGeneration || 0)
  ) {
    throw bookingConflict("The slot reservation no longer matches this booking.", "hold_changed");
  }
};

const patchRevision = (transaction, document, mutate) =>
  transaction.patch(document._id, (patch) => {
    if (!document._rev) throw bookingConflict("Booking source revision is missing.", "booking_revision_missing");
    return mutate(patch.ifRevisionId(document._rev));
  });

const appendSharedCommitOps = ({
  transaction, booking, now, creditSources, upgradeLockToCreate,
  proofClaim, couponReservation, allowReleasedRecovery = false, referralId, paymentRecordMutation,
}) => {
  for (const doc of new Map(creditSources.map((d) => [d._id, d])).values()) {
    if (doc._id !== paymentRecordMutation?.id) patchRevision(transaction, doc, (p) => p.set({}));
  }
  if (upgradeLockToCreate) transaction.create(upgradeLockToCreate);
  if (couponReservation?.redemption?._id) {
    appendCouponConsumption({
      transaction, coupon: couponReservation.coupon, redemption: couponReservation.redemption,
      bookingId: booking._id, consumedAt: now, ...(allowReleasedRecovery ? { allowReleasedRecovery: true } : {}),
    });
  }
  if (normalize(referralId)) {
    transaction.patch(normalize(referralId), (p) => p.setIfMissing({ successfulReferrals: 0 }).inc({ successfulReferrals: 1 }));
  }
  if (proofClaim?._id) {
    if (proofClaim._rev) {
      patchRevision(transaction, proofClaim, (p) => p.set({ bookingId: booking._id, claimedAt: now, status: "claimed" }));
    } else {
      transaction.create({ ...proofClaim, _type: proofClaim._type || "paymentProofClaim", bookingId: booking._id, claimedAt: now, status: "claimed" });
    }
  }
  if (paymentRecordMutation?.id) {
    patchRevision(transaction, { _id: paymentRecordMutation.id, _rev: paymentRecordMutation.revision }, (p) =>
      p.set({
        ...paymentRecordMutation.set,
        ...(upgradeLockToCreate ? { startClaimId: upgradeLockToCreate._id } : {}),
        committedSalesAttribution: booking.salesAttribution ?? null,
        bookingId: booking._id,
        updatedAt: now,
      })
    );
  }
};

const commitCommerceTransaction = ({ client, transaction, commandId }) =>
  client?.backend === "supabase" ? transaction.commit({ commandId }) : transaction.commit();

export const prepareDeterministicBooking = ({ booking = {}, idempotencyKey = "" }) => {
  const bookingId = normalize(booking._id) || buildDeterministicBookingId({
    paymentRecordId: booking.paymentRecordId, paymentProvider: booking.paymentProvider,
    providerOrderId: normalize(booking.paypalOrderId) || normalize(booking.razorpayOrderId),
    providerPaymentId: booking.razorpayPaymentId, idempotencyKey,
    originalOrderId: booking.originalOrderId, startTimeUTC: booking.startTimeUTC,
    email: booking.email || booking.payerEmail, couponCode: booking.couponCode,
  });
  if (!bookingId) throw new Error("A stable booking identifier is required.");
  return { ...booking, _id: bookingId, _type: "booking", orderId: bookingId, status: normalizeBookingStatus(booking.status, "pending") };
};

export const commitBookingTransaction = async ({
  client, booking, idempotencyKey = "", slot = null, hold = null, couponReservation = null,
  referralId = "", paymentProofClaim = null, paymentRecordMutation = null,
  creditSources = [], upgradeLockToCreate = null, allowMissingHold = false,
}) => {
  if (!client) throw new Error("Booking transaction requires a document client.");
  const doc = prepareDeterministicBooking({ booking, idempotencyKey });
  const existingBooking = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: doc._id });
  if (existingBooking?._id) {
    assertBookingReplayMatches({ booking: existingBooking, requested: doc });
    return { booking: existingBooking, bookingId: existingBooking._id, idempotent: true };
  }

  const startTimeUTC = slot ? normalizeStartTimeUTC(slot.startTimeUTC || doc.startTimeUTC) : "";
  const slotLockId = startTimeUTC ? buildBookingSlotId(startTimeUTC) : "";
  const slotLock = slotLockId
    ? slot?.lock || (await client.fetch(`*[_type == "bookingSlot" && _id == $id][0]{...}`, { id: slotLockId }))
    : null;
  if (slotLock && slotLock.status !== "released" && slotLock.bookingId !== doc._id) {
    throw bookingConflict("This slot is already booked.", "slot_already_booked");
  }
  const proofClaim = paymentProofClaim?.document || paymentProofClaim;
  if (proofClaim?.bookingId && proofClaim.bookingId !== doc._id) {
    throw bookingConflict("Payment proof was already used.", "payment_proof_reused");
  }
  if (!hold && slotLockId && !allowMissingHold) throw bookingConflict("The slot reservation is no longer available.", "hold_missing");
  assertBookingHoldMatches({ doc, hold, startTimeUTC, allowMissingHold });
  if (couponReservation?.redemption?._id && normalize(couponReservation.redemption.ownerId) !== normalize(doc.paymentRecordId || doc._id)) {
    throw bookingConflict("Coupon reservation belongs to another checkout.", "coupon_reservation_conflict");
  }

  const now = new Date().toISOString();
  const bookingDocument = {
    ...doc,
    ...(slotLockId ? { slotLockId } : {}),
    ...(couponReservation?.redemption?._id ? { couponRedemptionId: couponReservation.redemption._id } : {}),
    ...(normalize(referralId) ? { referralAccountingApplied: true } : {}),
    createdAt: doc.createdAt || now, updatedAt: now,
  };
  const transaction = client.transaction().create(bookingDocument);
  if (slotLockId) {
    const lockValues = {
      _type: "bookingSlot", backendOwner: resolveStoreBackend(doc.backendOwner), startTimeUTC,
      bookingId: doc._id, status: "active", lockedAt: now, releasedAt: "",
    };
    if (slotLock?._id) patchRevision(transaction, slotLock, (p) => p.set(lockValues));
    else transaction.create({ _id: slotLockId, ...lockValues });
  }
  if (hold?._id) {
    patchRevision(transaction, hold, (p) => p.set({ phase: "consumed", consumedAt: now, expiresAt: now, bookingId: doc._id }));
  }
  appendSharedCommitOps({
    transaction, booking: bookingDocument, now, creditSources, upgradeLockToCreate,
    proofClaim, couponReservation, referralId, paymentRecordMutation,
  });

  try {
    await commitCommerceTransaction({ client, transaction, commandId: `booking-finalize:${doc._id}` });
  } catch (error) {
    if (Number(error?.statusCode || error?.status || 0) === 409) {
      const racedBooking = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: doc._id });
      if (racedBooking?._id) {
        assertBookingReplayMatches({ booking: racedBooking, requested: doc });
        return { booking: racedBooking, bookingId: racedBooking._id, idempotent: true };
      }
      throw bookingConflict("Booking state changed during finalization.");
    }
    throw error;
  }
  return { booking: bookingDocument, bookingId: doc._id, idempotent: false };
};

export const createRequiresRescheduleBooking = async ({
  client, paymentRecord, reason = "captured_payment_requires_reschedule", notify = true,
  paymentProofClaim = null, paymentRecordMutation = null, creditSources = [],
  upgradeLockToCreate = null, couponReservation = null, referralId = "", paymentHold = null,
  preserveHistoricalAccounting = false,
}) => {
  if (!client || !paymentRecord?._id) throw new Error("A payment record is required to create a reschedule booking.");
  const payload = paymentRecord.bookingPayload || {};
  const pricing = paymentRecord.pricingSnapshot || {};
  const commission = calculateCreatorCommission(pricing);
  const originalCommissionAmount = commission.originalAmount;
  const dodoTotalAmount = Number(paymentRecord.providerPublicData?.totalAmount || Number(pricing.netAmount) * 100) / 100;
  const resolvedReferralId = normalize(referralId || pricing.effectiveReferralId || "");
  const resolvedSalesAttribution = await resolveValidatedServerSalesAttribution({
    salesAttribution: payload.salesAttribution, cookieHeader: "", client,
  });
  const booking = prepareDeterministicBooking({
    booking: {
      paymentRecordId: paymentRecord._id,
      ...(payload.originalOrderId ? { originalOrderId: payload.originalOrderId } : {}),
      cutoverGeneration: Math.max(0, Number(paymentRecord.cutoverGeneration) || 0),
      ...(resolvedSalesAttribution ? { salesAttribution: resolvedSalesAttribution } : {}),
      backendOwner: resolveStoreBackend(paymentRecord.backendOwner),
      paymentProvider: paymentRecord.provider,
      commissionPercent: Number(pricing.commissionPercent || 0),
      commissionBaseAmount: commission.baseAmount,
      commissionCalculationVersion: 2,
      commissionAmount: originalCommissionAmount,
      ...(paymentRecord.provider === "dodo" ? {
        dodoCheckoutSessionId: paymentRecord.providerOrderId, dodoPaymentId: paymentRecord.providerPaymentId,
        dodoTotalAmount, paymentVerificationState: paymentRecord.verificationState || "",
        ...(paymentRecord.refundState === "partial" ? {
          dodoOriginalCommissionAmount: originalCommissionAmount,
          refundedAmount: Number(paymentRecord.refundProcessedAmountInSubunits || 0) / 100,
          refundStatus: "partial",
          commissionAmount: calculateCreatorCommission(pricing, {
            paidAmount: dodoTotalAmount, refundedAmount: Number(paymentRecord.refundProcessedAmountInSubunits || 0) / 100,
          }).amount,
        } : {}),
      } : {}),
      paypalOrderId: paymentRecord.provider === "paypal" ? paymentRecord.providerOrderId : "",
      razorpayOrderId: paymentRecord.provider === "razorpay" ? paymentRecord.providerOrderId : "",
      razorpayPaymentId: paymentRecord.provider === "dodo" ? "" : paymentRecord.providerPaymentId || "",
      email: payload.email || paymentRecord.payerEmail || "",
      discord: payload.discord || "", specs: payload.specs || "", mainGame: payload.mainGame || "", message: payload.message || "",
      packageTitle: payload.packageTitle || "Payment recovery",
      packagePrice: `$${Number(pricing.grossAmount || pricing.netAmount || 0).toFixed(2)}`,
      grossAmount: Number(pricing.grossAmount || 0), netAmount: Number(pricing.netAmount || 0),
      discountPercent: Number(pricing.discountPercent || 0), discountAmount: Number(pricing.discountAmount || 0),
      referralCode: preserveHistoricalAccounting && resolvedReferralId ? ""
        : pricing.effectiveReferralCode || (isKnownAdRefTag(payload.referralCode) ? "" : payload.referralCode) || "",
      ...(resolvedReferralId ? { referral: { _type: "reference", _ref: resolvedReferralId }, referralAccountingApplied: true } : {}),
      ...(couponReservation?.redemption?._id ? { couponRedemptionId: couponReservation.redemption._id } : {}),
      ...(payload.couponCode ? {
        couponCode: payload.couponCode,
        couponDiscountPercent: Number(pricing.couponDiscountPercent || 0),
        couponDiscountAmount: Number(pricing.couponDiscountAmount || 0),
        couponDiscountType: pricing.couponDiscountType || "",
        couponDiscountValue: Number(pricing.couponDiscountValue || 0),
      } : {}),
      status: "captured", requiresReschedule: true, recoveryStatus: "requires_reschedule",
      recoveryReason: normalize(reason), recoveryCreatedAt: new Date().toISOString(), recoveryNotificationStatus: "pending",
      requestedStartTimeUTC: payload.startTimeUTC || "", localTimeZone: payload.localTimeZone || "",
      displayDate: payload.displayDate || "", displayTime: payload.displayTime || "",
    },
  });
  const recoveryCase = {
    _id: `bookingRecoveryCase.${booking._id.replace(/^booking\./, "")}`,
    _type: "bookingRecoveryCase",
    backendOwner: resolveStoreBackend(paymentRecord.backendOwner),
    paymentRecordId: paymentRecord._id, bookingId: booking._id, reason: normalize(reason),
    status: "open", notificationStatus: "pending", createdAt: new Date().toISOString(),
  };
  const proofClaim = paymentProofClaim?.document || paymentProofClaim;
  if (proofClaim?.bookingId && proofClaim.bookingId !== booking._id) {
    throw bookingConflict("Payment proof was already used.", "payment_proof_reused");
  }

  let resolvedBooking = booking;
  let idempotent = false;
  try {
    const now = new Date().toISOString();
    const transaction = client.transaction().create(booking).create(recoveryCase);
    if (paymentHold?._id) {
      patchRevision(transaction, paymentHold, (p) => p.set({ phase: "consumed", consumedAt: now, expiresAt: now, bookingId: booking._id, releaseReason: "" }));
    }
    appendSharedCommitOps({
      transaction, booking, now, creditSources, upgradeLockToCreate,
      proofClaim, couponReservation, allowReleasedRecovery: true,
      referralId: preserveHistoricalAccounting ? "" : resolvedReferralId, paymentRecordMutation,
    });
    await commitCommerceTransaction({ client, transaction, commandId: `booking-reschedule:${booking._id}` });
    resolvedBooking = (await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: booking._id })) || booking;
  } catch (error) {
    if (Number(error?.statusCode || error?.status || 0) !== 409) throw error;
    resolvedBooking = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: booking._id });
    if (!resolvedBooking?._id) throw error;
    assertBookingReplayMatches({ booking: resolvedBooking, requested: booking });
    if (paymentRecordMutation?.id) {
      const linked = await client.fetch(`*[_type == "paymentRecord" && _id == $id][0]{_id, bookingId}`, { id: paymentRecordMutation.id });
      if (normalize(linked?.bookingId) !== booking._id) {
        throw bookingConflict("Recovery booking exists but the payment state changed.", "payment_recovery_state_changed");
      }
    }
    idempotent = true;
  }

  const notification = notify
    ? await dispatchRescheduleNotifications({ client, bookingId: booking._id, booking: resolvedBooking }).catch((error) => ({
        ok: false, notificationRequired: true, status: "pending", errors: [getSafeErrorCode(error, "notification_dispatch_failed")],
      }))
    : {
        ok: false,
        notificationRequired: resolvedBooking?.recoveryNotificationStatus !== "sent",
        status: resolvedBooking?.recoveryNotificationStatus || "pending",
      };
  return {
    booking: resolvedBooking, bookingId: booking._id, recoveryCaseId: recoveryCase._id,
    notificationRequired: notification.notificationRequired, notification, idempotent,
    paymentRecordLinked: Boolean(paymentRecordMutation?.id),
  };
};
