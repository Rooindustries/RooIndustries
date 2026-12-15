import crypto from "crypto";
import envValue from "../../supabase/envValue.cjs";

const { resolveStoreBackend } = envValue;

export const PAYMENT_ACCESS_TOKEN_PURPOSE = "payment-session";
export const PAYMENT_ACCESS_TOKEN_HARD_CAP_SECONDS = 24 * 60 * 60;

const normalizeValue = (value) => String(value || "").trim();
const base64Url = (value) => value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const toBase64Url = (value) => base64Url(Buffer.from(String(value || ""), "utf8").toString("base64"));
const fromBase64Url = (value) => {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="), "base64").toString("utf8");
};

const getSecret = () => {
  const secret = normalizeValue(process.env.PAYMENT_SESSION_SECRET);
  if (!secret) throw Object.assign(new Error("PAYMENT_SESSION_SECRET is required."), { code: "payment_session_secret_missing" });
  return secret;
};

export const hashPaymentFingerprint = (value = "") =>
  crypto.createHash("sha256").update(normalizeValue(value)).digest("hex");

const signPayload = (encodedPayload) =>
  base64Url(crypto.createHmac("sha256", getSecret()).update(encodedPayload).digest("base64"));

export const createPaymentAccessToken = ({
  paymentRecordId = "", provider = "", pricingFingerprint = "", backend = "supabase",
  cutoverGeneration = 0, issuedAtMs = Date.now(), expirySeconds = 0,
}) => {
  const iat = Math.floor(Number(issuedAtMs || Date.now()) / 1000);
  const ttl = Math.max(60, Math.min(Number(expirySeconds || 0) || 0, PAYMENT_ACCESS_TOKEN_HARD_CAP_SECONDS));
  const payload = {
    paymentRecordId: normalizeValue(paymentRecordId),
    provider: normalizeValue(provider).toLowerCase(),
    pricingFingerprintHash: hashPaymentFingerprint(pricingFingerprint),
    backend: resolveStoreBackend(backend),
    cutoverGeneration: Math.max(0, Number(cutoverGeneration) || 0),
    purpose: PAYMENT_ACCESS_TOKEN_PURPOSE,
    iat,
    exp: iat + ttl,
  };
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  return `${encodedPayload}.${signPayload(encodedPayload)}`;
};

export const verifyPaymentAccessToken = ({ token = "", nowMs = Date.now() }) => {
  const normalizedToken = normalizeValue(token);
  if (!normalizedToken) return { ok: false, reason: "payment_access_token_missing" };
  const parts = normalizedToken.split(".");
  const [encodedPayload, providedSignature] = parts;
  if (parts.length !== 2 || !encodedPayload || !providedSignature) {
    return { ok: false, reason: "payment_access_token_malformed" };
  }
  const providedBuffer = Buffer.from(providedSignature);
  const expectedBuffer = Buffer.from(signPayload(encodedPayload));
  if (providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
    return { ok: false, reason: "payment_access_token_invalid_signature" };
  }
  let payload;
  try {
    payload = JSON.parse(fromBase64Url(encodedPayload));
  } catch {
    return { ok: false, reason: "payment_access_token_invalid_payload" };
  }
  if (
    !payload ||
    payload.purpose !== PAYMENT_ACCESS_TOKEN_PURPOSE ||
    !normalizeValue(payload.paymentRecordId) ||
    !normalizeValue(payload.provider) ||
    !normalizeValue(payload.pricingFingerprintHash)
  ) {
    return { ok: false, reason: "payment_access_token_invalid_claims" };
  }
  try {
    payload.backend = resolveStoreBackend(payload.backend);
  } catch {
    return { ok: false, reason: "payment_access_token_invalid_backend" };
  }
  if (Math.floor(Number(nowMs || Date.now()) / 1000) >= Number(payload.exp || 0)) {
    return { ok: false, reason: "payment_access_token_expired", payload, expired: true };
  }
  return { ok: true, payload };
};

export const isPaymentAccessTokenRecordMatch = ({ payload, record }) => {
  if (!payload || !record?._id) return false;
  try {
    return (
      normalizeValue(payload.paymentRecordId) === normalizeValue(record._id) &&
      normalizeValue(payload.provider).toLowerCase() === normalizeValue(record.provider).toLowerCase() &&
      normalizeValue(payload.pricingFingerprintHash) === hashPaymentFingerprint(record.pricingFingerprint) &&
      resolveStoreBackend(payload.backend) === resolveStoreBackend(record.backendOwner) &&
      (payload.cutoverGeneration === undefined || Number(payload.cutoverGeneration) === Math.max(0, Number(record.cutoverGeneration) || 0))
    );
  } catch {
    return false;
  }
};

export const isWithinPaymentAccessRecoveryWindow = ({ payload, nowMs = Date.now() }) =>
  Boolean(payload?.iat) && Math.floor(Number(nowMs || Date.now()) / 1000) <= Number(payload.iat) + PAYMENT_ACCESS_TOKEN_HARD_CAP_SECONDS;
