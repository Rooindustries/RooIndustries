import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { createDataClient as createClient } from "../../data/documentClient.js";
import { setReferralSessionCookie } from "./auth.js";
import { getClientAddress, requireRateLimit } from "./rateLimit.js";
import { logSafeError } from "../../safeErrorLog.js";
import { resolveSupabaseRuntimePolicy } from "../../supabase/runtime.js";
import { authenticateSupabaseAccount } from "../../supabase/accounts.js";
import { clearLegacySupabaseSession, getLegacySupabaseUser, installLegacySupabaseSession } from "../../supabase/serverSession.js";
import {
  appendPendingDiscordLinkCookie, clearPendingDiscordLinkCookie, linkPendingDiscordIdentity,
  PENDING_LINK_PROVIDERS, resolvePendingDiscordUser, resolvePendingSocialLink,
} from "../../supabase/pendingSocialLink.js";

const client = createClient({}, { allowLegacyFallback: false });

const linkFailedMessage = (provider) => {
  const label = provider === "google" ? "Google" : "Discord";
  return `${label} linking did not complete. Try the ${label} login again.`;
};

const normalizeLinkProvider = (value) => {
  const provider = String(value || "").trim().toLowerCase();
  return PENDING_LINK_PROVIDERS.includes(provider) ? provider : "discord";
};

const legacyIdentityProvider = (user, requested) => {
  const held = new Set(
    (user?.identities || [])
      .map((id) => String(id?.provider || "").trim().toLowerCase())
      .filter((p) => PENDING_LINK_PROVIDERS.includes(p))
  );
  return held.has(requested) ? requested : held.size === 1 ? [...held][0] : requested;
};

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const { code, linkDiscord = false, linkProvider = "", password, rememberMe = false } = req.body || {};
    const requestedLinkProvider = normalizeLinkProvider(linkProvider);
    const normalizedIdentifier = String(code || "").trim().toLowerCase();
    const normalizedPassword = String(password || "");
    if (!normalizedIdentifier || normalizedIdentifier.length > 254 || normalizedPassword.length > 128) {
      return res.status(400).json({ ok: false, error: "Invalid login request." });
    }
    if (Buffer.byteLength(normalizedPassword, "utf8") > 72) {
      return res.status(400).json({
        ok: false, error: "This password exceeds the supported sign-in length. Use Forgot Password to choose a new password.",
      });
    }
    if (!(await requireRateLimit(res, { key: `ref-login:${getClientAddress(req)}`, max: 10, windowMs: 15 * 60 * 1000 }))) return;
    resolveSupabaseRuntimePolicy();

    const result = await authenticateSupabaseAccount({
      identifier: normalizedIdentifier,
      password: normalizedPassword,
      requiredRoles: ["creator"],
      verifyLegacyPassword: async ({ account }) => {
        const legacy = await client.fetch(`*[_type == "referral" && _id == $id][0]{_id,_rev,creatorPassword}`, { id: account.legacy_sanity_id });
        const stored = String(legacy?.creatorPassword || "");
        if (!stored || /^\$2[aby]\$/.test(stored)) return false;
        const suppliedBuf = Buffer.from(normalizedPassword);
        const storedBuf = Buffer.from(stored);
        if (suppliedBuf.length !== storedBuf.length || !crypto.timingSafeEqual(suppliedBuf, storedBuf)) return false;
        let patch = client.patch(legacy._id);
        if (legacy._rev) patch = patch.ifRevisionId(legacy._rev);
        await patch.set({
          creatorPassword: await bcrypt.hash(normalizedPassword, 12), credentialVersion: 2,
          passwordResetRequired: false, passwordStorageUpgradedAt: new Date().toISOString(),
        }).commit({ visibility: "sync" });
        return true;
      },
    });
    if (!result.ok) {
      return res.status(result.reason === "unavailable" ? 503 : 401).json({
        ok: false,
        error: result.reason === "unavailable"
          ? "Login is temporarily unavailable. Please try again shortly."
          : "Invalid login details. Use Forgot Password if you need to reset access.",
      });
    }

    let discordLinked = false;
    let discordLinkError = "";
    let linkedProvider = "";
    if (linkDiscord) {
      const pendingLink = resolvePendingSocialLink({ provider: requestedLinkProvider, request: req });
      let resolvedProvider = pendingLink?.provider || requestedLinkProvider;
      let pendingDiscordUser = pendingLink
        ? await resolvePendingDiscordUser({ provider: pendingLink.provider, request: req }).catch((error) => {
            logSafeError("Pending social link proof lookup failed", error);
            return null;
          })
        : null;
      if (!pendingDiscordUser) {
        pendingDiscordUser = await getLegacySupabaseUser({ req, res }).catch(() => null);
        resolvedProvider = legacyIdentityProvider(pendingDiscordUser, requestedLinkProvider);
      }
      try {
        const linked = await linkPendingDiscordIdentity({
          pendingUser: pendingDiscordUser, primaryAccount: result.account,
          primaryUserId: result.user.id, provider: resolvedProvider,
        });
        if (!linked.linked) discordLinkError = linkFailedMessage(resolvedProvider);
        else { discordLinked = true; linkedProvider = linked.provider || resolvedProvider; }
      } catch (error) {
        logSafeError("Referral social account linking failed", error);
        discordLinkError = linkFailedMessage(resolvedProvider);
      }
    }

    await clearLegacySupabaseSession({ req, res }).catch(() => null);
    await installLegacySupabaseSession({ req, res, session: result.session });
    if (linkDiscord) {
      for (const provider of PENDING_LINK_PROVIDERS) {
        appendPendingDiscordLinkCookie(res, clearPendingDiscordLinkCookie({ provider }));
      }
    }
    setReferralSessionCookie(res, {
      referralId: result.account.creator_legacy_sanity_id || result.account.legacy_sanity_id,
      code: result.account.referral_code || normalizedIdentifier,
      authBackend: "supabase",
      principalId: result.account.principal_id,
      sessionVersion: result.account.session_version,
    }, Boolean(rememberMe));
    return res.json({
      ok: true,
      creatorId: result.account.legacy_sanity_id,
      name: result.account.display_name,
      code: result.account.referral_code,
      ...(discordLinked ? { discordLinked: true } : {}),
      ...(linkedProvider ? { linkedProvider } : {}),
      ...(discordLinkError ? { discordLinkError } : {}),
    });
  } catch (err) {
    logSafeError("Referral login failed", err);
    return res.status(500).json({ ok: false });
  }
}
