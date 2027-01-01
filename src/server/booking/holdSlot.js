import crypto from "crypto";
import { createCommerceWriteClient } from "../api/ref/documentStore.js";
import { issueHoldToken, verifyHoldToken } from "./holdToken.js";
import { selectHoldAuthority } from "./holdAuthority.js";
import { holdOwnsSlot } from "./holdOwnership.js";
import { buildBookingSlotId, buildSlotHoldId, isExactWholeMinute, normalizeStartTimeUTC } from "./slotIdentity.js";
import {
  BOOKING_SETTINGS_ID, getBookingSettings, hydrateBookingSettings, isBookingBlockingStatus, isSlotAllowedForPackage,
} from "./slotPolicy.js";
import { getClientAddress, requireRateLimit } from "../api/ref/rateLimit.js";
import { logSafeError } from "../safeErrorLog.js";
import { resolveSupabaseRuntimePolicy } from "../supabase/runtime.js";
import { assertCommerceStartAllowed } from "../supabase/commerceControl.js";
import { normalizePaymentFailureCount } from "../api/payment/paymentFailureReason.js";

export const HOLD_DURATION_MS = 20 * 60 * 1000;
const BOOKING_BY_START_QUERY = `*[_type == "booking" && startTimeUTC == $startTimeUTC]{_id,status,originalOrderId}`;

const createHoldClient = (backendOverride) => createCommerceWriteClient({ backendOverride });
const statusOf = (error) => Number(error?.statusCode || error?.status || 0);
const normalizeBookingList = (bookings) => (Array.isArray(bookings) ? bookings : bookings ? [bookings] : []);
const hasBlockingBooking = (bookings) =>
  normalizeBookingList(bookings).some((b) => !String(b?.originalOrderId || "").trim() && isBookingBlockingStatus(b?.status));
const settle = (promise) => Promise.resolve(promise).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
const unwrapSettled = (result) => {
  if (!result?.ok) throw result?.error;
  return result.value;
};

const releasedHoldPatch = (releasedAt) => ({
  phase: "released", releasedAt, expiresAt: releasedAt, holdNonce: crypto.randomUUID(),
});

const patchAtRevision = async (client, document, values, options = {}) => {
  let patch = client.patch(document._id);
  if (document?._rev && typeof patch.ifRevisionId === "function") patch = patch.ifRevisionId(document._rev);
  return patch.set(values).commit({ ...options, ...(document?._rev ? { baseDocument: document } : {}) });
};

const verifyOwnedHoldToken = (hold, holdId, token, fallbackStartTimeUTC) =>
  verifyHoldToken({
    token,
    holdId,
    startTimeUTC: hold.startTimeUTC || fallbackStartTimeUTC,
    holdNonce: hold.holdNonce || "",
    backend: hold.backendOwner,
    cutoverGeneration: Number(hold.cutoverGeneration || 0),
  });

const issueResponse = ({ hold, startTimeUTC, expiresAt, holdNonce, backend, res, refreshed = false }) => {
  const cutoverGeneration = Number(hold?.cutoverGeneration ?? resolveSupabaseRuntimePolicy().commerceFailoverGeneration ?? 0);
  const holdToken = issueHoldToken({ holdId: hold._id, startTimeUTC, expiresAt, holdNonce, backend, cutoverGeneration });
  return res.status(200).json({ ok: true, holdId: hold._id, holdToken, expiresAt, backend, cutoverGeneration, ...(refreshed ? { refreshed: true } : {}) });
};

export const selectHoldBackend = ({ previousHoldId, previousHoldToken }) => {
  const previous = verifyHoldToken({ token: previousHoldToken, holdId: previousHoldId, ignoreExpiry: true });
  const policy = resolveSupabaseRuntimePolicy();
  return selectHoldAuthority({ tokenPayload: previous, fallbackBackend: policy.commercePrimaryBackend, policy });
};

const releasePreviousHold = async ({ previousHoldId, previousHoldToken, currentHoldId, prefetchedHold, prefetchedBackend }) => {
  if (!previousHoldId || previousHoldId === currentHoldId || !previousHoldToken) return;
  try {
    const previousBackend = selectHoldBackend({ previousHoldId, previousHoldToken });
    const client = createHoldClient(previousBackend);
    const previousHold = prefetchedHold !== undefined && prefetchedBackend === previousBackend
      ? prefetchedHold
      : await client.fetch(`*[_type == "slotHold" && _id == $id][0]`, { id: previousHoldId });
    if (!previousHold?._id) return;
    const phase = String(previousHold.phase || "").trim().toLowerCase();
    if (phase === "payment_pending" || phase === "released") return;
    if (!verifyOwnedHoldToken(previousHold, previousHoldId, previousHoldToken)) return;
    await patchAtRevision(client, previousHold, releasedHoldPatch(new Date().toISOString()), {});
  } catch {
    return;
  }
};

const isStaleReleasedLock = (slotLock, bookingList) => {
  if (!slotLock || slotLock.status === "released") return false;
  const owner = bookingList.find((b) => b?._id === slotLock.bookingId);
  return Boolean(owner?._id && (Boolean(String(owner.originalOrderId || "").trim()) || !isBookingBlockingStatus(owner.status)));
};

export default async function handler(req, res) {
  if (String(req?.method || "").toUpperCase() !== "POST") {
    return res.status(405).json({ ok: false, message: "Method not allowed" });
  }
  if (resolveSupabaseRuntimePolicy().commerceStartsPaused) {
    res.setHeader?.("Retry-After", "60");
    return res.status(503).json({
      ok: false,
      code: "commerce_starts_paused",
      message: "New booking starts are temporarily paused. Please try again shortly.",
    });
  }

  const { startTimeUTC, packageTitle, previousHoldId, previousHoldToken } = req.body || {};
  if (!(await requireRateLimit(res, {
    key: `hold-slot:${getClientAddress(req)}`,
    max: 20,
    message: "Too many slot hold requests. Please try again later.",
  }))) return;

  const normalizedStartTimeUTC = normalizeStartTimeUTC(startTimeUTC);
  const validStartTime = Boolean(normalizedStartTimeUTC && isExactWholeMinute(normalizedStartTimeUTC));
  const backend = selectHoldBackend({ previousHoldId, previousHoldToken });
  const commerceControlPromise = settle(assertCommerceStartAllowed());

  let client = null;
  let clientError = null;
  const holdId = validStartTime ? buildSlotHoldId(normalizedStartTimeUTC) : "";
  const slotLockId = validStartTime ? buildBookingSlotId(normalizedStartTimeUTC) : "";
  const wantsPreviousHold = Boolean(validStartTime && previousHoldId && previousHoldId !== holdId && previousHoldToken);

  let prefetchedBatch = null;
  let prefetchedBookings = null;
  let prefetchedLegacy = null;
  if (validStartTime) {
    try {
      client = createHoldClient(backend);
      if (typeof client.getDocumentsByIds === "function") {
        const batchIds = [BOOKING_SETTINGS_ID, slotLockId, holdId, ...(wantsPreviousHold ? [previousHoldId] : [])];
        prefetchedBatch = settle(client.getDocumentsByIds(batchIds, { documentTypes: ["bookingSettings", "bookingSlot", "slotHold"] }));
        prefetchedBookings = settle(client.fetch(BOOKING_BY_START_QUERY, { startTimeUTC: normalizedStartTimeUTC }));
      } else {
        prefetchedLegacy = {
          settings: settle(getBookingSettings({ client })),
          slotLock: settle(client.fetch(`*[_type == "bookingSlot" && _id == $id][0]`, { id: slotLockId })),
          bookings: settle(client.fetch(BOOKING_BY_START_QUERY, { startTimeUTC: normalizedStartTimeUTC })),
          existingHold: settle(client.fetch(`*[_type == "slotHold" && _id == $id][0]`, { id: holdId })),
          previousHold: wantsPreviousHold
            ? settle(client.fetch(`*[_type == "slotHold" && _id == $id][0]`, { id: previousHoldId }))
            : null,
        };
      }
    } catch (error) {
      clientError = error;
    }
  }

  const controlResult = await commerceControlPromise;
  if (!controlResult.ok) {
    res.setHeader?.("Retry-After", "60");
    return res.status(503).json({
      ok: false,
      code: String(controlResult.error?.code || "commerce_control_unavailable").toLowerCase(),
      message: "New booking starts are temporarily unavailable. Please try again shortly.",
    });
  }
  if (!validStartTime) {
    return res.status(400).json({ ok: false, message: "startTimeUTC must be an exact configured minute." });
  }

  const cutoverGeneration = controlResult.value.generation;
  try {
    if (clientError) throw clientError;
    let settings, slotLock, existingHold, previousHold = null, matchingBookings;
    let snapshotIncludesBarrier = false;

    if (prefetchedBatch) {
      const [batchResult, bookingsResult] = await Promise.all([prefetchedBatch, prefetchedBookings]);
      const docs = unwrapSettled(batchResult);
      matchingBookings = unwrapSettled(bookingsResult);
      const byId = new Map(docs.map((doc) => [doc?._id, doc]));
      slotLock = byId.get(slotLockId) || null;
      existingHold = byId.get(holdId) || null;
      previousHold = wantsPreviousHold ? byId.get(previousHoldId) || null : null;
      settings = await hydrateBookingSettings({ settingsDoc: byId.get(BOOKING_SETTINGS_ID) || null, client });
      snapshotIncludesBarrier = true;
    } else {
      const results = await Promise.all([
        prefetchedLegacy.settings, prefetchedLegacy.slotLock, prefetchedLegacy.bookings,
        prefetchedLegacy.existingHold, prefetchedLegacy.previousHold || Promise.resolve({ ok: true, value: null }),
      ]);
      [settings, slotLock, matchingBookings, existingHold, previousHold] = results.map(unwrapSettled);
    }

    const slot = isSlotAllowedForPackage({ settings, packageTitle, startTimeUTC: normalizedStartTimeUTC });
    if (!slot.allowed) return res.status(400).json({ ok: false, message: "This time is not available for the selected package." });
    if (Date.parse(normalizedStartTimeUTC) <= Date.now()) {
      return res.status(400).json({ ok: false, message: "This time has already started." });
    }

    const ownsPreviousHold = Boolean(
      wantsPreviousHold && previousHold?._id && verifyOwnedHoldToken(previousHold, previousHoldId, previousHoldToken)
    );
    const previousPhase = String(previousHold?.phase || "").trim().toLowerCase();
    if (ownsPreviousHold && previousPhase === "payment_pending") {
      return res.status(409).json({ ok: false, message: "The existing payment session must finish before changing slots." });
    }

    let matchingBookingList = normalizeBookingList(matchingBookings);
    let activeLegacyBooking = hasBlockingBooking(matchingBookingList);
    let staleReleasedLock = isStaleReleasedLock(slotLock, matchingBookingList);
    if (staleReleasedLock) {
      matchingBookingList = normalizeBookingList(await client.fetch(BOOKING_BY_START_QUERY, { startTimeUTC: normalizedStartTimeUTC }));
      activeLegacyBooking = hasBlockingBooking(matchingBookingList);
      staleReleasedLock = !activeLegacyBooking && isStaleReleasedLock(slotLock, matchingBookingList);
      if (staleReleasedLock) {
        try {
          await patchAtRevision(client, slotLock, {
            status: "released", releasedAt: new Date().toISOString(), releaseReason: "booking_status_repair",
          });
        } catch (error) {
          if (statusOf(error) === 409) {
            return res.status(409).json({ ok: false, message: "This slot changed while its booking status was repaired." });
          }
          throw error;
        }
      }
    }
    if ((slotLock && slotLock.status !== "released" && !staleReleasedLock) || activeLegacyBooking) {
      return res.status(409).json({ ok: false, message: "This slot is already booked." });
    }

    if (staleReleasedLock || !snapshotIncludesBarrier) {
      let currentSlotLock, currentMatchingBookings;
      if (staleReleasedLock && typeof client.getDocumentsByIds === "function") {
        const [recheckDocs, recheckBookings] = await Promise.all([
          client.getDocumentsByIds([slotLockId, holdId], { documentTypes: ["bookingSlot", "slotHold"] }),
          client.fetch(BOOKING_BY_START_QUERY, { startTimeUTC: normalizedStartTimeUTC }),
        ]);
        const recheckById = new Map(recheckDocs.map((doc) => [doc?._id, doc]));
        currentSlotLock = recheckById.get(slotLockId) || null;
        existingHold = recheckById.get(holdId) || null;
        currentMatchingBookings = recheckBookings;
      } else {
        if (staleReleasedLock) existingHold = await client.fetch(`*[_type == "slotHold" && _id == $id][0]`, { id: holdId });
        [currentSlotLock, currentMatchingBookings] = await Promise.all([
          client.fetch(`*[_type == "bookingSlot" && _id == $id][0]`, { id: slotLockId }),
          client.fetch(BOOKING_BY_START_QUERY, { startTimeUTC: normalizedStartTimeUTC }),
        ]);
      }
      if ((currentSlotLock && currentSlotLock.status !== "released") || hasBlockingBooking(currentMatchingBookings)) {
        return res.status(409).json({ ok: false, message: "This slot is already booked." });
      }
    }

    const now = Date.now();
    if (Date.parse(normalizedStartTimeUTC) <= now) {
      return res.status(400).json({ ok: false, message: "This time has already started." });
    }
    const expiresAt = new Date(now + HOLD_DURATION_MS).toISOString();
    const trimmedPackageTitle = String(packageTitle || "").trim();

    if (holdOwnsSlot(existingHold, now)) {
      const mayRefresh =
        previousHoldId === holdId && verifyOwnedHoldToken(existingHold, holdId, previousHoldToken, normalizedStartTimeUTC);
      if (String(existingHold.phase || "").trim().toLowerCase() === "payment_pending") {
        return res.status(409).json({
          ok: false,
          message: "This slot already has a payment session in progress.",
          ...(mayRefresh ? { code: "hold_payment_in_progress" } : {}),
        });
      }
      if (!mayRefresh) return res.status(409).json({ ok: false, message: "This slot is currently reserved by someone else." });

      const holdNonce = crypto.randomUUID();
      try {
        const refreshed = await patchAtRevision(client, existingHold, {
          packageTitle: trimmedPackageTitle, startTimeUTC: normalizedStartTimeUTC,
          hostDate: slot.hostDate, hostTime: slot.hostTime, expiresAt, phase: "active",
          releasedAt: "", consumedAt: "", paymentRecordId: "",
          paymentFailureCount: normalizePaymentFailureCount(existingHold.paymentFailureCount),
          holdNonce, backendOwner: backend, cutoverGeneration,
        });
        return issueResponse({ hold: refreshed || existingHold, startTimeUTC: normalizedStartTimeUTC, expiresAt, holdNonce, backend, res, refreshed: true });
      } catch (error) {
        if (statusOf(error) === 409) {
          return res.status(409).json({ ok: false, message: "This slot changed while it was being refreshed." });
        }
        throw error;
      }
    }

    const holdNonce = crypto.randomUUID();
    const holdValues = {
      _id: holdId, _type: "slotHold", hostDate: slot.hostDate, hostTime: slot.hostTime,
      startTimeUTC: normalizedStartTimeUTC, packageTitle: trimmedPackageTitle, expiresAt,
      holdNonce, phase: "active", backendOwner: backend, cutoverGeneration,
      releasedAt: "", consumedAt: "", paymentRecordId: "", paymentFailureCount: 0,
    };
    const shouldReleasePrevious = Boolean(
      ownsPreviousHold && previousHold?._id && previousHold._rev && previousPhase !== "released" && previousPhase !== "payment_pending"
    );
    const canBundlePreviousRelease = Boolean(
      shouldReleasePrevious && typeof client.transaction === "function" && (!existingHold || existingHold._rev)
    );
    const writeTargetHoldOnly = () => (existingHold ? patchAtRevision(client, existingHold, holdValues) : client.create(holdValues));

    let created;
    let releasedPreviousAtomically = false;
    let atomicReleaseFailed = false;
    try {
      if (canBundlePreviousRelease) {
        const tx = client.transaction();
        if (existingHold) tx.patch(holdId, (p) => p.ifRevisionId(existingHold._rev).set(holdValues));
        else tx.create(holdValues);
        tx.patch(previousHold._id, (p) => p.ifRevisionId(previousHold._rev).set(releasedHoldPatch(new Date(now).toISOString())));
        try {
          const committed = await tx.commit({ knownDocuments: new Map([[holdId, existingHold || null], [previousHold._id, previousHold]]) });
          created = committed?.results?.find((doc) => doc?._id === holdId) || holdValues;
          releasedPreviousAtomically = true;
        } catch (error) {
          if (statusOf(error) !== 409 && statusOf(error) !== 404) throw error;
          atomicReleaseFailed = true;
          created = await writeTargetHoldOnly();
        }
      } else {
        created = await writeTargetHoldOnly();
      }
    } catch (error) {
      if (statusOf(error) === 409) {
        return res.status(409).json({ ok: false, message: "This slot is currently being reserved. Please try again." });
      }
      throw error;
    }

    try {
      const response = issueResponse({ hold: created || holdValues, startTimeUTC: normalizedStartTimeUTC, expiresAt, holdNonce, backend, res });
      if (shouldReleasePrevious && !releasedPreviousAtomically && !atomicReleaseFailed) {
        await releasePreviousHold({
          previousHoldId, previousHoldToken, currentHoldId: holdId, prefetchedHold: previousHold, prefetchedBackend: backend,
        });
      }
      return response;
    } catch (error) {
      await patchAtRevision(client, created || holdValues, releasedHoldPatch(new Date().toISOString())).catch(() => {});
      throw error;
    }
  } catch (error) {
    logSafeError("Slot hold failed", error);
    return res.status(500).json({ ok: false, message: "Failed to reserve this slot. Please try again." });
  }
}
