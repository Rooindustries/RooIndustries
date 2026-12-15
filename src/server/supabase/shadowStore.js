import envValue from "./envValue.cjs";
const { resolveStoreBackend } = envValue;
import crypto from "node:crypto";
import { createSupabaseAdminClient } from "./adminClient.js";
import { WRITE_CONFLICT_CODE } from "./writeConflict.js";

const sortValue = (value) => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value)
    .sort()
    .reduce((result, key) => {
      result[key] = sortValue(value[key]);
      return result;
    }, {});
};

export const stableJson = (value) => JSON.stringify(sortValue(value));

export const buildCommerceCommandId = ({ mutations, cutoverGeneration = 0 } = {}) =>
  `commerce:${crypto
    .createHash("sha256")
    .update(
      stableJson({
        mutations: Array.isArray(mutations) ? mutations : [],
        cutoverGeneration: Math.max(0, Number(cutoverGeneration) || 0),
      })
    )
    .digest("hex")}`;

export const hashShadowDocument = (document) =>
  crypto.createHash("sha256").update(stableJson(document)).digest("hex");

export const requireShadowDocumentArray = (documents) => {
  if (!Array.isArray(documents) || documents.some((document) =>
    !document || typeof document !== "object" || Array.isArray(document) ||
    typeof document._id !== "string" || !document._id.trim() ||
    typeof document._type !== "string" || !document._type.trim())) {
    const failure = new Error("Shadow document read returned an invalid response.");
    failure.code = "SUPABASE_DOCUMENT_RESPONSE_INVALID";
    failure.status = 503;
    failure.statusCode = 503;
    throw failure;
  }
  return documents;
};

export const normalizeShadowDocument = (document) => {
  const id = String(document?._id || "").trim();
  const type = String(document?._type || "").trim();
  if (!id || !type) {
    throw new Error("Shadow documents require _id and _type.");
  }

  return {
    legacy_sanity_id: id,
    document_type: type,
    source_revision: String(document?._rev || "").trim() || null,
    source_hash: hashShadowDocument(document),
    source_created_at: String(document?._createdAt || "").trim() || null,
    source_updated_at: String(document?._updatedAt || "").trim() || null,
    payload: document,
  };
};

const requireRpcData = ({ data, error, status }, operation) => {
  if (error) {
    const failure = new Error(`Supabase ${operation} failed.`);
    failure.code = error.code || "SUPABASE_RPC_FAILED";
    const statusByCode = {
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
    const httpStatus = Number(error.status || status || 0);
    if (httpStatus >= 400) failure.upstreamStatus = httpStatus;
    failure.status =
      statusByCode[failure.code] || Number(error.status || 0) || 500;
    failure.statusCode = failure.status;
    throw failure;
  }
  return data;
};

export const fetchCommerceDocumentIds = async ({
  client = createSupabaseAdminClient(), documentType,
} = {}) => {
  const rows = requireRpcData(
    await client.rpc("roo_commerce_canonical_manifest_for_types", { p_document_types: [documentType] }),
    "commerce canonical manifest"
  );
  if (!Array.isArray(rows) || rows.some((row) =>
    !row || typeof row.id !== "string" || !row.id.trim() || typeof row.tombstoned !== "boolean")) {
    throw Object.assign(new Error("Commerce manifest returned an invalid response."), {
      code: "SUPABASE_DOCUMENT_RESPONSE_INVALID", status: 503, statusCode: 503,
    });
  }
  return rows.filter((row) => !row.tombstoned).map((row) => row.id);
};

export const importShadowDocuments = async ({
  documents,
  client = createSupabaseAdminClient(),
  batchSize = 100,
} = {}) => {
  const normalized = (documents || [])
    .map(normalizeShadowDocument)
    .sort((left, right) =>
      left.legacy_sanity_id.localeCompare(right.legacy_sanity_id)
    );
  let imported = 0;
  let skippedStale = 0;

  for (let index = 0; index < normalized.length; index += batchSize) {
    const batch = normalized.slice(index, index + batchSize);
    const result = requireRpcData(
      await client.rpc("roo_import_shadow_batch", { p_documents: batch }),
      "shadow import"
    );
    imported += Number(result?.imported ?? batch.length);
    skippedStale += Number(result?.skipped_stale ?? 0);
  }

  return { imported, skippedStale };
};

export const importCommerceShadowDocuments = async ({
  documents,
  client = createSupabaseAdminClient(),
  batchSize = 50,
} = {}) => {
  const normalized = (documents || [])
    .map(normalizeShadowDocument)
    .sort((left, right) =>
      left.legacy_sanity_id.localeCompare(right.legacy_sanity_id)
    );
  let imported = 0;
  let skippedStale = 0;

  for (let index = 0; index < normalized.length; index += batchSize) {
    const batch = normalized.slice(index, index + batchSize);
    const result = requireRpcData(
      await client.rpc("roo_import_and_project_commerce_shadow_batch", {
        p_documents: batch,
      }),
      "atomic commerce shadow import"
    );
    imported += Number(result?.import?.imported ?? batch.length);
    skippedStale += Number(result?.import?.skipped_stale ?? 0);
  }

  return { imported, skippedStale };
};

export const reconcileCommerceShadowDocuments = async ({
  sourceIds,
  documentTypes,
  snapshotStartedAt,
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await client.rpc(
      "roo_reconcile_and_project_commerce_shadow_sources_since",
      {
        p_source_ids: [...new Set((sourceIds || []).map(String))],
        p_document_types: [...new Set((documentTypes || []).map(String))],
        p_snapshot_started_at: snapshotStartedAt,
      }
    ),
    "atomic commerce shadow reconciliation"
  );

export const tombstoneShadowDocuments = async ({
  ids,
  deletedAt = new Date().toISOString(),
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await client.rpc("roo_tombstone_shadow_ids", {
      p_ids: [
        ...new Set(
          (ids || []).map((id) => String(id || "").trim()).filter(Boolean)
        ),
      ],
      p_deleted_at: deletedAt,
    }),
    "shadow tombstone"
  );

export const tombstoneCommerceShadowDocuments = async ({
  ids,
  deletedAt = new Date().toISOString(),
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await client.rpc("roo_tombstone_and_project_commerce_shadow_ids", {
      p_ids: [
        ...new Set(
          (ids || []).map((id) => String(id || "").trim()).filter(Boolean)
        ),
      ],
      p_deleted_at: deletedAt,
    }),
    "atomic commerce shadow tombstone"
  );

export const projectReferralAccountShadow = async ({
  ids,
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await client.rpc("roo_project_referral_account_shadow", {
      p_legacy_sanity_ids:
        Array.isArray(ids) && ids.length > 0 ? [...new Set(ids)] : null,
    }),
    "referral account shadow projection"
  );

export const fetchShadowDocuments = async ({
  documentTypes = null,
  ids = null,
  filters = [],
  limit = 500,
  allowLegacyFallback = true,
  client = createSupabaseAdminClient(),
} = {}) => {
  const targeted = await client.rpc("roo_fetch_shadow_documents_targeted", {
    p_document_types:
      Array.isArray(documentTypes) && documentTypes.length > 0
        ? documentTypes
        : null,
    p_ids: Array.isArray(ids) && ids.length > 0 ? ids : null,
    p_filters: Array.isArray(filters) ? filters : [],
    p_limit: Math.max(1, Math.min(1000, Number(limit) || 500)),
  });
  let data;
  if (
    targeted?.error &&
    ["42883", "PGRST202"].includes(String(targeted.error.code || ""))
  ) {
    if (!allowLegacyFallback) {
      const failure = new Error("Targeted commerce reads are unavailable.");
      failure.code = "COMMERCE_TARGETED_READ_UNAVAILABLE";
      failure.status = 503;
      failure.statusCode = 503;
      throw failure;
    }
    data = requireRpcData(
      await client.rpc("roo_fetch_shadow_documents", {
        p_document_types:
          Array.isArray(documentTypes) && documentTypes.length > 0
            ? documentTypes
            : null,
      }),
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
  const failure = new Error("Public content read returned an invalid revision.");
  failure.code = "SUPABASE_DOCUMENT_RESPONSE_INVALID";
  failure.status = 503;
  failure.statusCode = 503;
  throw failure;
};

export const fetchPublicContentDocuments = async ({
  documentTypes = null,
  ids = null,
  filters = [],
  limit = 500,
  client = createSupabaseAdminClient(),
  signal,
} = {}) => {
  const request = client.rpc("roo_fetch_public_content_documents", {
    p_document_types: Array.isArray(documentTypes) && documentTypes.length > 0 ? documentTypes : null,
    p_ids: Array.isArray(ids) && ids.length > 0 ? ids : null,
    p_filters: Array.isArray(filters) ? filters : [],
    p_limit: Math.max(1, Math.min(1000, Number(limit) || 500)),
  });
  if (signal) request.abortSignal(signal);
  const data = requireRpcData(await request, "public content fetch");
  return {
    revision: requirePublicContentRevision(data?.revision),
    documents: requireShadowDocumentArray(data?.documents),
  };
};

export const readPublicContentRevision = async ({
  client = createSupabaseAdminClient(),
  signal,
} = {}) => {
  const request = client.rpc("roo_read_public_content_revision");
  if (signal) request.abortSignal(signal);
  return requirePublicContentRevision(requireRpcData(await request, "public content revision"));
};

export const startReconcileCleanupRun = async ({ leaseSeconds = 180, client = createSupabaseAdminClient() } = {}) =>
  requireRpcData(await client.rpc("roo_start_reconcile_cleanup_run", { p_lease_seconds: Math.max(1, Math.min(900, Number(leaseSeconds) || 180)) }), "start reconcile cleanup run");

export const beginReconcileRecordInspection = async ({ runId, paymentRecordId, client = createSupabaseAdminClient() } = {}) =>
  requireRpcData(await client.rpc("roo_begin_reconcile_record_inspection", { p_run_id: String(runId || ""), p_payment_record_id: String(paymentRecordId || "") }), "begin reconcile record inspection");

export const clearReconcileCleanupBlock = async ({ runId, paymentRecordId, conclusiveProviderEvidence = false, client = createSupabaseAdminClient() } = {}) =>
  requireRpcData(await client.rpc("roo_clear_reconcile_cleanup_block", { p_run_id: String(runId || ""), p_payment_record_id: String(paymentRecordId || ""), p_conclusive_provider_evidence: conclusiveProviderEvidence === true }), "clear reconcile cleanup block");

export const failReconcileCleanupRun = async ({ runId, client = createSupabaseAdminClient() } = {}) =>
  requireRpcData(await client.rpc("roo_fail_reconcile_cleanup_run", { p_run_id: String(runId || "") }), "fail reconcile cleanup run");

export const completeReconcileCleanupRun = async ({ runId, client = createSupabaseAdminClient() } = {}) =>
  requireRpcData(await client.rpc("roo_complete_reconcile_cleanup_run", { p_run_id: String(runId || "") }), "complete reconcile cleanup run");

export const fetchOwnerReviewDodoDocuments = async ({ runId = null, now, limit = 20, client = createSupabaseAdminClient() } = {}) => {
  const data = requireRpcData(await client.rpc("roo_fetch_owner_review_dodo_documents", { p_run_id: runId ? String(runId) : null, p_now: String(now || new Date().toISOString()), p_limit: Math.max(1, Math.min(100, Number(limit) || 20)) }), "owner review dodo fetch");
  return Array.isArray(data) ? data : [];
};

export const fetchRecoveryPaymentDocuments = async ({
  backend,
  statuses,
  refundedStatus,
  bookedStatus,
  abandonedStatus,
  dodoEnabled = true,
  now,
  limit = 50,
  runId = null,
  client = createSupabaseAdminClient(),
} = {}) => {
  const data = requireRpcData(
    await client.rpc("roo_fetch_recovery_payment_documents", {
      p_backend: resolveStoreBackend(backend),
      p_statuses: Array.isArray(statuses) ? statuses : [],
      p_refunded_status: String(refundedStatus || "refunded"),
      p_booked_status: String(bookedStatus || "booked"),
      p_abandoned_status: String(abandonedStatus || "abandoned"),
      p_dodo_enabled: dodoEnabled === true,
      p_now: String(now || new Date().toISOString()),
      p_limit: Math.max(1, Math.min(100, Number(limit) || 50)),
      p_run_id: runId ? String(runId) : null,
    }),
    "recovery payment fetch"
  );
  return Array.isArray(data) ? data : [];
};

export const fetchReferralEarningsSummary = async ({
  referralId,
  referralCode,
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await client.rpc("roo_referral_earnings_summary", {
      p_referral_legacy_id: String(referralId || ""),
      p_referral_code: String(referralCode || ""),
    }),
    "referral earnings summary"
  ) || { xoc: 0, vertex: 0, total: 0, byPackage: {} };

export const fetchUpgradeBookingChain = async ({
  rootId,
  client = createSupabaseAdminClient(),
  pageSize = 250,
} = {}) => {
  const documents = [];
  let afterId = "";
  const limit = Math.max(1, Math.min(500, Number(pageSize) || 250));
  for (;;) {
    const page = requireRpcData(
      await client.rpc("roo_upgrade_booking_chain", {
        p_root_legacy_id: String(rootId || ""),
        p_after_id: afterId || null,
        p_limit: limit,
      }),
      "upgrade booking chain"
    );
    const rows = Array.isArray(page) ? page : [];
    if (Buffer.byteLength(JSON.stringify(rows), "utf8") > 250 * 1024) {
      const error = new Error("Upgrade lookup exceeded its database payload budget.");
      error.code = "COMMERCE_PAYLOAD_BUDGET_EXCEEDED";
      error.status = 503;
      error.statusCode = 503;
      throw error;
    }
    documents.push(...rows);
    if (rows.length < limit) return documents;
    const nextAfter = String(rows.at(-1)?._id || "");
    if (!nextAfter || nextAfter <= afterId) {
      throw new Error("Upgrade lookup pagination did not advance.");
    }
    afterId = nextAfter;
  }
};

export const fetchCommerceDerivedCount = async ({
  kind,
  value,
  client = createSupabaseAdminClient(),
} = {}) =>
  Number(
    requireRpcData(
      await client.rpc("roo_commerce_derived_count", {
        p_kind: kind,
        p_value: String(value || ""),
      }),
      "commerce derived count"
    ) || 0
  );

export const fetchCommerceAvailability = async ({
  client = createSupabaseAdminClient(),
} = {}) => {
  const data = requireRpcData(
    await client.rpc("roo_fetch_commerce_availability"),
    "commerce availability fetch"
  );
  const result = {
    bookings: Array.isArray(data?.bookings) ? data.bookings : [],
    holds: Array.isArray(data?.holds) ? data.holds : [],
    slotLocks: Array.isArray(data?.slotLocks) ? data.slotLocks : [],
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > 250 * 1024) {
    const error = new Error("Supabase commerce availability exceeded its payload budget.");
    error.code = "COMMERCE_PAYLOAD_BUDGET_EXCEEDED";
    error.status = 503;
    error.statusCode = 503;
    throw error;
  }
  return result;
};

export const applyShadowMutations = async ({
  mutations,
  commandId = "",
  cutoverGeneration = 0,
  commerceMode = false,
  client = createSupabaseAdminClient(),
} = {}) => {
  if (!Array.isArray(mutations) || mutations.length < 1) return [];
  if (commerceMode) {
    const resolvedCommandId =
      String(commandId || "").trim() ||
      `commerce:${crypto.randomUUID()}`;
    const data = requireRpcData(
      await client.rpc("roo_apply_commerce_document_mutations", {
        p_command_id: resolvedCommandId,
        p_mutations: mutations,
        p_cutover_generation: Math.max(0, Number(cutoverGeneration) || 0),
      }),
      "commerce document mutation"
    );
    return Array.isArray(data?.results) ? data.results : [];
  }
  const data = requireRpcData(
    await client.rpc("roo_apply_document_mutations", {
      p_mutations: mutations,
    }),
    "document mutation"
  );
  // These buckets have no operational projection (unlike refRateLimitBucket).
  // Keep their durable counts independent of unrelated commerce projections.
  const onlyRateLimitBuckets = mutations.every(
    (mutation) =>
      ["create", "create_if_missing", "replace"].includes(mutation.operation) &&
      mutation.document?._type === "rateLimitBucket"
  );
  if (!onlyRateLimitBuckets) await projectOperationalShadow({ client });
  return Array.isArray(data) ? data : [];
};

export const projectOperationalShadow = async ({
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(
    await client.rpc("roo_refresh_operational_shadow"),
    "operational shadow refresh"
  );

export const fetchShadowSummary = async ({
  client = createSupabaseAdminClient(),
} = {}) =>
  requireRpcData(await client.rpc("roo_shadow_summary"), "shadow summary");
