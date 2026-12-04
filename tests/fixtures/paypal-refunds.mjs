import assert from 'node:assert/strict';
import { endOwnChannel } from '../../scripts/lib/own-channel.mjs';
import { createBookingContactFixture } from './booking-contact.mjs';
import { signPayPal } from './paypal-api.mjs';

const fixture = await createBookingContactFixture({ artifactName: 'paypal-refunds', paypal: true });
const { commerce, content, paypalApi } = fixture;
const { buildBookingSlotId } = await import('../../src/server/booking/slotIdentity.js');

const windowMs = 60 * 60 * 60 * 1000;
const keptMs = 180 * 24 * 60 * 60 * 1000;
const runMs = 300000;
const payments = [];
let deliveries = 0;
let seeded = 0;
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

const operations = {
  paypalWebhook,
  async book() {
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
    const capture = paypalApi.capture(orderId);
    const paid = await paypalWebhook('PAYMENT.CAPTURE.COMPLETED', capture);
    assert.equal(paid.status, 200, JSON.stringify(paid));
    const [record] = await commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $orderId]', { orderId });
    assert.equal(record.status, 'booked', JSON.stringify(record));
    payments.push(record._id);
    return { ...ids, orderId, captureId: capture.id, amount: capture.amount.value, paymentRecordId: record._id,
      bookingId: record.bookingId, lockId: buildBookingSlotId(payload.startTimeUTC) };
  },
  refundInPayPal: (orderId, refund) => paypalApi.refund(orderId, refund),
  markRefundedInPayPal(orderId) { paypalApi.order(orderId).purchase_units[0].payments.captures[0].status = 'REFUNDED'; },
  forgetCapture: id => commerce.patch(id).unset(['providerPaymentId']).commit(),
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
  disputedPayments: async disputeId => (await commerce.fetch('*[_type == "paymentRecord" && provider == $provider]', { provider: 'paypal' }))
    .filter(record => (record.dodoDisputes || []).some(dispute => dispute.disputeId === disputeId)).map(record => record._id),
  paypalReads: path => fixture.evidence.providerRequests.filter(request => request.method === 'GET' && request.path === path).length,
  recoveryDue: id => commerce.patch(id).set({ nextRecoveryAt: new Date(Date.now() - 60000).toISOString() }).commit(),
  reconcile: () => fixture.post('/api/payment/reconcile', {}, 'fixture-only-cron'),
  async readNext(paymentRecordIds) {
    if (runMs - (Date.now() % runMs) < 20000) await new Promise(resolve => setTimeout(resolve, runMs - (Date.now() % runMs) + 1000));
    const now = Date.now();
    const windows = Math.ceil(keptMs / windowMs) + 1;
    const bucket = Math.floor(now / windowMs) - (Math.floor(now / runMs) % windows);
    const read = new Date(Math.max(bucket * windowMs, now - keptMs) + 60000).toISOString();
    for (const id of payments) {
      const record = await commerce.getDocument(id);
      const createdAt = paymentRecordIds.includes(id) ? read : new Date(now - keptMs - windowMs).toISOString();
      if (record.createdAt !== createdAt) await commerce.patch(id).set({ createdAt }).commit();
    }
  },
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
