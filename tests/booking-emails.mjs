import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';

test('booking confirmation eligibility against PostgreSQL 17', { timeout: 300000 }, async (t) => {
  const fixture = await createBookingContactFixture({ artifactName: 'booking-emails' });
  const { commerce, database } = fixture;
  const { applyBookingRefund, applyBookingStatusTransition } = await import(
    '../src/server/api/ref/bookingRefunds.js'
  );
  const {
    reconcileBookingEmailDispatches,
    dispatchRescheduleNotifications,
    sendBookingEmailsForBooking,
    getBookingForEmailDispatch,
  } = await import('../src/server/api/ref/bookingEmails.js');
  const { issueBookingEmailDispatchToken } = await import(
    '../src/server/api/ref/bookingEmailDispatchToken.js'
  );
  const { reconcilePaymentSessions } = await import('../src/server/api/payment/flow.js');
  process.env.CRON_SECRET = 'fixture-booking-emails-cron';
  const artifact = new URL(
    process.env.BOOKING_EMAIL_ARTIFACT || '../test-results/booking-emails/postgres17.json',
    import.meta.url
  );
  const results = { database: fixture.evidence.database, cases: [] };

  const messages = (bookingId = '') =>
    fixture.evidence.providerRequests.filter(
      (request) =>
        request.path === '/emails' &&
        (!bookingId || request.body.html?.includes(`>${bookingId}<`))
    );

  const rows = (bookingId) => database.sql`
    select dispatch.recipient_type, dispatch.status, dispatch.last_error_code,
      dispatch.attempt_count, dispatch.lease_id, dispatch.lease_expires_at,
      dispatch.next_attempt_at, dispatch.sent_at, dispatch.provider_message_id
    from commerce.email_dispatches dispatch
    join commerce.bookings booking on booking.id = dispatch.booking_id
    where booking.legacy_sanity_id = ${bookingId} and dispatch.dispatch_kind = 'booking_confirmation'
    order by dispatch.recipient_type`;

  let sequence = 0;
  const createdRecordIds = [];
  const create = async ({ provider = 'dodo' } = {}) => {
    const id = ++sequence;
    const bookingId = `booking.emails.${id}`;
    const paymentRecordId = `paymentRecord.emails.${id}`;
    const booking = await commerce.create({
      _id: bookingId,
      _type: 'booking',
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      ...fixture.details,
      status: 'captured',
      paymentProvider: provider,
      paymentRecordId,
      ...(provider === 'paypal' ? { paypalOrderId: `order_emails_${id}` } : {}),
      packageTitle: 'Vertex Essentials',
      packagePrice: '$29.95',
      currency: 'USD',
      grossAmount: 29.95,
      netAmount: 29.95,
      dodoTotalAmount: 29.95,
      startTimeUTC: new Date(Date.UTC(2099, 0, id, 4, 30)).toISOString(),
      hostDate: 'January 2099',
      hostTime: '10:00 AM',
      hostTimeZone: 'Asia/Kolkata',
      displayDate: 'January 2099',
      displayTime: '10:00 AM',
      emailDispatchDeferred: true,
      emailDispatchStatus: 'pending',
    });
    const record = await commerce.create({
      _id: paymentRecordId,
      _type: 'paymentRecord',
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      provider,
      status: 'email_partial',
      bookingId,
      emailDispatchRequired: true,
      providerOrderId: provider === 'paypal' ? `order_emails_${id}` : `session_emails_${id}`,
      providerPaymentId: `payment_emails_${id}`,
      bookingPayload: { ...fixture.details, packageTitle: booking.packageTitle, netAmount: 29.95, currency: 'USD' },
      providerPublicData: { totalAmount: 2995, currency: 'USD' },
    });
    createdRecordIds.push(record._id);
    return {
      bookingId,
      record,
      emailDispatchToken: issueBookingEmailDispatchToken({
        bookingId,
        email: booking.email,
        backend: 'supabase',
        cutoverGeneration: 0,
      }),
    };
  };

  const confirm = ({ bookingId, emailDispatchToken }) =>
    fixture.post('/api/ref/sendBookingEmails', { bookingId, emailDispatchToken });

  const inactive = async (booking, status) => {
    if (status === 'refunded') {
      await applyBookingRefund({
        client: commerce,
        paymentRecord: booking.record,
        refund: { full: true, id: `refund-${booking.bookingId}`, amount: 29.95, currency: 'USD' },
      });
    } else {
      await applyBookingStatusTransition({ client: commerce, bookingId: booking.bookingId, status });
    }
  };

  const assertSuppressed = (saved) => {
    assert.equal(saved.length, 2);
    for (const row of saved) {
      assert.equal(row.status, 'failed');
      assert.equal(row.last_error_code, 'booking_inactive');
      for (const field of ['sent_at', 'provider_message_id', 'lease_id', 'lease_expires_at', 'next_attempt_at']) {
        assert.equal(row[field], null, field);
      }
    }
  };

  const recoveryCandidates = async ({ dodoEnabled = true } = {}) => {
    const { data, error } = await database.client.rpc('roo_fetch_recovery_payment_documents', {
      p_backend: 'supabase',
      p_statuses: ['started', 'captured_client', 'captured_webhook', 'finalizing', 'email_partial', 'needs_recovery'],
      p_refunded_status: 'refunded',
      p_booked_status: 'booked',
      p_abandoned_status: 'abandoned',
      p_now: new Date().toISOString(),
      p_limit: 100,
      p_dodo_enabled: dodoEnabled,
    });
    assert.equal(error, null);
    return data.map((record) => record._id);
  };

  const check = async (name, run) =>
    t.test(name, async () => {
      try {
        await run();
        results.cases.push({ name, result: 'pass' });
      } finally {
        database.setRequestHook(null);
      }
    });

  try {
    for (const status of ['refunded', 'cancelled', 'failed']) {
      await check(`${status}: confirmation suppresses both recipients and reconciliation never reclaims`, async () => {
        const booking = await create();
        const before = messages(booking.bookingId).length;
        await inactive(booking, status);
        const res = await confirm(booking);
        assert.equal(messages(booking.bookingId).length, before);
        assertSuppressed(await rows(booking.bookingId));
        assert.equal(res.body.ok, false);
        assert.equal(res.body.retryable, false);
        assert.ok(res.status >= 400);

        await reconcileBookingEmailDispatches({
          client: commerce,
          now: new Date(Date.now() + 3600000).toISOString(),
          limit: 100,
        });
        const { data, error } = await database.client.rpc('roo_claim_booking_email_dispatch', {
          p_booking_legacy_id: booking.bookingId,
          p_dispatch_kind: 'booking_confirmation',
          p_recipient_type: 'customer',
          p_lease_id: crypto.randomUUID(),
          p_lease_seconds: 120,
        });
        assert.equal(error, null);
        assert.equal(data.claimed, false);
        assert.equal(messages(booking.bookingId).length, before);
      });
    }

    await check('payment recovery excludes inactive confirmation but keeps refund and reschedule duties', async () => {
      const active = await create();
      const inactiveBooking = await create();
      const refund = await create();
      const reschedule = await create();
      for (const b of [inactiveBooking, refund, reschedule]) await inactive(b, 'cancelled');
      await commerce.patch(refund.record._id).set({ status: 'refunded', refundRequiresBookingSync: true }).commit();
      await commerce.patch(reschedule.record._id).set({ requiresReschedule: true }).commit();
      const candidates = await recoveryCandidates();
      assert.ok(candidates.includes(active.record._id));
      assert.ok(!candidates.includes(inactiveBooking.record._id));
      assert.ok(candidates.includes(refund.record._id));
      assert.ok(candidates.includes(reschedule.record._id));
    });

    await check('payment recovery terminalizes a status flip after candidate selection', async () => {
      const booking = await create();
      for (const id of createdRecordIds.filter((entry) => entry !== booking.record._id)) {
        await commerce
          .patch(id)
          .set({
            status: 'booked',
            emailDispatchRequired: false,
            nextRecoveryAt: '',
            refundRequiresBookingSync: false,
            resourceReleasePending: false,
          })
          .commit();
      }
      let changed = false;
      database.setRequestHook(async (phase, request) => {
        if (!changed && phase === 'after' && request.path.endsWith('/roo_fetch_recovery_payment_documents')) {
          changed = true;
          await inactive(booking, 'cancelled');
        }
      });
      const before = messages(booking.bookingId).length;
      await reconcilePaymentSessions({
        client: commerce,
        backend: 'supabase',
        req: { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } },
      });
      assert.equal(changed, true);
      const saved = await commerce.getDocument(booking.record._id);
      assert.equal(saved.emailDispatchRequired, false);
      assert.equal(saved.recoveryReason, 'booking_inactive');
      assert.equal(messages(booking.bookingId).length, before);
    });

    await check('active confirmation and partial refund send each recipient once idempotently', async () => {
      const active = await create();
      const before = messages(active.bookingId).length;
      const first = await confirm(active);
      await confirm(active);
      assert.equal(first.status, 200, JSON.stringify(first));
      assert.equal(first.body.emailDispatch.allSent, true);
      assert.equal(messages(active.bookingId).length - before, 2);
      assert.ok((await rows(active.bookingId)).every((row) => row.status === 'sent' && row.sent_at));

      const partial = await create();
      await applyBookingRefund({
        client: commerce,
        paymentRecord: partial.record,
        refund: { full: false, id: `partial-${partial.bookingId}`, totalRefundedAmount: 5, currency: 'USD' },
      });
      const partialBefore = messages(partial.bookingId).length;
      assert.equal((await confirm(partial)).status, 200);
      assert.equal(messages(partial.bookingId).length - partialBefore, 2);
    });

    await check('missing booking rejects stale snapshot and refunded booking cannot reactivate', async () => {
      const booking = await create();
      const supplied = await commerce.getDocument(booking.bookingId);
      assert.equal(
        await getBookingForEmailDispatch({ client: commerce, bookingId: 'booking.emails.missing' }),
        null
      );
      const missingRes = await sendBookingEmailsForBooking({
        client: commerce,
        bookingId: 'booking.emails.missing',
        booking: { ...supplied, _id: 'booking.emails.missing' },
      });
      assert.equal(missingRes.httpStatus, 404);

      await inactive(booking, 'refunded');
      await assert.rejects(
        applyBookingStatusTransition({ client: commerce, bookingId: booking.bookingId, status: 'captured' }),
        (error) => error.code === 'refunded_booking_terminal'
      );
    });

    await check('reactivation recovers suppressed recipients and reschedule notifications still send', async () => {
      const booking = await create();
      await inactive(booking, 'failed');
      await confirm(booking);
      const before = messages(booking.bookingId).length;
      await commerce.patch(booking.bookingId).set({ status: 'captured' }).commit();
      await reconcileBookingEmailDispatches({ client: commerce, limit: 100 });
      assert.equal(messages(booking.bookingId).length - before, 2);
      assert.ok((await rows(booking.bookingId)).every((row) => row.status === 'sent'));

      const cancelled = await create();
      await inactive(cancelled, 'cancelled');
      await commerce
        .patch(cancelled.bookingId)
        .set({ requiresReschedule: true, originalRequestedStartTimeUTC: '2099-01-05T04:30:00.000Z' })
        .commit();
      const reschedBefore = messages(cancelled.bookingId).length;
      const resched = await dispatchRescheduleNotifications({ client: commerce, bookingId: cancelled.bookingId });
      assert.equal(resched.ok, true);
      assert.equal(messages(cancelled.bookingId).length - reschedBefore, 2);
    });

    await check('Resend 409 conflict remains delivery_unknown across replay and projection', async () => {
      const booking = await create();
      database.setProviderHandler(async (request) => {
        assert.equal(request.path, '/emails');
        fixture.evidence.providerRequests.push(request);
        return {
          status: 409,
          body: {
            name: 'invalid_idempotent_request',
            statusCode: 409,
            message: 'This idempotency key has already been used on a different payload.',
          },
        };
      });
      try {
        const before = messages(booking.bookingId).length;
        const first = await confirm(booking);
        const replay = await confirm(booking);
        assert.equal(messages(booking.bookingId).length - before, 2);
        assert.equal(first.body.deliveryUnknown, true);
        assert.equal(first.body.retryable, false);
        assert.equal(replay.body.retryable, false);
        assert.ok(
          (await rows(booking.bookingId)).every(
            (row) => row.status === 'historical_unknown' && row.next_attempt_at === null
          )
        );
      } finally {
        database.setProviderHandler(null);
      }
    });

    assert.deepEqual(fixture.evidence.blocked, []);
  } finally {
    await fixture.stop();
    results.stopped = fixture.evidence.stopped;
    fs.mkdirSync(new URL('.', artifact), { recursive: true });
    fs.writeFileSync(artifact, JSON.stringify(results, null, 2));
  }
});
