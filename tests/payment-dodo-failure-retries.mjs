import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';

let fixture;
let createPaymentAccessToken;
let guardDodoCheckoutReuse;
let commitDodoFailureOutcome;
let inspectDodoCheckout;

before(async () => {
  fixture = await createBookingContactFixture({ artifactName: 'payment-dodo-failure-retries' });
  ({ createPaymentAccessToken } = await import('../src/server/api/payment/accessToken.js'));
  ({ commitDodoFailureOutcome, guardDodoCheckoutReuse } = await import(
    '../src/server/api/payment/dodoFailureOutcome.js'
  ));
  ({ inspectDodoCheckout } = await import('../src/server/api/payment/dodoProvider.js'));
});

beforeEach(async () => {
  fixture.setPaymentAmountOverrides({});
  fixture.setCheckoutPaymentStarted(true);
  fixture.setProviderLookupFailure(false);
  fixture.setRequestHook(null);
  await fixture.database.sql`delete from commerce.reconcile_hold_cleanup_blocks`;
  await fixture.database.sql`delete from commerce.reconcile_cleanup_runs`;
  const existing = await fixture.commerce.fetch('*[_type == "paymentRecord"]{_id}');
  for (const row of Array.isArray(existing) ? existing : []) {
    await fixture.commerce
      .patch(row._id)
      .set({
        reconciliationRecoveryTerminal: true,
        providerRecoveryTerminal: true,
        resourceReleasePending: false,
        refundRequiresBookingSync: false,
        emailDispatchRequired: false,
        lateCaptureWatchUntil: '',
        nextRecoveryAt: '9999-12-31T23:59:59.999Z',
      })
      .commit();
  }
});

after(async () => {
  fixture?.setRequestHook(null);
  await fixture?.stop();
});

const cron = () => fixture.post('/api/payment/reconcile', {}, 'fixture-only-cron');
const holdFor = (payload) => fixture.commerce.getDocument(payload.slotHoldId);
const recordFor = (started) =>
  fixture.commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
    id: started.body.providerPayload.orderId,
  });

const startDodoCheckout = async (extra = {}) => {
  const payload = await fixture.hold();
  const started = await fixture.start({ ...payload, ...extra });
  assert.equal(started.status, 200, JSON.stringify(started));
  const record = await recordFor(started);
  return { payload, started, record, token: started.body.paymentAccessToken };
};

const makeToken = (record, { expired = false } = {}) => {
  const origNow = Date.now;
  try {
    if (expired) Date.now = () => origNow() - 40 * 60 * 1000;
    return createPaymentAccessToken({
      paymentRecordId: record._id,
      provider: record.provider,
      pricingFingerprint: record.pricingFingerprint,
      backend: record.backendOwner || 'supabase',
      cutoverGeneration: Number(record.cutoverGeneration || 0),
      expirySeconds: 35 * 60,
    });
  } finally {
    Date.now = origNow;
  }
};

const expireHold = async (holdId, ageMs = 25 * 60 * 60 * 1000) => {
  const oldIso = new Date(Date.now() - ageMs).toISOString();
  await fixture.database.sql.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update migration.source_documents set payload = jsonb_set(payload, '{expiresAt}', to_jsonb(${oldIso}::text)) where legacy_sanity_id = ${holdId}`;
    await sql`update commerce.slot_holds set expires_at = ${oldIso} where legacy_sanity_id = ${holdId}`;
    await sql`update commerce.slot_claims set expires_at = ${oldIso} where hold_id = (select id from commerce.slot_holds where legacy_sanity_id = ${holdId})`;
  });
};

test('failure-reason mapper hides raw bank errors and enforces 3-retry hold retention', async () => {
  for (const [rawCode, expectedCode] of [
    ['insufficient_funds', 'insufficient_funds'],
    ['card_expired', 'expired_card'],
    ['do_not_honor', 'card_declined'],
    ['RAW_SENSITIVE_ISSUER_999', 'payment_failed'],
  ]) {
    const rawMsg = `SECRET_RAW_BANK_DETAIL_${rawCode}`;
    const { record, token } = await startDodoCheckout();
    fixture.setPaymentAmountOverrides({ status: 'failed', error_code: rawCode, error_message: rawMsg });
    assert.equal(
      (await fixture.dodoWebhook(`payment_${record.providerOrderId}`, 'payment.failed', `wh_map_${record._id}`)).status,
      200
    );
    const st = await fixture.post('/api/payment/status', {}, token);
    assert.equal(st.body.status, 'failed');
    assert.equal(st.body.paymentFailureCode, expectedCode);
    assert.equal(JSON.stringify(st.body).includes(rawMsg), false);
  }

  let currentPayload = await fixture.hold();
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const started = await fixture.start(currentPayload);
    assert.equal(started.status, 200);
    const rec = await recordFor(started);
    fixture.setPaymentAmountOverrides({ status: 'failed', error_code: 'do_not_honor', error_message: 'raw bank' });
    assert.equal(
      (await fixture.dodoWebhook(`payment_${rec.providerOrderId}`, 'payment.failed', `wh_retry_${attempt}_${rec._id}`)).status,
      200
    );
    const st = await fixture.post('/api/payment/status', {}, started.body.paymentAccessToken);
    const holdAfter = await holdFor(currentPayload);
    if (attempt <= 3) {
      assert.equal(st.body.holdRetained, true);
      assert.equal(st.body.retriesRemaining, 3 - attempt);
      assert.equal(holdAfter.phase, 'active');
      assert.ok(st.body.refreshedHold?.slotHoldToken);
      currentPayload = { ...currentPayload, slotHoldToken: st.body.refreshedHold.slotHoldToken };
    } else {
      assert.equal(st.body.holdRetained, false);
      assert.equal(st.body.slotReleased, true);
      assert.equal(holdAfter.phase, 'released');
    }
  }
});

test('terminal expired tokens make zero provider calls while started expired tokens return 401', async () => {
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const futureIso = new Date(Date.now() + 600_000).toISOString();
  for (const provider of ['dodo', 'paypal']) {
    const id = `paymentRecord.mat.${provider}.${crypto.randomUUID().slice(0, 6)}`;
    await fixture.commerce.create({
      _id: id,
      _type: 'paymentRecord',
      provider,
      status: 'failed',
      providerOrderId: `ord_${id}`,
      providerPaymentId: `pay_${id}`,
      providerPaymentState: 'failed',
      pricingFingerprint: `fp_${id}`,
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      resourceReleasePending: false,
      reconciliationRecoveryTerminal: false,
      providerRecoveryTerminal: provider === 'dodo',
      sessionExpiresAt: futureIso,
      createdAt: pastIso,
      updatedAt: pastIso,
    });
    const doc = await fixture.commerce.getDocument(id);
    const token = makeToken(doc, { expired: true });
    const beforeSnap = await fixture.snapshot();
    assert.equal((await fixture.post('/api/payment/status', {}, token)).status, 200);
    assert.equal((await fixture.post('/api/payment/finalize', {}, token)).status, provider === 'dodo' ? 200 : 409);
    assert.deepEqual(await fixture.snapshot(), beforeSnap);
  }

  const startedId = `paymentRecord.mat.started.${crypto.randomUUID().slice(0, 6)}`;
  await fixture.commerce.create({
    _id: startedId,
    _type: 'paymentRecord',
    provider: 'dodo',
    status: 'started',
    providerOrderId: `ord_${startedId}`,
    pricingFingerprint: `fp_${startedId}`,
    backendOwner: 'supabase',
    cutoverGeneration: 0,
    sessionExpiresAt: futureIso,
    createdAt: pastIso,
    updatedAt: pastIso,
  });
  const expiredStarted = makeToken(await fixture.commerce.getDocument(startedId), { expired: true });
  assert.equal((await fixture.post('/api/payment/finalize', {}, expiredStarted)).status, 401);
  assert.equal((await fixture.post('/api/payment/cancel', {}, expiredStarted)).status, 401);
});

test('cleanup fallback protects concurrent capture and /cancel enforces 409-before-202', async () => {
  const { record } = await startDodoCheckout();
  const tag = crypto.randomUUID().slice(0, 6);
  const couponId = `coupon.fb.${tag}`;
  const redemptionId = `couponRedemption.fb.${tag}`;
  const now = new Date().toISOString();
  await fixture.commerce.create({
    _id: couponId,
    _type: 'coupon',
    code: `FB${tag.toUpperCase()}`,
    isActive: true,
    discountType: 'fixed',
    discountValue: 5,
    maxUses: 10,
    timesUsed: 0,
    activeReservations: 1,
  });
  await fixture.commerce.create({
    _id: redemptionId,
    _type: 'couponRedemption',
    coupon: { _type: 'reference', _ref: couponId },
    couponCode: `fb${tag.toLowerCase()}`,
    ownerId: record._id,
    paymentRecordId: record._id,
    status: 'reserved',
    reservedAt: now,
  });
  await fixture.commerce.patch(record._id).set({ couponReservationId: redemptionId }).commit();
  const stale = await fixture.commerce.getDocument(record._id);
  let prepared = 0;
  const outcome = await commitDodoFailureOutcome({
    client: fixture.commerce,
    record: stale,
    payment: null,
    source: 'reconcile',
    reason: 'dodo_payment_failed',
    prepareCouponRelease: async () => {
      prepared += 1;
      await fixture.commerce
        .patch(record._id)
        .set({ status: 'started', providerPaymentState: 'succeeded' })
        .commit();
      throw new Error('forced_coupon_prepare_failure');
    },
    appendCouponRelease: () => {
      throw new Error('unexpected');
    },
    patchRecord: ({ client, record: r, set }) => client.patch(r._id).ifRevisionId(r._rev).set(set).commit(),
    getNextPaymentRecoveryAt: () => new Date(Date.now() + 60_000).toISOString(),
    buildPublicStatusBody: (r) => ({ ok: true, status: r.status, recoveryReason: r.recoveryReason || '' }),
  });
  assert.equal(prepared, 1);
  assert.equal(outcome.httpStatus, 202);
  assert.equal((await fixture.commerce.getDocument(record._id)).recoveryReason, 'captured_payment_release_requires_review');

  const { record: pendingRec, token: pendingTok } = await startDodoCheckout();
  await fixture.commerce
    .patch(pendingRec._id)
    .set({ status: 'failed', providerPaymentState: 'processing', resourceReleasePending: true, resourceReleaseTargetStatus: 'failed' })
    .commit();
  const activeCancel = await fixture.post('/api/payment/cancel', {}, pendingTok);
  assert.equal(activeCancel.status, 409);
  assert.equal(activeCancel.body.code, 'provider_pending');

  await fixture.commerce.patch(pendingRec._id).set({ providerPaymentState: 'failed' }).commit();
  const pendingCancel = await fixture.post('/api/payment/cancel', {}, pendingTok);
  assert.equal(pendingCancel.status, 202);
  assert.equal(pendingCancel.body.cancelled, false);
});

test('Dodo reversal validation expires hold only on verified full reversal and guardDodoCheckoutReuse strips URL', async () => {
  const { payload: pD, record: rD } = await startDodoCheckout();
  const pid = `payment_${rD.providerOrderId}`;
  fixture.setPaymentAmountOverrides({
    status: 'succeeded',
    disputes: [
      {
        dispute_id: 'dsp_lost_1',
        payment_id: pid,
        currency: 'USD',
        dispute_stage: 'dispute',
        dispute_status: 'dispute_lost',
        amount: '84.99',
      },
    ],
  });
  assert.equal((await fixture.dodoWebhook(pid, 'dispute.lost', `wh_lost_${rD._id}`)).status, 200);
  assert.equal((await fixture.commerce.getDocument(rD._id)).providerReversalVerified, true);
  await expireHold(pD.slotHoldId);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(pD)).phase, 'expired');

  const { payload: pBad, record: rBad } = await startDodoCheckout();
  const pidBad = `payment_${rBad.providerOrderId}`;
  fixture.setPaymentAmountOverrides({
    status: 'succeeded',
    total_amount: 1,
    refund_status: 'full',
    refunds: [{ refund_id: 'rfnd_mm', payment_id: pidBad, status: 'succeeded', amount: 1, currency: 'USD' }],
  });
  assert.equal((await fixture.dodoWebhook(pidBad, 'refund.succeeded', `wh_mm_${rBad._id}`)).status, 409);
  await expireHold(pBad.slotHoldId);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(pBad)).phase, 'payment_pending');

  fixture.setCheckoutPaymentStarted(false);
  const { payload, record, token } = await startDodoCheckout();
  const reuseAfterRelease = await guardDodoCheckoutReuse({
    client: fixture.commerce,
    existing: record,
    inspectDodoCheckout: async ({ record: r }) => {
      await fixture.commerce.patch(payload.slotHoldId).set({ phase: 'released', paymentRecordId: '' }).commit();
      return inspectDodoCheckout({ record: r });
    },
    patchRecord: ({ client, record: r, set }) => client.patch(r._id).ifRevisionId(r._rev).set(set).commit(),
    buildProviderPayloadFromRecord: (r) => ({ orderId: r.providerOrderId, checkoutUrl: r.providerPublicData?.checkoutUrl }),
    paymentAccessToken: token,
    shared: {},
    getHoldById: (c, id) => c.getDocument(id),
  });
  assert.equal(reuseAfterRelease.body.attemptStarted, true);
  assert.equal(reuseAfterRelease.body.providerPayload.checkoutUrl, undefined);
});
