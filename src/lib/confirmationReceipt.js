import { asBookingSummary } from "./bookingSummary";
import { extractPaymentLockId } from "./checkoutSessionGuard";
import { markReservationTerminal } from "./reservationScope";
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
export const acceptPaymentReply = ({ token, data, late, final = true, scopeKey = "" }) => {
  const key = extractPaymentLockId(token) || String(data?.bookingId || "").trim();
  if (late && finalResults.has(key) && finalResults.get(key) !== data) return false;
  if (final) {
    finalResults.set(key, data);
    markReservationTerminal(scopeKey, data?.status);
  }
  return true;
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
