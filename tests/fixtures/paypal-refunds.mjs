import assert from 'node:assert/strict';
import { endOwnChannel } from '../../scripts/lib/own-channel.mjs';
import { createBookingContactFixture } from './booking-contact.mjs';
import { signPayPal } from './paypal-api.mjs';

const fixture = await createBookingContactFixture({ artifactName: 'paypal-refunds', paypal: true });
const { commerce, content, paypalApi } = fixture;
const { buildBookingSlotId } = await import('../../src/server/booking/slotIdentity.js');

const windowMs = 60 * 60 * 60 * 1000;
const keptMs = 182 * 24 * 60 * 60 * 1000;
const runMs = 300000;
const windows = Math.ceil(keptMs / windowMs) + 1;
const realNow = Date.now;
const parkedAt = () => new Date(realNow() - 2 * keptMs).toISOString();
const payments = [];
const running = new Map();
let interleaved = null;
let deliveries = 0;
let seeded = 0;
let pinned = 0;
const catchUpFailures = [];
const logError = console.error;
console.error = (label, metadata, ...rest) => {
  if (label === 'PayPal refund catch-up failed') catchUpFailures.push(metadata.code);
  logError(label, metadata, ...rest);
};

const paypalWebhook = (eventType, resource, eventId = `WH-FIXTURE-${++deliveries}`) => {
  const event = { id: eventId, event_type: eventType, resource_type: eventType.startsWith('CUSTOMER.DISPUTE') ? 'dispute' : 'capture', resource };
  return fixture.post('/api/payment/webhook/paypal', event, '', signPayPal(`transmission-${eventId}-${++deliveries}`, event));
};

const park = async ids => {
  for (const id of payments.filter(id => !ids.includes(id))) {
    const record = await commerce.getDocument(id);
    if (record.createdAt > parkedAt() || record.updatedAt > parkedAt()) {
      await commerce.patch(id).set({ createdAt: parkedAt(), updatedAt: parkedAt() }).commit();
    }
  }
};

const startPayment = async () => {
  const number = ++seeded;
  const ids = { referralId: `referral.paypal.${number}`, couponId: `coupon.paypal.${number}` };
  await content.create({ _id: ids.referralId, _type: 'referral', slug: { _type: 'slug', current: `paypalfriend${number}` },
    registrationStatus: 'verified', currentDiscountPercent: 5, currentCommissionPercent: 10, successfulReferrals: 5,
    backendOwner: 'supabase', cutoverGeneration: 0 });
  await commerce.create({ _id: ids.couponId, _type: 'coupon', code: `PAYPAL${number}`, isActive: true, discountType: 'percent',
    discountPercent: 10, canCombineWithReferral: true, timesUsed: 3, activeReservations: 0, maxUses: 0,
    backendOwner: 'supabase', cutoverGeneration: 0 });
  const payload = await fixture.hold({ packageTitle: 'Performance Vertex Overhaul', deferEmailsUntilConfirmation: false,
    referralCode: `paypalfriend${number}`, couponCode: `PAYPAL${number}` });
  const started = await fixture.start(payload, 'paypal');
  assert.equal(started.status, 200, JSON.stringify(started));
  const { orderId } = started.body.providerPayload;
  const [record] = await commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $orderId]', { orderId });
  payments.push(record._id);
  return { ...ids, orderId, token: started.body.paymentAccessToken, paymentRecordId: record._id,
    lockId: buildBookingSlotId(payload.startTimeUTC) };
};

const operations = {
  paypalWebhook,
  startPayment,
  captureInPayPal: orderId => paypalApi.capture(orderId),
  finalize: (orderId, token) => fixture.post('/api/payment/finalize', { provider: 'paypal', paypalOrderId: orderId }, token),
  async book() {
    const started = await startPayment();
    const { orderId } = started;
    const capture = paypalApi.capture(orderId);
    const paid = await paypalWebhook('PAYMENT.CAPTURE.COMPLETED', capture);
    assert.equal(paid.status, 200, JSON.stringify(paid));
    const record = await commerce.getDocument(started.paymentRecordId);
    assert.equal(record.status, 'booked', JSON.stringify(record));
    return { ...started, captureId: capture.id, amount: capture.amount.value, bookingId: record.bookingId };
  },
  refundInPayPal: (orderId, refund) => paypalApi.refund(orderId, refund),
  markRefundedInPayPal(orderId) { paypalApi.order(orderId).purchase_units[0].payments.captures[0].status = 'REFUNDED'; },
  forgetCapture: id => commerce.patch(id).unset(['providerPaymentId']).commit(),
  forgetBookingDetails: id => commerce.patch(id).unset(['providerPaymentId', 'bookingPayload']).commit(),
  patchPayment: (id, fields) => commerce.patch(id).set(fields).commit(),
  catchUpFailures: () => catchUpFailures,
  setDispute: dispute => paypalApi.setDispute(dispute),
  setOutage: value => paypalApi.setOutage(value),
  async state(ids) {
    const [booking, payment, lock, coupon, referral] = await Promise.all([commerce.getDocument(ids.bookingId),
      commerce.getDocument(ids.paymentRecordId), commerce.getDocument(ids.lockId), commerce.getDocument(ids.couponId),
      content.getDocument(ids.referralId)]);
    return { booking, payment, lock, coupon, referral };
  },
  disputedPayments: async disputeId => (await fixture.database.sql`select legacy_sanity_id from migration.source_documents
    where document_type = 'paymentRecord' and not tombstoned and payload->>'provider' = 'paypal'
      and payload->'dodoDisputes' @> ${fixture.database.sql.json([{ disputeId }])}`).map(row => row.legacy_sanity_id),
  paypalReads: path => fixture.evidence.providerRequests.filter(request => request.method === 'GET' && request.path === path).length,
  recoveryDue: id => commerce.patch(id).set({ nextRecoveryAt: new Date(Date.now() - 60000).toISOString() }).commit(),
  reconcile: () => fixture.post('/api/payment/reconcile', {}, 'fixture-only-cron'),
  async readNext(paymentRecordIds) {
    const at = Math.floor(realNow() / runMs) * runMs + runMs / 2;
    const bucket = Math.floor(at / windowMs) - (Math.floor(at / runMs) % windows);
    const read = new Date(bucket * windowMs + 60000).toISOString();
    await park(paymentRecordIds);
    for (const id of paymentRecordIds) {
      const record = await commerce.getDocument(id);
      const updatedAt = record.updatedAt > parkedAt() ? record.updatedAt : new Date(at).toISOString();
      if (record.createdAt !== read || record.updatedAt !== updatedAt) await commerce.patch(id).set({ createdAt: read, updatedAt }).commit();
    }
    return at;
  },
  park,
  runReading(ago, oldest = false) {
    const start = Math.floor(Date.now() / runMs) * runMs + runMs / 2;
    for (let offset = 0; offset <= windows; offset += 1) {
      for (const at of [start + offset * runMs, start - offset * runMs]) {
        const index = Math.floor(at / runMs) % windows;
        if (oldest ? index === windows - 1 : Math.floor(at / windowMs) - index === Math.floor((at - ago) / windowMs)) return at;
      }
    }
    throw new Error('No reconcile run reads that window.');
  },
  pagingRuns() {
    const pass = windows * runMs;
    let at = Math.floor(Date.now() / runMs) * runMs + runMs / 2;
    while (Math.floor(at / runMs) % windows === windows - 1 || Math.floor(at / windowMs) !== Math.floor((at + pass) / windowMs)) at += runMs;
    const bucket = Math.floor(at / windowMs) - Math.floor(at / runMs) % windows;
    return { first: at, second: at + pass, createdAt: new Date(bucket * windowMs + 60000).toISOString() };
  },
  async reconcileAt(at) {
    const began = realNow();
    pinned += 1;
    Date.now = () => at + realNow() - began;
    try {
      return await operations.reconcile();
    } finally {
      pinned -= 1;
      if (!pinned) Date.now = realNow;
    }
  },
  begin(key, method, ...args) {
    running.set(key, (async () => operations[method](...args))().then(value => ({ value }), error => ({ error })));
  },
  interleave(id, marker, steps) {
    interleaved = null;
    fixture.setRequestHook(async (phase, request) => {
      if (phase !== 'before' || !(request.body?.p_mutations || []).some(mutation =>
        mutation.document?._id === id && JSON.stringify(mutation.document).includes(marker))) return;
      fixture.setRequestHook(null);
      interleaved = [];
      for (const [method, ...args] of steps) interleaved.push(await operations[method](...args));
    });
  },
  interleaved: () => interleaved,
  async end(key) {
    const { value, error } = await running.get(key);
    running.delete(key);
    if (error) throw error;
    return value;
  },
  holdPayPal: path => paypalApi.hold(path),
  heldPayPal: path => paypalApi.held(path),
  releasePayPal: path => paypalApi.release(path),
  answerCapture: (id, answer) => paypalApi.answerCapture(id, answer),
  paypalRequestCount: () => fixture.evidence.providerRequests.length,
  paypalRequestsSince: count => fixture.evidence.providerRequests.slice(count)
    .filter(request => request.path.startsWith('/v1/') || request.path.startsWith('/v2/'))
    .map(request => `${request.method} ${request.path}`),
};

const shutdown = async () => { await fixture.stop(); endOwnChannel(); };
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.once('disconnect', () => { fixture.stop(); });
process.on('message', async ({ id, method, args }) => {
  try {
    if (method === 'stop') {
      await fixture.stop();
      process.send({ id, value: true });
      return;
    }
    process.send({ id, value: (await operations[method](...args)) ?? null });
  } catch (error) {
    process.send({ id, error: error.stack || error.message });
  } finally {
    if (method === 'stop') endOwnChannel();
  }
});
process.send({ ready: true });
