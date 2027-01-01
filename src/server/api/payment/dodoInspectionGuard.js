import { logSafeError } from "../../safeErrorLog.js";
import { assertPayloadBudget, isPayloadBudgetError } from "../../supabase/documentClient.js";
import { inspectDodoCheckout, settledDodoPaymentState } from "./dodoProvider.js";
import {
  buildCaptureLineageUpdates,
  exhaustedLiveDodoStateNeedsResume,
  exhaustedPendingCleanupNeedsResume,
  hasActiveLateCaptureWatch,
} from "./lateCaptureRecovery.js";
import { PARTIAL_CAPTURE_DODO_STATES } from "./paymentFailureReason.js";
import { ALL_PENDING_AND_PARTIAL_DODO_STATES, hasExplicitOwnerReview, hasKnownCaptureRecord, hasPreservedOwnerReview } from "./paymentRecoveryState.js";
import {
  buildPaymentRecordEvent,
  getPaymentRecordById,
  PAYMENT_RECORD_TYPE,
  PAYMENT_STATUS_ABANDONED,
  PAYMENT_STATUS_BOOKED,
  PAYMENT_STATUS_EMAIL_PARTIAL,
  PAYMENT_STATUS_FAILED,
  PAYMENT_STATUS_NEEDS_RECOVERY,
  PAYMENT_STATUS_REFUNDED,
} from "./paymentRecord.js";
import { observedProviderState } from "./providerPaymentState.js";

export const LATE_CAPTURE_WATCH_SECONDS = 24 * 60 * 60;
export const NEVER_AGAIN = "9999-12-31T23:59:59.999Z";
const SETTLED_STATUSES = [PAYMENT_STATUS_BOOKED, PAYMENT_STATUS_EMAIL_PARTIAL, PAYMENT_STATUS_REFUNDED];
const MISMATCH_REASONS = ["dodo_payment_binding_mismatch", "dodo_session_mismatch"];
const CAPTURE_ONLY_CHECK_REASONS = ["dodo_currency_mismatch", "dodo_amount_mismatch", "dodo_product_mismatch"];
const lower = (value) => String(value || "").trim().toLowerCase();

export const nowIso = () => new Date().toISOString();
export const futureIso = (seconds) => new Date(Date.now() + Math.max(1, Number(seconds) || 1) * 1000).toISOString();
export const isConflict = (error) => Number(error?.statusCode || error?.status || 0) === 409;
export const isFutureIso = (value) => {
  const ts = new Date(value || "").getTime();
  return Number.isFinite(ts) && ts > Date.now();
};

export const getDocumentByTypeAndId = async (client, type, id) => {
  const cleanId = String(id || "").trim();
  return cleanId ? client.fetch(`*[_type == $type && _id == $id][0]`, { type, id: cleanId }) : null;
};

export const paymentIdPatch = (current, providerPaymentId) => {
  const cleanId = String(providerPaymentId || "").trim();
  return cleanId && !String(current?.providerPaymentId || "").trim() ? { providerPaymentId: cleanId } : {};
};

export const stateObsPatch = (current, state, options = {}) =>
  state ? observedProviderState(current, state, options) : {};

export const isLockedOrSettled = (record) =>
  SETTLED_STATUSES.includes(lower(record?.status)) ||
  record?.dodoDisputeActive === true ||
  ["refunded", "disputed"].includes(record?.providerPaymentState) ||
  hasPreservedOwnerReview(record);

export const persistDodoInspectionEvidence = async ({
  client, record, inspection, patchRecord, recordState = true, stopOnConflict = false, onConflict = null,
}) => {
  if (!record?._id || !inspection || MISMATCH_REASONS.includes(inspection.reason) || lower(inspection.payment?.status) === "succeeded") {
    return record;
  }
  const cleanId = String(inspection.providerPaymentId || inspection.payment?.payment_id || "").trim();
  const state = inspection.payment
    ? settledDodoPaymentState(inspection.payment)
    : String(inspection.providerPaymentState || "").trim();
  if (!cleanId && !state && !inspection.payment) return record;
  let current = record;
  for (let attempt = 0; attempt < 3 && current?._id; attempt += 1) {
    if (isLockedOrSettled(current) || hasKnownCaptureRecord(current)) return current;
    const set = {
      ...(recordState ? stateObsPatch(current, state) : {}),
      ...paymentIdPatch(current, cleanId),
      ...(current.dodoAttemptObserved !== true ? { dodoAttemptObserved: true } : {}),
    };
    if (!Object.keys(set).length) return current;
    try {
      return await patchRecord({ client, record: current, set });
    } catch (error) {
      if (!isConflict(error)) throw error;
      current = (await getPaymentRecordById(client, current._id)) || current;
      if (stopOnConflict) {
        if (typeof onConflict === "function") onConflict(current);
        return current;
      }
    }
  }
  return current;
};

const escalateOwnerReview = async ({ client, record, reason, source, patchRecord, logPrefix, shouldStop, buildSet }) => {
  let current = (await getPaymentRecordById(client, record._id)) || record;
  for (let attempt = 0; attempt < 3 && current?._id; attempt += 1) {
    if (shouldStop(current)) return current;
    try {
      const escalated = await patchRecord({
        client,
        record: current,
        set: {
          status: PAYMENT_STATUS_NEEDS_RECOVERY,
          recoveryReason: reason,
          recoveryOwnerReviewRequired: true,
          reconciliationRecoveryTerminal: true,
          resourceReleasePending: false,
          resourceReleaseTargetStatus: "",
          resourceReleaseReason: "",
          finalizationLeaseId: "",
          finalizationLeaseExpiresAt: "",
          ...buildSet(current),
        },
        event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_NEEDS_RECOVERY, source, reason }),
      });
      logSafeError(`${logPrefix}: ${current._id}`, Object.assign(new Error(reason), { code: reason }));
      return escalated;
    } catch (error) {
      if (!isConflict(error)) throw error;
      current = (await getPaymentRecordById(client, current._id)) || current;
    }
  }
  return current;
};

export const escalateDodoMismatchToOwnerReview = ({
  client, record, reason, source = "reconcile", providerPaymentState = "", patchRecord,
}) =>
  escalateOwnerReview({
    client, record, reason, source, patchRecord,
    logPrefix: "Dodo mismatch escalated to owner review",
    shouldStop: (current) => SETTLED_STATUSES.includes(lower(current.status)),
    buildSet: (current) => ({
      ...(providerPaymentState && !MISMATCH_REASONS.includes(reason) ? observedProviderState(current, providerPaymentState) : {}),
      providerRecoveryTerminal: true,
      providerRecoveryTerminalReason: reason,
      nextRecoveryAt: "",
      dodoAttemptObserved: true,
    }),
  });

export const escalateExhaustedCleanupToOwnerReview = ({ client, record, source = "reconcile", patchRecord }) =>
  escalateOwnerReview({
    client, record, reason: "resource_release_exhausted_owner_review", source, patchRecord,
    logPrefix: "Exhausted cleanup escalated to owner review",
    shouldStop: (current) => isLockedOrSettled(current) || hasKnownCaptureRecord(current),
    buildSet: () => ({ nextRecoveryAt: NEVER_AGAIN }),
  });

export const vetoDodoPendingCleanup = async ({
  client, record, observedState = "", providerPaymentId = "", targetStatus = "",
  source = "reconcile", reason = "dodo_payment_still_live", patchRecord,
}) => {
  let current = (await getPaymentRecordById(client, record._id)) || record;
  for (let attempt = 0; attempt < 4 && current?._id; attempt += 1) {
    if (
      isLockedOrSettled(current) || hasKnownCaptureRecord(current) ||
      ([PAYMENT_STATUS_FAILED, PAYMENT_STATUS_ABANDONED].includes(lower(current.status)) && current.resourceReleasePending !== true)
    ) {
      return { ok: true, httpStatus: 200, paymentRecord: current };
    }
    const lineage = {
      ...buildCaptureLineageUpdates(current),
      ...(targetStatus === PAYMENT_STATUS_FAILED ? { capturedAfterFailure: true } : {}),
      ...(targetStatus === PAYMENT_STATUS_ABANDONED ? { capturedAfterAbandonment: true } : {}),
    };
    try {
      const saved = await patchRecord({
        client,
        record: current,
        set: {
          ...stateObsPatch(current, observedState),
          ...paymentIdPatch(current, providerPaymentId),
          ...lineage,
          status: PAYMENT_STATUS_NEEDS_RECOVERY,
          recoveryReason: reason,
          reconciliationRecoveryTerminal: false,
          resourceReleasePending: false,
          resourceReleaseTargetStatus: "",
          resourceReleaseReason: "",
          nextRecoveryAt: nowIso(),
          finalizationLeaseId: "",
          finalizationLeaseExpiresAt: "",
          ...(current.provider === "dodo" ? { dodoAttemptObserved: true } : {}),
        },
        event: buildPaymentRecordEvent({ status: PAYMENT_STATUS_NEEDS_RECOVERY, source, reason }),
      });
      return { ok: false, httpStatus: 202, reason, paymentRecord: saved };
    } catch (error) {
      if (!isConflict(error)) throw error;
      current = (await getPaymentRecordById(client, current._id)) || current;
    }
  }
  return { ok: false, httpStatus: 202, reason: "payment_record_update_conflict", paymentRecord: current };
};

export const finalizeExhaustedCleanup = async ({
  client, record, targetStatus, reason, observedState = "", providerPaymentId = "",
  failureFields = {}, source = "reconcile", patchRecord, getNextPaymentRecoveryAt,
  buildPublicStatusBody, includeRefreshedHold = false, freshLiveTerminal = false,
}) => {
  const current = record?._rev ? record : (await getPaymentRecordById(client, record._id)) || record;
  if (isLockedOrSettled(current) || hasKnownCaptureRecord(current)) {
    return { ok: true, httpStatus: 200, paymentRecord: current, response: buildPublicStatusBody(current, { includeRefreshedHold }) };
  }
  const storedState = lower(current.providerPaymentState);
  const partialCaptured = PARTIAL_CAPTURE_DODO_STATES.includes(storedState);
  if (partialCaptured || (!freshLiveTerminal && ALL_PENDING_AND_PARTIAL_DODO_STATES.has(storedState))) {
    const vetoed = await vetoDodoPendingCleanup({
      client, record: current, observedState: storedState, providerPaymentId, targetStatus, source,
      reason: partialCaptured ? "dodo_partial_capture_requires_recovery" : "dodo_payment_still_live",
      patchRecord,
    });
    return {
      ok: vetoed.ok, httpStatus: vetoed.httpStatus, reason: vetoed.reason,
      paymentRecord: vetoed.paymentRecord, response: buildPublicStatusBody(vetoed.paymentRecord, { includeRefreshedHold }),
    };
  }
  const terminalStatus =
    targetStatus === PAYMENT_STATUS_FAILED || lower(current.status) === PAYMENT_STATUS_FAILED
      ? PAYMENT_STATUS_FAILED : PAYMENT_STATUS_ABANDONED;
  const watchUntil = hasActiveLateCaptureWatch(current) ? current.lateCaptureWatchUntil : futureIso(LATE_CAPTURE_WATCH_SECONDS);
  const missingFailureFields = terminalStatus === PAYMENT_STATUS_FAILED && !String(current.paymentFailureCode || "").trim() ? failureFields : {};
  let saved = current;
  try {
    saved = await patchRecord({
      client,
      record: current,
      set: {
        ...stateObsPatch(current, observedState, { allowTerminal: freshLiveTerminal }),
        ...paymentIdPatch(current, providerPaymentId),
        ...missingFailureFields,
        status: terminalStatus,
        recoveryReason: "resource_release_exhausted",
        recoveryFailureCount: 12,
        recoveryAttemptCount: 12,
        reconciliationRecoveryTerminal: true,
        providerRecoveryTerminal: false,
        resourceReleasePending: true,
        resourceReleaseTargetStatus: terminalStatus,
        resourceReleaseReason: reason,
        lateCaptureWatchUntil: watchUntil,
        nextRecoveryAt: getNextPaymentRecoveryAt(1),
        finalizationLeaseId: "",
        finalizationLeaseExpiresAt: "",
        ...(current.provider === "dodo" ? { dodoAttemptObserved: true } : {}),
      },
      event: buildPaymentRecordEvent({ status: terminalStatus, source, reason: "resource_release_exhausted" }),
    });
  } catch (error) {
    if (!isConflict(error)) throw error;
    saved = (await getPaymentRecordById(client, current._id)) || current;
  }
  return {
    ok: false, httpStatus: 202, reason: "resource_release_exhausted",
    paymentRecord: saved, response: buildPublicStatusBody(saved, { includeRefreshedHold }),
  };
};

export const resumeExhaustedDodoRecord = async ({ client, record, mode, dodoEnabled = true, patchRecord }) => {
  const current = (await getPaymentRecordById(client, record._id)) || record;
  const eligible = mode === "live"
    ? exhaustedLiveDodoStateNeedsResume(current, { dodoEnabled })
    : exhaustedPendingCleanupNeedsResume(current, { dodoEnabled });
  if (isLockedOrSettled(current) || hasKnownCaptureRecord(current) || !eligible) return { ok: true, record: current };
  const baseReset = { reconciliationRecoveryTerminal: false, recoveryAttemptCount: 0, recoveryFailureCount: 0, nextRecoveryAt: nowIso() };
  const set = mode === "live"
    ? {
        ...buildCaptureLineageUpdates(current), ...baseReset,
        status: PAYMENT_STATUS_NEEDS_RECOVERY, resourceReleasePending: false,
        resourceReleaseTargetStatus: "", resourceReleaseReason: "",
      }
    : baseReset;
  const eventStatus = mode === "live" ? PAYMENT_STATUS_NEEDS_RECOVERY : lower(current.status || PAYMENT_STATUS_NEEDS_RECOVERY);
  const reason = mode === "live" ? "exhausted_live_dodo_state_resumed" : "exhausted_cleanup_resumed";
  try {
    return {
      ok: true,
      record: await patchRecord({ client, record: current, set, event: buildPaymentRecordEvent({ status: eventStatus, source: "reconcile", reason }) }),
    };
  } catch (error) {
    if (!isConflict(error)) throw error;
    return { ok: false, record: current };
  }
};

export const resumeParkedDodoCaptureChecks = async ({ client, patchRecord, ownsRecord, onOversized }) => {
  const parked = await client.fetch(
    `*[_type == $type && provider == $provider && status == $status && providerRecoveryTerminal == $terminal && providerRecoveryTerminalReason in $reasons && reconciliationRecoveryTerminal in $open && recoveryOwnerReviewRequired in $open][0...50]`,
    { type: PAYMENT_RECORD_TYPE, provider: "dodo", status: PAYMENT_STATUS_NEEDS_RECOVERY, terminal: true, reasons: CAPTURE_ONLY_CHECK_REASONS, open: [false, null] },
    { perRecord: true }
  );
  const resume = async (record) => {
    if (hasExplicitOwnerReview(record) || !ownsRecord(record)) return;
    assertPayloadBudget([record]);
    const inspection = await inspectDodoCheckout({ record });
    if (inspection.retryable === false && inspection.state !== "disabled") {
      await escalateDodoMismatchToOwnerReview({
        client, record, reason: inspection.reason,
        providerPaymentState: inspection.providerPaymentState || "", patchRecord,
      });
      return;
    }
    if (inspection.noPaymentId !== true && !(inspection.coreValidated === true && inspection.recognizedStatus === true)) return;
    try {
      await patchRecord({
        client, record,
        set: { ...stateObsPatch(record, inspection.settledState), providerRecoveryTerminal: false, providerRecoveryTerminalReason: "", nextRecoveryAt: "" },
        event: buildPaymentRecordEvent({
          status: PAYMENT_STATUS_NEEDS_RECOVERY, source: "reconcile",
          reason: "dodo_capture_check_park_resumed", data: { previousReason: record.providerRecoveryTerminalReason },
        }),
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  };
  for (const record of Array.isArray(parked) ? parked : []) {
    try {
      await resume(record);
    } catch (error) {
      if (!isPayloadBudgetError(error)) throw error;
      onOversized(error);
    }
  }
};
