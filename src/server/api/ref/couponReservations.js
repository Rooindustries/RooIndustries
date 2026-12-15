import crypto from "crypto";

const COUPON_REDEMPTION_TYPE = "couponRedemption";
const STATUS = Object.freeze({ RESERVED: "reserved", CONSUMED: "consumed", RELEASED: "released", REFUNDED: "refunded" });

const normalize = (value) => String(value || "").trim();
export const normalizeCouponCode = (value) => normalize(value).toLowerCase();

const buildCouponRedemptionId = ({ couponId, ownerId }) => {
  const seed = `${normalize(couponId)}:${normalize(ownerId)}`;
  return seed === ":" ? "" : `couponRedemption.${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 32)}`;
};

const conflict = (message) => Object.assign(new Error(message), { status: 409, code: "coupon_reservation_conflict" });

const patchRevision = (transaction, document, mutate) =>
  transaction.patch(document._id, (patch) => {
    if (!document._rev) throw conflict("Coupon source revision is missing.");
    return mutate(patch.ifRevisionId(document._rev));
  });

export const prepareCouponReservation = async ({ client, couponCode, ownerId, expiresAt = "", bookingId = "", paymentRecordId = "" }) => {
  const code = normalizeCouponCode(couponCode);
  const normalizedOwnerId = normalize(ownerId);
  if (!code) return null;
  if (!client || !normalizedOwnerId) throw new Error("Coupon reservation requires a client and stable ownerId.");

  const coupon = await client.fetch(
    `*[_type == "coupon" && lower(code) == $code][0]{_id,_rev,code,isActive,timesUsed,activeReservations,maxUses}`,
    { code }
  );
  if (!coupon?._id || coupon.isActive === false) throw conflict("Coupon not found or inactive.");
  const redemptionId = buildCouponRedemptionId({ couponId: coupon._id, ownerId: normalizedOwnerId });
  const existing = await client.fetch(`*[_type == $type && _id == $id][0]`, { type: COUPON_REDEMPTION_TYPE, id: redemptionId });
  if (existing?.status === STATUS.RESERVED || existing?.status === STATUS.CONSUMED) {
    if (
      normalize(existing.ownerId) !== normalizedOwnerId ||
      normalize(existing.coupon?._ref) !== coupon._id ||
      normalizeCouponCode(existing.couponCode) !== code ||
      (normalize(existing.bookingId) && normalize(bookingId) && normalize(existing.bookingId) !== normalize(bookingId)) ||
      normalize(existing.paymentRecordId) !== normalize(paymentRecordId)
    ) throw conflict("Coupon reservation belongs to another checkout.");
    return { coupon, redemption: existing, idempotent: true };
  }
  const maxUses = Number(coupon.maxUses || 0);
  if (maxUses > 0 && Number(coupon.timesUsed || 0) + Number(coupon.activeReservations || 0) >= maxUses) {
    throw conflict("This coupon has reached its maximum number of uses.");
  }
  return {
    coupon,
    redemption: {
      ...(existing?._id ? existing : {}),
      _id: redemptionId, _type: COUPON_REDEMPTION_TYPE,
      coupon: { _type: "reference", _ref: coupon._id }, couponCode: code, ownerId: normalizedOwnerId,
      bookingId: normalize(bookingId), paymentRecordId: normalize(paymentRecordId),
      status: STATUS.RESERVED, reservedAt: new Date().toISOString(),
      ...(normalize(expiresAt) ? { expiresAt: normalize(expiresAt) } : {}),
    },
    idempotent: false,
  };
};

export const appendCouponReservation = (input, prepared = null) => {
  const { transaction, coupon, redemption, idempotent = false } = prepared ? { transaction: input, ...prepared } : input || {};
  if (!transaction || !coupon?._id || !redemption?._id || idempotent) return transaction;
  if (redemption._rev) {
    const { _id, _rev, _createdAt, _updatedAt, ...redemptionSet } = redemption;
    patchRevision(transaction, redemption, (p) => p.set(redemptionSet));
  } else {
    transaction.create(redemption);
  }
  patchRevision(transaction, coupon, (p) =>
    p.setIfMissing({ activeReservations: 0, timesUsed: Number(coupon.timesUsed || 0) }).inc({ activeReservations: 1 })
  );
  return transaction;
};

export const reserveCouponUse = async (input) => {
  const prepared = await prepareCouponReservation(input);
  if (!prepared || prepared.idempotent) return prepared;
  const { client } = input;
  const { coupon, redemption } = prepared;
  const transaction = appendCouponReservation({ transaction: client.transaction(), coupon, redemption });
  try {
    await transaction.commit();
  } catch (error) {
    if (Number(error?.statusCode || error?.status || 0) === 409) {
      throw conflict("Coupon availability changed. Please refresh the quote.");
    }
    throw error;
  }
  const [freshCoupon, freshRedemption] = await Promise.all([
    client.fetch(`*[_type == "coupon" && _id == $id][0]{...}`, { id: coupon._id }),
    client.fetch(`*[_type == $type && _id == $id][0]{...}`, { type: COUPON_REDEMPTION_TYPE, id: redemption._id }),
  ]);
  return { coupon: freshCoupon || coupon, redemption: freshRedemption || redemption, idempotent: false };
};

export const appendCouponConsumption = ({
  transaction, coupon, redemption, bookingId, consumedAt = new Date().toISOString(), allowReleasedRecovery = false,
}) => {
  if (!redemption?._id) return transaction;
  if (normalize(redemption.coupon?._ref) !== normalize(coupon?._id) ||
      (normalize(redemption.bookingId) && normalize(redemption.bookingId) !== normalize(bookingId))) {
    throw conflict("Coupon reservation belongs to another booking or coupon.");
  }
  if (redemption.status === STATUS.CONSUMED) {
    if (normalize(redemption.bookingId) !== normalize(bookingId)) throw conflict("Coupon reservation was already consumed.");
    return transaction;
  }
  const recoveredFromRelease = redemption.status === STATUS.RELEASED && allowReleasedRecovery && Boolean(coupon?._id);
  if (!recoveredFromRelease && (redemption.status !== STATUS.RESERVED || !coupon?._id)) {
    throw conflict("Coupon reservation is no longer available.");
  }

  const used = Number(coupon.timesUsed || 0);
  const reserved = Number(coupon.activeReservations || 0);
  const maxUses = Number(coupon.maxUses || 0);
  const deactivatesCoupon = coupon.isActive !== false && maxUses > 0 && used + 1 >= maxUses;
  patchRevision(transaction, redemption, (p) =>
    p.set({
      status: STATUS.CONSUMED, bookingId: normalize(bookingId), consumedAt, releasedAt: "",
      ...(recoveredFromRelease ? {
        releaseReason: "", recoveredAfterRelease: true, capacityExceededAtRecovery: maxUses > 0 && used + reserved >= maxUses,
      } : {}),
      deactivatedCouponAtConsume: deactivatesCoupon,
      autoDeactivationKey: deactivatesCoupon ? redemption._id : "",
    })
  );
  patchRevision(transaction, coupon, (p) => {
    let next = p.setIfMissing({ activeReservations: recoveredFromRelease ? reserved : 0, timesUsed: used });
    if (!recoveredFromRelease) next = next.dec({ activeReservations: 1 });
    next = next.inc({ timesUsed: 1 });
    return deactivatesCoupon
      ? next.set({ isActive: false, autoDeactivatedByRedemptionId: redemption._id, autoDeactivatedAt: consumedAt })
      : next;
  });
  return transaction;
};

export const prepareCouponRelease = async ({ client, redemptionId }) => {
  const normalizedRedemptionId = normalize(redemptionId);
  if (!normalizedRedemptionId) return null;
  const redemption = await client.fetch(`*[_type == $type && _id == $id][0]{...}`, { type: COUPON_REDEMPTION_TYPE, id: normalizedRedemptionId });
  if (!redemption?._id) return { redemption: null, coupon: null, idempotent: true };
  const coupon = redemption.coupon?._ref
    ? await client.fetch(`*[_type == "coupon" && _id == $id][0]{...}`, { id: redemption.coupon._ref })
    : null;
  return { redemption, coupon, idempotent: redemption.status !== STATUS.RESERVED };
};

export const appendCouponRelease = ({ transaction, prepared, reason = "abandoned", releasedAt = new Date().toISOString() }) => {
  const { redemption, coupon } = prepared || {};
  if (!transaction || !redemption?._id || prepared.idempotent) return transaction;
  patchRevision(transaction, redemption, (p) => p.set({ status: STATUS.RELEASED, releasedAt, releaseReason: normalize(reason) }));
  if (coupon?._id) {
    patchRevision(transaction, coupon, (p) =>
      Number(coupon.activeReservations || 0) > 0 ? p.dec({ activeReservations: 1 }) : p.setIfMissing({ activeReservations: 0 })
    );
  }
  return transaction;
};

export const releaseCouponReservation = async ({ client, redemptionId, reason = "abandoned" }) => {
  const prepared = await prepareCouponRelease({ client, redemptionId });
  if (!prepared?.redemption?._id || prepared.idempotent) return { released: false, idempotent: true };
  await appendCouponRelease({ transaction: client.transaction(), prepared, reason }).commit();
  return { released: true, idempotent: false };
};

export const appendCouponRefund = ({ transaction, coupon, redemption, refundedAt = new Date().toISOString() }) => {
  if (!redemption?._id || redemption.status !== STATUS.CONSUMED) return transaction;
  patchRevision(transaction, redemption, (p) => p.set({ status: STATUS.REFUNDED, refundedAt }));
  if (coupon?._id) {
    const used = Math.max(0, Number(coupon.timesUsed || 0));
    const autoDeactivatedAt = new Date(coupon.autoDeactivatedAt || "").getTime();
    const lastCouponUpdate = new Date(coupon._updatedAt || "").getTime();
    const mayReactivate =
      redemption.deactivatedCouponAtConsume === true &&
      redemption.autoDeactivationKey === redemption._id &&
      coupon.autoDeactivatedByRedemptionId === redemption._id &&
      Number.isFinite(autoDeactivatedAt) &&
      (!Number.isFinite(lastCouponUpdate) || lastCouponUpdate <= autoDeactivatedAt + 5000);
    patchRevision(transaction, coupon, (p) => {
      const next = used > 0 ? p.dec({ timesUsed: 1 }) : p;
      return mayReactivate ? next.set({ isActive: true, autoDeactivatedByRedemptionId: "", autoDeactivatedAt: "" }) : next;
    });
  }
  return transaction;
};
