import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';

const RealDate = Date;
let clockShiftMs = 0;
class ShiftedDate extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [RealDate.now() + clockShiftMs]));
  }

  static now() {
    return RealDate.now() + clockShiftMs;
  }
}
globalThis.Date = ShiftedDate;
const minutesLater = (minutes) => {
  clockShiftMs = minutes * 60_000;
};

let fixture;
before(async () => {
  fixture = await createBookingContactFixture({ artifactName: 'booking-payment-window' });
});
beforeEach(() => {
  minutesLater(0);
  fixture.setPaymentAmountOverrides({});
  fixture.setCheckoutPaymentStarted(true);
  fixture.setProviderLookupFailure(false);
});
after(async () => {
  minutesLater(0);
  await fixture?.stop();
});

test('the fixture database opens no Unix socket, so a long temp path cannot stop it', async () => {
  const [settings] = await fixture.database.sql`select current_setting('unix_socket_directories') as sockets`;
  assert.equal(settings.sockets, '');
});

const paymentInProgress = 'This slot already has a payment session in progress.';
const cron = () => fixture.post('/api/payment/reconcile', {}, 'fixture-only-cron');
const holdFor = (payload) => fixture.commerce.getDocument(payload.slotHoldId);
const recordFor = (started) =>
  fixture.commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
    id: started.body.providerPayload.orderId,
  });
const bookingsAt = (startTimeUTC) =>
  fixture.commerce.fetch(
    '*[_type == "booking" && (startTimeUTC == $start || requestedStartTimeUTC == $start || originalRequestedStartTimeUTC == $start)]',
    { start: startTimeUTC }
  );
const secondVisitor = (payload) =>
  fixture.post('/api/holdSlot', {
    startTimeUTC: payload.startTimeUTC,
    packageTitle: payload.packageTitle,
  });
const isOffered = async (payload) => {
  const availability = await fixture.availability();
  assert.equal(availability.status, 200, JSON.stringify(availability));
  return !availability.body.bookedSlots.some((slot) => slot.startTimeUTC === payload.startTimeUTC);
};

const startCheckoutBeforeExpiry = async () => {
  minutesLater(0);
  const payload = await fixture.hold();
  const started = await fixture.start(payload);
  assert.equal(started.status, 200, JSON.stringify(started));
  const record = await recordFor(started);
  minutesLater(2);
  return { payload, started, record };
};

const holdRunsOut = async ({ payload }, expiredForMs = 1000) => {
  minutesLater(21);
  const expiresAt = new RealDate(RealDate.now() - expiredForMs).toISOString();
  await fixture.database.sql.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update migration.source_documents
      set payload = jsonb_set(payload, '{expiresAt}', to_jsonb(${expiresAt}::text))
      where legacy_sanity_id = ${payload.slotHoldId}`;
    await sql`update commerce.slot_holds set expires_at = ${expiresAt}
      where legacy_sanity_id = ${payload.slotHoldId}`;
    await sql`update commerce.slot_claims set expires_at = ${expiresAt}
      where hold_id = (select id from commerce.slot_holds where legacy_sanity_id = ${payload.slotHoldId})`;
  });
};

const assertBookedOnHeldSlot = async ({ payload, record }) => {
  const bookings = await bookingsAt(payload.startTimeUTC);
  assert.equal(bookings.length, 1, JSON.stringify(bookings));
  const [booking] = bookings;
  assert.equal(booking.paymentRecordId, record._id);
  assert.equal(booking.startTimeUTC, payload.startTimeUTC);
  assert.equal(booking.status, 'captured');
  assert.notEqual(booking.requiresReschedule, true);
  assert.equal((await fixture.commerce.getDocument(record._id)).bookingId, booking._id);
  const hold = await holdFor(payload);
  assert.equal(hold.phase, 'consumed');
  assert.equal(hold.bookingId, booking._id);
  return booking;
};

const importHold = (id, phase = 'payment_pending') => ({
  legacy_sanity_id: id,
  document_type: 'slotHold',
  source_hash: 'a'.repeat(64),
  payload: { _id: id, _type: 'slotHold', phase, startTimeUTC: '2099-01-01T04:30:00.000Z' },
});
const documentLockError = /payment hold document requires the cms-reference-integrity commerce lock/i;
const freshExpiryError = /payment hold must start with a fresh expiry/i;

const withCommerceLock = async (run) => {
  const stop = new Error('rollback fixture transaction');
  await assert.rejects(
    fixture.database.sql.begin(async (sql) => {
      await sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0))`;
      await run(sql);
      throw stop;
    }),
    (error) => error === stop
  );
};

const insertHoldDocument = async (sql, id, phase, expiresAt) => {
  const document = { ...importHold(id, phase).payload, expiresAt };
  await sql`insert into migration.source_documents (legacy_sanity_id, document_type, source_hash, payload)
    values (${id}, 'slotHold', ${'a'.repeat(64)}, ${sql.json(document)})`;
};

const stopRecovery = (checkout, values = {}) =>
  fixture.commerce
    .patch(checkout.record._id)
    .set({
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: '9999-12-31T23:59:59.999Z',
      ...values,
    })
    .commit();

test('payment hold expiry and commerce lock constraints are enforced in PostgreSQL', async () => {
  await withCommerceLock(async (sql) => {
    const staleExpiry = new RealDate(RealDate.now() - 60 * 60_000).toISOString();
    await assert.rejects(
      sql.savepoint((scoped) => insertHoldDocument(scoped, 'slotHold.fixture.stale', 'payment', staleExpiry)),
      (error) => error.code === '23514' && freshExpiryError.test(error.message)
    );
    const freshExpiry = new RealDate(RealDate.now() + 20 * 60_000).toISOString();
    await insertHoldDocument(sql, 'slotHold.fixture.fresh', 'payment_pending', freshExpiry);
    assert.equal(
      (await sql`select 1 from migration.source_documents where legacy_sanity_id = 'slotHold.fixture.fresh'`).length,
      1
    );
  });

  const unlocked = await fixture.database.client.rpc('roo_import_commerce_shadow_batch', {
    p_documents: [importHold('slotHold.fixture.unlocked')],
  });
  assert.equal(unlocked.error?.code, '23514');
  assert.match(unlocked.error.message, documentLockError);

  const checkout = await startCheckoutBeforeExpiry();
  await assert.rejects(
    fixture.database.sql`update migration.source_documents
      set payload = jsonb_set(payload, '{phase}', '"active"'::jsonb)
      where legacy_sanity_id = ${checkout.payload.slotHoldId}`,
    documentLockError
  );
});

test('processing payment after hold expiry keeps slot and books once Dodo succeeds', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing' });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout, 3_600_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal(await isOffered(checkout.payload), false);
  const taken = await secondVisitor(checkout.payload);
  assert.equal(taken.status, 409, JSON.stringify(taken));
  assert.equal(taken.body.message, paymentInProgress);

  fixture.setPaymentAmountOverrides({});
  const paid = await fixture.dodoWebhook(
    `payment_${checkout.record.providerOrderId}`,
    'payment.succeeded',
    `window_processing_${checkout.record._id}`
  );
  assert.equal(paid.status, 200, JSON.stringify(paid));
  await assertBookedOnHeldSlot(checkout);
});

test('slow customer return after hold expiry gets 202 while pending and books once cleared', async () => {
  fixture.setPaymentAmountOverrides({ status: 'requires_customer_action' });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  const waiting = await fixture.post('/api/payment/finalize', {}, checkout.started.body.paymentAccessToken);
  assert.equal(waiting.status, 202, JSON.stringify(waiting));
  assert.equal((await secondVisitor(checkout.payload)).status, 409);

  fixture.setPaymentAmountOverrides({});
  const returned = await fixture.post('/api/payment/finalize', {}, checkout.started.body.paymentAccessToken);
  assert.equal(returned.status, 200, JSON.stringify(returned));
  const booking = await assertBookedOnHeldSlot(checkout);
  assert.equal(returned.body.bookingId, booking._id);
});

test('unpaid and failed checkouts release their slot after cron confirmation', async () => {
  fixture.setCheckoutPaymentStarted(false);
  const unpaid = await startCheckoutBeforeExpiry();
  await holdRunsOut(unpaid);
  assert.equal((await secondVisitor(unpaid.payload)).status, 409);
  assert.equal((await cron()).status, 200);
  assert.equal((await fixture.commerce.getDocument(unpaid.record._id)).status, 'abandoned');
  assert.equal((await holdFor(unpaid.payload)).phase, 'released');
  assert.equal((await secondVisitor(unpaid.payload)).status, 200);

  fixture.setCheckoutPaymentStarted(true);
  fixture.setPaymentAmountOverrides({ status: 'processing' });
  const failed = await startCheckoutBeforeExpiry();
  await holdRunsOut(failed);
  assert.equal((await cron()).status, 200);
  fixture.setPaymentAmountOverrides({ status: 'failed' });
  await fixture.commerce.patch(failed.record._id).set({ nextRecoveryAt: '' }).commit();
  assert.equal((await cron()).status, 200);
  fixture.setPaymentAmountOverrides({});
  assert.equal((await fixture.commerce.getDocument(failed.record._id)).status, 'failed');
  assert.equal((await holdFor(failed.payload)).phase, 'released');
  assert.equal((await secondVisitor(failed.payload)).status, 200);
});

test('admin restoring a cancelled booking cannot claim a slot with a clearing payment', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing' });
  const checkout = await startCheckoutBeforeExpiry();
  const cancelled = `booking.fixture.cancelled.${checkout.record._id.slice(-12)}`;
  await fixture.commerce.create({
    _id: cancelled,
    _type: 'booking',
    backendOwner: 'supabase',
    cutoverGeneration: 0,
    status: 'cancelled',
    startTimeUTC: checkout.payload.startTimeUTC,
    packageTitle: checkout.payload.packageTitle,
    email: 'earlier@example.invalid',
  });
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  const restored = await fixture.post(
    '/api/ref/updateBookingStatus',
    { bookingId: cancelled, status: 'captured' },
    '',
    { 'x-admin-key': 'fixture-only-admin' }
  );
  assert.equal(restored.status, 409, JSON.stringify(restored));
  assert.equal((await fixture.commerce.getDocument(cancelled)).status, 'cancelled');
});

test('unreachable unpaid checkouts expire after 24h while paid or refunded checkouts obey verification', async () => {
  fixture.setCheckoutPaymentStarted(false);
  const unpaid = await startCheckoutBeforeExpiry();
  await stopRecovery(unpaid);
  await holdRunsOut(unpaid, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(unpaid.payload)).phase, 'expired');
  assert.equal((await secondVisitor(unpaid.payload)).status, 200);

  fixture.setCheckoutPaymentStarted(true);
  const paid = await startCheckoutBeforeExpiry();
  await stopRecovery(paid, {
    providerPaymentId: `payment_${paid.record.providerOrderId}`,
    providerPaymentState: 'succeeded',
  });
  await holdRunsOut(paid, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(paid.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(paid.payload)).status, 409);

  const refunded = await startCheckoutBeforeExpiry();
  const paymentId = `payment_${refunded.record.providerOrderId}`;
  await stopRecovery(refunded, {
    status: 'needs_recovery',
    verificationState: 'server_verified',
    providerPaymentState: 'succeeded',
    providerStateCheckedAt: '2000-01-01T00:00:00.000Z',
  });
  fixture.setPaymentAmountOverrides({
    refund_status: 'full',
    refunds: [
      {
        refund_id: `window_full_ref_${refunded.record._id.slice(-12)}`,
        payment_id: paymentId,
        amount: Math.round(refunded.record.pricingSnapshot.netAmount * 100),
        currency: 'USD',
        status: 'succeeded',
      },
    ],
  });
  clockShiftMs += 2 * 60 * 60_000;
  assert.equal((await cron()).status, 200);
  assert.equal((await fixture.commerce.getDocument(refunded.record._id)).providerReversalVerified, true);
  await holdRunsOut(refunded, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(refunded.payload)).phase, 'expired');
  assert.equal((await secondVisitor(refunded.payload)).status, 200);
});

test('provider lookup outage keeps slot until 24h backstop expires hold', async () => {
  fixture.setCheckoutPaymentStarted(false);
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  fixture.setProviderLookupFailure(true);
  assert.ok([200, 503].includes((await cron()).status));
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  await stopRecovery(checkout);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.ok([200, 503].includes((await cron()).status));
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

test('payment holds are not tied to the original hold expiry in PostgreSQL functions', async () => {
  const pattern = "phase in \\('active', 'payment'\\)\\s+and hold\\.expires_at";
  const [result] = await fixture.database.sql`
    select string_agg(oid::regprocedure::text, ',') as functions
    from pg_proc
    where prokind = 'f'
      and pronamespace::regnamespace::text not in ('pg_catalog', 'information_schema')
      and pg_get_functiondef(oid) ~ ${pattern}`;
  assert.equal(result.functions, null);
});

test('the calendar answers with every upcoming slot after 3,000 past bookings', async () => {
  await startCheckoutBeforeExpiry();
  minutesLater(0);
  const before = (await fixture.availability()).body.bookedSlots;
  assert.ok(before.some((slot) => slot.isHold));
  await fixture.database.sql.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql.unsafe(`create temp table seeded on commit drop as
      select 'booking.calendar' || n as id, date_trunc('hour', now(), 'UTC') + interval '7 minutes' - n * interval '1 hour' as start
      from generate_series(-20, 3000) n where n <> 0`);
    await sql`insert into commerce.bookings (legacy_sanity_id, status, package_title, start_time_utc)
      select id, 'captured', 'Performance Vertex Overhaul', start from seeded`;
    await sql`insert into commerce.booking_slots (legacy_sanity_id, booking_id, start_time_utc)
      select 'slot.' || seeded.id, booking.id, start from seeded join commerce.bookings booking on legacy_sanity_id = seeded.id`;
    await sql`insert into migration.source_documents (legacy_sanity_id, document_type, source_hash, payload)
      select id, 'booking', repeat('a', 64), '{}'::jsonb from seeded
      union all select 'slot.' || id, 'bookingSlot', repeat('a', 64), '{}'::jsonb from seeded`;
  });
  const availability = await fixture.availability();
  assert.equal(availability.status, 200, JSON.stringify(availability.body));
  const now = new RealDate().toISOString();
  const upcoming = availability.body.bookedSlots.filter((slot) => slot.startTimeUTC > now);
  const earlier = before.filter((slot) => slot.startTimeUTC > now);
  assert.equal(upcoming.filter((slot) => slot.startTimeUTC.endsWith(':07:00.000Z')).length, 20);
  assert.deepEqual(upcoming.filter((slot) => !slot.startTimeUTC.endsWith(':07:00.000Z')), earlier);
});
