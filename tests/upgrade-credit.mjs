import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';

test('retained upgrade credit over HTTP with PostgreSQL', { timeout: 900000 }, async (t) => {
  const fixture = await createBookingContactFixture({ artifactName: 'upgrade-credit' });
  const { post, commerce, seedUpgrade, evidence, snapshot } = fixture;

  const check = (name, run) =>
    t.test(name, async () => {
      const result = { name };
      evidence.cases.push(result);
      try {
        await run(result);
        result.result = 'pass';
      } catch (error) {
        result.result = 'fail';
        result.error = error.message;
        throw error;
      } finally {
        fixture.save();
      }
    });

  const seed = async ({ provider = 'paypal', refunds = [], booking = {}, payment = {} } = {}) => {
    const { original, payload } = await seedUpgrade();
    const record = {
      _id: `paymentRecord.${original._id}`,
      _type: 'paymentRecord',
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      provider,
      status: 'booked',
      verificationState: 'server_verified',
      bookingId: original._id,
      providerOrderId: original.paypalOrderId,
      providerPaymentId: `payment_${original._id}`,
      bookingPayload: { ...original, currency: 'USD' },
      pricingSnapshot: { currency: 'USD', grossAmount: 54.95, netAmount: 54.95 },
      providerPublicData: { currency: 'USD', totalAmount: 5495, taxAmount: 0, taxInclusive: false },
      refunds: refunds.map((refund, index) => ({
        _key: `refund_${index}`,
        providerRefundId: `refund_${original._id}_${index}`,
        providerPaymentId: `payment_${original._id}`,
        status: 'processed',
        amount: 20,
        amountInSubunits: 2000,
        currency: 'USD',
        ...refund,
      })),
      ...payment,
    };
    record.refundProcessedAmountInSubunits ??= [
      ...new Map(
        record.refunds
          .filter((refund) => refund.status === 'processed')
          .map((refund) => [refund.providerRefundId, refund.amountInSubunits])
      ).values(),
    ].reduce((sum, amount) => sum + (amount || 0), 0);
    record.refundState ??= record.refundProcessedAmountInSubunits > 0 ? 'partial' : '';
    record.refundCurrency ??= 'USD';
    await commerce.createOrReplace(record);
    await commerce
      .patch(original._id)
      .set({
        paymentRecordId: record._id,
        paymentProvider: provider,
        ...(provider === 'dodo'
          ? {
              dodoPaymentId: record.providerPaymentId,
              dodoCheckoutSessionId: record.providerOrderId,
              dodoTotalAmount: record.providerPublicData.totalAmount / 100,
            }
          : {}),
        ...(provider === 'razorpay'
          ? { razorpayPaymentId: record.providerPaymentId, razorpayOrderId: record.providerOrderId }
          : {}),
        ...booking,
      })
      .commit();
    return { original, payload, record };
  };

  const price = async ({ original, payload }, expectedCredit, amount = +(99.95 - expectedCredit).toFixed(2)) => {
    const lookup = await post('/api/ref/getUpgradeInfo', { id: original._id, email: original.email });
    const quote = await post('/api/payment/quote', { bookingPayload: payload });
    const start = await post('/api/payment/start', {
      provider: 'dodo',
      bookingPayload: payload,
      quoteFingerprint: quote.body.quoteFingerprint,
    });
    for (const [name, response] of Object.entries({ lookup, quote, start })) {
      assert.equal(response.status, 200, `${name}: ${JSON.stringify(response)}`);
    }
    assert.equal(lookup.body.originalPaid, expectedCredit);
    assert.equal(lookup.body.upgradePrice, amount);
    assert.equal(quote.body.quote.netAmount, amount);
    const started = await commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
      id: start.body.providerPayload.orderId,
    });
    assert.equal(started.pricingSnapshot.netAmount, amount);
  };

  const refuse = async ({ original, payload }) => {
    const before = await snapshot();
    const lookup = await post('/api/ref/getUpgradeInfo', { id: original._id, email: original.email });
    const quote = await post('/api/payment/quote', { bookingPayload: payload });
    const start = await post('/api/payment/start', {
      provider: 'dodo',
      bookingPayload: payload,
      quoteFingerprint: 'stale-quote',
    });
    for (const response of [lookup, quote, start]) {
      assert.ok(response.status >= 400 && response.status < 500, JSON.stringify(response));
      assert.equal(response.body.ok, false);
    }
    assert.ok(isDeepStrictEqual(before, await snapshot()));
  };

  const nativeCapture = async () => {
    const bookingPayload = await fixture.hold({ packageTitle: 'Performance Vertex Overhaul' });
    const started = await fixture.start(bookingPayload);
    assert.equal(started.status, 200, JSON.stringify(started));
    const finalized = await post('/api/payment/finalize', {}, started.body.paymentAccessToken);
    assert.equal(finalized.status, 200, JSON.stringify(finalized));
    const record = await commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
      id: started.body.providerPayload.orderId,
    });
    const lookup = await post('/api/ref/getUpgradeInfo', { id: finalized.body.bookingId, email: bookingPayload.email });
    assert.equal(lookup.status, 200, JSON.stringify(lookup));
    return {
      record,
      started,
      original: { _id: finalized.body.bookingId, email: bookingPayload.email },
      payload: {
        originalOrderId: finalized.body.bookingId,
        packageTitle: lookup.body.targetPackage.title,
        email: bookingPayload.email,
        upgradeIntentToken: lookup.body.upgradeIntentToken,
        deferEmailsUntilConfirmation: true,
      },
    };
  };

  const openNativeUpgrade = async (changes = {}) => {
    const original = await nativeCapture();
    const payload = { ...original.payload, ...changes };
    const started = await fixture.start(payload);
    assert.equal(started.status, 200, JSON.stringify(started));
    const record = await commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
      id: started.body.providerPayload.orderId,
    });
    return { original, payload, started, record };
  };

  try {
    for (const via of ['client', 'webhook']) {
      await check(`${via}: partial refund after upgrade checkout holds capture for review`, async () => {
        const scenario = await openNativeUpgrade();
        const refunded = await fixture.refundPayment(
          scenario.original.record.providerPaymentId,
          [
            {
              refund_id: `refund_before_upgrade_${via}`,
              payment_id: scenario.original.record.providerPaymentId,
              status: 'succeeded',
              amount: 2000,
              currency: 'USD',
              is_partial: true,
            },
          ],
          `event_refund_before_upgrade_${via}`
        );
        assert.equal(refunded.status, 200, JSON.stringify(refunded));
        const res =
          via === 'webhook'
            ? await fixture.dodoWebhook(
                `payment_${scenario.record.providerOrderId}`,
                'payment.succeeded',
                `upgrade_paid_${scenario.record._id}`
              )
            : await post('/api/payment/finalize', {}, scenario.started.body.paymentAccessToken);
        assert.equal(res.status, 200, JSON.stringify(res));
        const record = await commerce.getDocument(scenario.record._id);
        assert.equal(record.status, 'needs_recovery');
        assert.equal(record.recoveryReason, 'upgrade_credit_changed_after_quote');
        assert.equal(record.bookingId || '', '');
        const status = await post('/api/payment/status', {}, scenario.started.body.paymentAccessToken);
        assert.equal(status.body.manualReviewRequired, true);
      });
    }

    await check('unchanged upgrade books normally and preserves checkout coupon discount', async () => {
      const scenario = await openNativeUpgrade({ couponCode: 'FIXTUREPAID' });
      assert.equal(scenario.record.pricingSnapshot.netAmount, 40.5);
      const res = await post('/api/payment/finalize', {}, scenario.started.body.paymentAccessToken);
      assert.equal(res.status, 200, JSON.stringify(res));
      const record = await commerce.getDocument(scenario.record._id);
      assert.equal(record.status, 'booked');
      assert.equal((await commerce.getDocument(record.bookingId)).netAmount, 40.5);
    });

    await check('refund settling during booking commit cannot grant an underpaid upgrade', async () => {
      const scenario = await openNativeUpgrade();
      let refunded = false;
      fixture.setRequestHook(async (phase, request) => {
        if (
          phase !== 'before' ||
          !request.body?.p_mutations?.some(
            (m) => m.document?._type === 'booking' && m.document.originalOrderId === scenario.original.original._id
          )
        ) {
          return;
        }
        fixture.setRequestHook(null);
        await fixture.refundPayment(
          scenario.original.record.providerPaymentId,
          [
            {
              refund_id: 'refund_during_upgrade_commit',
              payment_id: scenario.original.record.providerPaymentId,
              status: 'succeeded',
              amount: 2000,
              currency: 'USD',
              is_partial: true,
            },
          ],
          'event_refund_during_upgrade_commit'
        );
        refunded = true;
      });
      try {
        await post('/api/payment/finalize', {}, scenario.started.body.paymentAccessToken);
      } finally {
        fixture.setRequestHook(null);
      }
      assert.equal(refunded, true);
      assert.equal((await commerce.getDocument(scenario.record._id)).bookingId || '', '');
      await post('/api/payment/finalize', {}, scenario.started.body.paymentAccessToken);
      const after = await commerce.getDocument(scenario.record._id);
      assert.equal(after.status, 'needs_recovery');
      assert.equal(after.recoveryReason, 'upgrade_credit_changed_after_quote');
    });

    await check('settled refunds, tax proration, and invalid/full-refunded sources calculate or refuse accurately', async () => {
      await price(
        await seed({
          provider: 'dodo',
          refunds: [{}],
          booking: { refundedAmount: 20, refundStatus: 'partial' },
          payment: { refundState: 'partial', refundProcessedAmountInSubunits: 2000 },
        }),
        34.95
      );
      await price(
        await seed({
          provider: 'dodo',
          refunds: [{ amount: 5.5, amountInSubunits: 550 }],
          booking: { refundedAmount: 5.5, refundStatus: 'partial' },
          payment: {
            refundState: 'partial',
            refundProcessedAmountInSubunits: 550,
            providerPublicData: { currency: 'USD', totalAmount: 6045, taxAmount: 550, taxInclusive: false },
          },
        }),
        49.95
      );
      await refuse(
        await seed({
          refunds: [{ amount: 54.95, amountInSubunits: 5495 }],
          booking: { status: 'refunded', refundedAmount: 54.95, refundStatus: 'full' },
          payment: { status: 'refunded', refundState: 'full', refundProcessedAmountInSubunits: 5495 },
        })
      );
      await refuse(
        await seed({
          provider: 'dodo',
          payment: { verificationState: '', providerPublicData: { currency: 'USD' } },
        })
      );
      await refuse(await seed({ booking: { paymentRecordId: 'paymentRecord.missing' } }));
    });

    await check('refund settling after quote causes 409 quote_fingerprint_mismatch and native Dodo tax replay works', async () => {
      const scenario = await seed({
        refunds: [{ status: 'pending' }],
        payment: { refundState: 'pending', refundProcessedAmountInSubunits: 0 },
      });
      const quoted = await post('/api/payment/quote', { bookingPayload: scenario.payload });
      assert.equal(quoted.status, 200);
      await commerce
        .patch(scenario.record._id)
        .set({
          refundState: 'partial',
          refundProcessedAmountInSubunits: 2000,
          refunds: scenario.record.refunds.map((r) => ({ ...r, status: 'processed' })),
        })
        .commit();
      await commerce.patch(scenario.original._id).set({ refundedAmount: 20, refundStatus: 'partial' }).commit();
      const stale = await post('/api/payment/start', {
        provider: 'dodo',
        bookingPayload: scenario.payload,
        quoteFingerprint: quoted.body.quoteFingerprint,
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, 'quote_fingerprint_mismatch');
      await price(scenario, 34.95);

      fixture.setPaymentTax(550);
      try {
        const taxed = await nativeCapture();
        const refund = {
          refund_id: 'refund_native_dodo',
          payment_id: taxed.record.providerPaymentId,
          status: 'succeeded',
          amount: 550,
          currency: 'USD',
          is_partial: true,
        };
        assert.equal((await fixture.refundPayment(taxed.record.providerPaymentId, [refund], 'refund_native_first')).status, 200);
        await price(taxed, 49.95);
      } finally {
        fixture.setPaymentTax(0);
      }
    });

    assert.deepEqual(evidence.blocked, []);
  } finally {
    await fixture.stop();
  }
});
