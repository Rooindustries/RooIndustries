const cleanId = (value) => String(value || "").trim();
const GENERIC_ID_PREFIX = /^(?:(?:booking|order|pay|cks|paymentrecord|session)[._-]+)+/i;
const MIN_PARTIAL_ID_LENGTH = 8;

const identifierCore = (value) => String(value || "").toLowerCase().replace(GENERIC_ID_PREFIX, "");

export const BOOKING_IDENTIFIER_FIELDS = [
  "orderId", "dodoCheckoutSessionId", "dodoPaymentId", "paypalOrderId", "razorpayOrderId", "razorpayPaymentId",
];

export const normalizeSubmittedOrderId = (value) =>
  cleanId(value)
    .replace(/^(?:your\s+)?(?:order|booking|payment|transaction)?\s*(?:id|number|no\.?)?\s*[:#]\s*/i, "")
    .replace(/^order\s+id\s+/i, "")
    .replace(/^["'`\[\(<{]+|["'`\]\)>}]+$/g, "")
    .replace(/\s+/g, "")
    .replace(/[.,;:]+$/, "");

export const bookingIdentifierValues = (booking) =>
  ["_id", ...BOOKING_IDENTIFIER_FIELDS].map((f) => cleanId(booking?.[f]).replace(/\s+/g, "").toLowerCase()).filter(Boolean);

export const submittedOrderIdMatchesBooking = (submitted, booking) => {
  const needle = normalizeSubmittedOrderId(submitted).toLowerCase();
  const core = identifierCore(needle);
  if (core.length < MIN_PARTIAL_ID_LENGTH) return false;
  return bookingIdentifierValues(booking).some((value) => {
    const valueCore = identifierCore(value);
    return value === needle || valueCore === core || valueCore.includes(core) ||
      (valueCore.length >= MIN_PARTIAL_ID_LENGTH && core.includes(valueCore));
  });
};

export const isBookingDocument = (doc) => doc?._type === "booking" && Boolean(doc?._id);
const isPaymentRecordDocument = (doc) => doc?._type === "paymentRecord" && Boolean(doc?._id);

const fetchByField = (client, type, field, id, insensitive = false) => {
  if (!id) return null;
  const query = insensitive ? `*[_type == "${type}" && lower(${field}) == $id][0]` : `*[_type == "${type}" && ${field} == $id][0]`;
  return client.fetch(query, { id: insensitive ? String(id).toLowerCase() : id });
};

const resolveBookingFromPaymentRecord = async ({ record, client }) => {
  if (!isPaymentRecordDocument(record)) return null;
  const bookingId = cleanId(record.bookingId);
  if (bookingId) {
    const booking = await fetchByField(client, "booking", "_id", bookingId);
    if (isBookingDocument(booking)) return booking;
  }
  const provider = String(record.provider || "").trim().toLowerCase();
  const orderId = cleanId(record.providerOrderId);
  const paymentId = cleanId(record.providerPaymentId);
  const lookups = provider === "dodo"
    ? (paymentId || orderId ? [[paymentId ? "dodoPaymentId" : "dodoCheckoutSessionId", paymentId || orderId]] : [])
    : provider === "paypal" ? (orderId ? [["paypalOrderId", orderId]] : [])
    : provider === "razorpay" ? [["razorpayPaymentId", paymentId], ["razorpayOrderId", orderId]].filter(([, v]) => v)
    : [];
  for (const [field, value] of lookups) {
    const booking = await fetchByField(client, "booking", field, value);
    if (isBookingDocument(booking)) return booking;
  }
  return null;
};

export const resolveBookingFromSubmittedOrderId = async ({ id, client, exactOnly = false }) => {
  const normalizedId = exactOnly ? cleanId(id) : normalizeSubmittedOrderId(id);
  if (!normalizedId || !client) return null;
  const directDocument = await client.getDocument(normalizedId);
  if (isBookingDocument(directDocument)) return directDocument;

  for (const field of BOOKING_IDENTIFIER_FIELDS) {
    const booking = await fetchByField(client, "booking", field, normalizedId);
    if (isBookingDocument(booking)) return booking;
  }
  for (const field of ["_id", "providerOrderId", "providerPaymentId", "bookingId"]) {
    const record = (field === "_id" && isPaymentRecordDocument(directDocument))
      ? directDocument
      : await fetchByField(client, "paymentRecord", field, normalizedId);
    const booking = await resolveBookingFromPaymentRecord({ record, client });
    if (isBookingDocument(booking)) return booking;
  }
  if (exactOnly) return null;

  const loweredId = normalizedId.toLowerCase();
  if (loweredId !== normalizedId) {
    const loweredDocument = await client.getDocument(loweredId);
    if (isBookingDocument(loweredDocument)) return loweredDocument;
  }
  for (const field of BOOKING_IDENTIFIER_FIELDS) {
    const booking = await fetchByField(client, "booking", field, normalizedId, true);
    if (isBookingDocument(booking)) return booking;
  }
  for (const field of ["providerOrderId", "providerPaymentId"]) {
    const record = await fetchByField(client, "paymentRecord", field, normalizedId, true);
    const booking = await resolveBookingFromPaymentRecord({ record, client });
    if (isBookingDocument(booking)) return booking;
  }
  return null;
};
