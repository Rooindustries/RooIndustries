import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';

let fixture;
let finalizePaymentSession;
let handleDodoWebhook;
let reconcilePaymentSessions;

before(async () => {
  fixture = await createBookingContactFixture({ artifactName: 'payment-recovery-capture-gates' });
  const flow = await import('../src/server/api/payment/flow.js');
  finalizePaymentSession = flow.finalizePaymentSession;
  handleDodoWebhook = flow.handleDodoWebhook;
  reconcilePaymentSessions = flow.reconcilePaymentSessions;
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

const DAY_MS = 24 * 60 * 60_000;
const withReviewClock = async (run) => {
  const RealDate = globalThis.Date;
  const monitor = Symbol.for('roo.reportServerError');
  const previousMonitor = globalThis[monitor];
  const alerts = [];
  let now = RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  globalThis[monitor] = (label, error) => alerts.push(error.code);
  const advance = (ms) => { now += ms; };
  const cronEvery = async (hours, runs) => {
    for (let index = 0; index < runs; index += 1) {
      advance(hours * 61 * 60_000);
      assert.equal((await cron()).status, 200);
    }
  };
  const cleanupAgedHolds = async (checkouts, hours) => {
    const { sql } = fixture.database;
    await sql`delete from commerce.reconcile_hold_cleanup_blocks`;
    await sql`delete from commerce.reconcile_cleanup_runs`;
    const expiresAt = new RealDate(RealDate.now() - hours * 60 * 60_000).toISOString();
    for (const { payload } of checkouts) {
      await sql.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update migration.source_documents set payload = jsonb_set(payload, '{expiresAt}', to_jsonb(${expiresAt}::text)) where legacy_sanity_id = ${payload.slotHoldId}`;
        await tx`update commerce.slot_holds set expires_at = ${expiresAt} where legacy_sanity_id = ${payload.slotHoldId}`;
        await tx`update commerce.slot_claims set expires_at = ${expiresAt} where hold_id = (select id from commerce.slot_holds where legacy_sanity_id = ${payload.slotHoldId})`;
      });
    }
    const [{ res }] = await sql`select public.roo_cleanup_expired_supabase_holds(0, 100) as res`;
    return res.expired_holds;
  };
  try {
    await run({ alerts, advance, cronEvery, cleanupAgedHolds });
  } finally {
    globalThis.Date = RealDate;
    if (previousMonitor === undefined) delete globalThis[monitor];
    else globalThis[monitor] = previousMonitor;
  }
};
const stored = ({ record }) => fixture.commerce.getDocument(record._id);
const read = ({ started }) => fixture.post('/api/payment/status', {}, started.body.paymentAccessToken);
const exhaustCleanup = ({ record }, extra = {}) =>
  fixture.commerce.patch(record._id).set({
    status: 'failed', providerPaymentState: 'failed', recoveryReason: 'resource_release_exhausted', recoveryFailureCount: 12, recoveryAttemptCount: 12,
    reconciliationRecoveryTerminal: true, resourceReleasePending: true, resourceReleaseTargetStatus: 'failed', resourceReleaseReason: 'dodo_payment_failed',
    lateCaptureWatchUntil: new Date(Date.now() - 60_000).toISOString(), nextRecoveryAt: new Date(Date.now() - 60_000).toISOString(), ...extra,
  }).commit();
const webhook = ({ record }, type, label = 'review') =>
  fixture.dodoWebhook(`payment_${record.providerOrderId}`, type, `${label}_${type}_${record._id}`);

test('merchant review outlasting a provider outage and the checkout token keeps the slot and stays readable for a day after', () =>
  withReviewClock(async ({ alerts, advance, cronEvery, cleanupAgedHolds }) => {
    const readAll = async (checkouts) => {
      const results = {};
      for (const [name, checkout] of Object.entries(checkouts)) {
        const { status, body } = await read(checkout);
        results[name] = status === 200 ? body.status : status;
      }
      return results;
    };
    fixture.setPaymentAmountOverrides({ status: 'cancelled' });
    const late = await startCheckout();
    assert.equal((await webhook(late, 'payment.cancelled')).status, 200);

    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action', refunds: null });
    const approved = await startCheckout();
    assert.equal((await webhook(approved, 'payment.processing')).status, 409);
    assert.equal((await stored(approved)).providerPaymentState, 'requires_merchant_action');
    assert.equal((await stored(approved)).merchantReviewReadUntil, undefined);
    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
    assert.equal((await webhook(approved, 'payment.processing', 'valid')).status, 503);
    assert.equal((await stored(approved)).merchantReviewReadUntil, undefined);

    const waiting = { approved, declined: await startCheckout(), refunded: await startCheckout(), disputed: await startCheckout() };
    const parked = await startCheckout();
    advance(2 * 60_000);
    assert.equal((await cron()).status, 200);
    fixture.setProviderLookupFailure(true);
    await cronEvery(1, 1);
    fixture.setProviderLookupFailure(false);
    await cronEvery(3, 9);
    for (const checkout of Object.values(waiting)) {
      assert.equal((await stored(checkout)).reconciliationRecoveryTerminal, false);
      assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
    }
    assert.equal(alerts.filter((code) => code === 'payment_merchant_review_pending').length, 6);

    await fixture.commerce.patch(parked.record._id).set({
      reconciliationRecoveryTerminal: true, providerRecoveryTerminal: true, nextRecoveryAt: '9999-12-31T23:59:59.999Z',
    }).commit();
    await cronEvery(9, 4);
    const beforeRead = await stored(approved);
    assert.deepEqual(await readAll({ late, ...waiting, parked }), {
      late: 'abandoned', approved: 'needs_recovery', declined: 'needs_recovery', refunded: 'needs_recovery', disputed: 'needs_recovery', parked: 401,
    });
    assert.equal((await stored(approved))._rev, beforeRead._rev);

    fixture.setCheckoutPaymentStarted(false);
    const unpaid = await startCheckout();
    fixture.setCheckoutPaymentStarted(true);
    const { sql } = fixture.database;
    assert.equal(await cleanupAgedHolds([unpaid, ...Object.values(waiting)], 64), 1);
    assert.equal((await holdFor(unpaid.payload)).phase, 'expired');
    for (const { payload } of Object.values(waiting)) {
      assert.equal((await holdFor(payload)).phase, 'payment_pending');
      const [claims] = await sql`select count(*)::int as total from commerce.slot_claims where hold_id = (select id from commerce.slot_holds where legacy_sanity_id = ${payload.slotHoldId})`;
      assert.ok(claims.total > 0);
    }

    fixture.setPaymentAmountOverrides({ status: 'failed' });
    assert.equal((await webhook(waiting.declined, 'payment.failed')).status, 200);
    const disputedId = `payment_${waiting.disputed.record.providerOrderId}`;
    fixture.setPaymentAmountOverrides({ disputes: [{
      dispute_id: 'dsp_review', payment_id: disputedId, currency: 'USD', dispute_stage: 'dispute', dispute_status: 'dispute_opened', amount: '29.95',
    }] });
    assert.equal((await webhook(waiting.disputed, 'dispute.opened')).status, 200);
    fixture.setPaymentAmountOverrides({});
    const refundedId = `payment_${waiting.refunded.record.providerOrderId}`;
    const refundHook = await fixture.refundPayment(refundedId, [
      { refund_id: 'refund_review', payment_id: refundedId, status: 'succeeded', amount: 2995, currency: 'USD', is_partial: false },
    ], `review_refund_${waiting.refunded.record._id}`);
    assert.equal(refundHook.status, 200, JSON.stringify(refundHook));
    assert.equal((await stored(waiting.disputed)).dodoDisputeActive, true);
    assert.deepEqual(await readAll(waiting), {
      approved: 'needs_recovery', declined: 'failed', refunded: 'refunded', disputed: 'needs_recovery',
    });
    await cronEvery(1, 2);
    assert.ok((await stored(approved)).bookingId);
    assert.ok((await stored(late)).bookingId);
    assert.deepEqual(await readAll({ late, approved }), { late: 'booked', approved: 'booked' });
    advance(23 * 60 * 60_000);
    assert.deepEqual(await readAll({ late, ...waiting, parked }), {
      late: 401, approved: 401, declined: 401, refunded: 401, disputed: 401, parked: 401,
    });
  }));

test('a review reply that lands after a failure or cancel committed leaves the outcome alone', async () => {
  for (const status of ['failed', 'cancelled']) {
    const finishFirst = async (checkout) => {
      fixture.setPaymentAmountOverrides({ status });
      assert.equal((await webhook(checkout, `payment.${status}`, 'finished')).status, 200);
    };
    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
    const checkout = await startCheckout();
    let raced = false;
    const client = new Proxy(fixture.commerce, {
      get(target, prop) {
        if (prop === 'create') {
          return async (doc) => {
            if (!raced) {
              raced = true;
              await finishFirst(checkout);
            }
            return target.create(doc);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await runDirectDodoWebhook({
      client, paymentId: `payment_${checkout.record.providerOrderId}`, type: 'payment.processing', eventId: `stale_review_${checkout.record._id}`,
    });
    assert.equal(raced, true);
    const finished = await stored(checkout);
    assert.equal(finished.providerPaymentState, status);
    assert.equal(finished.status, status === 'failed' ? 'failed' : 'abandoned');
    assert.equal(finished.resourceReleasePending, false);
    assert.equal(finished.merchantReviewReadUntil, undefined);
    assert.notEqual((await holdFor(checkout.payload)).phase, 'payment_pending');
    assert.equal((await webhook(checkout, `payment.${status}`, 'replayed')).status, 200);
    assert.equal((await read(checkout)).body.terminalOutcomeComplete, true);

    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
    const polled = await startCheckout();
    let conflicted = false;
    await finalizePaymentSession({
      body: { paymentAccessToken: polled.started.body.paymentAccessToken, providerData: { dodoCheckoutSessionId: polled.record.providerOrderId } },
      client: createInterceptingClient(fixture.commerce, {
        onPatch: async ({ set }) => {
          if (set.merchantReviewReadUntil && !conflicted) {
            conflicted = true;
            await finishFirst(polled);
          }
        },
      }),
    });
    assert.equal(conflicted, true);
    assert.equal((await stored(polled)).merchantReviewReadUntil, undefined);
  }
});

test('a review reply carrying a dispute mismatch does not extend the read', () =>
  withReviewClock(async ({ cronEvery }) => {
    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
    const checkout = await startCheckout();
    const finalize = () => fixture.post('/api/payment/finalize', {}, checkout.started.body.paymentAccessToken);
    await finalize();
    const { merchantReviewReadUntil } = await stored(checkout);
    assert.ok(Date.parse(merchantReviewReadUntil) > Date.now());
    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action', disputes: [{
      dispute_id: 'dsp_early', payment_id: 'payment_other', currency: 'USD', dispute_stage: 'dispute', dispute_status: 'dispute_opened', amount: '29.95',
    }] });
    await cronEvery(1, 2);
    assert.equal((await finalize()).body.code, 'dodo_dispute_mismatch');
    assert.equal((await stored(checkout)).merchantReviewReadUntil, merchantReviewReadUntil);
  }));

test('a malformed refund status or a stored refund neither extends the read nor renews a watch', () =>
  withReviewClock(async ({ alerts }) => {
    const refusals = [
      { reply: { refund_status: false } }, { reply: { refund_status: 0 } },
      { refund: true },
    ];
    const storedRefund = ({ record }) => ({ refundState: 'pending', refunds: [{ providerRefundId: `refund_${record._id}`, status: 'pending' }] });
    for (const { reply = {}, refund } of refusals) {
      fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action', ...reply });
      const polled = await startCheckout();
      if (refund) await fixture.commerce.patch(polled.record._id).set(storedRefund(polled)).commit();
      const { body } = await fixture.post('/api/payment/finalize', {}, polled.started.body.paymentAccessToken);
      assert.equal(body.code, refund ? undefined : 'dodo_refund_mismatch');
      assert.equal((await stored(polled)).merchantReviewReadUntil, undefined);

      const exhausted = await startCheckout();
      await exhaustCleanup(exhausted, refund && storedRefund(exhausted));
      assert.equal((await cron()).status, 200);
      const parked = await stored(exhausted);
      assert.equal(parked.merchantReviewReadUntil, undefined);
      assert.equal(parked.recoveryOwnerReviewRequired, true);
      assert.equal(parked.reconciliationRecoveryTerminal, true);
      assert.ok(Date.parse(parked.lateCaptureWatchUntil) < Date.now());
      assert.equal((await holdFor(exhausted.payload)).phase, 'payment_pending');
    }

    for (const status of ['needs_recovery', 'abandoned']) {
      for (const kind of ['stored', 'reply', 'clean']) {
        fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
        const watched = await startCheckout();
        const { _id, providerOrderId } = watched.record;
        if (kind === 'reply') {
          fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action', refunds: [
            { refund_id: `refund_${_id}`, payment_id: `payment_${providerOrderId}`, status: 'pending', amount: 2995, currency: 'USD' },
          ] });
        }
        const past = new Date(Date.now() - 60_000).toISOString();
        await fixture.commerce.patch(_id).set({
          status, providerPaymentState: 'requires_merchant_action', recoveryReason: 'provider_payment_pending',
          lateCaptureWatchUntil: past, nextRecoveryAt: past, ...(kind === 'stored' ? storedRefund(watched) : {}),
        }).commit();
        alerts.length = 0;
        assert.equal((await cron()).status, 200);
        const after = await stored(watched);
        const clean = kind === 'clean';
        assert.deepEqual(alerts, [clean ? 'payment_merchant_review_pending' : 'late_capture_watch_unverified_owner_review'], `${status} ${kind}`);
        assert.equal(after.status, status);
        assert.equal(after.recoveryReason, clean ? 'provider_payment_pending' : 'late_capture_watch_unverified_owner_review');
        assert.equal(after.reconciliationRecoveryTerminal, !clean);
        assert.equal(after.nextRecoveryAt.startsWith('9999-12-31'), !clean);
        assert.equal(Date.parse(after.lateCaptureWatchUntil) > Date.now(), clean);
        assert.equal((await holdFor(watched.payload)).phase, 'payment_pending');
      }
    }
  }));

test('renewing exhausted cleanup never touches a payment another writer just finished', async () => {
  const book = ({ record }) => fixture.commerce.patch(record._id).set({
    status: 'booked', providerPaymentState: 'succeeded', bookingId: `booking_${record._id}`, resourceReleasePending: false,
  }).commit();
  const fail = async (checkout) => {
    fixture.setPaymentAmountOverrides({ status: 'failed' });
    assert.equal((await webhook(checkout, 'payment.failed')).status, 200);
  };
  for (const [field, conflicts, finish, status] of [
    ['recoveryReason', 4, book, 'booked'], ['recoveryReason', 4, fail, 'failed'], ['merchantReviewReadUntil', 1, fail, 'failed'],
  ]) {
    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
    const checkout = await startCheckout();
    await exhaustCleanup(checkout);
    let writes = 0;
    let finished;
    const client = createInterceptingClient(fixture.commerce, {
      onPatch: async ({ id, set }) => {
        if (id !== checkout.record._id || !set[field] || writes === conflicts) return;
        writes += 1;
        if (writes < conflicts) await fixture.commerce.patch(id).set({ updatedAt: new Date().toISOString() }).commit();
        else {
          await finish(checkout);
          finished = await stored(checkout);
        }
      },
    });
    const result = await reconcilePaymentSessions({ req: { headers: { authorization: 'Bearer fixture-only-cron' } }, client });
    assert.equal(result.httpStatus, 200, JSON.stringify(result));
    assert.equal(writes, conflicts);
    assert.equal(finished.status, status);
    assert.equal(finished.resourceReleasePending, false);
    assert.deepEqual(await stored(checkout), finished, `${field} ${status}`);
    if (status === 'failed') assert.notEqual((await holdFor(checkout.payload)).phase, 'payment_pending');
  }
});

test('exhausted cleanup past its deadline keeps a payment in merchant review readable, held and polled', () =>
  withReviewClock(async ({ advance, cronEvery, cleanupAgedHolds }) => {
    fixture.setPaymentAmountOverrides({ status: 'requires_merchant_action' });
    const checkout = await startCheckout();
    advance(DAY_MS + 2 * 60 * 60_000);
    await exhaustCleanup(checkout);
    assert.equal((await cron()).status, 200);
    const renewed = await stored(checkout);
    assert.equal(renewed.recoveryOwnerReviewRequired || false, false);
    assert.equal(renewed.reconciliationRecoveryTerminal, false);
    assert.equal(renewed.recoveryFailureCount, 0);
    assert.equal(renewed.providerPaymentState, 'requires_merchant_action');
    assert.ok(Date.parse(renewed.lateCaptureWatchUntil) > Date.now() + DAY_MS - 60_000);
    assert.equal((await read(checkout)).status, 200);
    assert.equal(await cleanupAgedHolds([checkout], 26), 0);
    assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
    await cronEvery(9, 4);
    assert.equal((await read(checkout)).status, 200);
    fixture.setPaymentAmountOverrides({});
    await cronEvery(1, 2);
    assert.ok((await stored(checkout)).bookingId);
    assert.equal((await read(checkout)).body.status, 'booked');
  }));
