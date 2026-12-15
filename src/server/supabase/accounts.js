import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import bcrypt from "bcryptjs";
import envValue from "./envValue.cjs";
import { isValidNewPassword, NEW_PASSWORD_REQUIREMENT } from "../../lib/passwordPolicy.js";
import { createSupabaseAdminClient } from "./adminClient.js";
import { createSupabaseAuthClient } from "./authClient.js";

const { resolveStoreBackend } = envValue;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BCRYPT_RE = /^\$2[aby]\$/;
const BCRYPT_COST_RE = /^\$2[aby]\$(0[4-9]|1[0-5])\$/;
const RESET_CREDENTIAL_FIELDS = ["resetToken", "resetTokenHash", "resetTokenExpiresAt", "resetDeliveryToken"];

const normalizeIdentifier = (value) => String(value || "").trim().toLowerCase();
const normalizePassword = (value) => String(value || "");

const fingerprintPasswordHash = (passwordHash) => {
  const digest = String(passwordHash || "").trim();
  return digest ? crypto.createHash("sha256").update(`credential:v1:${digest}`).digest("hex") : "";
};

const requireRpcData = ({ data, error }, operation) => {
  if (!error) return data || null;
  throw Object.assign(new Error(`Supabase ${operation} failed.`), {
    code: error.code || "SUPABASE_ACCOUNT_FAILED",
    status: error.status || 500,
  });
};

const requireCredentialProgress = (result, fallbackCode) => {
  const status = String(result?.retry_status || result?.status || "").trim();
  if (!["backoff", "not_ready", "parked"].includes(status)) return result;
  throw Object.assign(new Error(String(result?.last_error || "Credential recovery is not ready.")), {
    code: String(result?.error_code || fallbackCode || "55000"),
    credentialRecoveryRecorded: status !== "not_ready",
    retryState: status,
    nextRetryAt: result?.next_retry_at || null,
  });
};

const deterministicUuid = (value) => {
  const bytes = crypto.createHash("sha256").update(`roo-industries-auth:${normalizeIdentifier(value)}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const resolveSupabaseAccountAlias = async ({
  identifier, accountScope = "default", adminClient = createSupabaseAdminClient(),
} = {}) => {
  const normalized = normalizeIdentifier(identifier);
  if (!normalized || normalized.length > 254) return null;
  return requireRpcData(
    await adminClient.rpc(
      accountScope === "tourney" ? "roo_resolve_tourney_account_alias" : "roo_resolve_account_alias",
      { p_identifier: normalized }
    ),
    "account lookup"
  );
};

export const resolveSupabaseAccountByUserId = async ({
  userId, adminClient = createSupabaseAdminClient(),
} = {}) => {
  const normalizedUserId = String(userId || "").trim();
  if (!UUID_RE.test(normalizedUserId)) return null;
  return requireRpcData(
    await adminClient.rpc("roo_account_by_user_id", { p_user_id: normalizedUserId }),
    "account lookup"
  );
};

export const resolveSupabaseCreatorRegistrationConflicts = async ({
  email, referralCode, userId = "", legacySanityIds = [], adminClient = createSupabaseAdminClient(),
} = {}) => {
  const normalizedEmail = normalizeIdentifier(email);
  const normalizedCode = normalizeIdentifier(referralCode);
  const normalizedUserId = String(userId || "").trim();
  const normalizedLegacySanityIds = [
    ...new Set((Array.isArray(legacySanityIds) ? legacySanityIds : [legacySanityIds]).map((v) => String(v || "").trim()).filter(Boolean)),
  ];
  if (!normalizedCode) throw new Error("Creator registration code is required.");
  if (normalizedUserId && !UUID_RE.test(normalizedUserId)) throw new Error("Creator registration user id is invalid.");
  const result = requireRpcData(
    await adminClient.rpc("roo_creator_registration_conflicts", {
      p_email: normalizedEmail,
      p_referral_code: normalizedCode,
      p_user_id: normalizedUserId || null,
      p_legacy_sanity_ids: normalizedLegacySanityIds,
    }),
    "creator registration conflict lookup"
  );
  return { emailReserved: Boolean(result?.email_reserved), referralCodeReserved: Boolean(result?.referral_code_reserved) };
};

export const authenticateSupabaseAccount = async ({
  identifier, password, env = process.env, requiredRoles = [], accountScope = "default",
  verifyLegacyPassword, adminClient = createSupabaseAdminClient({ env }), authClient = createSupabaseAuthClient({ env }),
} = {}) => {
  const normalizedPassword = normalizePassword(password);
  if (!normalizedPassword || normalizedPassword.length > 128) return { ok: false, reason: "invalid_credentials" };

  const account = await resolveSupabaseAccountAlias({ identifier, accountScope, adminClient });
  const roles = Array.isArray(account?.roles) ? account.roles : [];
  if (!account || (requiredRoles.length > 0 && !requiredRoles.some((role) => roles.includes(role)))) {
    return { ok: false, reason: "invalid_credentials" };
  }
  if (requiredRoles.includes("creator") && account.creator_active === false) {
    return { ok: false, reason: "invalid_credentials" };
  }
  if (accountScope === "tourney" && account.tourney_active === false) {
    return { ok: false, reason: account.tourney_status === "removed" ? "suspended" : "invalid_credentials" };
  }
  if (account.status !== "active") return { ok: false, reason: "invalid_credentials" };

  const signIn = () => authClient.auth.signInWithPassword({ email: account.primary_email, password: normalizedPassword });
  let result = await signIn();

  if (
    result.error &&
    Buffer.byteLength(normalizedPassword, "utf8") <= 72 &&
    account.credential_status === "pending" &&
    account.credential_kind === "legacy_plaintext" &&
    typeof verifyLegacyPassword === "function"
  ) {
    if (await verifyLegacyPassword({ account, password: normalizedPassword })) {
      const updated = await adminClient.auth.admin.updateUserById(account.user_id, { password: normalizedPassword });
      if (updated.error) return { ok: false, reason: "unavailable" };
      requireRpcData(
        await adminClient.rpc("roo_complete_credential_migration", { p_user_id: account.user_id }),
        "credential migration"
      );
      result = await signIn();
    }
  }

  if (result.error || !result.data?.user || !result.data?.session) {
    const status = Number(result.error?.status || 0);
    return { ok: false, reason: status === 400 || status === 401 ? "invalid_credentials" : "unavailable" };
  }

  const currentAccount = await resolveSupabaseAccountAlias({ identifier, accountScope, adminClient });
  const currentRoles = Array.isArray(currentAccount?.roles) ? currentAccount.roles : [];
  if (
    !currentAccount ||
    result.data.user.id !== account.user_id ||
    currentAccount.user_id !== account.user_id ||
    currentAccount.principal_id !== account.principal_id ||
    currentAccount.status !== "active" ||
    Number(currentAccount.session_version || 1) !== Number(account.session_version || 1) ||
    (requiredRoles.length > 0 && !requiredRoles.some((role) => currentRoles.includes(role))) ||
    (requiredRoles.includes("creator") && currentAccount.creator_active === false) ||
    (accountScope === "tourney" && (
      currentAccount.tourney_active === false ||
      currentAccount.credential_version !== account.credential_version
    ))
  ) {
    return { ok: false, reason: "invalid_credentials" };
  }
  return { ok: true, account: currentAccount, user: result.data.user, session: result.data.session };
};

export const getSupabaseCredentialOperation = async ({
  operationKey, adminClient = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await adminClient.rpc("roo_get_credential_operation_v2", { p_operation_key: String(operationKey || "").trim() }),
    "credential operation lookup"
  );

export const checkpointPreparedCredentialOperation = async ({ operationKey, password, adminClient }) => {
  const row = await getSupabaseCredentialOperation({ operationKey, adminClient });
  if (!BCRYPT_COST_RE.test(String(row.password_hash || "")) || !(await bcrypt.compare(String(password), String(row.password_hash || "")))) {
    throw Object.assign(new Error("Credential operation conflicts with the submitted password."), { code: "23505" });
  }
  assertSupabaseCredentialOperationRetry(row, { allowPreparedPlaintextRetry: true });
  const checked = requireRpcData(
    await adminClient.rpc("roo_resume_prepared_credential_operation", { p_operation_key: operationKey }),
    "prepared credential verification"
  );
  if (checked?.resumed || ["auth_applied", "mirrored"].includes(checked?.status)) return true;
  if (checked?.status !== "prepared") {
    throw Object.assign(new Error("Credential source operation requires audited repair."), { code: "CREDENTIAL_SOURCE_REPAIR_REQUIRED" });
  }
  const authHash = String(checked.auth_password_hash || "");
  if (!BCRYPT_COST_RE.test(authHash) || !(await bcrypt.compare(String(password), authHash))) return false;
  requireRpcData(
    await adminClient.rpc("roo_mark_credential_operation_v2", {
      p_operation_key: operationKey, p_status: "auth_applied", p_error_code: null,
    }),
    "credential recovery checkpoint"
  );
  return true;
};

export const updateSupabaseAccountPassword = async ({
  identifier, password, passwordHash = "", sourceBackend = "", sourceDocumentId = "",
  sourcePreconditions = null, sourceMutation = null, sourceRevision = "",
  operationKey = `credential:${crypto.randomUUID()}`, adminClient = createSupabaseAdminClient(),
} = {}) => {
  const normalizedPassword = normalizePassword(password);
  const importedHash = String(passwordHash || "").trim();
  if (!isValidNewPassword(normalizedPassword) || (importedHash && !BCRYPT_RE.test(importedHash))) {
    throw new Error(NEW_PASSWORD_REQUIREMENT);
  }
  const account = await resolveSupabaseAccountAlias({ identifier, adminClient });
  if (!account?.user_id) return { updated: false };
  const resolvedHash = importedHash || (await bcrypt.hash(normalizedPassword, 12));
  const normalizedSourceBackend = resolveStoreBackend(sourceBackend);
  const normalizedSourceDocumentId = String(sourceDocumentId || "").trim();
  const normalizedSourceRevision = String(sourceRevision || "").trim();
  if (!account.creator_legacy_sanity_id || account.creator_legacy_sanity_id !== normalizedSourceDocumentId) {
    throw Object.assign(new Error("Credential source does not belong to the creator account."), { code: "P0002" });
  }
  if (
    !["sanity", "supabase"].includes(normalizedSourceBackend) ||
    !normalizedSourceDocumentId || !normalizedSourceRevision ||
    !sourcePreconditions || typeof sourcePreconditions !== "object" ||
    !sourceMutation || typeof sourceMutation !== "object"
  ) {
    throw new Error("Credential source recovery metadata is required.");
  }
  const prepareArgs = (hash, backend, docId, rev, preconditions, mutation) => ({
    p_operation_key: operationKey,
    p_user_id: account.user_id,
    p_password_hash: hash,
    p_source_backend: backend,
    p_source_document_id: docId,
    p_source_expected_revision: rev,
    p_source_preconditions: preconditions,
    p_source_mutation: mutation,
  });
  let preparation = await adminClient.rpc(
    "roo_prepare_credential_operation_v2",
    prepareArgs(resolvedHash, normalizedSourceBackend, normalizedSourceDocumentId, normalizedSourceRevision, sourcePreconditions, sourceMutation)
  );
  if (preparation.error?.code === "23505") {
    const previous = await getSupabaseCredentialOperation({ operationKey, adminClient });
    const matchesPrevious =
      previous?.user_id === account.user_id &&
      previous.principal_id === account.principal_id &&
      resolveStoreBackend(previous.source_backend) === normalizedSourceBackend &&
      previous.source_document_id === normalizedSourceDocumentId &&
      previous.source_expected_revision === normalizedSourceRevision &&
      isDeepStrictEqual(previous.source_preconditions, sourcePreconditions) &&
      isDeepStrictEqual(previous.source_mutation, {
        ...sourceMutation,
        set: {
          ...sourceMutation.set,
          creatorPassword: previous.password_hash,
          passwordChangedAt: previous.source_mutation?.set?.passwordChangedAt,
        },
      }) &&
      ["prepared", "auth_applied", "mirrored"].includes(previous.status) &&
      (await bcrypt.compare(normalizedPassword, String(previous.password_hash || "")));
    if (matchesPrevious) {
      assertSupabaseCredentialOperationRetry(previous, { allowPreparedPlaintextRetry: true });
      preparation = await adminClient.rpc(
        "roo_prepare_credential_operation_v2",
        prepareArgs(
          previous.password_hash,
          resolveStoreBackend(previous.source_backend),
          previous.source_document_id,
          previous.source_expected_revision,
          previous.source_preconditions,
          previous.source_mutation
        )
      );
    }
  }
  const prepared = requireRpcData(preparation, "credential recovery preparation");
  if (prepared?.idempotent && prepared.status !== "prepared") {
    assertSupabaseCredentialOperationRetry(await getSupabaseCredentialOperation({ operationKey, adminClient }));
  }
  const effectiveHash = String(prepared?.password_hash || resolvedHash);
  if (prepared?.status === "prepared") {
    if (!prepared.idempotent || !(await checkpointPreparedCredentialOperation({ operationKey, password: normalizedPassword, adminClient }))) {
      const result = await adminClient.auth.admin.updateUserById(account.user_id, { password: normalizedPassword });
      if (result.error) throw new Error("Supabase password update failed.");
      requireRpcData(
        await adminClient.rpc("roo_mark_credential_operation_v2", {
          p_operation_key: operationKey, p_status: "auth_applied", p_error_code: null,
        }),
        "credential recovery checkpoint"
      );
    }
  }
  return {
    updated: true,
    userId: account.user_id,
    principalId: account.principal_id,
    operationKey,
    passwordHash: effectiveHash,
    sourceBackend: normalizedSourceBackend,
    sourceDocumentId: normalizedSourceDocumentId,
    sourcePreconditions: prepared?.source_preconditions || sourcePreconditions,
    sourceMutation: prepared?.source_mutation || sourceMutation,
  };
};

export const buildCredentialSourceMutation = ({ passwordHash, passwordChangedAt, consumeResetToken = false } = {}) => ({
  set: {
    creatorPassword: String(passwordHash || ""),
    credentialVersion: 2,
    passwordLoginEnabled: true,
    passwordResetRequired: false,
    passwordChangedAt: String(passwordChangedAt || ""),
  },
  unset: consumeResetToken ? RESET_CREDENTIAL_FIELDS : [],
});

export const buildCredentialSourcePreconditions = ({ document, resetTokenHash = "" } = {}) => {
  const preconditions = {};
  for (const field of ["creatorPassword", "credentialVersion", "resetTokenExpiresAt"]) {
    if (document?.[field] !== undefined && document?.[field] !== null) preconditions[field] = document[field];
  }
  const normalizedResetTokenHash = String(resetTokenHash || "").trim();
  if (normalizedResetTokenHash) preconditions.resetTokenHash = normalizedResetTokenHash;
  else if (document?.resetTokenHash !== undefined && document?.resetTokenHash !== null) {
    preconditions.resetTokenHash = document.resetTokenHash;
  }
  return preconditions;
};

export const resolveCredentialSourceRevision = ({ document, sourceBackend } = {}) =>
  String((resolveStoreBackend(sourceBackend) === "supabase" ? document?._supabaseRevision : "") || document?._rev || "").trim();

export const completeSupabaseCredentialOperation = async ({
  operationKey, adminClient = createSupabaseAdminClient(),
} = {}) => {
  const completed = requireRpcData(
    await adminClient.rpc("roo_complete_credential_operation_v2", { p_operation_key: operationKey }),
    "credential mirror completion"
  );
  requireCredentialProgress(completed, "CREDENTIAL_SOURCE_REPAIR_REQUIRED");
  return { sessionVersion: Number(completed?.session_version || 0) };
};

export const createSupabaseCreatorAccount = async ({
  referral, password, passwordHash = "", authUserId = "",
  sourceRevision = "", sourceHash = "", adminClient = createSupabaseAdminClient(),
} = {}) => {
  const normalizedPassword = normalizePassword(password);
  if (normalizedPassword && !isValidNewPassword(normalizedPassword)) throw new Error(NEW_PASSWORD_REQUIREMENT);
  const email = normalizeIdentifier(referral?.creatorEmail);
  const code = normalizeIdentifier(referral?.slug?.current);
  const legacyId = String(referral?._id || "").trim();
  if (!email || !code || !legacyId) throw new Error("Creator account metadata is incomplete.");

  const existingAccount = await resolveSupabaseAccountAlias({ identifier: email, adminClient });
  const requestedUserId = String(authUserId || "").trim();
  if (
    existingAccount?.user_id &&
    ((requestedUserId && existingAccount.user_id !== requestedUserId) ||
      (!requestedUserId && !(existingAccount.roles || []).includes("creator")))
  ) {
    throw new Error("Creator email is already linked to another account.");
  }

  const userId = requestedUserId || existingAccount?.user_id || deterministicUuid(email);
  const displayName = String(referral.name || code).trim();
  let createdUserId = "";
  if (requestedUserId) {
    const existing = await adminClient.auth.admin.getUserById(requestedUserId);
    const user = existing.data?.user;
    const linkedAccount = await resolveSupabaseAccountByUserId({ userId: requestedUserId, adminClient });
    if (existing.error || !user || normalizeIdentifier(linkedAccount?.verified_real_email) !== email) {
      throw new Error("Creator social signup email does not match Auth.");
    }
    const roles = [...new Set([...(Array.isArray(user.app_metadata?.roles) ? user.app_metadata.roles : []), "creator"])];
    const updated = await adminClient.auth.admin.updateUserById(requestedUserId, {
      ...(normalizedPassword ? { password: normalizedPassword } : {}),
      user_metadata: { ...user.user_metadata, display_name: displayName, migration_source: "roo-industries-website" },
      app_metadata: { ...user.app_metadata, roles },
    });
    if (updated.error) throw new Error("Supabase creator Auth update failed.");
  } else {
    const importedHash = String(passwordHash || "").trim();
    if (importedHash && !BCRYPT_RE.test(importedHash)) throw new Error("Creator password import requires bcrypt.");
    const digestFingerprint = importedHash ? fingerprintPasswordHash(importedHash) : "";
    const authAttributes = {
      email,
      email_confirm: true,
      ...(importedHash ? { password_hash: importedHash } : { password: normalizedPassword }),
      user_metadata: { display_name: displayName, migration_source: "roo-industries-website" },
      ...(digestFingerprint ? { app_metadata: { credential_digest_fingerprint: digestFingerprint } } : {}),
    };
    const existingAuth = await adminClient.auth.admin.getUserById(userId);
    if (existingAuth.error && Number(existingAuth.error.status || 0) !== 404) {
      throw new Error("Supabase creator Auth inventory failed.");
    }
    if (existingAuth.data?.user) {
      const currentUser = existingAuth.data.user;
      const { password_hash: _ignoredOnUpdate, ...updatable } = authAttributes;
      const digestAlreadyInstalled = Boolean(
        digestFingerprint && String(currentUser.app_metadata?.credential_digest_fingerprint || "") === digestFingerprint
      );
      if (importedHash && !normalizedPassword && !digestAlreadyInstalled) {
        throw Object.assign(
          new Error("Supabase creator password import cannot update an existing Auth user from a hash."),
          { code: "SUPABASE_AUTH_PASSWORD_PLAINTEXT_REQUIRED" }
        );
      }
      const updated = await adminClient.auth.admin.updateUserById(userId, {
        ...updatable,
        ...(normalizedPassword ? { password: normalizedPassword } : {}),
        app_metadata: {
          ...(currentUser.app_metadata || {}),
          ...(normalizedPassword ? (authAttributes.app_metadata || {}) : {}),
        },
      });
      if (updated.error) throw new Error("Supabase creator Auth update failed.");
    } else {
      const created = await adminClient.auth.admin.createUser({ id: userId, ...authAttributes });
      if (created.error) throw new Error("Supabase creator Auth creation failed.");
      createdUserId = created.data?.user?.id || "";
    }
  }

  try {
    requireRpcData(
      await adminClient.rpc("roo_upsert_native_creator_account", {
        p_account: {
          user_id: userId,
          primary_email: email,
          display_name: displayName,
          referral_code: code,
          paypal_email: normalizeIdentifier(referral.paypalEmail) || null,
          contact_discord: String(referral.contactDiscord || "").trim() || null,
          registration_status: String(referral.registrationStatus || "").trim() || "active",
          legacy_sanity_id: legacyId,
          source_revision: sourceRevision || referral._rev || null,
          source_hash: sourceHash || null,
        },
      }),
      "creator account upsert"
    );
    requireRpcData(
      await adminClient.rpc("roo_reconcile_auth_identity_links", { p_user_id: userId }),
      "creator identity reconciliation"
    );
  } catch (error) {
    if (createdUserId) await adminClient.auth.admin.deleteUser(createdUserId).catch(() => {});
    throw error;
  }

  return { userId, account: await resolveSupabaseAccountByUserId({ userId, adminClient }) };
};

export const bootstrapSupabaseNativeAccount = async ({ userId, adminClient = createSupabaseAdminClient() } = {}) => {
  const normalizedUserId = String(userId || "").trim();
  if (!UUID_RE.test(normalizedUserId)) throw new Error("A valid Supabase Auth user id is required.");
  const account = requireRpcData(
    await adminClient.rpc("roo_bootstrap_native_account", { p_user_id: normalizedUserId }),
    "native account bootstrap"
  );
  requireRpcData(
    await adminClient.rpc("roo_reconcile_auth_identity_links", { p_user_id: normalizedUserId }),
    "identity reconciliation"
  );
  return account;
};

export const createVerifiedSupabaseBrowserSession = async ({
  userId, expectedLegacySanityId = "",
  adminClient = createSupabaseAdminClient(), authClient = createSupabaseAuthClient(),
} = {}) => {
  const account = await resolveSupabaseAccountByUserId({ userId, adminClient });
  const roles = Array.isArray(account?.roles) ? account.roles : [];
  const expectedLegacyId = String(expectedLegacySanityId || "").trim();
  const linkedLegacyId = String(account?.creator_legacy_sanity_id || account?.legacy_sanity_id || "").trim();
  if (
    account?.status !== "active" ||
    account?.creator_active !== true ||
    !roles.includes("creator") ||
    (expectedLegacyId && linkedLegacyId !== expectedLegacyId)
  ) {
    throw Object.assign(new Error("Creator account activation is incomplete."), {
      code: "CREATOR_ACCOUNT_INACTIVE", status: 409, statusCode: 409,
    });
  }
  const email = normalizeIdentifier(account?.verified_real_email);
  if (!email) throw new Error("A verified real email is required for browser sign-in.");
  const generated = await adminClient.auth.admin.generateLink({ type: "magiclink", email });
  const tokenHash = String(generated.data?.properties?.hashed_token || "").trim();
  if (generated.error || !tokenHash) throw new Error("Supabase browser sign-in grant could not be created.");
  const verified = await authClient.auth.verifyOtp({ token_hash: tokenHash, type: "magiclink" });
  if (verified.error || verified.data?.user?.id !== userId || !verified.data?.session) {
    throw new Error("Supabase browser sign-in grant could not be verified.");
  }
  return { account, session: verified.data.session };
};

export const requireSupabaseBearerUser = async ({
  authorization, adminClient = createSupabaseAdminClient(), requireVerifiedEmail = true,
} = {}) => {
  const match = String(authorization || "").match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return { ok: false, status: 401, reason: "missing_token" };
  const result = await adminClient.auth.getUser(match[1]);
  if (result.error || !result.data?.user) return { ok: false, status: 401, reason: "invalid_token" };
  const user = result.data.user;
  const account = await resolveSupabaseAccountByUserId({ userId: user.id, adminClient });
  if (account?.status !== "active") return { ok: false, status: 403, reason: "account_inactive" };
  const verifiedEmail = normalizeIdentifier(account?.verified_real_email);
  if (requireVerifiedEmail && !verifiedEmail) return { ok: false, status: 403, reason: "email_not_verified" };
  return { ok: true, user, account, verifiedEmail, accessToken: match[1] };
};

export const assertSupabaseCredentialOperationRetry = (row, { allowPreparedPlaintextRetry = false } = {}) => {
  const plaintextRetry =
    allowPreparedPlaintextRetry &&
    row?.status === "prepared" &&
    row.last_error_code === "CREDENTIAL_AUTH_PLAINTEXT_REQUIRED";
  if (!["prepared", "auth_applied", "mirrored"].includes(row?.status)) {
    throw Object.assign(new Error("Credential source operation is not ready."), { code: "55000" });
  }
  if (row.source_recovery_blocked && !plaintextRetry) {
    throw Object.assign(new Error("Credential source operation requires audited repair."), {
      code: "CREDENTIAL_SOURCE_REPAIR_REQUIRED", credentialRecoveryRecorded: true, retryState: "parked",
    });
  }
  const nextRetryAt = Date.parse(String(row.next_retry_at || ""));
  if (!plaintextRetry && Number.isFinite(nextRetryAt) && nextRetryAt > Date.now()) {
    throw Object.assign(new Error("Credential recovery is waiting for its retry window."), {
      code: String(row.last_error_code || "CREDENTIAL_RECOVERY_BACKOFF"),
      credentialRecoveryRecorded: true,
      retryState: "backoff",
      nextRetryAt: row.next_retry_at,
    });
  }
  try {
    resolveStoreBackend(row.source_backend);
  } catch {
    throw Object.assign(new Error("Credential source operation requires audited repair."), {
      code: "CREDENTIAL_SOURCE_REPAIR_REQUIRED",
    });
  }
};
