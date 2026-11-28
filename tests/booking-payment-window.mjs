import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
const minutesLater = minutes => {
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

const paymentInProgress = 'This slot already has a payment session in progress.';
const cron = () => fixture.post('/api/payment/reconcile', {}, 'fixture-only-cron');
const holdFor = payload => fixture.commerce.getDocument(payload.slotHoldId);
const recordFor = started =>
  fixture.commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', {
    id: started.body.providerPayload.orderId,
  });
const bookingsAt = startTimeUTC =>
  fixture.commerce.fetch(
    '*[_type == "booking" && (startTimeUTC == $start || requestedStartTimeUTC == $start || originalRequestedStartTimeUTC == $start)]',
    { start: startTimeUTC },
  );
const secondVisitor = payload =>
  fixture.post('/api/holdSlot', {
    startTimeUTC: payload.startTimeUTC,
    packageTitle: payload.packageTitle,
  });
const isOffered = async payload => {
  const availability = await fixture.availability();
  assert.equal(availability.status, 200, JSON.stringify(availability));
  return !availability.body.bookedSlots.some(slot => slot.startTimeUTC === payload.startTimeUTC);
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
  await fixture.database.sql.begin(async sql => {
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

const holdMigration = '20261102000000_keep_payment_holds_until_resolved.sql';
const shadowMigration = '20261111000000_keep_payment_hold_claims_in_shadow_refresh.sql';
const hardenMigration = '20261118000000_harden_payment_recovery_and_hold_cleanup.sql';
const migrationText = name => fs.readFileSync(path.join(process.cwd(), 'supabase/migrations', name), 'utf8');
const rollbackText = () =>
  `${fs.readFileSync(path.join(process.cwd(), 'supabase/rollbacks', hardenMigration), 'utf8')}\n${fs.readFileSync(path.join(process.cwd(), 'supabase/rollbacks', shadowMigration), 'utf8')}`;
const originalDefinitions = {
  'migration.reconcile_slot_claims_for_times': 'b7c6c85622ee8eabfff784c8e4805b88',
  'migration.assert_slot_claim_integrity': 'd3bc74fa923444bbfda133ad0bcd32e0',
  'public.roo_fetch_commerce_availability': '1abf74171cbffe29e8a81aec8b8da5cb',
  'public.roo_cleanup_expired_supabase_holds': '1efbfaa0bc2294f1904484a7b3e318b4',
  'public.roo_project_operational_shadow': '39c69cc7898c12b1729e58bb25c1a8d6',
  'public.roo_cleanup_operational_shadow': 'fb8b81cf126eadb7f042f488a2286e39',
  'migration.project_commerce_document_ids_unserialized': '5bba516f0d0e27ebb094410023a75aca',
};
const definitionHashes = async () => {
  const rows = await fixture.database.sql`
    select n.nspname || '.' || p.proname as name, md5(pg_get_functiondef(p.oid)) as hash
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname || '.' || p.proname = any(${Object.keys(originalDefinitions)})`;
  assert.equal(rows.length, 7);
  return Object.fromEntries(rows.map(row => [row.name, row.hash]));
};
const expiryFunctions = async () => {
  const pattern = "phase in \\('active', 'payment'\\)\\s+and hold\\.expires_at";
  const [result] = await fixture.database.sql`
    select array_agg(n.nspname || '.' || p.proname order by n.nspname, p.proname) as functions
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prokind = 'f'
      and n.nspname not in ('pg_catalog', 'information_schema')
      and pg_get_functiondef(p.oid) ~ ${pattern}`;
  return result.functions;
};

const documentLockMigration = '20261111010000_require_commerce_lock_for_payment_hold_documents.sql';
const importHold = (id, phase = 'payment_pending') => ({
  legacy_sanity_id: id,
  document_type: 'slotHold',
  source_hash: 'a'.repeat(64),
  payload: { _id: id, _type: 'slotHold', phase, startTimeUTC: '2099-01-01T04:30:00.000Z' },
});
const documentLockError = /payment hold document requires the cms-reference-integrity commerce lock/i;
const freshExpiryError = /payment hold must start with a fresh expiry/i;

const withCommerceLock = async run => {
  const stop = new Error('rollback fixture transaction');
  await assert.rejects(fixture.database.sql.begin(async sql => {
    await sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0))`;
    await run(sql);
    throw stop;
  }), error => error === stop);
};

const insertHoldDocument = async (sql, id, phase, expiresAt) => {
  const document = { ...importHold(id, phase).payload, expiresAt };
  await sql`insert into migration.source_documents (legacy_sanity_id, document_type, source_hash, payload)
    values (${id}, 'slotHold', ${'a'.repeat(64)}, ${sql.json(document)})`;
};

for (const [label, expiry] of [
  ['past', -60],
  ['five minutes ahead', 5],
  ['missing', null],
  ['invalid', 'invalid'],
]) {
  test(`a new payment hold with expiry ${label} is refused even under the commerce lock`, async () => {
    await withCommerceLock(async sql => {
      const expiresAt = typeof expiry === 'number' ? new RealDate(RealDate.now() + expiry * 60_000).toISOString() : expiry;
      await assert.rejects(sql.savepoint(scoped => insertHoldDocument(scoped, `slotHold.fixture.fresh-${label}`, 'payment', expiresAt)),
        error => error.code === '23514' && freshExpiryError.test(error.message));
    });
  });
}

test('a payment hold expiry is checked against the current time in a long transaction', async () => {
  await withCommerceLock(async sql => {
    await sql`select pg_sleep(2)`;
    await assert.rejects(sql.savepoint(scoped => scoped`insert into migration.source_documents
      (legacy_sanity_id, document_type, source_hash, payload)
      values ('slotHold.fixture.transaction-expiry', 'slotHold', ${'a'.repeat(64)},
        jsonb_build_object('_id', 'slotHold.fixture.transaction-expiry', '_type', 'slotHold',
          'phase', 'payment', 'expiresAt', now() + interval '10 minutes'))`),
    error => error.code === '23514' && freshExpiryError.test(error.message));
  });
});

test('a new payment hold with a fresh expiry is accepted under the commerce lock', async () => {
  await withCommerceLock(async sql => {
    const id = 'slotHold.fixture.fresh-accepted';
    await insertHoldDocument(sql, id, 'payment_pending', new RealDate(RealDate.now() + 20 * 60_000).toISOString());
    assert.equal((await sql`select 1 from migration.source_documents where legacy_sanity_id = ${id}`).length, 1);
  });
});

test('service role can insert a payment hold under the commerce lock', async () => {
  await withCommerceLock(async sql => {
    await sql`set local role service_role`;
    await insertHoldDocument(sql, 'slotHold.fixture.service-role', 'payment',
      new RealDate(RealDate.now() + 20 * 60_000).toISOString());
    await sql`reset role`;
  });
});

test('moving an active hold to payment with a past expiry is refused under the commerce lock', async () => {
  await withCommerceLock(async sql => {
    const id = 'slotHold.fixture.stale-transition';
    await insertHoldDocument(sql, id, 'active', new RealDate(RealDate.now() - 60 * 60_000).toISOString());
    await assert.rejects(sql.savepoint(scoped => scoped`update migration.source_documents
      set payload = jsonb_set(payload, '{phase}', '"payment"'::jsonb) where legacy_sanity_id = ${id}`),
    error => error.code === '23514' && freshExpiryError.test(error.message));
  });
});

test('a late payment hold may be updated only while its expiry stays unchanged', async () => {
  await withCommerceLock(async sql => {
    const id = 'slotHold.fixture.late-update';
    const oldExpiry = new RealDate(RealDate.now() - 60 * 60_000).toISOString();
    const otherExpiry = new RealDate(RealDate.now() - 30 * 60_000).toISOString();
    await sql`set local session_replication_role = replica`;
    await insertHoldDocument(sql, id, 'payment_pending', oldExpiry);
    await sql`set local session_replication_role = origin`;
    await assert.rejects(sql.savepoint(scoped => scoped`update migration.source_documents
      set payload = jsonb_set(payload, '{expiresAt}', to_jsonb(${otherExpiry}::text)) where legacy_sanity_id = ${id}`),
    error => error.code === '23514' && freshExpiryError.test(error.message));
    const updated = await sql`update migration.source_documents
      set payload = jsonb_set(payload, '{paymentRecordId}', '"payment.fixture"'::jsonb)
      where legacy_sanity_id = ${id} returning payload`;
    assert.equal(updated[0].payload.expiresAt, oldExpiry);
    assert.equal(updated[0].payload.paymentRecordId, 'payment.fixture');
  });
});

test('a late payment hold may be upserted only while its expiry stays unchanged', async () => {
  await withCommerceLock(async sql => {
    const id = 'slotHold.fixture.late-upsert';
    const expiresAt = new RealDate(RealDate.now() - 60 * 60_000).toISOString();
    const otherExpiry = new RealDate(RealDate.now() - 30 * 60_000).toISOString();
    await sql`set local session_replication_role = replica`;
    await insertHoldDocument(sql, id, 'payment_pending', expiresAt);
    await sql`set local session_replication_role = origin`;
    const upsert = (scoped, expiry, nonce) => scoped`insert into migration.source_documents
      (legacy_sanity_id, document_type, source_hash, payload)
      values (${id}, 'slotHold', ${'a'.repeat(64)}, ${scoped.json({ ...importHold(id).payload, expiresAt: expiry, holdNonce: nonce })})
      on conflict (legacy_sanity_id) do update set
        document_type = excluded.document_type, source_hash = excluded.source_hash,
        payload = excluded.payload, tombstoned = false
      returning payload`;
    const updated = await upsert(sql, expiresAt, 'changed');
    assert.equal(updated[0].payload.expiresAt, expiresAt);
    assert.equal(updated[0].payload.holdNonce, 'changed');
    await assert.rejects(sql.savepoint(scoped => upsert(scoped, otherExpiry, 'rejected')),
      error => error.code === '23514' && freshExpiryError.test(error.message));
    const [stored] = await sql`select payload from migration.source_documents where legacy_sanity_id = ${id}`;
    assert.equal(stored.payload.expiresAt, expiresAt);
    assert.equal(stored.payload.holdNonce, 'changed');
  });
});

test('payment hold documents require the commerce lock on import and update', async () => {
  const id = 'slotHold.fixture.unlocked-import';
  const result = await fixture.database.client.rpc('roo_import_commerce_shadow_batch', {
    p_documents: [importHold(id)],
  });
  assert.equal(result.error?.code, '23514');
  assert.match(result.error.message, documentLockError);
  assert.equal((await fixture.database.sql`select 1 from migration.source_documents where legacy_sanity_id = ${id}`).length, 0);
  await fixture.content.create({ _id: 'package.fixture.after-refusal', _type: 'package', title: 'After refusal' });
  assert.equal((await fixture.content.getDocument('package.fixture.after-refusal')).title, 'After refusal');
  const hold = await fixture.hold();
  assert.equal(hold.startTimeUTC, '2099-01-01T04:30:00.000Z');
  await assert.rejects(fixture.database.sql`update migration.source_documents
    set payload = jsonb_set(payload, '{phase}', '"payment"'::jsonb)
    where legacy_sanity_id = ${hold.slotHoldId}`, documentLockError);
  assert.equal((await holdFor(hold)).phase, 'active');
});

test('payment document lock rollback restores the guard after accepting the old import', async () => {
  const id = 'slotHold.fixture.rollback-import';
  const stop = new Error('rollback fixture transaction');
  await assert.rejects(fixture.database.sql.begin(async sql => {
    await sql.unsafe(fs.readFileSync(path.join(process.cwd(), 'supabase/rollbacks', documentLockMigration), 'utf8'));
    await sql`set local role service_role`;
    await sql`select public.roo_import_commerce_shadow_batch(${sql.json([importHold(id)])})`;
    await sql`reset role`;
    assert.equal((await sql`select 1 from migration.source_documents where legacy_sanity_id = ${id}`).length, 1);
    await sql.unsafe(migrationText(documentLockMigration));
    await assert.rejects(sql.savepoint(async scoped => {
      await scoped`set local role service_role`;
      await scoped`select public.roo_import_commerce_shadow_batch(${scoped.json([importHold(id)])})`;
    }), documentLockError);
    throw stop;
  }), error => error === stop);
  assert.equal((await fixture.database.sql`select 1 from migration.source_documents where legacy_sanity_id = ${id}`).length, 0);
  const result = await fixture.database.client.rpc('roo_import_commerce_shadow_batch', {
    p_documents: [importHold(id)],
  });
  assert.equal(result.error?.code, '23514');
  assert.match(result.error.message, documentLockError);
});

test('payment hold rollback restores and reapplies both migrations', async () => {
  const before = await definitionHashes();
  await fixture.database.apply(shadowMigration, rollbackText());
  try {
    assert.deepEqual(await definitionHashes(), originalDefinitions);
    assert.deepEqual(await expiryFunctions(), [
      'migration.assert_slot_claim_integrity',
      'migration.project_commerce_document_ids_unserialized',
      'migration.reconcile_slot_claims_for_times',
      'public.roo_cleanup_expired_supabase_holds',
      'public.roo_cleanup_operational_shadow',
      'public.roo_project_operational_shadow',
    ]);
    await fixture.content.create({ _id: 'package.fixture.rollback', _type: 'package', title: 'Rollback' });
    assert.equal((await fixture.content.getDocument('package.fixture.rollback')).title, 'Rollback');
  } finally {
    await fixture.database.apply(shadowMigration, `${migrationText(holdMigration)}\n${migrationText(shadowMigration)}\n${migrationText(hardenMigration)}`);
  }
  assert.deepEqual(await definitionHashes(), before);
  assert.equal(await expiryFunctions(), null);
});

test('payment hold rollback refuses an in-progress payment without changing definitions', async () => {
  const checkout = await startCheckoutBeforeExpiry();
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  const before = await definitionHashes();
  const refused = async (holds, documents) => {
    await assert.rejects(fixture.database.apply(shadowMigration, rollbackText()),
      new RegExp(`payment holds are present \\(slot holds: ${holds}, source documents: ${documents}\\); fix forward`, 'i'));
    assert.deepEqual(await definitionHashes(), before);
  };
  const id = checkout.payload.slotHoldId;
  const [source] = await fixture.database.sql`select payload from migration.source_documents where legacy_sanity_id = ${id}`;
  const setState = async (document, phase) => fixture.database.sql.begin(async sql => {
    await sql`set local session_replication_role = replica`;
    await sql`update migration.source_documents set payload = ${sql.json(document)} where legacy_sanity_id = ${id}`;
    await sql`update commerce.slot_holds set phase = ${phase} where legacy_sanity_id = ${id}`;
  });
  await refused(1, 1);
  try {
    await setState({ ...source.payload, phase: 'active' }, 'payment');
    await refused(1, 0);
    await setState(source.payload, 'active');
    await refused(0, 1);
    const { expiresAt: _, ...withoutExpiry } = source.payload;
    await setState(withoutExpiry, 'active');
    await refused(0, 1);
  } finally {
    await setState(source.payload, 'payment');
  }
  const paid = await fixture.dodoWebhook(
    `payment_${checkout.record.providerOrderId}`, 'payment.succeeded', `rollback_${checkout.record._id}`,
  );
  assert.equal(paid.status, 200, JSON.stringify(paid));
  await assertBookedOnHeldSlot(checkout);
});

test('payment hold payload updates require the commerce lock', async () => {
  const checkout = await startCheckoutBeforeExpiry();
  const id = checkout.payload.slotHoldId;
  const [before] = await fixture.database.sql`select payload from migration.source_documents where legacy_sanity_id = ${id}`;
  assert.equal(before.payload.phase, 'payment_pending');
  await assert.rejects(fixture.database.sql`update migration.source_documents
    set payload = jsonb_set(payload, '{expiresAt}', '"2099-01-01T05:00:00.000Z"'::jsonb)
    where legacy_sanity_id = ${id}`, documentLockError);
  const [after] = await fixture.database.sql`select payload from migration.source_documents where legacy_sanity_id = ${id}`;
  assert.deepEqual(after.payload, before.payload);
});

test('a payment still processing when the hold runs out keeps the slot and books it once it clears', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing' });
  const checkout = await startCheckoutBeforeExpiry();
  const submitted = await cron();
  assert.equal(submitted.status, 200, JSON.stringify(submitted));
  await holdRunsOut(checkout, 3_600_000);
  const expired = await cron();
  assert.equal(expired.status, 200, JSON.stringify(expired));
  await fixture.content.create({ _id: 'package.fixture.shadow-refresh-processing', _type: 'package', title: 'Processing' });
  const held = await holdFor(checkout.payload);
  assert.equal(held.phase, 'payment_pending');
  assert.equal(held.paymentRecordId, checkout.record._id);
  assert.equal(await isOffered(checkout.payload), false);
  const taken = await secondVisitor(checkout.payload);
  assert.equal(taken.status, 409, JSON.stringify(taken));
  assert.equal(taken.body.message, paymentInProgress);
  fixture.setPaymentAmountOverrides({});
  const paid = await fixture.dodoWebhook(
    `payment_${checkout.record.providerOrderId}`,
    'payment.succeeded',
    `window_processing_${checkout.record._id}`,
  );
  assert.equal(paid.status, 200, JSON.stringify(paid));
  await assertBookedOnHeldSlot(checkout);
});

test('a customer back from a slow payment after the hold ran out gets the slot they paid for', async () => {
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

test('a payment that cleared in time books its slot from a late, repeated webhook after cleanup', async () => {
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  await fixture.commerce
    .patch(checkout.record._id)
    .set({ nextRecoveryAt: new Date(Date.now() + 60 * 60_000).toISOString() })
    .commit();
  assert.equal((await cron()).status, 200);
  const held = await holdFor(checkout.payload);
  assert.equal(held.phase, 'payment_pending');
  assert.equal(held.paymentRecordId, checkout.record._id);
  const event = `window_late_${checkout.record._id}`;
  const first = await fixture.dodoWebhook(`payment_${checkout.record.providerOrderId}`, 'payment.succeeded', event);
  const duplicate = await fixture.dodoWebhook(`payment_${checkout.record.providerOrderId}`, 'payment.succeeded', event);
  const retried = await fixture.dodoWebhook(
    `payment_${checkout.record.providerOrderId}`,
    'payment.succeeded',
    `${event}_retry`,
  );
  for (const response of [first, duplicate, retried]) assert.equal(response.status, 200, JSON.stringify(response));
  assert.equal((await cron()).status, 200);
  await assertBookedOnHeldSlot(checkout);
});

test('an unpaid checkout keeps its slot until the cron confirms nobody paid, then frees it', async () => {
  fixture.setCheckoutPaymentStarted(false);
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal(await isOffered(checkout.payload), false);
  const early = await secondVisitor(checkout.payload);
  assert.equal(early.status, 409, JSON.stringify(early));
  assert.equal(early.body.message, paymentInProgress);
  assert.equal((await cron()).status, 200);
  const record = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(record.status, 'abandoned');
  assert.equal((await holdFor(checkout.payload)).phase, 'released');
  assert.equal(await isOffered(checkout.payload), true);
  const next = await secondVisitor(checkout.payload);
  assert.equal(next.status, 200, JSON.stringify(next));
  assert.deepEqual(await bookingsAt(checkout.payload.startTimeUTC), []);
});

test('a payment that fails after the hold runs out frees the slot', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing' });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  fixture.setPaymentAmountOverrides({ status: 'failed' });
  await fixture.commerce.patch(checkout.record._id).set({ nextRecoveryAt: '' }).commit();
  assert.equal((await cron()).status, 200);
  fixture.setPaymentAmountOverrides({});
  assert.equal((await fixture.commerce.getDocument(checkout.record._id)).status, 'failed');
  assert.equal((await holdFor(checkout.payload)).phase, 'released');
  assert.equal(await isOffered(checkout.payload), true);
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
  assert.deepEqual(await bookingsAt(checkout.payload.startTimeUTC), []);
});

const unpaidRoutes = {
  'signed webhook': (checkout, status) => fixture.dodoWebhook(`payment_${checkout.record.providerOrderId}`,
    `payment.${status}`, `window_unpaid_mismatch_${status}_${checkout.record._id}`),
  'return to /payment': checkout => fixture.post('/api/payment/finalize', {}, checkout.started.body.paymentAccessToken),
  'cancel request': checkout => fixture.post('/api/payment/cancel', {}, checkout.started.body.paymentAccessToken),
};
for (const [route, answer] of Object.entries(unpaidRoutes)) {
  for (const [status, recordStatus, holdPhase] of [['failed', 'failed', 'active'], ['cancelled', 'abandoned', 'released']]) {
    test(`a ${status} Dodo payment for the wrong amount closes from the ${route} and lets go of its slot`, async () => {
      fixture.setPaymentAmountOverrides({ status, total_amount: 1 });
      const checkout = await startCheckoutBeforeExpiry();
      const response = await answer(checkout, status);
      assert.equal(response.status, 200, JSON.stringify(response));
      const record = await fixture.commerce.getDocument(checkout.record._id);
      assert.equal(record.status, recordStatus);
      assert.equal(record.providerPaymentState, status);
      assert.notEqual(record.recoveryOwnerReviewRequired, true);
      assert.equal((await holdFor(checkout.payload)).phase, holdPhase);
    });
  }
}

for (const [status, expiredForMs] of [['requires_payment_method', 0], ['requires_customer_action', 1000], ['processing', 1000]]) {
  test(`a customer back from a ${status} payment ${expiredForMs ? 'after the hold ran out' : 'with time left on the hold'} keeps the checkout open and the slot held`, async () => {
    fixture.setPaymentAmountOverrides({ status });
    const checkout = await startCheckoutBeforeExpiry();
    if (expiredForMs) await holdRunsOut(checkout, expiredForMs);
    const returned = await fixture.post('/api/payment/finalize', {}, checkout.started.body.paymentAccessToken);
    assert.equal(returned.status, 202, JSON.stringify(returned));
    assert.equal(returned.body.terminalOutcomeComplete, false);
    assert.equal((await cron()).status, 200);
    const record = await fixture.commerce.getDocument(checkout.record._id);
    assert.equal(record.status, 'started');
    assert.equal(record.providerPaymentState, status);
    assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
    assert.equal(await isOffered(checkout.payload), false);
  });
}

const cronUntilRecoveryStops = async checkout => {
  for (let run = 0; run < 14; run += 1) {
    const record = await fixture.commerce.getDocument(checkout.record._id);
    assert.notEqual(record.reconciliationRecoveryTerminal, true);
    assert.notEqual(record.providerRecoveryTerminal, true);
    await fixture.commerce.patch(record._id).set({ nextRecoveryAt: '' }).commit();
    clockShiftMs += 2 * 60_000;
    assert.ok([200, 503].includes((await cron()).status));
  }
  const watched = await fixture.commerce.getDocument(checkout.record._id);
  assert.ok(watched.lateCaptureWatchUntil);
  clockShiftMs = new RealDate(watched.lateCaptureWatchUntil).getTime() - RealDate.now() + 1000;
  for (let run = 0; run < 13; run += 1) {
    const record = await fixture.commerce.getDocument(checkout.record._id);
    if (record.reconciliationRecoveryTerminal === true || record.providerRecoveryTerminal === true) return record;
    await fixture.commerce.patch(record._id).set({ nextRecoveryAt: '' }).commit();
    assert.ok([200, 503].includes((await cron()).status));
  }
  assert.fail('Recovery never stopped after the watch expired');
};

test('an unpaid checkout in a provider outage keeps its slot after recovery gives up, freed a day later', async () => {
  fixture.setCheckoutPaymentStarted(false);
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  fixture.setProviderLookupFailure(true);
  assert.ok([200, 503].includes((await cron()).status));
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  await cronUntilRecoveryStops(checkout);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.ok([200, 503].includes((await cron()).status));
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal(await isOffered(checkout.payload), true);
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

const addStaleRecheckRecords = async (checkout, count, { label = 'stale', state = 'unknown', expiresAt } = {}) => {
  const { _id, _rev, _createdAt, _updatedAt, ...fields } = await fixture.commerce.getDocument(checkout.record._id);
  const longAgo = '2000-01-01T00:00:00.000Z';
  for (let index = 0; index < count; index += 1) {
    await fixture.commerce.create({
      ...fields,
      _id: `paymentRecord.session.0-${label}-${index}`,
      status: 'needs_recovery',
      providerPaymentState: state,
      providerStateCheckedAt: longAgo,
      holdSnapshot: { ...fields.holdSnapshot, slotHoldId: '', slotHoldExpiresAt: expiresAt || longAgo },
      providerOrderId: `${fields.providerOrderId}_${label}_${index}`,
      providerIdempotencyKey: `${fields.providerIdempotencyKey}_${label}_${index}`,
      sessionScope: `${fields.sessionScope}:${label}:${index}`,
      startClaimId: `${fields.startClaimId}.${label}.${index}`,
      couponReservationId: '',
      providerPaymentId: '',
      paymentProofClaimId: '',
      bookingId: '',
      lateCaptureWatchUntil: '',
    });
  }
};

test('a payment still going through when recovery gives up keeps its slot once Dodo says it succeeded', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing' });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  fixture.setProviderLookupFailure(true);
  await cronUntilRecoveryStops(checkout);
  const hold = await holdFor(checkout.payload);
  assert.equal(hold.phase, 'payment_pending');
  assert.equal(hold.paymentRecordId, checkout.record._id);
  assert.equal(await isOffered(checkout.payload), false);
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'processing');
  await addStaleRecheckRecords(checkout, 260);
  await addStaleRecheckRecords(checkout, 260, { label: 'review', state: 'succeeded' });
  await addStaleRecheckRecords(checkout, 300, { label: 'waiting', expiresAt: new Date().toISOString() });
  fixture.setProviderLookupFailure(false);
  fixture.setPaymentAmountOverrides({ status: 'succeeded' });
  for (let hour = 0; hour < 4; hour += 1) {
    clockShiftMs += 60 * 60_000;
    for (let run = 0; run < 12; run += 1) assert.ok([200, 503].includes((await cron()).status));
  }
  const recoveredDoc = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(recoveredDoc.providerPaymentState, 'succeeded');
  assert.equal(recoveredDoc.status, 'booked');
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'consumed');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
});

const adminStatus = (bookingId, status) =>
  fixture.post('/api/ref/updateBookingStatus', { bookingId, status }, '', { 'x-admin-key': 'fixture-only-admin' });

test('an admin restoring an old booking cannot take a slot whose payment is still clearing', async () => {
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
  const restored = await adminStatus(cancelled, 'captured');
  assert.equal(restored.status, 409, JSON.stringify(restored));
  assert.equal((await fixture.commerce.getDocument(cancelled)).status, 'cancelled');
  fixture.setPaymentAmountOverrides({});
  const paid = await fixture.dodoWebhook(
    `payment_${checkout.record.providerOrderId}`,
    'payment.succeeded',
    `window_admin_${checkout.record._id}`,
  );
  assert.equal(paid.status, 200, JSON.stringify(paid));
  const booking = (await bookingsAt(checkout.payload.startTimeUTC)).find(
    entry => entry.paymentRecordId === checkout.record._id,
  );
  assert.equal(booking.startTimeUTC, checkout.payload.startTimeUTC);
  assert.notEqual(booking.requiresReschedule, true);
});

const stopRecovery = async (checkout, values = {}) =>
  fixture.commerce
    .patch(checkout.record._id)
    .set({
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: '9999-12-31T23:59:59.999Z',
      ...values,
    })
    .commit();

test('an unreachable checkout with no payment seen frees its slot a day after the hold ran out', async () => {
  fixture.setCheckoutPaymentStarted(false);
  const checkout = await startCheckoutBeforeExpiry();
  await stopRecovery(checkout);
  await holdRunsOut(checkout, 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal(await isOffered(checkout.payload), true);
  await fixture.content.create({ _id: 'package.fixture.shadow-refresh-unpaid', _type: 'package', title: 'Unpaid' });
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

test('a checkout the cron can no longer reach keeps its slot when Dodo says the payment succeeded', async () => {
  const checkout = await startCheckoutBeforeExpiry();
  await stopRecovery(checkout, {
    providerPaymentId: `payment_${checkout.record.providerOrderId}`,
    providerPaymentState: 'succeeded',
  });
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  await fixture.content.create({ _id: 'package.fixture.shadow-refresh-paid', _type: 'package', title: 'Paid' });
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal(await isOffered(checkout.payload), false);
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
});

test('payment holds are not tied to the original hold expiry', async () => {
  const pattern = "phase in \\('active', 'payment'\\)\\s+and hold\\.expires_at";
  const [result] = await fixture.database.sql`
    select string_agg(oid::regprocedure::text, ',') as functions
    from pg_proc
    where prokind = 'f'
      and pronamespace::regnamespace::text not in ('pg_catalog', 'information_schema')
      and pg_get_functiondef(oid) ~ ${pattern}`;
  assert.equal(result.functions, null);
});

test('a verified payment refunded before booking frees its slot a day after the hold ran out', async () => {
  const checkout = await startCheckoutBeforeExpiry();
  const paymentId = `payment_${checkout.record.providerOrderId}`;
  await stopRecovery(checkout, {
    status: 'needs_recovery',
    verificationState: 'server_verified',
    providerPaymentState: 'succeeded',
    providerStateCheckedAt: '2000-01-01T00:00:00.000Z',
  });
  fixture.setPaymentAmountOverrides({
    refund_status: 'full',
    refunds: [
      {
        refund_id: `window_full_ref_${checkout.record._id.slice(-12)}`,
        payment_id: paymentId,
        amount: Math.round(checkout.record.pricingSnapshot.netAmount * 100),
        currency: 'USD',
        status: 'succeeded',
      },
    ],
  });
  clockShiftMs += 2 * 60 * 60_000;
  assert.equal((await cron()).status, 200);
  const updated = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(updated.providerPaymentState, 'refunded');
  assert.equal(updated.providerReversalVerified, true);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

test('an unreachable checkout keeps its slot when the payment was verified before a dispute cleared', async () => {
  const checkout = await startCheckoutBeforeExpiry();
  await stopRecovery(checkout, {
    status: 'needs_recovery',
    verificationState: 'server_verified',
    dodoDisputeActive: false,
  });
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal(await isOffered(checkout.payload), false);
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
});

test('a payment stuck waiting on the customer frees its slot a day after the hold ran out', async () => {
  fixture.setPaymentAmountOverrides({ status: 'requires_customer_action' });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout, 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  await fixture.commerce
    .patch(checkout.record._id)
    .set({ nextRecoveryAt: new Date(Date.now() + 60 * 60_000).toISOString() })
    .commit();
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal(await isOffered(checkout.payload), true);
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

for (const [problem, overrides] of [
  ['a wrong amount', { total_amount: 1 }],
  ['malformed disputes', { disputes: {} }],
]) {
  test(`a payment that went through with ${problem} keeps its slot for owner review`, async () => {
    fixture.setPaymentAmountOverrides(overrides);
    const checkout = await startCheckoutBeforeExpiry();
    await holdRunsOut(checkout);
    assert.equal((await cron()).status, 200);
    const record = await fixture.commerce.getDocument(checkout.record._id);
    assert.equal(record.providerRecoveryTerminal, true);
    assert.equal(record.providerPaymentState, 'succeeded');
    const held = await holdFor(checkout.payload);
    assert.equal(held.phase, 'payment_pending');
    assert.equal(held.paymentRecordId, checkout.record._id);
    await holdRunsOut(checkout, 25 * 60 * 60_000);
    assert.equal((await cron()).status, 200);
    assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
    assert.equal((await secondVisitor(checkout.payload)).status, 409);
  });
}

test('a payment that failed our checks while processing keeps its slot once Dodo says it succeeded', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing', total_amount: 1 });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  const pending = await fixture.commerce.getDocument(checkout.record._id);
  assert.notEqual(pending.providerRecoveryTerminal, true);
  assert.equal(pending.providerPaymentState, 'processing');
  fixture.setPaymentAmountOverrides({ status: 'succeeded', total_amount: 1 });
  const paid = await fixture.dodoWebhook(
    `payment_${checkout.record.providerOrderId}`,
    'payment.succeeded',
    `window_mismatch_${checkout.record._id}`,
  );
  assert.equal(paid.status, 409, JSON.stringify(paid));
  assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'succeeded');
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
});

for (const [status, recorded] of [
  ['processing', 'processing'],
  ['', undefined],
]) {
  test(`the cron learns a "${status}" payment that failed our checks went through with no webhook`, async () => {
    fixture.setPaymentAmountOverrides({ status, total_amount: 1 });
    const checkout = await startCheckoutBeforeExpiry();
    await holdRunsOut(checkout);
    assert.equal((await cron()).status, 200);
    assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, recorded);
    fixture.setPaymentAmountOverrides({ status: 'succeeded', total_amount: 1 });
    clockShiftMs += 2 * 60 * 60_000;
    assert.equal((await cron()).status, 200);
    assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'succeeded');
    await holdRunsOut(checkout, 25 * 60 * 60_000);
    assert.equal((await cron()).status, 200);
    assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
    assert.equal((await secondVisitor(checkout.payload)).status, 409);
  });
}

test('a payment that failed our checks, then was fully refunded, keeps its slot when amount still mismatches and frees it when full capture and refund validate', async () => {
  fixture.setPaymentAmountOverrides({ total_amount: 1 });
  const mismatchCheckout = await startCheckoutBeforeExpiry();
  await holdRunsOut(mismatchCheckout);
  assert.equal((await cron()).status, 200);
  assert.equal((await fixture.commerce.getDocument(mismatchCheckout.record._id)).providerPaymentState, 'succeeded');
  const mismatchPaymentId = `payment_${mismatchCheckout.record.providerOrderId}`;
  const mismatchRefunded = await fixture.refundPayment(
    mismatchPaymentId,
    [
      {
        refund_id: `window_mm_refund_${mismatchCheckout.record._id.slice(-12)}`,
        payment_id: mismatchPaymentId,
        amount: Math.round(mismatchCheckout.record.pricingSnapshot.netAmount * 100),
        currency: 'USD',
        status: 'succeeded',
      },
    ],
    `window_mm_refund_${mismatchCheckout.record._id}`,
  );
  assert.equal(mismatchRefunded.status, 409, JSON.stringify(mismatchRefunded));
  assert.equal((await fixture.commerce.getDocument(mismatchCheckout.record._id)).providerPaymentState, 'succeeded');
  await holdRunsOut(mismatchCheckout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(mismatchCheckout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(mismatchCheckout.payload)).status, 409);

  fixture.setPaymentAmountOverrides({});
  const checkout = await startCheckoutBeforeExpiry();
  await stopRecovery(checkout, {
    status: 'needs_recovery',
    providerPaymentState: 'succeeded',
    providerStateCheckedAt: '2000-01-01T00:00:00.000Z',
  });
  const paymentId = `payment_${checkout.record.providerOrderId}`;
  const fullSubunits = Math.round(checkout.record.pricingSnapshot.netAmount * 100);
  fixture.setPaymentAmountOverrides({
    total_amount: fullSubunits,
    refund_status: 'full',
    refunds: [
      {
        refund_id: `window_refund_${checkout.record._id.slice(-12)}`,
        payment_id: paymentId,
        amount: fullSubunits,
        currency: 'USD',
        status: 'succeeded',
      },
    ],
  });
  clockShiftMs += 2 * 60 * 60_000;
  assert.equal((await cron()).status, 200);
  const verifiedDoc = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(verifiedDoc.providerPaymentState, 'refunded');
  assert.equal(verifiedDoc.providerReversalVerified, true);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal(await isOffered(checkout.payload), true);
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

test('a customer back from a payment that failed our checks records Dodo success and keeps the slot', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing', total_amount: 1 });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'processing');
  fixture.setPaymentAmountOverrides({ status: 'succeeded', total_amount: 1 });
  const returned = await fixture.post('/api/payment/finalize', {}, checkout.started.body.paymentAccessToken);
  assert.equal(returned.status, 409, JSON.stringify(returned));
  assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'succeeded');
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);
});

test('a payment that lost its dispute by expiry keeps its slot when amount mismatches and frees it when full capture and terminal dispute validate', async () => {
  fixture.setPaymentAmountOverrides({ total_amount: 1 });
  const mismatchCheckout = await startCheckoutBeforeExpiry();
  await holdRunsOut(mismatchCheckout);
  assert.equal((await cron()).status, 200);
  assert.equal((await fixture.commerce.getDocument(mismatchCheckout.record._id)).providerPaymentState, 'succeeded');
  fixture.setPaymentAmountOverrides({
    total_amount: 1,
    disputes: [{ dispute_id: 'window_mm_dispute', dispute_stage: 'dispute', dispute_status: 'dispute_expired', amount: '84.99' }],
  });
  const mismatchDisputed = await fixture.dodoWebhook(
    `payment_${mismatchCheckout.record.providerOrderId}`,
    'dispute.expired',
    `window_mm_dispute_${mismatchCheckout.record._id}`,
  );
  assert.equal(mismatchDisputed.status, 409, JSON.stringify(mismatchDisputed));
  assert.equal((await fixture.commerce.getDocument(mismatchCheckout.record._id)).providerPaymentState, 'succeeded');
  await holdRunsOut(mismatchCheckout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(mismatchCheckout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(mismatchCheckout.payload)).status, 409);

  fixture.setPaymentAmountOverrides({});
  const checkout = await startCheckoutBeforeExpiry();
  await stopRecovery(checkout, {
    status: 'needs_recovery',
    providerPaymentState: 'succeeded',
    providerStateCheckedAt: '2000-01-01T00:00:00.000Z',
  });
  const fullSubunits = Math.round(checkout.record.pricingSnapshot.netAmount * 100);
  fixture.setPaymentAmountOverrides({
    total_amount: fullSubunits,
    disputes: [{
      dispute_id: 'window_dispute_unbound',
      payment_id: 'payment_other_checkout',
      currency: 'USD',
      dispute_stage: 'dispute',
      dispute_status: 'dispute_expired',
      amount: String(checkout.record.pricingSnapshot.netAmount),
    }],
  });
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  clockShiftMs += 2 * 60 * 60_000;
  assert.equal((await cron()).status, 200);
  const unboundDoc = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(unboundDoc.providerPaymentState, 'succeeded');
  assert.equal(unboundDoc.providerReversalVerified, false);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
  assert.equal((await secondVisitor(checkout.payload)).status, 409);

  await stopRecovery(checkout, {
    status: 'needs_recovery',
    providerPaymentState: 'succeeded',
    providerStateCheckedAt: '2000-01-01T00:00:00.000Z',
  });
  fixture.setPaymentAmountOverrides({
    total_amount: fullSubunits,
    disputes: [{
      dispute_id: 'window_dispute',
      payment_id: `payment_${checkout.record.providerOrderId}`,
      currency: 'USD',
      dispute_stage: 'dispute',
      dispute_status: 'dispute_expired',
      amount: String(checkout.record.pricingSnapshot.netAmount),
    }],
  });
  clockShiftMs += 2 * 60 * 60_000;
  assert.equal((await cron()).status, 200);
  const disputedDoc = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(disputedDoc.providerPaymentState, 'disputed');
  assert.equal(disputedDoc.providerReversalVerified, true);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

test('the cron learns of a refund on a payment in owner review when the refund webhook never arrives', async () => {
  fixture.setPaymentAmountOverrides({});
  const checkout = await startCheckoutBeforeExpiry();
  await stopRecovery(checkout, {
    status: 'needs_recovery',
    providerRecoveryTerminal: true,
    providerPaymentState: 'succeeded',
    providerStateCheckedAt: '2000-01-01T00:00:00.000Z',
  });
  const closed = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(closed.providerPaymentState, 'succeeded');
  const { _id, _rev, _createdAt, _updatedAt, ...fields } = closed;
  for (let index = 0; index < 80; index += 1) {
    await fixture.commerce.create({
      ...fields,
      _id: `${_id}.filler.${index}`,
      status: 'abandoned',
      providerPaymentState: '',
      providerRecoveryTerminal: false,
      providerOrderId: `${fields.providerOrderId}_filler_${index}`,
      providerIdempotencyKey: `${fields.providerIdempotencyKey}_filler_${index}`,
      sessionScope: `${fields.sessionScope}:filler:${index}`,
      startClaimId: `${fields.startClaimId}.filler.${index}`,
      couponReservationId: '',
      bookingId: '',
      lateCaptureWatchUntil: '',
      reconciliationRecoveryTerminal: true,
      nextRecoveryAt: '9999-12-31T23:59:59.999Z',
    });
  }
  const fullSubunits = Math.round(checkout.record.pricingSnapshot.netAmount * 100);
  fixture.setPaymentAmountOverrides({
    total_amount: fullSubunits,
    refund_status: 'full',
    refunds: [
      {
        refund_id: `window_cron_ref_${checkout.record._id.slice(-12)}`,
        payment_id: `payment_${checkout.record.providerOrderId}`,
        amount: fullSubunits,
        currency: 'USD',
        status: 'succeeded',
      },
    ],
  });
  clockShiftMs += 2 * 60 * 60_000;
  assert.equal((await cron()).status, 200);
  const updated = await fixture.commerce.getDocument(checkout.record._id);
  assert.equal(updated.providerPaymentState, 'refunded');
  assert.equal(updated.providerReversalVerified, true);
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'expired');
  assert.equal((await secondVisitor(checkout.payload)).status, 200);
});

test('a late processing webhook cannot undo a recorded success on a payment that failed our checks', async () => {
  fixture.setPaymentAmountOverrides({ status: 'processing', total_amount: 1 });
  const checkout = await startCheckoutBeforeExpiry();
  await holdRunsOut(checkout);
  assert.equal((await cron()).status, 200);
  const paymentId = `payment_${checkout.record.providerOrderId}`;
  fixture.setPaymentAmountOverrides({ status: 'succeeded', total_amount: 1 });
  assert.equal(
    (await fixture.dodoWebhook(paymentId, 'payment.succeeded', `window_order_ok_${checkout.record._id}`)).status,
    409,
  );
  fixture.setPaymentAmountOverrides({ status: 'processing', total_amount: 1 });
  assert.equal(
    (await fixture.dodoWebhook(paymentId, 'payment.processing', `window_order_late_${checkout.record._id}`)).status,
    503,
  );
  assert.equal((await fixture.commerce.getDocument(checkout.record._id)).providerPaymentState, 'succeeded');
  await holdRunsOut(checkout, 25 * 60 * 60_000);
  assert.equal((await cron()).status, 200);
  assert.equal((await holdFor(checkout.payload)).phase, 'payment_pending');
});

for (const [name, change, shared] of [
  ['tombstone', (sql, id) => sql`update migration.source_documents set tombstoned = true where legacy_sanity_id = ${id}`],
  ['leave payment', (sql, id) => sql`update migration.source_documents set payload = jsonb_set(payload, '{phase}', '"active"'::jsonb) where legacy_sanity_id = ${id}`],
  ['change revision', (sql, id) => sql`update migration.source_documents set source_revision = 'unlocked' where legacy_sanity_id = ${id}`],
  ['change hash', (sql, id) => sql`update migration.source_documents set source_hash = ${'b'.repeat(64)} where legacy_sanity_id = ${id}`],
  ['change id', (sql, id) => sql`update migration.source_documents set legacy_sanity_id = ${`${id}.changed`} where legacy_sanity_id = ${id}`],
  ['delete', (sql, id) => sql`delete from migration.source_documents where legacy_sanity_id = ${id}`],
  ['use a shared lock', (sql, id) => sql`update migration.source_documents set payload = jsonb_set(payload, '{phase}', '"payment"'::jsonb) where legacy_sanity_id = ${id}`, true],
]) {
  test(`a payment hold document cannot ${name} without the exclusive commerce lock`, async () => {
    const { payload } = await startCheckoutBeforeExpiry();
    const id = payload.slotHoldId;
    const snapshot = async () => (await fixture.database.sql`
      select to_jsonb(source) as row from migration.source_documents source where legacy_sanity_id = ${id}`)[0]?.row;
    const before = await snapshot();
    assert.ok(before);
    try {
      await assert.rejects(fixture.database.sql.begin(async sql => {
        if (shared) await sql`select pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('cms-reference-integrity', 0))`;
        await change(sql, id);
        throw new Error('unlocked mutation succeeded');
      }), documentLockError);
    } finally {
      assert.deepEqual(await snapshot(), before);
    }
  });
}

test('the exclusive commerce lock permits deleting a payment hold document', async () => {
  const { payload } = await startCheckoutBeforeExpiry();
  await withCommerceLock(async sql => {
    const deleted = await sql`delete from migration.source_documents where legacy_sanity_id = ${payload.slotHoldId} returning legacy_sanity_id`;
    assert.equal(deleted.length, 1);
  });
});
