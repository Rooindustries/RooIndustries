const { test: base, expect } = require('@playwright/test');
const { nativeFixture, nativeBinariesMissing } = require('./fixtures/native-fixture.cjs');

const test = base.extend({ native: nativeFixture(require.resolve('./fixtures/paypal-refunds.mjs')) });
test.describe.configure({ retries: 0 });
test.skip(nativeBinariesMissing, 'Needs PG_BIN and POSTGREST_BIN for the native PostgreSQL 17 fixture.');

const refund = (id, value) => ({ id, status: 'COMPLETED', amount: { value, currency_code: 'USD' } });
const delivered = (payment, entry) => ({ ...entry, links: [{ rel: 'up', method: 'GET',
  href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${payment.captureId}` }] });
const dispute = (payment, id, status, outcome = '', update = 0) => ({ dispute_id: id, status, create_time: '2026-12-01T10:00:00.000Z',
  update_time: new Date(Date.UTC(2026, 11, 1, 10, update)).toISOString(),
  dispute_amount: { value: payment.amount, currency_code: 'USD' },
  disputed_transactions: [{ seller_transaction_id: payment.captureId }],
  ...(outcome ? { dispute_outcome: { outcome_code: outcome } } : {}) });
const outcome = ({ booking, payment, lock, coupon, referral }) => ({
  booking: Object.fromEntries(['status', 'refundStatus', 'refundedAmount', 'commissionAmount', 'originalCommissionAmount',
    'slotReleasedAfterRefund', 'couponRestoredAfterRefund', 'referralReversedAfterRefund'].map(key => [key, booking[key]])),
  processedRefunds: (booking.processedRefundIds || []).length,
  payment: Object.fromEntries(['status', 'refundState', 'refundProcessedAmountInSubunits', 'refundRequiresBookingSync',
    'refundCurrency', 'recoveryReason'].map(key => [key, payment[key]])),
  refunds: payment.refunds.map(({ status, amount, amountInSubunits, currency, reversed }) => ({ status, amount, amountInSubunits, currency, reversed })),
  lock: lock.status, timesUsed: coupon.timesUsed, successfulReferrals: referral.successfulReferrals,
});
const stored = ({ _rev, _updatedAt, ...fields }) => fields;
const day = 24 * 60 * 60 * 1000;
const iso = time => new Date(time).toISOString();
const catchUp = async (native, payments, expected) => {
  const at = await native('readNext', payments.map(payment => payment.paymentRecordId));
  const response = await native('reconcileAt', at);
  expect(response).toMatchObject({ status: 200, body: { ok: true, summary: { paypalRefundCatchUp: expected } } });
  return response;
};

test('a full refund made in PayPal whose webhook never arrived reaches the referred booking on the next reconcile', async ({ native }) => {
  const missed = await native('book');
  const twin = await native('book');
  const booked = await native('state', missed);
  expect(booked.booking).toMatchObject({ status: 'captured' });
  expect(booked.booking.commissionAmount).toBeGreaterThan(0);
  expect(booked).toMatchObject({ lock: { status: 'active' }, coupon: { timesUsed: 4 }, referral: { successfulReferrals: 6 } });
  await native('refundInPayPal', missed.orderId, refund('REFUNDFULLMISSED', missed.amount));
  await native('refundInPayPal', twin.orderId, refund('REFUNDFULLTWIN', twin.amount));
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(twin, refund('REFUNDFULLTWIN', twin.amount)))).status).toBe(200);
  await catchUp(native, [missed], { checked: 1, applied: 1, failed: 0 });
  const refunded = await native('state', missed);
  expect(refunded.booking).toMatchObject({ status: 'refunded', refundStatus: 'full', commissionAmount: 0,
    refundedAmount: Number(missed.amount), slotReleasedAfterRefund: true,
    couponRestoredAfterRefund: true, referralReversedAfterRefund: true });
  expect(refunded.payment).toMatchObject({ status: 'refunded', refundState: 'full', refundRequiresBookingSync: false });
  expect(refunded.payment.refunds).toEqual([expect.objectContaining({ providerRefundId: 'REFUNDFULLMISSED', status: 'processed' })]);
  expect(refunded).toMatchObject({ lock: { status: 'released' }, coupon: { timesUsed: 3 }, referral: { successfulReferrals: 5 } });
  expect(outcome(refunded)).toEqual(outcome(await native('state', twin)));
  await catchUp(native, [missed], { checked: 0, applied: 0, failed: 0 });
  expect(await native('state', missed)).toEqual(refunded);
});

test('a partial refund made in PayPal whose webhook never arrived follows the partial refund rules on the next reconcile', async ({ native }) => {
  const missed = await native('book');
  const twin = await native('book');
  const booked = await native('state', missed);
  await native('refundInPayPal', missed.orderId, refund('REFUNDPARTMISSED', '28.53'));
  await native('refundInPayPal', twin.orderId, refund('REFUNDPARTTWIN', '28.53'));
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(twin, refund('REFUNDPARTTWIN', '28.53')))).status).toBe(200);
  await catchUp(native, [missed], { checked: 1, applied: 1, failed: 0 });
  const refunded = await native('state', missed);
  expect(refunded.booking).toMatchObject({ status: 'captured', refundStatus: 'partial', refundedAmount: 28.53,
    lastRefundId: 'REFUNDPARTMISSED', processedRefundIds: ['REFUNDPARTMISSED'] });
  expect(refunded.booking.commissionAmount).toBeGreaterThan(0);
  expect(refunded.booking.commissionAmount).toBeLessThan(booked.booking.commissionAmount);
  expect(refunded.payment).toMatchObject({ status: 'booked', refundState: 'partial', refundProcessedAmountInSubunits: 2853,
    refundRequiresBookingSync: false, refunds: [expect.objectContaining({ providerRefundId: 'REFUNDPARTMISSED', status: 'processed' })] });
  expect(refunded).toMatchObject({ lock: { status: 'active' }, coupon: { timesUsed: 4 }, referral: { successfulReferrals: 6 } });
  expect(outcome(refunded)).toEqual(outcome(await native('state', twin)));
  await catchUp(native, [missed], { checked: 1, applied: 0, failed: 0 });
  expect(await native('state', missed)).toEqual(refunded);
});

test('a refund the webhook already applied is read again by reconcile and left exactly as it was', async ({ native }) => {
  const payment = await native('book');
  await native('refundInPayPal', payment.orderId, refund('REFUNDWEBHOOK', '10.00'));
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(payment, refund('REFUNDWEBHOOK', '10.00')))).status).toBe(200);
  const at = await native('readNext', [payment.paymentRecordId]);
  const applied = await native('state', payment);
  expect(applied.booking).toMatchObject({ refundStatus: 'partial', refundedAmount: 10, processedRefundIds: ['REFUNDWEBHOOK'] });
  const reads = await native('paypalReads', `/v2/checkout/orders/${payment.orderId}`);
  expect((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 0, failed: 0 });
  expect(await native('paypalReads', `/v2/checkout/orders/${payment.orderId}`)).toBe(reads + 1);
  expect(await native('state', payment)).toEqual(applied);
});

test('a refund the webhook applies while the catch-up reads PayPal, or after it, is written once', async ({ native }) => {
  const webhookFirst = await native('book');
  const catchUpFirst = await native('book');
  const path = `/v2/checkout/orders/${webhookFirst.orderId}`;
  const first = refund('REFUNDRACEWEBHOOK', '10.00');
  await native('refundInPayPal', webhookFirst.orderId, first);
  const at = await native('readNext', [webhookFirst.paymentRecordId]);
  await native('holdPayPal', path);
  await native('begin', 'catch-up', 'reconcileAt', at);
  await native('heldPayPal', path);
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(webhookFirst, first))).status).toBe(200);
  const applied = await native('state', webhookFirst);
  expect(applied.payment.refunds).toEqual([expect.objectContaining({ providerRefundId: 'REFUNDRACEWEBHOOK',
    eventType: 'PAYMENT.CAPTURE.REFUNDED', status: 'processed' })]);
  await native('releasePayPal', path);
  expect((await native('end', 'catch-up')).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 0, failed: 0 });
  expect(await native('state', webhookFirst)).toEqual(applied);
  const second = refund('REFUNDRACECATCHUP', '10.00');
  await native('refundInPayPal', catchUpFirst.orderId, second);
  await catchUp(native, [catchUpFirst], { checked: 1, applied: 1, failed: 0 });
  const caughtUp = await native('state', catchUpFirst);
  expect(caughtUp.payment.refunds).toEqual([expect.objectContaining({ providerRefundId: 'REFUNDRACECATCHUP',
    eventType: 'provider_refund_snapshot', status: 'processed' })]);
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(catchUpFirst, second))).status).toBe(200);
  expect(await native('state', catchUpFirst)).toEqual(caughtUp);
});

test('a refund the webhook and the catch-up both read before either writes is written once, whichever writes first', async ({ native }) => {
  const catchUpLoses = await native('book');
  const webhookLoses = await native('book');
  const lost = refund('REFUNDCONFLICTCATCHUP', '10.00');
  await native('refundInPayPal', catchUpLoses.orderId, lost);
  let at = await native('readNext', [catchUpLoses.paymentRecordId]);
  await native('interleave', catchUpLoses.paymentRecordId, 'provider_refund_snapshot',
    [['paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(catchUpLoses, lost)], ['state', catchUpLoses]]);
  expect((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 0, failed: 0 });
  const [webhook, applied] = await native('interleaved');
  expect(webhook.status).toBe(200);
  expect(applied.payment.refunds).toEqual([expect.objectContaining({ providerRefundId: 'REFUNDCONFLICTCATCHUP',
    eventType: 'PAYMENT.CAPTURE.REFUNDED', status: 'processed' })]);
  expect(await native('state', catchUpLoses)).toEqual(applied);
  const won = refund('REFUNDCONFLICTWEBHOOK', '10.00');
  await native('refundInPayPal', webhookLoses.orderId, won);
  at = await native('readNext', [webhookLoses.paymentRecordId]);
  await native('interleave', webhookLoses.paymentRecordId, 'PAYMENT.CAPTURE.REFUNDED', [['reconcileAt', at], ['state', webhookLoses]]);
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(webhookLoses, won))).status).toBe(200);
  const [reconciled, caughtUp] = await native('interleaved');
  expect(reconciled.body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 1, failed: 0 });
  expect(caughtUp.payment.refunds).toEqual([expect.objectContaining({ providerRefundId: 'REFUNDCONFLICTWEBHOOK',
    eventType: 'provider_refund_snapshot', status: 'processed' })]);
  expect(await native('state', webhookLoses)).toEqual(caughtUp);
});

test('one catch-up run makes the same two PayPal requests however many refunds the order returns', async ({ native }) => {
  const payment = await native('book');
  await native('forgetBookingDetails', payment.paymentRecordId);
  for (let index = 1; index <= 10; index += 1) await native('refundInPayPal', payment.orderId, refund(`REFUNDMANY${index}`, '1.00'));
  const at = await native('readNext', [payment.paymentRecordId]);
  const count = await native('paypalRequestCount');
  expect((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 10, failed: 0 });
  expect((await native('paypalRequestsSince', count)).sort()).toEqual([`GET /v2/checkout/orders/${payment.orderId}`, 'POST /v1/oauth2/token']);
  expect((await native('state', payment)).booking).toMatchObject({ refundStatus: 'partial', refundedAmount: 10 });
});

test('a window holding more PayPal payments than one run reads is finished on the next pass', async ({ native }) => {
  const batch = [];
  for (let index = 0; index < 6; index += 1) batch.push(await native('book'));
  const runs = await native('pagingRuns');
  await native('park', []);
  for (const payment of batch) await native('patchPayment', payment.paymentRecordId, { createdAt: runs.createdAt, updatedAt: iso(Date.now()) });
  const count = await native('paypalRequestCount');
  const checked = [];
  for (const at of [runs.first, runs.second]) checked.push((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp.checked);
  expect(checked.sort()).toEqual([1, 5]);
  const read = new Set((await native('paypalRequestsSince', count)).filter(request => request.startsWith('GET /v2/checkout/orders/')));
  expect(batch.map(payment => read.has(`GET /v2/checkout/orders/${payment.orderId}`))).toEqual(batch.map(() => true));
});

test('a payment is read while PayPal still allows its refunds, however long after checkout it was captured', async ({ native }) => {
  const near = await native('book');
  const late = await native('book');
  await native('refundInPayPal', near.orderId, refund('REFUNDNEAREDGE', '5.00'));
  await native('refundInPayPal', late.orderId, refund('REFUNDLATECAPTURE', '5.00'));
  const margin = await native('book');
  await native('refundInPayPal', margin.orderId, refund('REFUNDMARGIN', '5.00'));
  const nearAt = await native('runReading', 180 * day + 60000);
  await native('park', []);
  await native('patchPayment', near.paymentRecordId, { createdAt: iso(nearAt - 180 * day - 60000), updatedAt: iso(nearAt - 180 * day + 60000) });
  expect((await native('reconcileAt', nearAt)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 1, failed: 0 });
  const marginAt = await native('runReading', 181 * day + 60000);
  await native('park', []);
  await native('patchPayment', margin.paymentRecordId, { createdAt: iso(marginAt - 181 * day - 60000), updatedAt: iso(marginAt - 181 * day) });
  expect((await native('reconcileAt', marginAt)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 1, failed: 0 });
  const lateAt = await native('runReading', 0, true);
  await native('park', []);
  await native('patchPayment', late.paymentRecordId, { createdAt: iso(lateAt - 400 * day), updatedAt: iso(lateAt - 100 * day) });
  expect((await native('reconcileAt', lateAt)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 1, failed: 0 });
  for (const payment of [near, margin, late]) {
    expect((await native('state', payment)).booking).toMatchObject({ refundStatus: 'partial', refundedAmount: 5 });
  }
});

test('a PayPal outage during the catch-up leaves the payment untouched and the next reconcile applies the refund', async ({ native }) => {
  const payment = await native('book');
  await native('refundInPayPal', payment.orderId, refund('REFUNDOUTAGE', payment.amount));
  await native('setOutage', true);
  try {
    const at = await native('readNext', [payment.paymentRecordId]);
    const untouched = await native('state', payment);
    const response = await native('reconcileAt', at);
    expect(response).toMatchObject({ status: 200, body: { ok: true,
      summary: { paypalRefundCatchUp: { checked: 1, applied: 0, failed: 1 }, reconcileRunCompleted: true } } });
    expect(response.body.summary).toMatchObject({ failed: 0, paymentSessions: { failed: 0 } });
    expect(await native('state', payment)).toEqual(untouched);
  } finally {
    await native('setOutage', false);
  }
  await catchUp(native, [payment], { checked: 1, applied: 1, failed: 0 });
  expect((await native('state', payment)).booking).toMatchObject({ status: 'refunded', refundStatus: 'full', commissionAmount: 0 });
});

test('a refund on a booked PayPal payment with no stored capture id is caught up through the capture its order reports', async ({ native }) => {
  const payment = await native('book');
  const bound = await native('book');
  await native('forgetCapture', payment.paymentRecordId);
  await native('patchPayment', bound.paymentRecordId, { providerPaymentId: 'CAPTUREELSEWHERE' });
  let at = await native('readNext', [payment.paymentRecordId]);
  const booked = await native('state', payment);
  expect(booked.payment.providerPaymentId ?? '').toBe('');
  expect((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 0, failed: 0 });
  expect(await native('state', payment)).toEqual(booked);
  await native('refundInPayPal', payment.orderId, refund('REFUNDNOCAPTURE', payment.amount));
  await native('refundInPayPal', bound.orderId, refund('REFUNDBOUNDELSEWHERE', bound.amount));
  at = await native('readNext', [payment.paymentRecordId, bound.paymentRecordId]);
  const elsewhere = await native('state', bound);
  expect((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp).toEqual({ checked: 2, applied: 1, failed: 1 });
  expect((await native('catchUpFailures')).at(-1)).toBe('paypal_payment_id_mismatch');
  expect(await native('state', bound)).toEqual(elsewhere);
  const refunded = await native('state', payment);
  expect(refunded.booking).toMatchObject({ status: 'refunded', refundStatus: 'full', commissionAmount: 0,
    refundedAmount: Number(payment.amount), slotReleasedAfterRefund: true,
    couponRestoredAfterRefund: true, referralReversedAfterRefund: true });
  expect(refunded.payment).toMatchObject({ status: 'refunded', refundState: 'full', refundRequiresBookingSync: false,
    refunds: [expect.objectContaining({ providerRefundId: 'REFUNDNOCAPTURE', providerPaymentId: payment.captureId, status: 'processed' })] });
  expect(refunded).toMatchObject({ lock: { status: 'released' }, coupon: { timesUsed: 3 }, referral: { successfulReferrals: 5 } });
});

test('a capture PayPal reports as refunded with no refund entry to apply is counted and logged as a catch-up failure', async ({ native }) => {
  const payment = await native('book');
  await native('markRefundedInPayPal', payment.orderId);
  const at = await native('readNext', [payment.paymentRecordId]);
  const untouched = await native('state', payment);
  expect(await native('reconcileAt', at)).toMatchObject({ status: 200, body: { ok: true,
    summary: { paypalRefundCatchUp: { checked: 1, applied: 0, failed: 1 }, reconcileRunCompleted: true } } });
  expect((await native('catchUpFailures')).at(-1)).toBe('paypal_refund_entry_missing');
  expect(await native('state', payment)).toEqual(untouched);
});

test('a PayPal dispute marks the booking while open and reverses the creator commission once it ends against Roo', async ({ native }) => {
  const payment = await native('book');
  const booked = await native('state', payment);
  await native('setDispute', dispute(payment, 'PP-D-LOST', 'WAITING_FOR_SELLER_RESPONSE'));
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-LOST', status: 'WAITING_FOR_SELLER_RESPONSE' }))
    .toMatchObject({ status: 200, body: { ok: true, status: 'needs_recovery' } });
  expect(await native('paypalReads', '/v1/customer/disputes/PP-D-LOST')).toBe(1);
  let open = await native('state', payment);
  expect(open.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0,
    paymentVerificationState: 'disputed', dodoDisputeBookingStatus: 'captured' });
  expect(open.payment).toMatchObject({ status: 'needs_recovery', dodoDisputeActive: true, recoveryReason: 'paypal_payment_disputed',
    providerRecoveryTerminal: false, dodoDisputes: [expect.objectContaining({ disputeId: 'PP-D-LOST', paymentId: payment.captureId })] });
  expect(open).toMatchObject({ lock: { status: 'active' }, referral: { successfulReferrals: 6 } });
  await native('refundInPayPal', payment.orderId, refund('REFUNDDISPUTED', '5.00'));
  await catchUp(native, [payment], { checked: 1, applied: 1, failed: 0 });
  open = await native('state', payment);
  expect(open.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0,
    refundStatus: 'partial', refundedAmount: 5, processedRefundIds: ['REFUNDDISPUTED'] });
  expect(open.payment).toMatchObject({ status: 'needs_recovery', dodoDisputeActive: true, refundState: 'partial',
    refundRequiresBookingSync: false });
  await native('recoveryDue', payment.paymentRecordId);
  open = await native('state', payment);
  expect(await native('reconcile')).toMatchObject({ status: 200, body: { ok: true } });
  expect(await native('state', payment)).toEqual(open);
  await native('setDispute', dispute(payment, 'PP-D-LOST', 'RESOLVED', 'RESOLVED_BUYER_FAVOUR'));
  await native('setOutage', true);
  let resolved;
  try {
    resolved = await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: 'PP-D-LOST', status: 'RESOLVED' }, 'WH-DISPUTE-LOST-RESOLVED');
    expect(resolved).toMatchObject({ status: 503, body: { ok: false, code: 'paypal_dispute_lookup_failed_503' } });
    expect(await native('state', payment)).toEqual(open);
  } finally {
    await native('setOutage', false);
  }
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: 'PP-D-LOST', status: 'RESOLVED' }, 'WH-DISPUTE-LOST-RESOLVED'))
    .toMatchObject({ status: 200 });
  const lost = await native('state', payment);
  expect(lost.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0,
    dodoReferralReversedAfterDispute: true, dodoReferralDisputeAccounted: true });
  expect(lost.payment).toMatchObject({ status: 'needs_recovery', providerRecoveryTerminal: true,
    recoveryReason: 'paypal_resolved_buyer_favour_owner_review' });
  expect(lost).toMatchObject({ lock: { status: 'active' }, coupon: { timesUsed: 4 }, referral: { successfulReferrals: 5 } });
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.UPDATED', { dispute_id: 'PP-D-LOST', status: 'UNDER_REVIEW' })).status).toBe(200);
  expect(await native('state', payment)).toEqual(lost);
  expect(booked.booking.commissionAmount).toBeGreaterThan(0);
});

test('a PayPal dispute that ends for Roo restores the booking and its creator commission', async ({ native }) => {
  const payment = await native('book');
  const booked = await native('state', payment);
  let update = 0;
  for (const code of ['RESOLVED_SELLER_FAVOUR', 'RESOLVED_WITH_PAYOUT', 'CANCELED_BY_BUYER', 'DENIED']) {
    await native('setDispute', dispute(payment, 'PP-D-WON', 'OPEN', '', ++update));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-WON', status: 'OPEN' })).status).toBe(200);
    expect((await native('state', payment)).booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0 });
    await native('setDispute', dispute(payment, 'PP-D-WON', 'RESOLVED', code, ++update));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: 'PP-D-WON', status: 'RESOLVED' })).status).toBe(200);
    const won = await native('state', payment);
    expect(won.booking).toMatchObject({ status: 'captured', dodoDisputeActive: false, commissionAmount: booked.booking.commissionAmount,
      paymentVerificationState: 'server_verified' });
    expect(won.payment).toMatchObject({ status: 'booked', dodoDisputeActive: false, providerRecoveryTerminal: false, recoveryReason: '',
      dodoDisputes: [expect.objectContaining({ outcome: code })] });
    expect(won).toMatchObject({ lock: { status: 'active' }, coupon: { timesUsed: 4 }, referral: { successfulReferrals: 6 } });
  }
});

test('a partly refunded PayPal booking whose dispute ends for Roo keeps what its undisputed twin keeps, in any order', async ({ native }) => {
  const early = await native('book');
  const late = await native('book');
  const twin = await native('book');
  const first = payment => refund(`REFUNDFIRST${payment.captureId}`, '10.00');
  const second = payment => refund(`REFUNDSECOND${payment.captureId}`, '13.49');
  const byWebhook = async (payment, entry) => {
    await native('refundInPayPal', payment.orderId, entry);
    expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REFUNDED', delivered(payment, entry))).status).toBe(200);
  };
  const byCatchUp = async (payment, entry) => {
    await native('refundInPayPal', payment.orderId, entry);
    await catchUp(native, [payment], { checked: 1, applied: 1, failed: 0 });
  };
  const open = async payment => {
    await native('setDispute', dispute(payment, `PP-D-${payment.captureId}`, 'OPEN', '', 1));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: `PP-D-${payment.captureId}`, status: 'OPEN' })).status).toBe(200);
  };
  const win = async payment => {
    await native('setDispute', dispute(payment, `PP-D-${payment.captureId}`, 'RESOLVED', 'RESOLVED_SELLER_FAVOUR', 2));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: `PP-D-${payment.captureId}`, status: 'RESOLVED' })).status).toBe(200);
  };
  await byWebhook(twin, first(twin));
  await byWebhook(twin, second(twin));
  await byWebhook(early, first(early));
  await open(early);
  await byCatchUp(early, second(early));
  await win(early);
  await open(late);
  await byCatchUp(late, first(late));
  await byWebhook(late, second(late));
  await win(late);
  const kept = outcome(await native('state', twin)).booking;
  expect(kept).toMatchObject({ status: 'captured', refundStatus: 'partial', refundedAmount: 23.49 });
  expect(kept.commissionAmount).toBeGreaterThan(0);
  expect(kept.commissionAmount).toBeLessThan(kept.originalCommissionAmount);
  for (const payment of [early, late]) {
    const settled = await native('state', payment);
    expect(outcome(settled).booking).toEqual(kept);
    expect(settled.booking).toMatchObject({ dodoDisputeActive: false, paymentVerificationState: 'server_verified' });
  }
});

test('an older PayPal dispute snapshot that lands after a newer one changes nothing, and a newer reopening still applies', async ({ native }) => {
  const payment = await native('book');
  const path = '/v1/customer/disputes/PP-D-ORDER';
  const deliver = eventType => native('paypalWebhook', eventType, { dispute_id: 'PP-D-ORDER' });
  await native('setDispute', dispute(payment, 'PP-D-ORDER', 'OPEN', '', 1));
  expect((await deliver('CUSTOMER.DISPUTE.CREATED')).status).toBe(200);
  await native('setDispute', dispute(payment, 'PP-D-ORDER', 'UNDER_REVIEW', '', 2));
  await native('holdPayPal', path);
  await native('begin', 'stale', 'paypalWebhook', 'CUSTOMER.DISPUTE.UPDATED', { dispute_id: 'PP-D-ORDER' });
  await native('heldPayPal', path);
  await native('setDispute', dispute(payment, 'PP-D-ORDER', 'RESOLVED', 'RESOLVED_SELLER_FAVOUR', 3));
  expect((await deliver('CUSTOMER.DISPUTE.RESOLVED')).status).toBe(200);
  const won = await native('state', payment);
  expect(won.booking).toMatchObject({ status: 'captured', dodoDisputeActive: false });
  expect(won.booking.commissionAmount).toBeGreaterThan(0);
  await native('releasePayPal', path);
  expect((await native('end', 'stale')).status).toBe(200);
  expect(await native('state', payment)).toEqual(won);
  await native('setDispute', dispute(payment, 'PP-D-ORDER', 'OPEN', '', 4));
  expect((await deliver('CUSTOMER.DISPUTE.UPDATED')).status).toBe(200);
  const reopened = await native('state', payment);
  expect(reopened.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0 });
  expect(reopened.payment).toMatchObject({ status: 'needs_recovery', dodoDisputeActive: true, recoveryReason: 'paypal_payment_disputed' });
});

for (const [stamp, older, newer] of [['the same second', '2026-12-01T10:05:00Z', '2026-12-01T10:05:00Z'],
  ['the same millisecond', '2026-12-01T10:05:00.005101Z', '2026-12-01T10:05:00.005901Z']]) {
  test(`an older PayPal dispute snapshot stamped in ${stamp} as the newer one changes nothing`, async ({ native }) => {
    const payment = await native('book');
    const booked = await native('state', payment);
    const id = `PP-D-TIE-${payment.captureId}`;
    const path = `/v1/customer/disputes/${id}`;
    const deliver = eventType => native('paypalWebhook', eventType, { dispute_id: id });
    await native('setDispute', dispute(payment, id, 'OPEN', '', 1));
    expect((await deliver('CUSTOMER.DISPUTE.CREATED')).status).toBe(200);
    await native('setDispute', { ...dispute(payment, id, 'UNDER_REVIEW'), update_time: older });
    await native('holdPayPal', path);
    await native('begin', 'tie', 'paypalWebhook', 'CUSTOMER.DISPUTE.UPDATED', { dispute_id: id });
    await native('heldPayPal', path);
    await native('setDispute', { ...dispute(payment, id, 'RESOLVED', 'RESOLVED_SELLER_FAVOUR'), update_time: newer });
    const reads = await native('paypalReads', path);
    expect((await deliver('CUSTOMER.DISPUTE.RESOLVED')).status).toBe(200);
    expect(await native('paypalReads', path)).toBe(reads + 1);
    const won = await native('state', payment);
    expect(won.booking).toMatchObject({ status: 'captured', dodoDisputeActive: false, commissionAmount: booked.booking.commissionAmount });
    await native('releasePayPal', path);
    expect((await native('end', 'tie')).status).toBe(200);
    expect(await native('state', payment)).toEqual(won);
    expect(await native('paypalReads', path)).toBe(reads + (older === newer ? 2 : 1));
  });
}

test('a PayPal dispute snapshot stamped with the same instant written another way applies after one dispute read', async ({ native }) => {
  const payment = await native('book');
  const id = `PP-D-SAME-${payment.captureId}`;
  const path = `/v1/customer/disputes/${id}`;
  const deliver = eventType => native('paypalWebhook', eventType, { dispute_id: id });
  await native('setDispute', { ...dispute(payment, id, 'UNDER_REVIEW'), update_time: '2026-05-01T00:00:00.10Z' });
  expect((await deliver('CUSTOMER.DISPUTE.CREATED')).status).toBe(200);
  expect(await native('paypalReads', path)).toBe(1);
  await native('setDispute', { ...dispute(payment, id, 'UNDER_REVIEW'), update_time: '2026-05-01T01:00:00.100+01:00' });
  expect((await deliver('CUSTOMER.DISPUTE.UPDATED')).status).toBe(200);
  expect(await native('paypalReads', path)).toBe(2);
  const held = await native('state', payment);
  expect(held.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0 });
  expect(held.payment.dodoDisputes).toEqual([expect.objectContaining({ status: 'UNDER_REVIEW', updatedAt: '2026-05-01T01:00:00.100+01:00' })]);
});

test('two PayPal dispute deliveries that both read the payment before either writes keep the newer snapshot, whichever writes first', async ({ native }) => {
  const olderLoses = await native('book');
  const newerLoses = await native('book');
  const booked = await native('state', olderLoses);
  const open = async payment => {
    await native('setDispute', dispute(payment, `PP-D-${payment.captureId}`, 'OPEN', '', 1));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: `PP-D-${payment.captureId}` })).status).toBe(200);
  };
  const deliver = (payment, eventType) => ['paypalWebhook', eventType, { dispute_id: `PP-D-${payment.captureId}` }];
  const won = { status: 'captured', dodoDisputeActive: false, commissionAmount: booked.booking.commissionAmount };
  await open(olderLoses);
  await native('setDispute', dispute(olderLoses, `PP-D-${olderLoses.captureId}`, 'UNDER_REVIEW', '', 2));
  await native('interleave', olderLoses.paymentRecordId, 'UNDER_REVIEW', [
    ['setDispute', dispute(olderLoses, `PP-D-${olderLoses.captureId}`, 'RESOLVED', 'RESOLVED_SELLER_FAVOUR', 3)],
    deliver(olderLoses, 'CUSTOMER.DISPUTE.RESOLVED'), ['state', olderLoses]]);
  expect((await native(...deliver(olderLoses, 'CUSTOMER.DISPUTE.UPDATED'))).status).toBe(200);
  const [, resolved, settled] = await native('interleaved');
  expect(resolved.status).toBe(200);
  expect(settled.booking).toMatchObject(won);
  expect(await native('state', olderLoses)).toEqual(settled);
  await open(newerLoses);
  const path = `/v1/customer/disputes/PP-D-${newerLoses.captureId}`;
  await native('setDispute', dispute(newerLoses, `PP-D-${newerLoses.captureId}`, 'UNDER_REVIEW', '', 2));
  await native('holdPayPal', path);
  await native('begin', 'older', ...deliver(newerLoses, 'CUSTOMER.DISPUTE.UPDATED'));
  await native('heldPayPal', path);
  await native('setDispute', dispute(newerLoses, `PP-D-${newerLoses.captureId}`, 'RESOLVED', 'RESOLVED_SELLER_FAVOUR', 3));
  await native('interleave', newerLoses.paymentRecordId, 'RESOLVED_SELLER_FAVOUR', [['releasePayPal', path], ['end', 'older']]);
  expect((await native(...deliver(newerLoses, 'CUSTOMER.DISPUTE.RESOLVED'))).status).toBe(200);
  const [, older] = await native('interleaved');
  expect(older.status).toBe(200);
  const latest = await native('state', newerLoses);
  expect(latest.booking).toMatchObject(won);
  expect(latest.payment.dodoDisputes).toEqual([expect.objectContaining({ status: 'RESOLVED', outcome: 'RESOLVED_SELLER_FAVOUR' })]);
});

test('a PayPal dispute on a booked payment with no stored capture id marks the booking through the capture its order reports', async ({ native }) => {
  const payment = await native('book');
  await native('forgetCapture', payment.paymentRecordId);
  await native('setDispute', dispute(payment, 'PP-D-NOCAPTURE', 'WAITING_FOR_SELLER_RESPONSE'));
  const reads = await native('paypalReads', `/v2/payments/captures/${payment.captureId}`);
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-NOCAPTURE', status: 'WAITING_FOR_SELLER_RESPONSE' }))
    .toMatchObject({ status: 200, body: { ok: true, status: 'needs_recovery' } });
  expect(await native('paypalReads', `/v2/payments/captures/${payment.captureId}`)).toBe(reads + 1);
  const open = await native('state', payment);
  expect(open.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0,
    paymentVerificationState: 'disputed', dodoDisputeBookingStatus: 'captured' });
  expect(open.payment).toMatchObject({ status: 'needs_recovery', dodoDisputeActive: true, recoveryReason: 'paypal_payment_disputed',
    dodoDisputes: [expect.objectContaining({ disputeId: 'PP-D-NOCAPTURE', paymentId: payment.captureId })] });
  expect(open).toMatchObject({ lock: { status: 'active' }, referral: { successfulReferrals: 6 } });
});

test('a PayPal dispute resolved with an outcome Roo does not recognise keeps the booking held and the commission blocked', async ({ native }) => {
  const payment = await native('book');
  const booked = await native('state', payment);
  await native('setDispute', dispute(payment, 'PP-D-NONE', 'UNDER_REVIEW'));
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-NONE', status: 'UNDER_REVIEW' })).status).toBe(200);
  const open = await native('state', payment);
  for (const outcomeCode of ['NONE', '']) {
    await native('setDispute', dispute(payment, 'PP-D-NONE', 'RESOLVED', outcomeCode));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: 'PP-D-NONE', status: 'RESOLVED' })).status).toBe(200);
    const held = await native('state', payment);
    expect(stored(held.booking)).toEqual(stored(open.booking));
    expect(held.booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0,
      paymentVerificationState: 'disputed', dodoDisputeBookingStatus: 'captured' });
    expect(held.payment).toMatchObject({ status: 'needs_recovery', dodoDisputeActive: true, providerRecoveryTerminal: false,
      recoveryReason: 'paypal_payment_disputed', dodoDisputes: [expect.objectContaining({ status: 'RESOLVED', outcome: outcomeCode })] });
    expect(held).toMatchObject({ lock: { status: 'active' }, coupon: { timesUsed: 4 }, referral: { successfulReferrals: 6 } });
  }
  expect(booked.booking.commissionAmount).toBeGreaterThan(0);
});

test('a lost PayPal dispute and its reversal settle the booking once in either order', async ({ native }) => {
  const disputeFirst = await native('book');
  const reversalFirst = await native('book');
  const lose = async (payment, code) => {
    const id = `PP-D-${payment.captureId}`;
    await native('setDispute', dispute(payment, id, 'RESOLVED', code));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: id, status: 'RESOLVED' })).status).toBe(200);
  };
  const reverse = async payment => {
    const reversal = refund(`REVERSAL${payment.captureId}`, payment.amount);
    await native('refundInPayPal', payment.orderId, reversal);
    expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REVERSED', delivered(payment, reversal))).status).toBe(200);
  };
  await lose(disputeFirst, 'ACCEPTED');
  const lost = await native('state', disputeFirst);
  expect(lost.booking).toMatchObject({ status: 'pending', commissionAmount: 0, dodoReferralReversedAfterDispute: true });
  expect(lost.payment).toMatchObject({ providerRecoveryTerminal: true, recoveryReason: 'paypal_accepted_owner_review' });
  expect(lost.referral.successfulReferrals).toBe(5);
  await reverse(disputeFirst);
  await reverse(reversalFirst);
  await lose(reversalFirst, 'RESOLVED_BUYER_FAVOUR');
  for (const payment of [disputeFirst, reversalFirst]) {
    const settled = await native('state', payment);
    expect(settled.booking).toMatchObject({ status: 'refunded', refundStatus: 'full', commissionAmount: 0,
      refundedAmount: Number(payment.amount), slotReleasedAfterRefund: true, couponRestoredAfterRefund: true });
    expect(settled.payment).toMatchObject({ status: 'refunded', refundState: 'full', refundRequiresBookingSync: false,
      refunds: [expect.objectContaining({ providerRefundId: `REVERSAL${payment.captureId}`, reversed: true, status: 'processed' })] });
    expect(settled).toMatchObject({ lock: { status: 'released' }, coupon: { timesUsed: 3 }, referral: { successfulReferrals: 5 } });
  }
  const at = await native('readNext', [disputeFirst.paymentRecordId, reversalFirst.paymentRecordId]);
  const before = [await native('state', disputeFirst), await native('state', reversalFirst)];
  expect((await native('reconcileAt', at)).body.summary.paypalRefundCatchUp).toEqual({ checked: 0, applied: 0, failed: 0 });
  expect([await native('state', disputeFirst), await native('state', reversalFirst)]).toEqual(before);
});

test('a PayPal dispute that matches no Roo payment is read and acknowledged without changing anything', async ({ native }) => {
  const payment = await native('book');
  const before = await native('state', payment);
  const denied = { name: 'NOT_AUTHORIZED', message: 'Authorization failed due to insufficient permissions.', details: [{ issue: 'PERMISSION_DENIED' }] };
  await native('answerCapture', 'FOREIGNCAPTURE', { status: 401, body: denied });
  await native('answerCapture', 'FORBIDDENCAPTURE', { status: 403, body: denied });
  const captures = ['OTHERMERCHANTCAPTURE', 'FOREIGNCAPTURE', 'FORBIDDENCAPTURE'];
  await native('setDispute', { ...dispute(payment, 'PP-D-BUYER', 'OPEN'),
    disputed_transactions: captures.map(id => ({ seller_transaction_id: id })) });
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-BUYER', status: 'OPEN' }))
    .toMatchObject({ status: 200, body: { ok: true, ignored: true } });
  expect(await native('paypalReads', '/v1/customer/disputes/PP-D-BUYER')).toBe(1);
  for (const id of captures) expect(await native('paypalReads', `/v2/payments/captures/${id}`)).toBe(1);
  await native('answerCapture', 'TOKENCAPTURE', { status: 401, body: { error: 'invalid_token', error_description: 'Token signature verification failed' } });
  await native('setDispute', { ...dispute(payment, 'PP-D-TOKEN', 'OPEN'), disputed_transactions: [{ seller_transaction_id: 'TOKENCAPTURE' }] });
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-TOKEN' }, 'WH-DISPUTE-TOKEN'))
    .toMatchObject({ status: 503, body: { ok: false, code: 'paypal_capture_lookup_failed_401' } });
  await native('answerCapture', 'TOKENCAPTURE', null);
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-TOKEN' }, 'WH-DISPUTE-TOKEN'))
    .toMatchObject({ status: 200, body: { ok: true, ignored: true } });
  await native('answerCapture', 'BLOCKEDCAPTURE', { status: 403, body: {} });
  await native('setDispute', { ...dispute(payment, 'PP-D-BLOCKED', 'OPEN'), disputed_transactions: [{ seller_transaction_id: 'BLOCKEDCAPTURE' }] });
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-BLOCKED' }, 'WH-DISPUTE-BLOCKED'))
    .toMatchObject({ status: 503, body: { ok: false, code: 'paypal_capture_lookup_failed_403' } });
  await native('answerCapture', 'BLOCKEDCAPTURE', null);
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-BLOCKED' }, 'WH-DISPUTE-BLOCKED'))
    .toMatchObject({ status: 200, body: { ok: true, ignored: true } });
  expect(await native('disputedPayments', 'PP-D-BUYER')).toEqual([]);
  expect(await native('disputedPayments', 'PP-D-TOKEN')).toEqual([]);
  expect(await native('disputedPayments', 'PP-D-BLOCKED')).toEqual([]);
  expect(await native('state', payment)).toEqual(before);
});

test('a PayPal payment under dispute is not left finalizing by a late finalize, a late capture or a repeated dispute delivery', async ({ native }) => {
  const booked = await native('book');
  await native('setDispute', dispute(booked, 'PP-D-LATEFINAL', 'OPEN'));
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-LATEFINAL' })).status).toBe(200);
  const held = { booking: { status: 'pending', dodoDisputeActive: true, commissionAmount: 0 },
    payment: { status: 'needs_recovery', dodoDisputeActive: true, recoveryReason: 'paypal_payment_disputed' },
    referral: { successfulReferrals: 6 } };
  expect(await native('state', booked)).toMatchObject(held);
  expect((await native('finalize', booked.orderId, booked.token)).status).toBeLessThan(500);
  expect(await native('state', booked)).toMatchObject(held);
  await native('patchPayment', booked.paymentRecordId, { status: 'finalizing' });
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.UPDATED', { dispute_id: 'PP-D-LATEFINAL' })).status).toBe(200);
  expect(await native('state', booked)).toMatchObject(held);
  const started = await native('startPayment');
  const capture = await native('captureInPayPal', started.orderId);
  await native('setDispute', dispute({ captureId: capture.id, amount: capture.amount.value }, 'PP-D-EARLY', 'OPEN'));
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-EARLY' })).status).toBe(200);
  expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.COMPLETED', capture)).status).toBeLessThan(300);
  const early = (await native('state', { ...started, bookingId: 'booking.none' })).payment;
  expect(early).toMatchObject({ status: 'needs_recovery', dodoDisputeActive: true, recoveryReason: 'paypal_payment_disputed' });
  expect(early.bookingId ?? '').toBe('');
});
