import crypto from "node:crypto";
import envValue from "./envValue.cjs";
import { createSupabaseAdminClient } from "./adminClient.js";
import { WRITE_CONFLICT_CODE } from "./writeConflict.js";

const { resolveStoreBackend } = envValue;

const STATUS_BY_CODE = {
  "22023": 400,
  "23505": 409,
  [WRITE_CONFLICT_CODE]: 409,
  "55000": 503,
  "55006": 503,
  "57014": 503,
  P0002: 404,
  PGRST000: 503,
  PGRST001: 503,
  PGRST002: 503,
};

const serviceError = (message, code) =>
  Object.assign(new Error(message), { code, status: 503, statusCode: 503 });

const sortValue = (value) => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = sortValue(value[key]);
    return result;
  }, {});
};

export const stableJson = (value) => JSON.stringify(sortValue(value));

export const hashShadowDocument = (document) =>
  crypto.createHash("sha256").update(stableJson(document)).digest("hex");

const requireShadowDocumentArray = (documents) => {
  if (
    !Array.isArray(documents) ||
    documents.some(
      (doc) =>
        !doc || typeof doc !== "object" || Array.isArray(doc) ||
        typeof doc._id !== "string" || !doc._id.trim() ||
        typeof doc._type !== "string" || !doc._type.trim()
    )
  ) {
    throw serviceError("Shadow document read returned an invalid response.", "SUPABASE_DOCUMENT_RESPONSE_INVALID");
  }
  return documents;
};

const requireRpcData = ({ data, error, status }, operation) => {
  if (!error) return data;
  const code = error.code || "SUPABASE_RPC_FAILED";
  const httpStatus = Number(error.status || status || 0);
  const resolvedStatus = STATUS_BY_CODE[code] || Number(error.status || 0) || 500;
  throw Object.assign(new Error(`Supabase ${operation} failed.`), {
    code,
    ...(httpStatus >= 400 ? { upstreamStatus: httpStatus } : {}),
    status: resolvedStatus,
    statusCode: resolvedStatus,
  });
};

const callRpc = async (client, fn, args, operation) =>
  requireRpcData(await client.rpc(fn, args), operation);

const listOrNull = (values) => (Array.isArray(values) && values.length > 0 ? values : null);
const clamp = (value, min, max, fallback) => Math.max(min, Math.min(max, Number(value) || fallback));

export const fetchCommerceDocumentIds = async ({ client = createSupabaseAdminClient(), documentType } = {}) => {
  const rows = await callRpc(
    client,
    "roo_commerce_canonical_manifest_for_types",
    { p_document_types: [documentType] },
    "commerce canonical manifest"
  );
  if (!Array.isArray(rows) || rows.some((row) =>
    !row || typeof row.id !== "string" || !row.id.trim() || typeof row.tombstoned !== "boolean"
  )) {
    throw serviceError("Commerce manifest returned an invalid response.", "SUPABASE_DOCUMENT_RESPONSE_INVALID");
  }
  return rows.filter((row) => !row.tombstoned).map((row) => row.id);
};

export const fetchShadowDocuments = async ({
  documentTypes = null, ids = null, filters = [], limit = 500,
  allowLegacyFallback = true, client = createSupabaseAdminClient(),
} = {}) => {
  const targeted = await client.rpc("roo_fetch_shadow_documents_targeted", {
    p_document_types: listOrNull(documentTypes),
    p_ids: listOrNull(ids),
    p_filters: Array.isArray(filters) ? filters : [],
    p_limit: clamp(limit, 1, 1000, 500),
  });
  let data;
  if (targeted?.error && ["42883", "PGRST202"].includes(String(targeted.error.code || ""))) {
    if (!allowLegacyFallback) {
      throw serviceError("Targeted commerce reads are unavailable.", "COMMERCE_TARGETED_READ_UNAVAILABLE");
    }
    data = await callRpc(
      client,
      "roo_fetch_shadow_documents",
      { p_document_types: listOrNull(documentTypes) },
      "shadow fetch"
    );
  } else {
    data = requireRpcData(targeted, "targeted shadow fetch");
  }
  return requireShadowDocumentArray(data);
};

const requirePublicContentRevision = (value) => {
  const revision = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (Number.isSafeInteger(revision) && revision >= 0) return revision;
  throw serviceError("Public content read returned an invalid revision.", "SUPABASE_DOCUMENT_RESPONSE_INVALID");
};

export const fetchPublicContentDocuments = async ({
  documentTypes = null, ids = null, filters = [], limit = 500,
  client = createSupabaseAdminClient(), signal,
} = {}) => {
  const request = client.rpc("roo_fetch_public_content_documents", {
    p_document_types: listOrNull(documentTypes),
    p_ids: listOrNull(ids),
    p_filters: Array.isArray(filters) ? filters : [],
    p_limit: clamp(limit, 1, 1000, 500),
  });
  if (signal) request.abortSignal(signal);
  const data = requireRpcData(await request, "public content fetch");
  return {
    revision: requirePublicContentRevision(data?.revision),
    documents: requireShadowDocumentArray(data?.documents),
  };
};

export const readPublicContentRevision = async ({ client = createSupabaseAdminClient(), signal } = {}) => {
  const request = client.rpc("roo_read_public_content_revision");
  if (signal) request.abortSignal(signal);
  return requirePublicContentRevision(requireRpcData(await request, "public content revision"));
};

export const startReconcileCleanupRun = ({ leaseSeconds = 180, client = createSupabaseAdminClient() } = {}) =>
  callRpc(client, "roo_start_reconcile_cleanup_run", { p_lease_seconds: clamp(leaseSeconds, 1, 900, 180) }, "start reconcile cleanup run");

export const beginReconcileRecordInspection = ({ runId, paymentRecordId, client = createSupabaseAdminClient() } = {}) =>
  callRpc(
    client,
    "roo_begin_reconcile_record_inspection",
    { p_run_id: String(runId || ""), p_payment_record_id: String(paymentRecordId || "") },
    "begin reconcile record inspection"
  );

export const clearReconcileCleanupBlock = ({
  runId, paymentRecordId, conclusiveProviderEvidence = false, client = createSupabaseAdminClient(),
} = {}) =>
  callRpc(
    client,
    "roo_clear_reconcile_cleanup_block",
    {
      p_run_id: String(runId || ""),
      p_payment_record_id: String(paymentRecordId || ""),
      p_conclusive_provider_evidence: conclusiveProviderEvidence === true,
    },
    "clear reconcile cleanup block"
  );

export const failReconcileCleanupRun = ({ runId, client = createSupabaseAdminClient() } = {}) =>
  callRpc(client, "roo_fail_reconcile_cleanup_run", { p_run_id: String(runId || "") }, "fail reconcile cleanup run");

export const completeReconcileCleanupRun = ({ runId, client = createSupabaseAdminClient() } = {}) =>
  callRpc(client, "roo_complete_reconcile_cleanup_run", { p_run_id: String(runId || "") }, "complete reconcile cleanup run");

export const fetchOwnerReviewDodoDocuments = async ({
  runId = null, now, limit = 20, client = createSupabaseAdminClient(),
} = {}) => {
  const data = await callRpc(
    client,
    "roo_fetch_owner_review_dodo_documents",
    { p_run_id: runId ? String(runId) : null, p_now: String(now || new Date().toISOString()), p_limit: clamp(limit, 1, 100, 20) },
    "owner review dodo fetch"
  );
  return Array.isArray(data) ? data : [];
};

export const fetchRecoveryPaymentDocuments = async ({
  backend, statuses, refundedStatus, bookedStatus, abandonedStatus,
  dodoEnabled = true, now, limit = 50, runId = null, client = createSupabaseAdminClient(),
} = {}) => {
  const data = await callRpc(
    client,
    "roo_fetch_recovery_payment_documents",
    {
      p_backend: resolveStoreBackend(backend),
      p_statuses: Array.isArray(statuses) ? statuses : [],
      p_refunded_status: String(refundedStatus || "refunded"),
      p_booked_status: String(bookedStatus || "booked"),
      p_abandoned_status: String(abandonedStatus || "abandoned"),
      p_dodo_enabled: dodoEnabled === true,
      p_now: String(now || new Date().toISOString()),
      p_limit: clamp(limit, 1, 100, 50),
      p_run_id: runId ? String(runId) : null,
    },
    "recovery payment fetch"
  );
  return Array.isArray(data) ? data : [];
};

export const fetchReferralEarningsSummary = async ({
  referralId, referralCode, client = createSupabaseAdminClient(),
} = {}) =>
  (await callRpc(
    client,
    "roo_referral_earnings_summary",
    { p_referral_legacy_id: String(referralId || ""), p_referral_code: String(referralCode || "") },
    "referral earnings summary"
  )) || { xoc: 0, vertex: 0, total: 0, byPackage: {} };

export const fetchUpgradeBookingChain = async ({
  rootId, client = createSupabaseAdminClient(), pageSize = 250,
} = {}) => {
  const documents = [];
  let afterId = "";
  const limit = clamp(pageSize, 1, 500, 250);
  for (;;) {
    const page = await callRpc(
      client,
      "roo_upgrade_booking_chain",
      { p_root_legacy_id: String(rootId || ""), p_after_id: afterId || null, p_limit: limit },
      "upgrade booking chain"
    );
    const rows = Array.isArray(page) ? page : [];
    if (Buffer.byteLength(JSON.stringify(rows), "utf8") > 250 * 1024) {
      throw serviceError("Upgrade lookup exceeded its database payload budget.", "COMMERCE_PAYLOAD_BUDGET_EXCEEDED");
    }
    documents.push(...rows);
    if (rows.length < limit) return documents;
    const nextAfter = String(rows.at(-1)?._id || "");
    if (!nextAfter || nextAfter <= afterId) throw new Error("Upgrade lookup pagination did not advance.");
    afterId = nextAfter;
  }
};

export const fetchCommerceDerivedCount = async ({ kind, value, client = createSupabaseAdminClient() } = {}) =>
  Number(
    (await callRpc(
      client,
      "roo_commerce_derived_count",
      { p_kind: kind, p_value: String(value || "") },
      "commerce derived count"
    )) || 0
  );

export const fetchCommerceAvailability = async ({ client = createSupabaseAdminClient() } = {}) => {
  const data = await callRpc(client, "roo_fetch_commerce_availability", undefined, "commerce availability fetch");
  const result = {
    bookings: Array.isArray(data?.bookings) ? data.bookings : [],
    holds: Array.isArray(data?.holds) ? data.holds : [],
    slotLocks: Array.isArray(data?.slotLocks) ? data.slotLocks : [],
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 250 * 1024) {
    throw serviceError("Supabase commerce availability exceeded its payload budget.", "COMMERCE_PAYLOAD_BUDGET_EXCEEDED");
  }
  return result;
};

export const applyShadowMutations = async ({
  mutations, commandId = "", cutoverGeneration = 0, commerceMode = false, client = createSupabaseAdminClient(),
} = {}) => {
  if (!Array.isArray(mutations) || mutations.length < 1) return [];
  if (commerceMode) {
    const data = await callRpc(
      client,
      "roo_apply_commerce_document_mutations",
      {
        p_command_id: String(commandId || "").trim() || `commerce:${crypto.randomUUID()}`,
        p_mutations: mutations,
        p_cutover_generation: Math.max(0, Number(cutoverGeneration) || 0),
      },
      "commerce document mutation"
    );
    return Array.isArray(data?.results) ? data.results : [];
  }
  const data = await callRpc(client, "roo_apply_document_mutations", { p_mutations: mutations }, "document mutation");
  const onlyRateLimitBuckets = mutations.every(
    (mutation) =>
      ["create", "create_if_missing", "replace"].includes(mutation.operation) &&
      mutation.document?._type === "rateLimitBucket"
  );
  if (!onlyRateLimitBuckets) {
    await callRpc(client, "roo_refresh_operational_shadow", undefined, "operational shadow refresh");
  }
  return Array.isArray(data) ? data : [];
};
