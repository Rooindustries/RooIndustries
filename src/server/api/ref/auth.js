import crypto from "crypto";
import envValue from "../../supabase/envValue.cjs";

const { resolveStoreBackend } = envValue;
export const REF_SESSION_COOKIE = "ref_session";

const readSecret = (key) => String(process.env[key] || "").trim();
const REF_SESSION_SECRET = readSecret("REF_SESSION_SECRET") || (process.env.NODE_ENV === "production" ? "" : "dev_ref_session_secret");
const ADMIN_KEY = readSecret("REF_ADMIN_KEY");
const SESSION_AGE_SECONDS = { short: 60 * 60 * 12, remember: 60 * 60 * 24 * 30 };

const sign = (input, secret) => crypto.createHmac("sha256", secret).update(input).digest("base64url");
const timingSafeEqualString = (left, right) => {
  const l = Buffer.from(String(left || ""));
  const r = Buffer.from(String(right || ""));
  return l.length === r.length && crypto.timingSafeEqual(l, r);
};

const parseCookies = (header = "") =>
  String(header || "").split(";").map((e) => e.trim()).filter(Boolean).reduce((acc, entry) => {
    const idx = entry.indexOf("=");
    if (idx > 0) acc[entry.slice(0, idx).trim()] = decodeURIComponent(entry.slice(idx + 1).trim());
    return acc;
  }, {});

const appendSetCookie = (res, cookieValue) => {
  const prev = res.getHeader?.("Set-Cookie");
  res.setHeader("Set-Cookie", !prev ? cookieValue : Array.isArray(prev) ? [...prev, cookieValue] : [prev, cookieValue]);
};

const ensureSessionSecret = () => {
  if (!REF_SESSION_SECRET) throw new Error("REF_SESSION_SECRET is required for referral sessions");
};

const buildSessionToken = (payload, maxAgeSeconds) => {
  ensureSessionSecret();
  const issuedAtMs = Date.now();
  const now = Math.floor(issuedAtMs / 1000);
  const encodedPayload = Buffer.from(JSON.stringify({
    v: 2, iat: now, iatms: issuedAtMs, exp: now + maxAgeSeconds,
    rid: payload.referralId, code: payload.code || "", ab: resolveStoreBackend(payload.authBackend),
    pid: payload.principalId || "", sv: Math.max(1, Number(payload.sessionVersion) || 1),
    cv: Math.max(1, Number(payload.credentialVersion) || Number(payload.sessionVersion) || 1),
  })).toString("base64url");
  return `${encodedPayload}.${sign(encodedPayload, REF_SESSION_SECRET)}`;
};

const decodeSessionToken = (token) => {
  ensureSessionSecret();
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  if (!timingSafeEqualString(parts[1], sign(parts[0], REF_SESSION_SECRET))) return null;
  const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  if (!payload?.rid || !payload?.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  payload.ab = resolveStoreBackend(payload.ab);
  return payload;
};

export const createReferralSessionCookie = (payload, remember = false) => {
  const maxAge = remember ? SESSION_AGE_SECONDS.remember : SESSION_AGE_SECONDS.short;
  return {
    name: REF_SESSION_COOKIE, value: buildSessionToken(payload, maxAge),
    path: "/", httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge,
  };
};

export const setReferralSessionCookie = (res, payload, remember = false) => {
  const c = createReferralSessionCookie(payload, remember);
  appendSetCookie(res, [
    `${c.name}=${encodeURIComponent(c.value)}`, `Path=${c.path}`,
    c.httpOnly ? "HttpOnly" : "", `SameSite=${c.sameSite}`, c.secure ? "Secure" : "", `Max-Age=${c.maxAge}`,
  ].filter(Boolean).join("; "));
};

export const clearReferralSessionCookie = (res) => {
  appendSetCookie(res, [
    `${REF_SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax",
    process.env.NODE_ENV === "production" ? "Secure" : "", "Max-Age=0",
  ].filter(Boolean).join("; "));
};

export const getReferralSession = (req) => {
  try {
    const payload = decodeSessionToken(parseCookies(req?.headers?.cookie || "")[REF_SESSION_COOKIE]);
    if (!payload) return null;
    return {
      referralId: payload.rid, code: payload.code || "", authBackend: resolveStoreBackend(payload.ab),
      principalId: payload.pid || "", sessionVersion: Math.max(1, Number(payload.sv) || 1),
      credentialVersion: Math.max(1, Number(payload.cv) || Number(payload.sv) || 1),
      issuedAt: Math.max(0, Number(payload.iat) || 0), issuedAtMs: Math.max(0, Number(payload.iatms) || 0),
    };
  } catch {
    return null;
  }
};

const validateSupabaseReferralSession = async (session) => {
  const { createSupabaseAdminClient } = await import("../../supabase/adminClient.js");
  const result = await createSupabaseAdminClient().rpc("roo_validate_referral_session", {
    p_creator_legacy_id: session.referralId, p_session_version: session.sessionVersion,
  });
  if (result.error) throw new Error("referral_session_verification_unavailable");
  const account = result.data;
  if (
    account?.creator_legacy_sanity_id !== session.referralId ||
    !Array.isArray(account.roles) || !account.roles.includes("creator") ||
    (session.principalId && account.principal_id !== session.principalId) ||
    (session.code && account.referral_code !== session.code)
  ) return null;
  return {
    ...session, code: account.referral_code || session.code,
    principalId: account.principal_id, sessionVersion: account.session_version, credentialVersion: account.session_version,
  };
};

export const requireReferralSession = async (req, res) => {
  const session = getReferralSession(req);
  if (session) {
    try {
      const verified = await validateSupabaseReferralSession(session);
      if (verified) return verified;
    } catch {
      res.status(503).json({ ok: false, error: "Account verification is temporarily unavailable." });
      return null;
    }
  }
  res.status(401).json({ ok: false, error: "Unauthorized. Please log in again." });
  return null;
};

export const requireAdminKey = (req, res) => {
  if (!ADMIN_KEY) {
    res.status(500).json({ ok: false, error: "Access is temporarily unavailable." });
    return false;
  }
  const provided = req?.headers?.["x-admin-key"];
  if (!provided || !timingSafeEqualString(provided, ADMIN_KEY)) {
    res.status(403).json({ ok: false, error: "Unauthorized request." });
    return false;
  }
  return true;
};

export const requireSecret = (res, secretName, errorMessage) => {
  const keys = Array.isArray(secretName) ? secretName : [secretName];
  if (keys.some((key) => String(process.env[key] || "").trim())) return true;
  res.status(500).json({ ok: false, error: errorMessage || "Access is temporarily unavailable." });
  return false;
};
