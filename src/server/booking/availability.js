import { createCommerceReadClient } from "../api/ref/documentStore.js";
import {
  filterActiveBookings,
  getBookingSettings,
} from "./slotPolicy.js";
import { holdOwnsSlot } from "./holdOwnership.js";

const HOLD_STATES = Object.freeze({
  ACTIVE: "active",
});

export async function getBookingAvailability({ client } = {}) {
  const primaryClient = client || createCommerceReadClient({backendOverride:"supabase"});
  const [settings, { bookings, holds, slotLocks }] = await Promise.all([
    getBookingSettings({ client: primaryClient }),
    primaryClient.fetchAvailability(),
  ]);
  const now = Date.now();
  const occupied = new Map();

  filterActiveBookings(bookings).forEach((booking) => {
    const startTimeUTC = String(booking?.startTimeUTC || "").trim();
    if (startTimeUTC) {
      occupied.set(`booking:${startTimeUTC}`, { startTimeUTC, isHold: false });
    }
  });
  slotLocks.forEach((slotLock) => {
    const startTimeUTC = String(slotLock?.startTimeUTC || "").trim();
    if (startTimeUTC) {
      occupied.set(`booking:${startTimeUTC}`, { startTimeUTC, isHold: false });
    }
  });
  holds
    .filter((hold) => holdOwnsSlot(hold, now))
    .forEach((hold) => {
      const startTimeUTC = String(hold?.startTimeUTC || "").trim();
      const holdId = String(hold?._id || "").trim();
      if (!startTimeUTC || !holdId || occupied.has(`booking:${startTimeUTC}`)) return;
      occupied.set(`hold:${startTimeUTC}:${holdId}`, {
        startTimeUTC,
        isHold: true,
        holdId,
        phase: String(hold?.phase || "").trim(),
        expiresAt: String(hold?.expiresAt || "").trim(),
        isExpiredHold: false,
        holdState: HOLD_STATES.ACTIVE,
      });
    });

  return {
    settings: {
      dateSlots: settings.dateSlots,
      xocDateSlots: settings.xocDateSlots,
      vertexEssentialsDateSlots: settings.vertexEssentialsDateSlots,
      packageDateSlots: settings.packageDateSlots,
    },
    bookedSlots: [...occupied.values()],
  };
}

export default async function bookingAvailability(req, res) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method !== "GET") {
    return res.status(405).json({
      ok: false,
      error: "Method not allowed.",
    });
  }

  try {
    const availability = await getBookingAvailability();
    return res.status(200).json({
      ok: true,
      ...availability,
    });
  } catch (error) {
    return res.status(503).json({
      ok: false,
      error: "Booking availability unavailable.",
    });
  }
}
