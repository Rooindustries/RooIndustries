import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';

let fixture;
let finalizePaymentSession;
let handleDodoWebhook;

before(async () => {
  fixture = await createBookingContactFixture({ artifactName: 'payment-recovery-capture-gates' });
  const flow = await import('../src/server/api/payment/flow.js');
  finalizePaymentSession = flow.finalizePaymentSession;
  handleDodoWebhook = flow.handleDodoWebhook;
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

const startCheckout = async ({ couponCode = '' } = {}) => {
  const payload = await fixture.hold();
  const started = await fixture.start({ ...payload, ...(couponCode ? { couponCode } : {}) });
  assert.equal(started.status, 200, JSON.stringify(started));
  const record = await recordFor(started);
  return { payload, started, record };
};

const seedCoupon = async (id, code) => {
  await fixture.commerce.create({
    _id: id,
    _type: 'coupon',
    code,
    isActive: true,
    discountType: 'fixed',
    discountValue: 5,
    maxUses: 5,
    timesUsed: 0,
    activeReservations: 0,
  });
};

const createInterceptingClient = (baseClient, hooks = {}) =>
  new Proxy(baseClient, {
    get(target, prop, receiver) {
      if (prop === 'patch' && hooks.onPatch) {
        return (id) => {
          const builder = target.patch(id);
          let setPayload = null;
          return new Proxy(builder, {
            get(bTarget, bProp, bReceiver) {
              if (bProp === 'set') {
                return (values) => {
                  setPayload = { ...(setPayload || {}), ...values };
                  bTarget.set(values);
                  return bReceiver;
                };
              }
              if (['ifRevisionId', 'setIfMissing', 'unset', 'inc', 'dec'].includes(bProp)) {
                return (...args) => {
                  bTarget[bProp](...args);
                  return bReceiver;
                };
              }
              if (bProp === 'commit') {
                return async (options) => {
                  await hooks.onPatch({ id, set: setPayload || {}, baseClient });
                  return bTarget.commit(options);
                };
              }
              const value = Reflect.get(bTarget, bProp, bTarget);
              return typeof value === 'function' ? value.bind(bTarget) : value;
            },
          });
        };
      }
      if (prop === 'transaction' && (hooks.beforeTxCommit || hooks.afterTxCommit)) {
        return () => {
          const tx = target.transaction();
          return new Proxy(tx, {
            get(tTarget, tProp, tReceiver) {
              if (['patch', 'delete', 'create', 'createOrReplace'].includes(tProp)) {
                return (...args) => {
                  tTarget[tProp](...args);
                  return tReceiver;
                };
              }
              if (tProp === 'commit') {
                return async (options) => {
                  if (hooks.beforeTxCommit) await hooks.beforeTxCommit({ baseClient });
                  const result = await tTarget.commit(options);
                  if (hooks.afterTxCommit) await hooks.afterTxCommit({ baseClient, result });
                  return result;
                };
              }
              const value = Reflect.get(tTarget, tProp, tTarget);
              return typeof value === 'function' ? value.bind(tTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

const runDirectDodoWebhook = async ({ client, paymentId, type, eventId }) => {
  const rawBody = JSON.stringify({ type, data: { payment_id: paymentId } });
  const ts = String(Math.floor(Date.now() / 1000));
  const secret = process.env.DODO_PAYMENTS_WEBHOOK_KEY || 'whsec_dGVzdF9kb2RvX3NlY3JldF8xMjM0NTY=';
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${eventId}.${ts}.${rawBody}`).digest('base64');
  return handleDodoWebhook({
    req: {
      method: 'POST',
      body: { type, data: { payment_id: paymentId } },
      rawBody,
      headers: {
        'webhook-id': eventId,
        'webhook-timestamp': ts,
        'webhook-signature': `v1,${sig}`,
      },
    },
    client,
  });
};

test('Gate 1 commits captureClaimedAt before finalization lease and blocks stale failures', async () => {
  const { started, record } = await startCheckout();
  let observedBeforeLease = null;
  const wrapped = createInterceptingClient(fixture.commerce, {
    onPatch: async ({ id, set, baseClient }) => {
      if (id === record._id && set.status === 'finalizing' && !observedBeforeLease) {
        const stored = await baseClient.getDocument(record._id);
        observedBeforeLease = {
          captureClaimedAt: stored.captureClaimedAt,
          providerPaymentState: stored.providerPaymentState,
        };
      }
    },
  });
  const finalized = await finalizePaymentSession({
    body: {
      paymentAccessToken: started.body.paymentAccessToken,
      providerData: { dodoCheckoutSessionId: record.providerOrderId },
    },
    client: wrapped,
  });
  assert.equal(finalized.httpStatus, 200, JSON.stringify(finalized));
  assert.ok(observedBeforeLease?.captureClaimedAt);
  assert.equal(observedBeforeLease.providerPaymentState, 'succeeded');

  const stale = await startCheckout();
  await fixture.commerce
    .patch(stale.record._id)
    .set({ captureClaimedAt: new Date().toISOString() })
    .commit();
  fixture.setPaymentAmountOverrides({ status: 'failed' });
  const failedHook = await fixture.dodoWebhook(
    `payment_${stale.record.providerOrderId}`,
    'payment.failed',
    `stale_fail_${stale.record._id}`
  );
  assert.equal(failedHook.status, 503, JSON.stringify(failedHook));
  const afterStale = await fixture.commerce.getDocument(stale.record._id);
  assert.equal(afterStale.status, 'needs_recovery');
  assert.equal(afterStale.recoveryOwnerReviewRequired, true);
  assert.equal((await holdFor(stale.payload)).phase, 'payment_pending');
});

test('concurrent capture during failure or abandonment protects holds and coupons', async () => {
  for (const mode of ['failure', 'abandonment']) {
    const dodoStatus = mode === 'failure' ? 'failed' : 'cancelled';
    const eventType = mode === 'failure' ? 'payment.failed' : 'payment.cancelled';
    const code = `GATE${mode.slice(0, 4).toUpperCase()}`;
    await seedCoupon(`coupon_${code}`, code);
    const checkout = await startCheckout({ couponCode: code });
    let injected = false;
    const raceClient = createInterceptingClient(fixture.commerce, {
      beforeTxCommit: async ({ baseClient }) => {
        if (!injected) {
          injected = true;
          await baseClient
            .patch(checkout.record._id)
            .set({
              providerPaymentState: 'succeeded',
              captureClaimedAt: new Date().toISOString(),
              status: 'needs_recovery',
              resourceReleasePending: false,
            })
            .commit();
        }
      },
    });
    fixture.setPaymentAmountOverrides({ status: dodoStatus });
    await runDirectDodoWebhook({
      client: raceClient,
      paymentId: `payment_${checkout.record.providerOrderId}`,
      type: eventType,
      eventId: `race_${mode}_${checkout.record._id}`,
    });
    assert.equal(injected, true);
    assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
    assert.equal((await fixture.commerce.getDocument(checkout.record.couponReservationId)).status, 'reserved');
    assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'succeeded');
  }
});

test('normal abandonment and verified unbooked full refund release resources while unverified blocks', async () => {
  await seedCoupon('coupon_CTRLABN', 'CTRLABN');
  const abn = await startCheckout({ couponCode: 'CTRLABN' });
  fixture.setPaymentAmountOverrides({ status: 'cancelled' });
  const abnHook = await fixture.dodoWebhook(
    `payment_${abn.record.providerOrderId}`,
    'payment.cancelled',
    `ctrl_abn_${abn.record._id}`
  );
  assert.equal(abnHook.status, 200, JSON.stringify(abnHook));
  assert.equal((await holdFor(abn.payload)).phase, 'released');
  assert.equal((await fixture.commerce.getDocument(abn.record.couponReservationId)).status, 'released');

  await seedCoupon('coupon_CTRLREFU', 'CTRLREFU');
  const ref = await startCheckout({ couponCode: 'CTRLREFU' });
  await fixture.commerce
    .patch(ref.record._id)
    .set({
      status: 'refunded',
      refundState: 'full',
      refundRequiresBookingSync: true,
      providerPaymentState: 'refunded',
      providerReversalVerified: false,
      nextRecoveryAt: new Date(Date.now() - 60_000).toISOString(),
    })
    .commit();
  assert.equal((await cron()).status, 200);
  assert.equal((await fixture.commerce.getDocument(ref.record._id)).recoveryReason, 'refund_resource_release_refused');
  assert.equal((await holdFor(ref.payload)).phase, 'payment_pending');

  await fixture.commerce
    .patch(ref.record._id)
    .set({ providerReversalVerified: true, nextRecoveryAt: new Date(Date.now() - 60_000).toISOString() })
    .commit();
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(ref.payload)).phase, 'released');
  assert.equal((await fixture.commerce.getDocument(ref.record.couponReservationId)).status, 'released');
});

test('late webhook clears sole late-watch review, blocks independent review, and upgrade locks obey gates', async () => {
  const sole = await startCheckout();
  await fixture.commerce
    .patch(sole.record._id)
    .set({
      status: 'abandoned',
      recoveryReason: 'late_capture_watch_unverified_owner_review',
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: '9999-12-31T23:59:59.999Z',
    })
    .commit();
  fixture.setPaymentAmountOverrides({ status: 'succeeded' });
  assert.equal(
    (await fixture.dodoWebhook(`payment_${sole.record.providerOrderId}`, 'payment.succeeded', `sole_lw_${sole.record._id}`)).status,
    200
  );
  const soleAfter = await fixture.commerce.getDocument(sole.record._id);
  assert.ok(soleAfter.bookingId);
  assert.equal(soleAfter.requiresReschedule, true);

  const blocked = await startCheckout();
  await fixture.commerce
    .patch(blocked.record._id)
    .set({
      status: 'abandoned',
      recoveryReason: 'late_capture_watch_unverified_owner_review',
      recoveryOwnerReviewRequired: true,
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: '9999-12-31T23:59:59.999Z',
    })
    .commit();
  assert.equal(
    (await fixture.dodoWebhook(`payment_${blocked.record.providerOrderId}`, 'payment.succeeded', `blocked_lw_${blocked.record._id}`)).status,
    200
  );
  assert.equal((await fixture.commerce.getDocument(blocked.record._id)).bookingId || '', '');

  const failedLock = await startCheckout();
  const failedLockId = `paymentUpgradeLock.${failedLock.record._id}`;
  await fixture.commerce.create({
    _id: failedLockId,
    _type: 'paymentUpgradeLock',
    paymentRecordId: failedLock.record._id,
    originalOrderId: 'order_failed_lock',
    backendOwner: 'supabase',
    cutoverGeneration: 0,
  });
  await fixture.commerce.patch(failedLock.record._id).set({ startClaimId: failedLockId }).commit();
  fixture.setPaymentAmountOverrides({ status: 'failed' });
  const res = await runDirectDodoWebhook({
    client: fixture.commerce,
    paymentId: `payment_${failedLock.record.providerOrderId}`,
    type: 'payment.failed',
    eventId: `lock_failed_${failedLock.record._id}`,
  });
  assert.equal(res.httpStatus, 200, JSON.stringify(res));
  assert.equal(await fixture.commerce.getDocument(failedLockId), null);
});
