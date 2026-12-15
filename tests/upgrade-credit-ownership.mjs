import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';
import { buildPaymentUpgradeLockId } from '../src/server/api/payment/paymentRecord.js';

test('upgrade credit stays verified and belongs to one checkout', { timeout: 900000 }, async (t) => {
  const fixture = await createBookingContactFixture({ artifactName: 'upgrade-credit-ownership' });
  const { commerce, post, evidence } = fixture;

  const check = (name, run) =>
    t.test(name, async () => {
      const result = { name };
      evidence.cases.push(result);
      try {
        await run(result);
        result.passed = true;
      } catch (error) {
        result.passed = false;
        result.error = error.stack;
        throw error;
      } finally {
        fixture.save();
      }
    });

  const original = async () => {
    const payload = await fixture.hold({ packageTitle: 'Performance Vertex Overhaul' });
    const started = await fixture.start(payload);
    assert.equal(started.status, 200, JSON.stringify(started));
    const finalized = await post('/api/payment/finalize', {}, started.body.paymentAccessToken);
    assert.equal(finalized.status, 200, JSON.stringify(finalized));
    const booking = await commerce.getDocument(finalized.body.bookingId);
    const record = await commerce.getDocument(booking.paymentRecordId);
    const lookup = await post('/api/ref/getUpgradeInfo', { id: booking._id, email: booking.email });
    assert.equal(lookup.status, 200, JSON.stringify(lookup));
    return {
      booking,
      record,
      payload: {
        originalOrderId: booking._id,
        email: booking.email,
        packageTitle: lookup.body.targetPackage.title,
        upgradeIntentToken: lookup.body.upgradeIntentToken,
        deferEmailsUntilConfirmation: true,
      },
    };
  };

  const freshIntent = async (scenario) => {
    const lookup = await post('/api/ref/getUpgradeInfo', { id: scenario.booking._id, email: scenario.booking.email });
    assert.equal(lookup.status, 200, JSON.stringify(lookup));
    return { ...scenario.payload, upgradeIntentToken: lookup.body.upgradeIntentToken };
  };

  const refuse = async (scenario) => {
    const before = await fixture.snapshot();
    const lookup = await post('/api/ref/getUpgradeInfo', { id: scenario.booking._id, email: scenario.booking.email });
    const quote = await post('/api/payment/quote', { bookingPayload: scenario.payload });
    const start = await post('/api/payment/start', {
      provider: 'dodo',
      bookingPayload: scenario.payload,
      quoteFingerprint: 'stale',
    });
    for (const response of [lookup, quote, start]) {
      assert.ok(response.status >= 400 && response.status < 500, JSON.stringify(response));
    }
    assert.equal(isDeepStrictEqual(before, await fixture.snapshot()), true);
  };

  const paymentFor = (started) =>
    commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
      id: started.body.providerPayload.orderId,
    });
  const startsFor = (scenario) =>
    commerce.fetch('*[_type == "paymentRecord" && bookingPayload.originalOrderId == $id]', {
      id: scenario.booking._id,
    });

  try {
    await fixture.database.client.rpc('roo_apply_document_mutations', {
      p_mutations: [
        {
          operation: 'create',
          document: { _id: 'package.fixture.higher', _type: 'package', title: 'Fixture higher upgrade', price: '$149.95' },
        },
      ],
    });

    for (const [name, booking, payment] of [
      ['non-USD original', { currency: 'EUR' }, {}],
      ['provider mismatch', { paymentProvider: 'paypal' }, {}],
      ['disputed source', {}, { dodoDisputeActive: true }],
      ['contradicting amount', { netAmount: 49.95 }, {}],
    ]) {
      await check(`unrefunded ${name} cannot grant credit`, async () => {
        const scenario = await original();
        for (const [id, changes] of [
          [scenario.booking._id, booking],
          [scenario.record._id, payment],
        ]) {
          await fixture.database.sql`update migration.source_documents set payload = payload || ${fixture.database.sql.json(changes)}
            where legacy_sanity_id = ${id}`;
        }
        await refuse(scenario);
      });
    }

    await check('direct legacy upgrade completion returns 410 upgrade_checkout_required', async () => {
      const scenario = await original();
      const before = await fixture.snapshot();
      const res = await post('/api/ref/createBooking', { ...scenario.payload, paymentProvider: 'free' });
      assert.equal(res.status, 410, JSON.stringify(res));
      assert.equal(res.body.code, 'upgrade_checkout_required');
      assert.equal(isDeepStrictEqual(before, await fixture.snapshot()), true);
    });

    await check('concurrent upgrade starts share one checkout, cancel releases lock, and finalize completes once', async () => {
      const scenario = await original();
      const secondPayload = await freshIntent(scenario);
      const starts = await Promise.all([fixture.start(scenario.payload), fixture.start(secondPayload)]);
      assert.ok(starts.some((r) => r.status === 200));
      assert.equal((await startsFor(scenario)).length, 1);

      const thirdPayload = await freshIntent(scenario);
      const blocked = await fixture.start(thirdPayload);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.code, 'upgrade_already_in_progress');

      fixture.setCheckoutPaymentStarted(false);
      let cancelled;
      try {
        cancelled = await post('/api/payment/cancel', {}, blocked.body.lockedSession.paymentAccessToken);
      } finally {
        fixture.setCheckoutPaymentStarted(true);
      }
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled));

      const retried = await fixture.start(thirdPayload);
      assert.equal(retried.status, 200, JSON.stringify(retried));
      const finalized = await post('/api/payment/finalize', {}, retried.body.paymentAccessToken);
      assert.equal(finalized.status, 200, JSON.stringify(finalized));
      const alreadyTarget = await post('/api/payment/quote', { bookingPayload: secondPayload });
      assert.equal(alreadyTarget.status, 409);
      assert.equal(alreadyTarget.body.code, 'already_target');

      const { issueUpgradeIntentToken } = await import('../src/server/api/ref/upgradeIntentToken.js');
      const childId = finalized.body.bookingId;
      const higher = (id) => ({
        originalOrderId: id,
        email: scenario.booking.email,
        packageTitle: 'Fixture higher upgrade',
        upgradeIntentToken: issueUpgradeIntentToken({
          bookingId: id,
          email: scenario.booking.email,
          targetPackageTitle: 'Fixture higher upgrade',
          backend: 'supabase',
          cutoverGeneration: 0,
        }),
        deferEmailsUntilConfirmation: true,
      });
      assert.equal((await fixture.start({ ...higher(childId), specs: { invalid: true } })).status, 400);
      const nextStart = await fixture.start(higher(childId));
      assert.equal(nextStart.status, 200, JSON.stringify(nextStart));
      assert.equal((await fixture.start(higher(scenario.booking._id))).status, 409);
      assert.equal((await paymentFor(nextStart)).pricingSnapshot.netAmount, 50);
      const nextFinal = await post('/api/payment/finalize', {}, nextStart.body.paymentAccessToken);
      assert.equal(nextFinal.status, 200, JSON.stringify(nextFinal));
      const upgraded = await commerce.getDocument(nextFinal.body.bookingId);
      assert.equal(upgraded.originalOrderId, scenario.booking._id);
      const allHigher = await commerce.fetch(
        '*[_type == "booking" && packageTitle == $title && originalOrderId == $id]',
        { title: 'Fixture higher upgrade', id: scenario.booking._id }
      );
      assert.equal(allHigher.length, 1);
    });

    await check('different target packages cannot open parallel credit checkouts', async () => {
      const scenario = await original();
      const { issueUpgradeIntentToken } = await import('../src/server/api/ref/upgradeIntentToken.js');
      const higher = {
        ...scenario.payload,
        packageTitle: 'Fixture higher upgrade',
        upgradeIntentToken: issueUpgradeIntentToken({
          bookingId: scenario.booking._id,
          email: scenario.booking.email,
          targetPackageTitle: 'Fixture higher upgrade',
          backend: 'supabase',
          cutoverGeneration: 0,
        }),
      };
      assert.equal((await fixture.start(scenario.payload)).status, 200);
      assert.equal((await fixture.start(higher)).status, 409);
      assert.equal((await startsFor(scenario)).length, 1);
    });

    await check('free discounted upgrade spends credit and coupon once', async () => {
      const scenario = await original();
      const firstPayload = { ...scenario.payload, couponCode: 'FIXTUREFREE' };
      const secondPayload = { ...(await freshIntent(scenario)), couponCode: 'FIXTUREFREE' };
      const couponBefore = await commerce.getDocument('coupon.fixture.free');
      const starts = await Promise.all([fixture.start(firstPayload, 'free'), fixture.start(secondPayload, 'free')]);
      assert.ok(starts.some((r) => r.status === 200));
      const records = await startsFor(scenario);
      assert.equal(records.length, 1);
      assert.equal((await commerce.getDocument(couponBefore._id)).timesUsed, couponBefore.timesUsed + 1);
    });

    const useLegacyLock = async (record) => {
      const lock = await commerce.getDocument(record.startClaimId);
      const { _rev, ...values } = lock;
      void _rev;
      const legacyId = buildPaymentUpgradeLockId(record.sessionScope);
      await commerce.delete(lock._id);
      await fixture.database.sql`delete from commerce.payment_upgrade_locks where legacy_sanity_id = ${lock._id}`;
      await commerce.create({ ...values, _id: legacyId });
      await commerce.patch(record._id).set({ startClaimId: legacyId }).commit();
      return { rootId: lock._id, legacyId };
    };

    await check('two pre-deploy checkouts racing to finalize spend credit only once', async () => {
      const scenario = await original();
      const first = await fixture.start(scenario.payload);
      assert.equal(first.status, 200, JSON.stringify(first));
      const firstRecord = await paymentFor(first);
      const { rootId } = await useLegacyLock(firstRecord);
      await commerce.patch(firstRecord._id).set({ status: 'failed' }).commit();
      const second = await fixture.start(await freshIntent(scenario));
      assert.equal(second.status, 200, JSON.stringify(second));
      const secondRecord = await paymentFor(second);
      await useLegacyLock(secondRecord);
      await commerce.patch(firstRecord._id).set({ status: 'started' }).commit();
      await Promise.all(
        [firstRecord, secondRecord].map((rec, index) =>
          fixture.dodoWebhook(`payment_${rec.providerOrderId}`, 'payment.succeeded', `ownership_legacy_race_${index}`)
        )
      );
      const records = await Promise.all([firstRecord, secondRecord].map((rec) => commerce.getDocument(rec._id)));
      const booked = records.filter((rec) => rec.bookingId);
      assert.equal(booked.length, 1);
      assert.equal(records.filter((rec) => rec.status === 'needs_recovery').length, 1);
      assert.equal((await commerce.getDocument(rootId)).paymentRecordId, booked[0]._id);
      const bookings = await commerce.fetch('*[_type == "booking" && originalOrderId == $id]', { id: scenario.booking._id });
      assert.equal(bookings.length, 1);
      assert.equal(bookings[0].netAmount, 45);
    });

    await check('lost credit after checkout produces upgrade_credit_unverified', async () => {
      const scenario = await original();
      const started = await fixture.start(scenario.payload);
      assert.equal(started.status, 200, JSON.stringify(started));
      const rec = await paymentFor(started);
      await commerce.patch(scenario.record._id).set({ dodoDisputeActive: true, verificationState: 'disputed' }).commit();
      await post('/api/payment/finalize', {}, started.body.paymentAccessToken);
      const after = await commerce.getDocument(rec._id);
      assert.equal(after.status, 'needs_recovery');
      assert.equal(after.recoveryReason, 'upgrade_credit_unverified');
      assert.equal(after.bookingId, '');
      assert.equal(after.reconciliationRecoveryTerminal, true);
    });

    await check('refund whose lock cleanup fails returns upgrade_checkout_closed until retry succeeds', async () => {
      const scenario = await original();
      const first = await fixture.start(scenario.payload);
      assert.equal(first.status, 200, JSON.stringify(first));
      const finalized = await post('/api/payment/finalize', {}, first.body.paymentAccessToken);
      assert.equal(finalized.status, 200, JSON.stringify(finalized));
      const rec = await paymentFor(first);
      let releaseFailed = false;
      fixture.setRequestHook((phase, request) => {
        if (
          !releaseFailed &&
          phase === 'before' &&
          request.path === '/rest/v1/rpc/roo_apply_commerce_document_mutations' &&
          request.body.p_mutations?.some((m) => m.operation === 'delete' && m.id === rec.startClaimId)
        ) {
          releaseFailed = true;
          throw new Error('Synthetic upgrade lock release failure');
        }
      });
      const paymentId = `payment_${rec.providerOrderId}`;
      const refunds = [
        { refund_id: 'ownership_retained_refund', payment_id: paymentId, status: 'succeeded', amount: 4500, currency: 'USD', is_partial: false },
      ];
      let firstRefund;
      try {
        firstRefund = await fixture.refundPayment(paymentId, refunds, 'ownership_retained_refund_event');
      } finally {
        fixture.setRequestHook(null);
      }
      assert.equal(releaseFailed, true);
      assert.equal(firstRefund.status, 503, JSON.stringify(firstRefund));
      const replay = await fixture.start(scenario.payload);
      assert.equal(replay.status, 409, JSON.stringify(replay));
      assert.equal(replay.body.code, 'upgrade_checkout_closed');
      const retry = await fixture.refundPayment(paymentId, refunds, 'ownership_retained_refund_event');
      assert.equal(retry.status, 200, JSON.stringify(retry));
      const replacement = await fixture.start(await freshIntent(scenario));
      assert.equal(replacement.status, 200, JSON.stringify(replacement));
      assert.notEqual((await paymentFor(replacement))._id, rec._id);
    });

    await check('refund during payment start rejects stale credit and refunded upgrade permits replacement', async () => {
      const scenario = await original();
      let refunded = false;
      fixture.setRequestHook(async (phase, request) => {
        if (
          refunded ||
          phase !== 'before' ||
          request.path !== '/rest/v1/rpc/roo_apply_commerce_document_mutations' ||
          !request.body.p_mutations?.some((m) => m.document?._type === 'paymentUpgradeLock')
        ) {
          return;
        }
        refunded = true;
        await fixture.refundPayment(
          scenario.record.providerPaymentId,
          [
            {
              refund_id: 'ownership_start_refund',
              payment_id: scenario.record.providerPaymentId,
              status: 'succeeded',
              amount: 2000,
              currency: 'USD',
              is_partial: true,
            },
          ],
          'ownership_start_refund_event'
        );
      });
      let firstStart;
      try {
        firstStart = await fixture.start(scenario.payload);
      } finally {
        fixture.setRequestHook(null);
      }
      assert.equal(refunded, true);
      assert.equal(firstStart.status, 409);
      const retry = await fixture.start(await freshIntent(scenario));
      assert.equal(retry.status, 200);
      assert.equal((await paymentFor(retry)).pricingSnapshot.netAmount, 65);

      const finalized = await post('/api/payment/finalize', {}, retry.body.paymentAccessToken);
      assert.equal(finalized.status, 200);
      const upgRec = await paymentFor(retry);
      const pid = `payment_${upgRec.providerOrderId}`;
      const refRes = await fixture.refundPayment(
        pid,
        [{ refund_id: 'ownership_full_refund', payment_id: pid, status: 'succeeded', amount: 6500, currency: 'USD', is_partial: false }],
        'ownership_full_refund_event'
      );
      assert.equal(refRes.status, 200);
      const replacement = await fixture.start(await freshIntent(scenario));
      assert.equal(replacement.status, 200);
      assert.notEqual((await paymentFor(replacement))._id, upgRec._id);
    });

    await check('providers endpoint exposes configured currencies and runtime policy', async () => {
      const saved = {
        VERCEL_ENV: process.env.VERCEL_ENV,
        RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
        RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
        PAYPAL_CLIENT_ID: process.env.PAYPAL_CLIENT_ID,
        PAYPAL_CLIENT_SECRET: process.env.PAYPAL_CLIENT_SECRET,
        PAYPAL_ENV: process.env.PAYPAL_ENV,
        DISABLE_RAZORPAY_CHECKOUT: process.env.DISABLE_RAZORPAY_CHECKOUT,
      };
      try {
        Object.assign(process.env, {
          VERCEL_ENV: 'production',
          RAZORPAY_KEY_ID: 'rzp_live_fixture',
          RAZORPAY_KEY_SECRET: 'rzp_secret_fixture',
          PAYPAL_ENV: 'live',
          PAYPAL_CLIENT_ID: 'pp_live_client',
          PAYPAL_CLIENT_SECRET: 'pp_live_secret',
          DISABLE_RAZORPAY_CHECKOUT: '1',
        });
        const prod = await fixture.get('/api/payment/providers');
        assert.equal(prod.status, 200);
        assert.equal(prod.body.providers.dodo.currency, 'USD');
        assert.equal(prod.body.providers.paypal.enabled, true);
        assert.equal(prod.body.providers.razorpay.enabled, false);
        assert.equal(prod.body.providers.razorpay.disabledReason, 'merchant_profile_update');
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    assert.deepEqual(evidence.blocked, []);
  } finally {
    await fixture.stop();
  }
});
