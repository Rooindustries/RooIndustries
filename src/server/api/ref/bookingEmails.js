import crypto from "crypto";
import { Resend } from "resend";
import envValue from "../../supabase/envValue.cjs";
import { createDataClient as createClient } from "../../data/documentClient.js";
import { assertPayloadBudget, isPayloadBudgetError } from "../../supabase/documentClient.js";
import { getSafeErrorCode, logSafeError } from "../../safeErrorLog.js";
import { formatAppointmentTime } from "../../email/appointmentTime.js";
import { isIdempotencyPayloadConflict } from "../../email/resendOutcome.js";
import { getPaymentRecordById } from "../payment/paymentRecord.js";
import { parseMoneySubunits, toSubunits } from "../payment/providerClients.js";
import { isBookingBlockingStatus } from "../../booking/bookingStatus.js";
import {
  claimEmailDispatchPair, completeEmailDispatch,
  listEmailDispatchRecoveryBookingIds, readTerminalBookingEmailDispatches,
} from "../../supabase/emailDispatchLedger.js";

const { outsideSetting } = envValue;
const writeClient = createClient({}, { domain: "commerce" });
const DELIVERY_UNKNOWN_REASONS = new Set([
  "email_delivery_unknown", "historical_delivery_unknown", "delivery_unknown", "historical_unknown",
]);
const RETRY_DELAY_MS = 5 * 60 * 1000;
const LEASE_TTL_MS = 2 * 60 * 1000;

export const DISCORD_INVITE_URL = "https://discord.com/invite/qs5HKNyazD";
export const OWNER_TZ_NAME = "Asia/Kolkata";
const DEFAULT_LOGO_URL = "https://www.rooindustries.com/embed_logo.png";

export const isEmailDeliveryUnknown = (outcome = {}) =>
  outcome.deliveryUnknown === true || DELIVERY_UNKNOWN_REASONS.has(outcome.status) ||
  [outcome.ledger?.customer, outcome.ledger?.owner].some((r) => r?.historicalUnknown === true && r.sent !== true) ||
  [
    outcome.client?.skippedReason, outcome.owner?.skippedReason,
    outcome.emailDispatch?.client?.skippedReason, outcome.emailDispatch?.owner?.skippedReason,
    ...(Array.isArray(outcome.errors) ? outcome.errors : []),
  ].some((reason) => DELIVERY_UNKNOWN_REASONS.has(reason));

export const isBookingEmailSuppressed = (outcome = {}) =>
  outcome?.code === "booking_inactive" || outcome?.suppressed === true || outcome?.emailDispatch?.suppressed === true ||
  [
    outcome?.client?.skippedReason, outcome?.owner?.skippedReason,
    outcome?.emailDispatch?.client?.skippedReason, outcome?.emailDispatch?.owner?.skippedReason,
  ].includes("booking_inactive");

const hasEmailDeliveryConfig = () =>
  Boolean(String(process.env.FROM_EMAIL || "").trim() && outsideSetting("RESEND_API_KEY"));

const resend = (() => {
  const apiKey = outsideSetting("RESEND_API_KEY");
  return apiKey ? new Resend(apiKey) : null;
})();

const patchIfRevision = (client, doc, values) => {
  let patch = client.patch(doc._id);
  if (doc?._rev && typeof patch.ifRevisionId === "function") patch = patch.ifRevisionId(doc._rev);
  return patch.set(values);
};

const sendEmailAtLease = async (
  { client, booking, leaseId, recovery = false, recipient, previouslySuppressed = false },
  message,
  options
) => {
  const prefix = recovery ? "recoveryNotification" : "emailDispatch";
  const firstAttemptField = `${recovery ? `recovery${recipient}` : `emailDispatch${recipient}`}FirstAttemptAt`;
  const current = await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: booking._id });
  const leaseExpiresAt = new Date(current?.[`${prefix}LeaseExpiresAt`] || "").getTime();
  if (!current?._rev || current?.[`${prefix}LeaseId`] !== leaseId || !Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now()) {
    throw Object.assign(new Error("Email dispatch lease changed."), { code: "email_dispatch_lease_changed", status: 409 });
  }
  if (!recovery && !isBookingBlockingStatus(current.status)) return { data: null, error: { code: "booking_inactive" } };

  const firstAttemptAt = current[firstAttemptField] || (
    Number(booking[`${prefix}AttemptCount`] || 0) > 0 &&
    (recovery || (!previouslySuppressed && booking.emailDispatchLastError !== "booking_inactive"))
      ? booking[`${prefix}LastAttemptAt`] || "unknown"
      : new Date().toISOString()
  );
  const age = Date.now() - new Date(firstAttemptAt).getTime();
  if (!Number.isFinite(age) || age < 0 || age >= 24 * 60 * 60 * 1000) {
    logSafeError("Booking email requires delivery review", { code: "email_delivery_unknown", status: 409 });
    return { data: null, error: { code: "email_delivery_unknown" } };
  }

  let attemptPatch = client.patch(current._id).ifRevisionId(current._rev).set({ [firstAttemptField]: firstAttemptAt });
  if (!recovery) {
    attemptPatch = attemptPatch.set({ emailDispatchLastAttemptAt: new Date().toISOString() });
    if (Number(current.emailDispatchAttemptCount || 0) <= Number(booking.emailDispatchAttemptCount || 0)) {
      attemptPatch = attemptPatch.setIfMissing({ emailDispatchAttemptCount: 0 }).inc({ emailDispatchAttemptCount: 1 });
    }
  }
  await attemptPatch.commit();
  const result = await resend.emails.send(message, options);
  if (isIdempotencyPayloadConflict(result)) {
    logSafeError("Booking email requires delivery review", { code: "email_delivery_unknown", status: 409 });
    return { data: null, error: { code: "email_delivery_unknown" } };
  }
  if (!result.error && !String(result.data?.id || "").trim()) {
    return { data: null, error: { code: "email_provider_receipt_missing" } };
  }
  return result;
};

const recordEmailLedgerOutcome = async (params) => {
  try {
    return await completeEmailDispatch(params);
  } catch (error) {
    logSafeError("Email dispatch ledger update failed", error);
    return null;
  }
};

const deliverRecipientEmail = async ({
  client, booking, leaseId, recovery = false, recipient, ledgerEntry,
  message, fallbackKey, errorPrefix, now, nowMs,
}) => {
  try {
    const { data, error } = await sendEmailAtLease(
      { client, booking, leaseId, recovery, recipient, previouslySuppressed: ledgerEntry?.previouslySuppressed },
      message,
      { idempotencyKey: ledgerEntry?.idempotencyKey || fallbackKey }
    );
    if (error) {
      const errorCode = getSafeErrorCode(error, `${errorPrefix}_error`);
      await recordEmailLedgerOutcome({
        client, dispatch: ledgerEntry, leaseId, success: false, errorCode,
        nextAttemptAt: new Date(nowMs + RETRY_DELAY_MS).toISOString(),
      });
      return { sent: false, errorCode };
    }
    await recordEmailLedgerOutcome({
      client, dispatch: ledgerEntry, leaseId, success: true, providerMessageId: data?.id, sentAt: now,
    });
    return { sent: true, providerId: data?.id ? String(data.id) : "" };
  } catch (error) {
    const errorCode = getSafeErrorCode(error, `${errorPrefix}_exception`);
    await recordEmailLedgerOutcome({
      client, dispatch: ledgerEntry, leaseId, success: false, errorCode,
      nextAttemptAt: new Date(nowMs + RETRY_DELAY_MS).toISOString(),
    });
    return { sent: false, errorCode };
  }
};

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);

const emailHtml = ({ logoUrl, siteName, heading, intro, fields, discordInviteUrl = "", discordLabel = "" }) => `
  <div style="margin:0;padding:0;background:#e9edf3;font-family:Arial,Helvetica,sans-serif">
    <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escapeHtml(intro)}</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#e9edf3;padding:32px 12px">
      <tr>
        <td align="center">
          <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px;background:#0f172a;border:1px solid #2a3f5c;border-radius:16px;overflow:hidden;table-layout:fixed">
            <tr>
              <td style="padding:26px 28px 18px;text-align:center;background:#0b1120">
                <img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(siteName)}" height="44" style="height:44px;display:block;margin:0 auto 8px"/>
                <div style="font-weight:700;font-size:16px;color:#7dd3fc;letter-spacing:.4px">${escapeHtml(siteName)}</div>
              </td>
            </tr>
            <tr><td style="height:2px;background:#0ea5e9;font-size:0;line-height:0">&nbsp;</td></tr>
            <tr>
              <td style="padding:28px">
                <h1 style="margin:0 0 10px;font-size:21px;line-height:1.3;color:#a5e8ff">${escapeHtml(heading)}</h1>
                <p style="margin:0 0 18px;font-size:14px;line-height:1.65;color:#cbd5e1">${escapeHtml(intro)}</p>
                ${
                  discordInviteUrl
                    ? `<p style="margin:0 0 22px">
                <a href="${escapeHtml(discordInviteUrl)}" target="_blank" rel="noopener noreferrer"
                   style="display:inline-block;padding:11px 20px;border-radius:8px;background:#38bdf8;color:#0b1120;font-size:14px;font-weight:700;text-decoration:none">
                  ${escapeHtml(
                    discordLabel || "Join the Roo Industries Discord (Required)"
                  )}
                </a>
              </p>`
                    : ""
                }
                <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#0b1120;border:1px solid #24405e;border-radius:10px;table-layout:fixed">
                  <tbody>
                    ${fields
                      .map(
                        (field, index) => `
                      <tr>
                        <td style="padding:11px 16px;font-size:13px;color:#93c5fd;overflow-wrap:anywhere;word-break:break-word${index === 0 ? ";width:40%" : ""}${index === fields.length - 1 ? "" : ";border-bottom:1px solid #16263d"}">${escapeHtml(field.label)}</td>
                        <td style="padding:11px 16px;font-size:13px;font-weight:600;color:#e5f2ff;overflow-wrap:anywhere;word-break:break-word${index === fields.length - 1 ? "" : ";border-bottom:1px solid #16263d"}">${escapeHtml(field.value)}</td>
                      </tr>`
                      )
                      .join("")}
                  </tbody>
                </table>
                <p style="margin:20px 0 0;font-size:12px;line-height:1.6;color:#64748b">This is an automatic email from ${escapeHtml(siteName)}.</p>
              </td>
            </tr>
          </table>
          <div style="max-width:640px;margin:14px auto 0;font-size:11px;color:#8494ab;text-align:center">
            Roo Industries · Precision Performance Engineering
          </div>
        </td>
      </tr>
    </table>
  </div>
`;

const resolveLogoUrl = () => String(process.env.LOGO_URL || DEFAULT_LOGO_URL).trim() || DEFAULT_LOGO_URL;

const buildEmailDispatchState = () => ({
  deliveryEnabled: false,
  deferred: false,
  client: { attempted: false, sent: false, skippedReason: "" },
  owner: { attempted: false, sent: false, skippedReason: "" },
  allSent: true,
});

const formatMoney = (value, currency = "USD") => {
  if (value == null || String(value).trim() === "" || !Number.isFinite(Number(value))) return "-";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency", currency: String(currency || "USD").trim(), useGrouping: false,
    }).format(Number(value));
  } catch {
    return `${Number(value).toFixed(2)} (currency unavailable)`;
  }
};

export const formatRequestedTimeFields = (booking = {}) => {
  const appointment = formatAppointmentTime(
    booking.requestedStartTimeUTC || booking.originalRequestedStartTimeUTC,
    booking.localTimeZone
  );
  if (!appointment) return [{ label: "Time Selected", value: "Unavailable" }];
  return [
    { label: "Requested Date", value: appointment.date },
    { label: "Requested Time", value: appointment.time },
    { label: "Time Zone", value: appointment.timeZone },
  ];
};

const resolveBookingOwnerEmail = async (client) => {
  let owner = String(process.env.OWNER_EMAIL || "").trim();
  try {
    const settings = await client.fetch(`*[_type == "bookingSettings"][0]{ ownerEmail }`);
    const fromSettings = String(settings?.ownerEmail || "").trim();
    if (fromSettings) owner = fromSettings;
  } catch (error) {
    logSafeError("Booking owner email lookup failed", error);
  }
  return owner;
};

const BOOKING_EMAIL_PROJECTION = `{
  _id, _rev, backendOwner, cutoverGeneration, status, discord, email, payerEmail, specs, mainGame, message,
  packageTitle, packagePrice, referralCode, discountPercent, discountAmount, grossAmount, netAmount, currency,
  paymentProvider, paymentRecordId, dodoCheckoutSessionId, dodoPaymentId, paypalOrderId, razorpayOrderId,
  razorpayPaymentId, couponCode, couponDiscountPercent, couponDiscountAmount, couponDiscountType, couponDiscountValue,
  hostDate, hostTime, hostTimeZone, startTimeUTC, localTimeZone, displayDate, displayTime,
  emailDispatchDeferred, emailDispatchStatus, emailDispatchQueuedAt, emailDispatchLastAttemptAt,
  emailDispatchClientFirstAttemptAt, emailDispatchOwnerFirstAttemptAt, emailDispatchLastError,
  emailDispatchAttemptCount, emailDispatchNextAttemptAt, emailDispatchLeaseId, emailDispatchLeaseExpiresAt,
  emailDispatchClientSentAt, emailDispatchOwnerSentAt, emailDispatchClientProviderId, emailDispatchOwnerProviderId
}`;

export const getBookingForEmailDispatch = async ({ bookingId, client = writeClient }) => {
  const normalizedBookingId = String(bookingId || "").trim();
  if (!normalizedBookingId) return null;
  const booking = await client.fetch(`*[_type == "booking" && _id == $id][0]${BOOKING_EMAIL_PROJECTION}`, { id: normalizedBookingId });
  if (!booking?.paymentRecordId || !["dodo", "paypal", "razorpay"].includes(booking.paymentProvider)) return booking;
  try {
    const payment = await getPaymentRecordById(client, booking.paymentRecordId);
    const orderId = booking.paymentProvider === "dodo"
      ? booking.dodoCheckoutSessionId
      : booking.paymentProvider === "paypal" ? booking.paypalOrderId : booking.razorpayOrderId;
    const paymentId = booking.paymentProvider === "dodo" ? booking.dodoPaymentId : booking.razorpayPaymentId;
    if (
      payment?._id !== booking.paymentRecordId || payment.provider !== booking.paymentProvider ||
      payment.verificationState !== "server_verified" || (payment.bookingId && payment.bookingId !== booking._id) ||
      !orderId || payment.providerOrderId !== orderId || !payment.providerPaymentId ||
      (booking.paymentProvider !== "paypal" && !paymentId) || (paymentId && payment.providerPaymentId !== paymentId)
    ) return booking;
    const currency = booking.paymentProvider === "dodo" ? payment.providerPublicData?.currency : payment.pricingSnapshot?.currency;
    if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return booking;
    const amountInSubunits = booking.paymentProvider === "dodo"
      ? payment.providerPublicData?.totalAmount
      : parseMoneySubunits(payment.pricingSnapshot?.netAmount, currency);
    if (!Number.isSafeInteger(amountInSubunits) || amountInSubunits <= 0) return booking;
    return { ...booking, capturedPayment: { amount: amountInSubunits / toSubunits(1, currency), currency } };
  } catch (error) {
    logSafeError("Booking captured payment lookup failed", error);
    return booking;
  }
};

export const buildDeferredEmailDispatch = ({ booking = {} }) => {
  const dispatch = buildEmailDispatchState();
  dispatch.deliveryEnabled = hasEmailDeliveryConfig();
  dispatch.deferred = true;
  dispatch.client.sent = Boolean(booking.emailDispatchClientSentAt);
  dispatch.owner.sent = Boolean(booking.emailDispatchOwnerSentAt);
  const unsentReason = dispatch.deliveryEnabled ? "deferred_until_confirmation" : "delivery_disabled";
  dispatch.client.skippedReason = dispatch.client.sent ? "already_sent" : unsentReason;
  dispatch.owner.skippedReason = dispatch.owner.sent ? "already_sent" : unsentReason;
  dispatch.allSent = dispatch.client.sent && dispatch.owner.sent;
  return dispatch;
};

const buildBookingFieldGroups = (booking = {}) => {
  const siteName = process.env.SITE_NAME || "Roo Industries";
  const logoUrl = resolveLogoUrl();
  const appointment = formatAppointmentTime(booking.startTimeUTC, booking.localTimeZone);
  const hostAppointment = formatAppointmentTime(booking.startTimeUTC, OWNER_TZ_NAME);
  const hasNetAmount =
    ["number", "string"].includes(typeof booking.netAmount) &&
    String(booking.netAmount).trim() !== "" && Number.isFinite(Number(booking.netAmount));
  const currency = booking.currency || "USD";
  const priceDisplay = formatMoney(hasNetAmount ? booking.netAmount : booking.grossAmount, currency);
  const discountPercentValue = Number(booking.discountPercent || 0);
  const discountAmountValue = Number(booking.discountAmount || 0);
  const couponPercentValue = Number(booking.couponDiscountPercent || 0);
  const couponAmountValue = Number(booking.couponDiscountAmount || 0);
  const couponType = String(booking.couponDiscountType || "").trim().toLowerCase();
  const couponValue = Number(booking.couponDiscountValue || 0);
  const couponSuffix = hasNetAmount && (couponPercentValue > 0 || couponAmountValue > 0)
    ? couponType === "fixed"
      ? ` (${formatMoney(couponValue || couponAmountValue, currency)} off - ${formatMoney(couponAmountValue, currency)})`
      : ` (${couponPercentValue}% - ${formatMoney(couponAmountValue, currency)})`
    : "";
  const sharedCoreFields = [
    { label: "Package", value: `${booking.packageTitle || "-"}` },
    {
      label: "Price",
      value: hasNetAmount && Number(booking.netAmount) < Number(booking.grossAmount || 0)
        ? `${formatMoney(booking.netAmount, currency)} (was ${formatMoney(booking.grossAmount, currency)})`
        : priceDisplay !== "-" ? priceDisplay : booking.packagePrice || "-",
    },
    ...(booking.capturedPayment ? [{
      label: "Amount paid",
      value: `${formatMoney(booking.capturedPayment.amount, booking.capturedPayment.currency)} ${booking.capturedPayment.currency}`,
    }] : []),
    { label: "Discord", value: booking.discord || "-" },
    { label: "Email", value: booking.email || booking.payerEmail || "-" },
    { label: "Main Game", value: booking.mainGame || "-" },
    { label: "PC Specs", value: booking.specs || "-" },
    { label: "Notes", value: booking.message || "-" },
    { label: "Referral Code", value: String(booking.referralCode || "").trim() || "-" },
    { label: "Coupon Code", value: booking.couponCode ? `${booking.couponCode}${couponSuffix}` : "-" },
    { label: "Order ID", value: booking._id || "-" },
  ];
  const ownerDiscountFields = hasNetAmount && (discountPercentValue > 0 || discountAmountValue > 0)
    ? [{ label: "Discount", value: `${discountPercentValue}% (${formatMoney(discountAmountValue, currency)})` }]
    : [];
  const clientFields = [
    { label: "Date", value: appointment?.date || "Unavailable" },
    { label: "Time", value: appointment?.time || "Unavailable" },
    { label: "Time Zone", value: appointment?.timeZone || "Unavailable" },
    ...sharedCoreFields,
  ];
  const ownerFields = [
    { label: "Client Date", value: appointment?.date || "Unavailable" },
    { label: "Client Time", value: appointment?.time || "Unavailable" },
    { label: "Client Time Zone", value: appointment?.timeZone || "Unavailable" },
    { label: "Date", value: hostAppointment?.shortDate || "Unavailable" },
    { label: "Time", value: hostAppointment?.time || "Unavailable" },
    { label: "Time Zone", value: hostAppointment?.timeZone || "Unavailable" },
    ...ownerDiscountFields,
    ...sharedCoreFields,
  ];
  return {
    siteName,
    logoUrl,
    bookingRef: String(booking._id || "").slice(-6).toUpperCase() || "BOOKING",
    clientFields,
    ownerFields,
    ownerScheduleLabel: hostAppointment ? `${hostAppointment.shortDate} ${hostAppointment.time}` : "Unavailable",
  };
};

const syncLedgerReceipts = (patchValues, existing, ledger, fields, now) => {
  for (const [sentField, providerField, entry] of fields) {
    if (!existing[sentField] && entry?.sent) {
      patchValues[sentField] = entry.sentAt || now;
      if (entry.providerMessageId) patchValues[providerField] = entry.providerMessageId;
    }
  }
};

const suppressBookingConfirmation = async ({ client, booking }) => {
  const leaseId = crypto.randomUUID();
  const recipientTypes = booking.emailDispatchLastError === "booking_inactive"
    ? [["customer", "Client"], ["owner", "Owner"]].filter(([, name]) => !booking[`emailDispatch${name}SentAt`]).map(([t]) => t)
    : ["customer", "owner"];
  const ledger = booking.emailDispatchLastError === "booking_inactive"
    ? await readTerminalBookingEmailDispatches({ client, bookingId: booking._id, recipientTypes })
    : await claimEmailDispatchPair({ client, bookingId: booking._id, dispatchKind: "booking_confirmation", leaseId, recipientTypes });
  const dispatch = buildEmailDispatchState();
  dispatch.deliveryEnabled = hasEmailDeliveryConfig();
  for (const [name, entry, sentAt] of [
    ["client", ledger?.customer, booking.emailDispatchClientSentAt],
    ["owner", ledger?.owner, booking.emailDispatchOwnerSentAt],
  ]) {
    dispatch[name].sent = Boolean(sentAt) || entry?.sent === true;
    dispatch[name].skippedReason = dispatch[name].sent
      ? "already_sent"
      : entry?.historicalUnknown ? "historical_delivery_unknown" : "booking_inactive";
    if (entry?.claimed) {
      await recordEmailLedgerOutcome({ client, dispatch: entry, leaseId, success: false, errorCode: "booking_inactive" });
    }
  }
  dispatch.allSent = false;
  const deliveryUnknown = isEmailDeliveryUnknown({ ...dispatch, ledger });
  dispatch.suppressed = !deliveryUnknown;
  const current = await getBookingForEmailDispatch({ client, bookingId: booking._id });
  if (current?._rev && !isBookingBlockingStatus(current.status)) {
    const receipts = {};
    for (const [name, entry] of [["Client", ledger?.customer], ["Owner", ledger?.owner]]) {
      if (entry?.sent) {
        if (!current[`emailDispatch${name}SentAt`]) receipts[`emailDispatch${name}SentAt`] = entry.sentAt || new Date().toISOString();
        if (!current[`emailDispatch${name}ProviderId`] && entry.providerMessageId) {
          receipts[`emailDispatch${name}ProviderId`] = entry.providerMessageId;
        }
      }
    }
    const values = {
      ...receipts,
      emailDispatchStatus: deliveryUnknown
        ? "delivery_unknown"
        : dispatch.client.sent && dispatch.owner.sent ? "sent" : dispatch.client.sent || dispatch.owner.sent ? "partial" : "failed",
      emailDispatchLastError: deliveryUnknown ? "email_delivery_unknown" : "booking_inactive",
      emailDispatchDeferred: false, emailDispatchNextAttemptAt: "",
      emailDispatchLeaseId: "", emailDispatchLeaseExpiresAt: "",
    };
    if (Object.entries(values).some(([key, value]) => current[key] !== value)) {
      await client.patch(current._id).ifRevisionId(current._rev).set(values).commit();
    }
  }
  return {
    httpStatus: deliveryUnknown ? 503 : 409,
    body: {
      ok: false, bookingId: booking._id, retryable: false, deliveryUnknown,
      ...(deliveryUnknown ? {} : { code: "booking_inactive" }), emailDispatch: dispatch,
    },
  };
};

const inProgressConfirmationResponse = (booking) => ({
  httpStatus: 202,
  body: {
    ok: true, bookingId: booking._id, retryable: true,
    emailDispatch: { ...buildDeferredEmailDispatch({ booking }), skippedReason: "dispatch_in_progress" },
  },
});

export const sendBookingEmailsForBooking = async ({ bookingId, client = writeClient }) => {
  const resolvedBooking = await getBookingForEmailDispatch({ bookingId, client });
  if (!resolvedBooking?._id) return { httpStatus: 404, body: { ok: false, error: "Booking not found." } };
  if (!resolvedBooking._rev) {
    logSafeError("Booking email source revision missing", { code: "email_revision_missing", status: 409 });
    return { httpStatus: 409, body: { ok: false, retryable: false, error: "Booking source revision is missing." } };
  }

  if (
    isEmailDeliveryUnknown({ status: resolvedBooking.emailDispatchStatus }) &&
    !(resolvedBooking.emailDispatchClientSentAt && resolvedBooking.emailDispatchOwnerSentAt)
  ) {
    if (
      resolvedBooking.emailDispatchNextAttemptAt || resolvedBooking.emailDispatchLeaseId ||
      resolvedBooking.emailDispatchLeaseExpiresAt || resolvedBooking.emailDispatchStatus !== "delivery_unknown"
    ) {
      await client.patch(resolvedBooking._id).ifRevisionId(resolvedBooking._rev).set({
        emailDispatchStatus: "delivery_unknown", emailDispatchNextAttemptAt: "",
        emailDispatchLeaseId: "", emailDispatchLeaseExpiresAt: "",
      }).commit();
    }
    const dispatch = buildDeferredEmailDispatch({ booking: resolvedBooking });
    if (!dispatch.client.sent) dispatch.client.skippedReason = "historical_delivery_unknown";
    if (!dispatch.owner.sent) dispatch.owner.skippedReason = "historical_delivery_unknown";
    return {
      httpStatus: 503,
      body: { ok: false, bookingId: resolvedBooking._id, retryable: false, deliveryUnknown: true, emailDispatch: dispatch },
    };
  }
  if (!isBookingBlockingStatus(resolvedBooking.status)) {
    return suppressBookingConfirmation({ client, booking: resolvedBooking });
  }

  const dispatch = buildEmailDispatchState();
  dispatch.deliveryEnabled = Boolean(String(process.env.FROM_EMAIL || "").trim() && resend);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const existingLeaseExpiresAt = new Date(resolvedBooking.emailDispatchLeaseExpiresAt || "").getTime();
  if (resolvedBooking.emailDispatchLeaseId && Number.isFinite(existingLeaseExpiresAt) && existingLeaseExpiresAt > nowMs) {
    return inProgressConfirmationResponse(resolvedBooking);
  }

  const leaseId = crypto.randomUUID();
  try {
    await patchIfRevision(client, resolvedBooking, {
      emailDispatchLeaseId: leaseId,
      emailDispatchLeaseExpiresAt: new Date(nowMs + LEASE_TTL_MS).toISOString(),
    }).commit();
  } catch (error) {
    if (Number(error?.statusCode || error?.status || 0) === 409) return inProgressConfirmationResponse(resolvedBooking);
    throw error;
  }

  let ledger = null;
  try {
    ledger = await claimEmailDispatchPair({ client, bookingId: resolvedBooking._id, dispatchKind: "booking_confirmation", leaseId });
  } catch (error) {
    logSafeError("Booking email ledger lease failed", error);
    await client.patch(resolvedBooking._id).set({
      emailDispatchStatus: "retry", emailDispatchLastError: "email_ledger_unavailable",
      emailDispatchLeaseId: "", emailDispatchLeaseExpiresAt: "",
      emailDispatchNextAttemptAt: new Date(nowMs + RETRY_DELAY_MS).toISOString(),
    }).commit().catch(() => null);
    return {
      httpStatus: 503,
      body: {
        ok: false, bookingId: resolvedBooking._id, retryable: true, code: "email_ledger_unavailable",
        error: "Booking confirmation is saved and will retry shortly.",
        emailDispatch: buildDeferredEmailDispatch({ booking: resolvedBooking }),
      },
    };
  }
  if (ledger?.customer?.inProgress || ledger?.owner?.inProgress) {
    await client.patch(resolvedBooking._id).set({ emailDispatchLeaseId: "", emailDispatchLeaseExpiresAt: "" }).commit().catch(() => null);
    return inProgressConfirmationResponse(resolvedBooking);
  }

  const patchValues = { emailDispatchLastError: "" };
  const owner = await resolveBookingOwnerEmail(client);
  const { siteName, logoUrl, bookingRef, clientFields, ownerFields, ownerScheduleLabel } = buildBookingFieldGroups(resolvedBooking);
  const from = process.env.FROM_EMAIL;
  const clientRecipient = String(resolvedBooking.email || resolvedBooking.payerEmail || "").trim();
  const clientAlreadySent = Boolean(resolvedBooking.emailDispatchClientSentAt) || ledger?.customer?.sent === true;
  const ownerAlreadySent = Boolean(resolvedBooking.emailDispatchOwnerSentAt) || ledger?.owner?.sent === true;
  syncLedgerReceipts(patchValues, resolvedBooking, ledger, [
    ["emailDispatchClientSentAt", "emailDispatchClientProviderId", ledger?.customer],
    ["emailDispatchOwnerSentAt", "emailDispatchOwnerProviderId", ledger?.owner],
  ], now);

  if (!dispatch.deliveryEnabled) {
    dispatch.deferred = Boolean(resolvedBooking.emailDispatchDeferred);
    dispatch.client.sent = clientAlreadySent;
    dispatch.owner.sent = ownerAlreadySent;
    const reasonFor = (alreadySent, entry) =>
      alreadySent ? "already_sent" : entry?.inactive ? "booking_inactive" : entry?.historicalUnknown ? "historical_delivery_unknown" : "delivery_disabled";
    dispatch.client.skippedReason = reasonFor(clientAlreadySent, ledger?.customer);
    dispatch.owner.skippedReason = reasonFor(ownerAlreadySent, ledger?.owner);
    dispatch.allSent = dispatch.client.sent && dispatch.owner.sent;
    const deliveryUnknown = isEmailDeliveryUnknown({ ...dispatch, ledger });
    const bookingInactive = dispatch.client.skippedReason === "booking_inactive" || dispatch.owner.skippedReason === "booking_inactive";
    Object.assign(patchValues, {
      emailDispatchStatus: deliveryUnknown ? "delivery_unknown" : dispatch.allSent ? "sent" : bookingInactive ? "failed" : "delivery_disabled",
      ...(bookingInactive ? { emailDispatchLastError: "booking_inactive" } : {}),
      emailDispatchDeferred: false, emailDispatchLeaseId: "", emailDispatchLeaseExpiresAt: "",
      emailDispatchNextAttemptAt: dispatch.allSent || deliveryUnknown || bookingInactive ? "" : new Date(nowMs + RETRY_DELAY_MS).toISOString(),
    });
    await client.patch(resolvedBooking._id).set(patchValues).commit();
    return {
      httpStatus: dispatch.allSent ? 200 : bookingInactive ? 409 : 503,
      body: {
        ok: dispatch.allSent, bookingId: resolvedBooking._id,
        retryable: !dispatch.allSent && !deliveryUnknown && !bookingInactive,
        ...(bookingInactive ? { code: "booking_inactive" } : {}),
        deliveryUnknown, emailDispatch: dispatch,
      },
    };
  }

  const recipientPlans = [
    {
      slot: dispatch.client, alreadySent: clientAlreadySent, entry: ledger?.customer,
      address: clientRecipient, missingReason: "missing_client_recipient",
      recipient: "Client", sentField: "emailDispatchClientSentAt", providerField: "emailDispatchClientProviderId",
      fallbackKey: `booking-${resolvedBooking._id}-client`, errorPrefix: "resend_client",
      message: {
        from,
        to: clientRecipient,
        subject: `Your ${siteName} booking`,
        html: emailHtml({
          logoUrl, siteName, heading: "Booking Received",
          intro: "To continue with your booking, please join the Roo Industries Discord using the button below. I'll contact you there (or by email if needed) to confirm your time and details.",
          fields: clientFields, discordInviteUrl: DISCORD_INVITE_URL,
        }),
      },
    },
    {
      slot: dispatch.owner, alreadySent: ownerAlreadySent, entry: ledger?.owner,
      address: owner, missingReason: "missing_owner_recipient",
      recipient: "Owner", sentField: "emailDispatchOwnerSentAt", providerField: "emailDispatchOwnerProviderId",
      fallbackKey: `booking-${resolvedBooking._id}-owner`, errorPrefix: "resend_owner",
      message: {
        from,
        to: owner,
        subject: `New booking ${bookingRef} - ${String(resolvedBooking.packageTitle || "").trim() || "Unknown package"} (${ownerScheduleLabel})`,
        html: emailHtml({
          logoUrl, siteName, heading: "New Booking Received", intro: "A new booking was submitted:", fields: ownerFields,
        }),
      },
    },
  ];

  for (const plan of recipientPlans) {
    if (plan.alreadySent) { plan.slot.sent = true; plan.slot.skippedReason = "already_sent"; continue; }
    if (plan.entry?.historicalUnknown) { plan.slot.skippedReason = "historical_delivery_unknown"; continue; }
    if (plan.entry?.inactive) { plan.slot.skippedReason = "booking_inactive"; continue; }
    if (ledger && !plan.entry?.claimed) { plan.slot.skippedReason = "dispatch_in_progress"; continue; }
    if (!plan.address) { plan.slot.skippedReason = plan.missingReason; continue; }
    plan.slot.attempted = true;
    const result = await deliverRecipientEmail({
      client, booking: resolvedBooking, leaseId, recipient: plan.recipient, ledgerEntry: plan.entry,
      message: plan.message, fallbackKey: plan.fallbackKey, errorPrefix: plan.errorPrefix, now, nowMs,
    });
    if (result.sent) {
      plan.slot.sent = true;
      patchValues[plan.sentField] = now;
      if (result.providerId) patchValues[plan.providerField] = result.providerId;
    } else {
      plan.slot.skippedReason = result.errorCode;
      if (result.errorCode === "booking_inactive") plan.slot.attempted = false;
    }
  }

  const lastErrors = [dispatch.client.skippedReason, dispatch.owner.skippedReason]
    .filter((reason) => reason && reason !== "already_sent").join(" | ");
  dispatch.allSent = dispatch.client.sent && dispatch.owner.sent;
  dispatch.deferred = false;
  const deliveryUnknown = isEmailDeliveryUnknown({ ...dispatch, ledger });
  const bookingInactive = dispatch.client.skippedReason === "booking_inactive" || dispatch.owner.skippedReason === "booking_inactive";
  Object.assign(patchValues, {
    emailDispatchStatus: deliveryUnknown ? "delivery_unknown" : dispatch.allSent ? "sent" : dispatch.client.sent || dispatch.owner.sent ? "partial" : "failed",
    emailDispatchDeferred: false,
    emailDispatchLastError: bookingInactive ? "booking_inactive" : lastErrors,
    emailDispatchLeaseId: "", emailDispatchLeaseExpiresAt: "",
    emailDispatchNextAttemptAt: dispatch.allSent || deliveryUnknown || bookingInactive ? "" : new Date(nowMs + RETRY_DELAY_MS).toISOString(),
  });

  const latestBooking = await getBookingForEmailDispatch({ bookingId: resolvedBooking._id, client });
  if (!latestBooking?._id) return { httpStatus: 404, body: { ok: false, error: "Booking not found." } };
  if (!isBookingBlockingStatus(latestBooking.status)) return suppressBookingConfirmation({ client, booking: latestBooking });
  if (!latestBooking.emailDispatchLeaseId || latestBooking.emailDispatchLeaseId === leaseId) {
    await patchIfRevision(client, latestBooking, patchValues).commit();
  }
  return {
    httpStatus: dispatch.allSent ? 200 : bookingInactive ? 409 : 503,
    body: {
      ok: dispatch.allSent, bookingId: resolvedBooking._id,
      retryable: !dispatch.allSent && !deliveryUnknown && !bookingInactive,
      ...(bookingInactive ? { code: "booking_inactive" } : {}),
      deliveryUnknown, emailDispatch: dispatch,
    },
  };
};

export const reconcileBookingEmailDispatches = async ({
  client = writeClient, now = new Date().toISOString(), limit = 20,
} = {}) => {
  const ledgerBookingIds = await listEmailDispatchRecoveryBookingIds({
    client, dispatchKind: "booking_confirmation", now, limit: 100,
  });
  const summary = { scanned: 0, sent: 0, pending: 0 };
  const onUnreadable = (error) => {
    summary.pending += 1;
    logSafeError("Booking email recovery could not read a booking", error);
  };
  const readLedgerBookings = async () => {
    const found = [];
    for await (const { document, error } of client.documentBatches({ documentType: "booking", ids: ledgerBookingIds })) {
      if (document) found.push(document);
      else onUnreadable(error);
    }
    return found;
  };
  const bookings = Array.isArray(ledgerBookingIds)
    ? await readLedgerBookings()
    : await client.fetch(
        `*[_type == "booking"
          && emailDispatchStatus in ["partial", "failed", "retry"]
          && (!defined(emailDispatchNextAttemptAt) || emailDispatchNextAttemptAt == "" || emailDispatchNextAttemptAt <= $now)
          && (!defined(emailDispatchClientSentAt) || !defined(emailDispatchOwnerSentAt))
        ] | order(emailDispatchNextAttemptAt asc, _updatedAt asc)[0...20]{...}`,
        { now }
      );
  const byId = new Map((Array.isArray(bookings) ? bookings : []).map((b) => [b?._id, b]));
  const ordered = Array.isArray(ledgerBookingIds)
    ? ledgerBookingIds.map((id) => byId.get(id)).filter(Boolean)
    : Array.isArray(bookings) ? bookings : [];
  const eligible = (await Promise.all(ordered.map(async (booking) => {
    if (isBookingBlockingStatus(booking.status) || booking.emailDispatchLastError !== "booking_inactive") return booking;
    if (!Array.isArray(ledgerBookingIds)) return null;
    const recipientTypes = [["customer", "Client"], ["owner", "Owner"]]
      .filter(([, name]) => !booking[`emailDispatch${name}SentAt`]).map(([t]) => t);
    const ledger = await readTerminalBookingEmailDispatches({ client, bookingId: booking._id, recipientTypes });
    return Object.values(ledger || {}).some((entry) => entry?.sent) ? booking : null;
  }))).filter(Boolean);
  if (ledgerBookingIds?.length === 100 && eligible.length < Math.min(20, Number(limit) || 20)) {
    const additional = await client.fetch(
      `*[_type == "booking"
        && emailDispatchStatus in ["partial", "failed", "retry"]
        && emailDispatchLastError != "booking_inactive"
        && (!defined(emailDispatchNextAttemptAt) || emailDispatchNextAttemptAt == "" || emailDispatchNextAttemptAt <= $now)
        && (!defined(emailDispatchClientSentAt) || !defined(emailDispatchOwnerSentAt))
      ] | order(emailDispatchNextAttemptAt asc, _updatedAt asc)[0...20]{...}`,
      { now }
    ).catch((error) => {
      if (!isPayloadBudgetError(error)) throw error;
      logSafeError("Additional booking email recovery read failed", error);
    });
    for (const booking of additional || []) {
      if (!ledgerBookingIds.includes(booking._id)) eligible.push(booking);
    }
  }
  for (const booking of eligible) {
    if (summary.scanned >= Math.max(1, Math.min(20, Number(limit) || 20))) break;
    let result;
    try {
      assertPayloadBudget([booking]);
      summary.scanned += 1;
      result = await sendBookingEmailsForBooking({ bookingId: booking._id, booking, client });
    } catch (error) {
      if (!isPayloadBudgetError(error)) throw error;
      onUnreadable(error);
      continue;
    }
    if (result?.body?.emailDispatch?.allSent === true) summary.sent += 1;
    else summary.pending += 1;
  }
  return summary;
};

export const dispatchRescheduleNotifications = async ({ client = writeClient, bookingId, booking = null }) => {
  const recoveryBooking = booking?._id === bookingId
    ? booking
    : await client.fetch(`*[_type == "booking" && _id == $id][0]{...}`, { id: bookingId });
  if (!recoveryBooking?._id) return { ok: false, notificationRequired: true, reason: "booking_missing" };
  if (recoveryBooking.recoveryClientNotifiedAt && recoveryBooking.recoveryOwnerNotifiedAt) {
    return { ok: true, notificationRequired: false, idempotent: true, bookingId: recoveryBooking._id };
  }
  if (!recoveryBooking._rev) {
    logSafeError("Booking email source revision missing", { code: "email_revision_missing", status: 409 });
    return { ok: false, notificationRequired: true, reason: "email_revision_missing" };
  }
  if (isEmailDeliveryUnknown({ status: recoveryBooking.recoveryNotificationStatus })) {
    if (
      recoveryBooking.recoveryNotificationNextAttemptAt || recoveryBooking.recoveryNotificationLeaseId ||
      recoveryBooking.recoveryNotificationLeaseExpiresAt || recoveryBooking.recoveryNotificationStatus !== "delivery_unknown"
    ) {
      await client.patch(recoveryBooking._id).ifRevisionId(recoveryBooking._rev).set({
        recoveryNotificationStatus: "delivery_unknown", recoveryNotificationNextAttemptAt: "",
        recoveryNotificationLeaseId: "", recoveryNotificationLeaseExpiresAt: "",
      }).commit();
    }
    return {
      ok: false, bookingId: recoveryBooking._id, notificationRequired: false,
      status: "delivery_unknown", retryable: false, deliveryUnknown: true, errors: ["historical_delivery_unknown"],
    };
  }

  const nowMs = Date.now();
  const leaseExpiry = new Date(recoveryBooking.recoveryNotificationLeaseExpiresAt || "").getTime();
  const inProgress = () => ({ ok: true, notificationRequired: true, inProgress: true, bookingId: recoveryBooking._id });
  if (recoveryBooking.recoveryNotificationLeaseId && Number.isFinite(leaseExpiry) && leaseExpiry > nowMs) return inProgress();

  const leaseId = crypto.randomUUID();
  const now = new Date(nowMs).toISOString();
  try {
    await patchIfRevision(client, recoveryBooking, {
      recoveryNotificationLeaseId: leaseId,
      recoveryNotificationLeaseExpiresAt: new Date(nowMs + LEASE_TTL_MS).toISOString(),
      recoveryNotificationLastAttemptAt: now,
    }).setIfMissing({ recoveryNotificationAttemptCount: 0 }).inc({ recoveryNotificationAttemptCount: 1 }).commit();
  } catch (error) {
    if (Number(error?.statusCode || error?.status || 0) === 409) return inProgress();
    throw error;
  }

  let recoveryLedger = null;
  try {
    recoveryLedger = await claimEmailDispatchPair({ client, bookingId: recoveryBooking._id, dispatchKind: "reschedule", leaseId });
  } catch (error) {
    logSafeError("Reschedule email ledger lease failed", error);
    await client.patch(recoveryBooking._id).set({
      recoveryNotificationStatus: "pending", recoveryNotificationLastError: "email_ledger_unavailable",
      recoveryNotificationLeaseId: "", recoveryNotificationLeaseExpiresAt: "",
      recoveryNotificationNextAttemptAt: new Date(nowMs + RETRY_DELAY_MS).toISOString(),
    }).commit().catch(() => null);
    return { ok: false, bookingId: recoveryBooking._id, notificationRequired: true, reason: "email_ledger_unavailable" };
  }
  if (recoveryLedger?.customer?.inProgress || recoveryLedger?.owner?.inProgress) {
    await client.patch(recoveryBooking._id).set({ recoveryNotificationLeaseId: "", recoveryNotificationLeaseExpiresAt: "" }).commit().catch(() => null);
    return inProgress();
  }

  const owner = await resolveBookingOwnerEmail(client);
  const customer = String(recoveryBooking.email || recoveryBooking.payerEmail || "").trim();
  const siteName = process.env.SITE_NAME || "Roo Industries";
  const from = String(process.env.FROM_EMAIL || "").trim();
  const amount = formatMoney(
    recoveryBooking.dodoTotalAmount ?? recoveryBooking.netAmount ?? recoveryBooking.grossAmount,
    recoveryBooking.currency
  );
  const fields = [
    { label: "Order ID", value: recoveryBooking._id },
    { label: "Package", value: recoveryBooking.packageTitle || "-" },
    { label: "Paid Amount", value: amount },
    ...formatRequestedTimeFields(recoveryBooking),
  ];
  const hostAppointment = formatAppointmentTime(
    recoveryBooking.requestedStartTimeUTC || recoveryBooking.originalRequestedStartTimeUTC,
    OWNER_TZ_NAME
  );
  const ownerScheduleLabel = hostAppointment ? `${hostAppointment.shortDate} ${hostAppointment.time}` : "Unavailable";
  const patchValues = {
    recoveryNotificationLeaseId: "", recoveryNotificationLeaseExpiresAt: "", recoveryNotificationLastAttemptAt: now,
  };
  const errors = [];
  const clientAlreadyNotified = Boolean(recoveryBooking.recoveryClientNotifiedAt) || recoveryLedger?.customer?.sent === true;
  const ownerAlreadyNotified = Boolean(recoveryBooking.recoveryOwnerNotifiedAt) || recoveryLedger?.owner?.sent === true;
  syncLedgerReceipts(patchValues, recoveryBooking, recoveryLedger, [
    ["recoveryClientNotifiedAt", "recoveryClientProviderId", recoveryLedger?.customer],
    ["recoveryOwnerNotifiedAt", "recoveryOwnerProviderId", recoveryLedger?.owner],
  ], now);

  if (!from || !resend) {
    errors.push("delivery_disabled");
  } else {
    const recoveryPlans = [
      {
        alreadySent: clientAlreadyNotified, entry: recoveryLedger?.customer, address: customer,
        missingReason: "missing_client_recipient", recipient: "Client",
        sentField: "recoveryClientNotifiedAt", providerField: "recoveryClientProviderId",
        fallbackKey: `booking-${recoveryBooking._id}-reschedule-client`, errorPrefix: "reschedule_client",
        message: {
          from, to: customer, subject: `We need to reschedule your ${siteName} booking`,
          html: emailHtml({
            logoUrl: resolveLogoUrl(), siteName, heading: "We need to reschedule your booking",
            intro: "Your payment went through, but we couldn't confirm the time you selected. Reply to this email or join the Roo Industries Discord and we'll arrange another time. You won't be charged again.",
            fields, discordInviteUrl: DISCORD_INVITE_URL, discordLabel: "Open the Roo Industries Discord",
          }),
        },
      },
      {
        alreadySent: ownerAlreadyNotified, entry: recoveryLedger?.owner, address: owner,
        missingReason: "missing_owner_recipient", recipient: "Owner",
        sentField: "recoveryOwnerNotifiedAt", providerField: "recoveryOwnerProviderId",
        fallbackKey: `booking-${recoveryBooking._id}-reschedule-owner`, errorPrefix: "reschedule_owner",
        message: {
          from, to: owner, subject: `Paid booking requires reschedule - ${recoveryBooking._id} (${ownerScheduleLabel})`,
          html: emailHtml({
            logoUrl: resolveLogoUrl(), siteName, heading: "Captured payment requires manual rescheduling",
            intro: "The payment was captured, but the original booking slot could not be reconstructed or is no longer available. Contact the customer and assign a new time.",
            fields: [
              ...fields,
              { label: "Host Date", value: hostAppointment?.shortDate || "Unavailable" },
              { label: "Host Time", value: hostAppointment?.time || "Unavailable" },
              { label: "Host Time Zone", value: hostAppointment?.timeZone || "Unavailable" },
              { label: "Customer Email", value: customer || "Unavailable" },
              { label: "Recovery Reason", value: recoveryBooking.recoveryReason || "Unavailable" },
            ],
          }),
        },
      },
    ];
    for (const plan of recoveryPlans) {
      if (plan.alreadySent) continue;
      if (plan.entry?.historicalUnknown) { errors.push("historical_delivery_unknown"); continue; }
      if (recoveryLedger && !plan.entry?.claimed) { errors.push("dispatch_in_progress"); continue; }
      if (!plan.address) { errors.push(plan.missingReason); continue; }
      const result = await deliverRecipientEmail({
        client, booking: recoveryBooking, leaseId, recovery: true, recipient: plan.recipient,
        ledgerEntry: plan.entry, message: plan.message, fallbackKey: plan.fallbackKey, errorPrefix: plan.errorPrefix, now, nowMs,
      });
      if (result.sent) {
        patchValues[plan.sentField] = now;
        if (result.providerId) patchValues[plan.providerField] = result.providerId;
      } else {
        errors.push(result.errorCode);
      }
    }
  }

  const clientSent = clientAlreadyNotified || Boolean(patchValues.recoveryClientNotifiedAt);
  const ownerSent = ownerAlreadyNotified || Boolean(patchValues.recoveryOwnerNotifiedAt);
  const allSent = clientSent && ownerSent;
  const deliveryUnknown = isEmailDeliveryUnknown({ errors, ledger: recoveryLedger });
  patchValues.recoveryNotificationStatus = deliveryUnknown ? "delivery_unknown" : allSent ? "sent" : clientSent || ownerSent ? "partial" : "pending";
  patchValues.recoveryNotificationLastError = errors.join(" | ");
  patchValues.recoveryNotificationNextAttemptAt = allSent || deliveryUnknown ? "" : new Date(nowMs + RETRY_DELAY_MS).toISOString();

  const latest = await client.fetch(
    `*[_type == "booking" && _id == $id][0]{_id,_rev,recoveryNotificationLeaseId}`,
    { id: recoveryBooking._id }
  );
  if (!latest?.recoveryNotificationLeaseId || latest.recoveryNotificationLeaseId === leaseId) {
    await patchIfRevision(client, latest || recoveryBooking, patchValues).commit();
  }
  const recoveryCase = await client.fetch(
    `*[_type == "bookingRecoveryCase" && bookingId == $bookingId][0]{_id,_rev}`,
    { bookingId: recoveryBooking._id }
  );
  if (recoveryCase?._id) {
    await patchIfRevision(client, recoveryCase, {
      notificationStatus: patchValues.recoveryNotificationStatus,
      ...(allSent ? { notifiedAt: now, status: "notified" } : {}),
    }).commit().catch(() => null);
  }
  return {
    ok: allSent, bookingId: recoveryBooking._id,
    notificationRequired: !allSent && !deliveryUnknown,
    retryable: !allSent && !deliveryUnknown,
    deliveryUnknown, status: patchValues.recoveryNotificationStatus, errors,
  };
};
