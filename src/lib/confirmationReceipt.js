import { asBookingSummary } from "./bookingSummary";
import { extractPaymentLockId } from "./checkoutSessionGuard";
import { isAffirmativeTerminalRelease, isCompletedBooking } from "./paymentSessionLocks";
import { useHydrating } from "./useHydrating";
import { useLocation } from "react-router-dom";
import { writeBrowserStorage } from "./browserStorage";

export const asConfirmationReceipt = (value) =>
  typeof value?.bookingId === "string" && value.bookingId.trim()
    ? { bookingId: value.bookingId.trim(), ...(value.emailDispatchToken ? { emailDispatchToken: value.emailDispatchToken } : {}), ...(value.requiresReschedule === true ? { requiresReschedule: true } : {}) }
    : null;

const RECEIPT_KEY = "booking_confirmation_state";

export const readStoredReceipt = () => {
  try {
    return asConfirmationReceipt(JSON.parse(window.sessionStorage.getItem(RECEIPT_KEY)));
  } catch {
    return null;
  }
};

export const storeReceipt = (receipt) => writeBrowserStorage("sessionStorage", RECEIPT_KEY, JSON.stringify(receipt));

const readConfirmationReceipt = (state, hydrated) => {
  if (state) return asConfirmationReceipt(state.bookingConfirmation);
  if (!hydrated || typeof window === "undefined") return null;

  const historyReceipt = asConfirmationReceipt(window.history.state?.usr?.bookingConfirmation);
  return historyReceipt || readStoredReceipt();
};

export const useConfirmationReceipt = () => {
  const location = useLocation();
  return readConfirmationReceipt(location.state, !useHydrating());
};

const finalResults = new Map();
const resultKey = (token, data) => extractPaymentLockId(token) || String(data?.bookingId || "").trim();

export const recordPaymentReply = ({ token, data, httpStatus, late }) => {
  const key = resultKey(token, data), completed = isCompletedBooking(data);
  if (!key || (late && completed && finalResults.has(key))) return;
  const refunded = String(data?.status || "").trim().toLowerCase() === "refunded";
  if (completed || refunded || isAffirmativeTerminalRelease([200, 409].includes(httpStatus), data)) finalResults.set(key, data);
};

export const isPaymentSuperseded = (token, data) => {
  const result = finalResults.get(resultKey(token, data));
  return Boolean(result) && result !== data;
};

const summaryPrefix = "booking_confirmation_summary:";

export const clearBookingConfirmation = () => {
  try {
    const keys = Object.keys(window.sessionStorage).filter(key => key.startsWith(summaryPrefix));
    for (const key of keys) window.sessionStorage.removeItem(key);
    window.sessionStorage.removeItem(RECEIPT_KEY);
  } catch {}
};

export const createBookingConfirmation = body => {
  const requiresReschedule = body?.requiresReschedule === true || /reschedul/i.test(String(body?.recoveryReason || ""));
  const receipt = asConfirmationReceipt({ ...body, requiresReschedule });
  if (!receipt) return null;
  const { bookingId } = receipt;
  const bookingSummary = asBookingSummary(body.bookingSummary, bookingId);
  try {
    window.sessionStorage.removeItem(`${summaryPrefix}${bookingId}`);
    window.sessionStorage.setItem(`${summaryPrefix}${bookingId}`, JSON.stringify(requiresReschedule ? null : bookingSummary));
    window.sessionStorage.setItem(RECEIPT_KEY, JSON.stringify(receipt));
  } catch {}
  return receipt;
};

export const readBookingConfirmationSummary = receipt => {
  if (!receipt || receipt.requiresReschedule) return null;
  try { return asBookingSummary(JSON.parse(window.sessionStorage.getItem(`${summaryPrefix}${receipt.bookingId}`)), receipt.bookingId); } catch { return null; }
};
