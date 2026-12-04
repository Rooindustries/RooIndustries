const { test: base, expect } = require('@playwright/test');
const { nativeFixture, nativeBinariesMissing } = require('./fixtures/native-fixture.cjs');

const test = base.extend({ native: nativeFixture(require.resolve('./fixtures/paypal-refunds.mjs')) });
test.describe.configure({ retries: 0 });
test.skip(nativeBinariesMissing, 'Needs PG_BIN and POSTGREST_BIN for the native PostgreSQL 17 fixture.');

const refund = (id, value) => ({ id, status: 'COMPLETED', amount: { value, currency_code: 'USD' } });
const delivered = (payment, entry) => ({ ...entry, links: [{ rel: 'up', method: 'GET',
  href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${payment.captureId}` }] });
const dispute = (payment, id, status, outcome = '') => ({ dispute_id: id, status, create_time: '2026-12-01T10:00:00.000Z',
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
const catchUp = async (native, payments, expected) => {
  await native('readNext', payments.map(payment => payment.paymentRecordId));
  const response = await native('reconcile');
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
  await native('readNext', [payment.paymentRecordId]);
  const applied = await native('state', payment);
  expect(applied.booking).toMatchObject({ refundStatus: 'partial', refundedAmount: 10, processedRefundIds: ['REFUNDWEBHOOK'] });
  const reads = await native('paypalReads', `/v2/checkout/orders/${payment.orderId}`);
  expect((await native('reconcile')).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 0, failed: 0 });
  expect(await native('paypalReads', `/v2/checkout/orders/${payment.orderId}`)).toBe(reads + 1);
  expect(await native('state', payment)).toEqual(applied);
});

test('a PayPal outage during the catch-up leaves the payment untouched and the next reconcile applies the refund', async ({ native }) => {
  const payment = await native('book');
  await native('refundInPayPal', payment.orderId, refund('REFUNDOUTAGE', payment.amount));
  await native('setOutage', true);
  try {
    await native('readNext', [payment.paymentRecordId]);
    const untouched = await native('state', payment);
    const response = await native('reconcile');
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
  await native('readNext', [payment.paymentRecordId]);
  const booked = await native('state', payment);
  expect(booked.payment.providerPaymentId ?? '').toBe('');
  expect((await native('reconcile')).body.summary.paypalRefundCatchUp).toEqual({ checked: 1, applied: 0, failed: 0 });
  expect(await native('state', payment)).toEqual(booked);
  await native('refundInPayPal', payment.orderId, refund('REFUNDNOCAPTURE', payment.amount));
  await native('refundInPayPal', bound.orderId, refund('REFUNDBOUNDELSEWHERE', bound.amount));
  await native('readNext', [payment.paymentRecordId, bound.paymentRecordId]);
  const elsewhere = await native('state', bound);
  expect((await native('reconcile')).body.summary.paypalRefundCatchUp).toEqual({ checked: 2, applied: 1, failed: 1 });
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
  await native('readNext', [payment.paymentRecordId]);
  const untouched = await native('state', payment);
  expect(await native('reconcile')).toMatchObject({ status: 200, body: { ok: true,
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
  await native('setDispute', dispute(payment, 'PP-D-WON', 'OPEN'));
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-WON', status: 'OPEN' })).status).toBe(200);
  expect((await native('state', payment)).booking).toMatchObject({ status: 'pending', dodoDisputeActive: true, commissionAmount: 0 });
  await native('setDispute', dispute(payment, 'PP-D-WON', 'RESOLVED', 'RESOLVED_SELLER_FAVOUR'));
  expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: 'PP-D-WON', status: 'RESOLVED' })).status).toBe(200);
  const won = await native('state', payment);
  expect(won.booking).toMatchObject({ status: 'captured', dodoDisputeActive: false, commissionAmount: booked.booking.commissionAmount,
    paymentVerificationState: 'server_verified' });
  expect(won.payment).toMatchObject({ status: 'booked', dodoDisputeActive: false, providerRecoveryTerminal: false, recoveryReason: '' });
  expect(won).toMatchObject({ lock: { status: 'active' }, coupon: { timesUsed: 4 }, referral: { successfulReferrals: 6 } });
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
  const lose = async payment => {
    const id = `PP-D-${payment.captureId}`;
    await native('setDispute', dispute(payment, id, 'RESOLVED', 'RESOLVED_BUYER_FAVOUR'));
    expect((await native('paypalWebhook', 'CUSTOMER.DISPUTE.RESOLVED', { dispute_id: id, status: 'RESOLVED' })).status).toBe(200);
  };
  const reverse = async payment => {
    const reversal = refund(`REVERSAL${payment.captureId}`, payment.amount);
    await native('refundInPayPal', payment.orderId, reversal);
    expect((await native('paypalWebhook', 'PAYMENT.CAPTURE.REVERSED', delivered(payment, reversal))).status).toBe(200);
  };
  await lose(disputeFirst);
  await reverse(disputeFirst);
  await reverse(reversalFirst);
  await lose(reversalFirst);
  for (const payment of [disputeFirst, reversalFirst]) {
    const settled = await native('state', payment);
    expect(settled.booking).toMatchObject({ status: 'refunded', refundStatus: 'full', commissionAmount: 0,
      refundedAmount: Number(payment.amount), slotReleasedAfterRefund: true, couponRestoredAfterRefund: true });
    expect(settled.payment).toMatchObject({ status: 'refunded', refundState: 'full', refundRequiresBookingSync: false,
      refunds: [expect.objectContaining({ providerRefundId: `REVERSAL${payment.captureId}`, reversed: true, status: 'processed' })] });
    expect(settled).toMatchObject({ lock: { status: 'released' }, coupon: { timesUsed: 3 }, referral: { successfulReferrals: 5 } });
  }
  await native('readNext', [disputeFirst.paymentRecordId, reversalFirst.paymentRecordId]);
  const before = [await native('state', disputeFirst), await native('state', reversalFirst)];
  expect((await native('reconcile')).body.summary.paypalRefundCatchUp).toEqual({ checked: 0, applied: 0, failed: 0 });
  expect([await native('state', disputeFirst), await native('state', reversalFirst)]).toEqual(before);
});

test('a PayPal dispute that matches no Roo payment is read and acknowledged without changing anything', async ({ native }) => {
  const payment = await native('book');
  const before = await native('state', payment);
  await native('setDispute', { ...dispute(payment, 'PP-D-BUYER', 'OPEN'), disputed_transactions: [{ seller_transaction_id: 'OTHERMERCHANTCAPTURE' }] });
  expect(await native('paypalWebhook', 'CUSTOMER.DISPUTE.CREATED', { dispute_id: 'PP-D-BUYER', status: 'OPEN' }))
    .toMatchObject({ status: 200, body: { ok: true, ignored: true } });
  expect(await native('paypalReads', '/v1/customer/disputes/PP-D-BUYER')).toBe(1);
  expect(await native('disputedPayments', 'PP-D-BUYER')).toEqual([]);
  expect(await native('state', payment)).toEqual(before);
});
