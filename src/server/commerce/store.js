import envValue from "../supabase/envValue.cjs";

const { normalizeBackend } = envValue;

export class CommerceStore {
  constructor({ client, backend = "supabase", cutoverGeneration = 0 } = {}) {
    if (!client) throw new Error("A commerce document backend is required.");
    this.client = client;
    this.backend = normalizeBackend(
      client.backend,
      normalizeBackend(backend, "supabase")
    );
    this.cutoverGeneration = Math.max(
      0,
      Number(client.cutoverGeneration ?? cutoverGeneration) || 0
    );
    this.commerceOnly = true;
    if (typeof client.getDocumentsByIds === "function") {
      this.getDocumentsByIds = (ids, options) =>
        this.client.getDocumentsByIds(ids, options);
    }
  }

  fetch(query, params, options) {
    return this.client.fetch(query, params, options);
  }

  documentBatches(options) {
    return this.client.documentBatches(options);
  }

  referralEarnings(options) {
    return typeof this.client.referralEarnings === "function"
      ? this.client.referralEarnings(options)
      : null;
  }

  upgradeBookingChain(options) {
    return typeof this.client.upgradeBookingChain === "function"
      ? this.client.upgradeBookingChain(options)
      : null;
  }

  derivedCount(options) {
    return typeof this.client.derivedCount === "function"
      ? this.client.derivedCount(options)
      : null;
  }

  getDocument(id) {
    return typeof this.client.getDocument === "function"
      ? this.client.getDocument(id)
      : this.client.fetch(`*[_id == $id][0]`, { id });
  }

  async fetchAvailability({ bookingsQuery, holdsQuery, slotLocksQuery } = {}) {
    if (typeof this.client.fetchAvailability === "function") {
      return this.client.fetchAvailability();
    }
    const [bookings, holds, slotLocks] = await Promise.all([
      this.client.fetch(bookingsQuery),
      this.client.fetch(holdsQuery),
      this.client.fetch(slotLocksQuery),
    ]);
    return { bookings, holds, slotLocks };
  }

  create(document, ...args) {
    return this.client.create(document, ...args);
  }

  createIfNotExists(document, ...args) {
    return this.client.createIfNotExists(document, ...args);
  }

  createOrReplace(document, ...args) {
    return this.client.createOrReplace(document, ...args);
  }

  patch(id) {
    return this.client.patch(id);
  }

  transaction() {
    return this.client.transaction();
  }

  delete(target, ...args) {
    return this.client.delete(target, ...args);
  }

  config() {
    return typeof this.client.config === "function"
      ? this.client.config()
      : { projectId: this.backend, dataset: "commerce" };
  }

  startReconcileCleanupRun(o) { return this.client.startReconcileCleanupRun?.(o); }
  fetchOwnerReviewDodoDocuments(o) { return this.client.fetchOwnerReviewDodoDocuments?.(o); }
  beginReconcileRecordInspection(o) { return this.client.beginReconcileRecordInspection?.(o); }
  clearReconcileCleanupBlock(o) { return this.client.clearReconcileCleanupBlock?.(o); }
  failReconcileCleanupRun(o) { return this.client.failReconcileCleanupRun?.(o); }
  completeReconcileCleanupRun(o) { return this.client.completeReconcileCleanupRun?.(o); }

  get shadowClient() {
    return this.client.shadowClient || null;
  }
}

export const createCommerceStore = (options = {}) => new CommerceStore(options);
