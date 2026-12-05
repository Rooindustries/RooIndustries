import envValue from "../../supabase/envValue.cjs";
import { asBookingSummary } from "../../../lib/bookingSummary.js";
import { logSafeWarn } from "../../safeErrorLog.js";
import { getPaymentRecordById } from "./paymentRecord.js";
import { buildSalesReceipt } from "./salesReceipt.ts";
import { resolveLiveRefreshedHold } from "./startPrePricingRetry.js";
import { isDisputeLost, isUnresolvedDispute } from "../../referrals/disputeAccounting.js";

const { resolveStoreBackend } = envValue;
const settled = status =>
  ["booked", "email_partial"].includes(String(status || "").trim().toLowerCase());
const sameAuthority = (left, right) =>
  resolveStoreBackend(left.backendOwner) === resolveStoreBackend(right.backendOwner) &&
  Number(left.cutoverGeneration ?? 0) === Number(right.cutoverGeneration ?? 0);
const hasDispute = value =>
  value.dodoDisputeActive === true ||
  (value.dodoDisputes != null &&
    (!Array.isArray(value.dodoDisputes) || value.dodoDisputes.some(dispute =>
      isUnresolvedDispute(dispute) || isDisputeLost(dispute))));
const warnMismatch = () =>
  logSafeWarn("Booking summary link mismatch", { code: "booking_summary_link_mismatch" });

export const buildBrowserCompletionBody = async ({ client, record: authorizedRecord, body }) => {
  let bookingSummary = null;
  let requiresReschedule = body.requiresReschedule === true;
  let analyticsReceipt = body.analyticsReceipt;
  const bodyStatus = String(body.status || "").trim().toLowerCase();
  const shouldVerifyRefreshedHold =
    bodyStatus === "abandoned" || (bodyStatus === "failed" && Object.hasOwn(body, "refreshedHold"));
  const verifiedRefreshedHold = shouldVerifyRefreshedHold
    ? await resolveLiveRefreshedHold({ client, record: authorizedRecord })
    : null;
  try {
    if (settled(body.status) && body.bookingId) {
      const record = await getPaymentRecordById(client, authorizedRecord._id);
      requiresReschedule ||= record?.requiresReschedule === true;
      const authorized = record && record._id === authorizedRecord._id &&
        record.provider === authorizedRecord.provider &&
        record.pricingFingerprint === authorizedRecord.pricingFingerprint &&
        sameAuthority(record, authorizedRecord) && record.bookingId === body.bookingId;
      if (record && !authorized) warnMismatch();
      if (authorized && settled(record.status)) {
        const booking = await client.fetch(
          '*[_type == "booking" && _id == $id][0]{...}', { id: record.bookingId }
        );
        requiresReschedule ||= booking?.requiresReschedule === true ||
          booking?.recoveryStatus === "requires_reschedule";
        if (booking) {
          const duplicate = record.duplicatePaymentRecord === true &&
            record.canonicalPaymentRecordId &&
            booking.paymentRecordId === record.canonicalPaymentRecordId;
          const linked = booking._id === record.bookingId &&
            booking.paymentRecordId === record._id && sameAuthority(booking, record);
          if (!linked && !duplicate) warnMismatch();
          if (linked || duplicate) analyticsReceipt = buildSalesReceipt(record, booking);
          if (linked && !requiresReschedule &&
              ["pending", "captured", "completed"].includes(String(booking.status || "").trim().toLowerCase()) &&
              record.refundState !== "full" && booking.refundStatus !== "full" &&
              !hasDispute(record) && !hasDispute(booking)) {
            bookingSummary = asBookingSummary({
              bookingId: booking._id,
              packageTitle: booking.packageTitle,
              startTimeUTC: booking.startTimeUTC,
              localTimeZone: booking.localTimeZone,
            }, record.bookingId);
          }
        }
      }
    }
  } catch (error) {
    logSafeWarn("Booking summary unavailable", error);
  }
  const { refreshedHold: bodyRefreshedHold, ...restBody } = body;
  const resolvedRefreshedHold = shouldVerifyRefreshedHold ? verifiedRefreshedHold : bodyRefreshedHold;
  return {
    ...restBody, bookingSummary, requiresReschedule,
    ...(Object.hasOwn(body, "analyticsReceipt") ? { analyticsReceipt } : {}),
    ...(resolvedRefreshedHold ? { refreshedHold: resolvedRefreshedHold } : {}),
  };
};
