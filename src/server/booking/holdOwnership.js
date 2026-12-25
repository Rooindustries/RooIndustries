import crypto from "crypto";

export const holdOwnsSlot = (hold, now = Date.now()) => {
  if (!hold) return false;
  const phase = String(hold.phase || "active").trim().toLowerCase();
  if (phase === "payment_pending") return true;
  if (phase === "released" || phase === "consumed") return false;
  const expiresAt = new Date(hold.expiresAt || "").getTime();
  return Number.isFinite(expiresAt) && expiresAt > now;
};

export const releasedHoldPatch = (releasedAt) => ({
  phase: "released", releasedAt, expiresAt: releasedAt, holdNonce: crypto.randomUUID(),
});

export const patchAtRevision = (client, document, values) => {
  const patch = client.patch(document._id);
  if (document._rev) patch.ifRevisionId(document._rev);
  return patch.set(values).commit({ baseDocument: document });
};
