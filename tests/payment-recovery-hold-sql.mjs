import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, beforeEach, test } from 'node:test';
import { evaluate, parse } from 'groq-js';
import { createBookingContactFixture } from './fixtures/booking-contact.mjs';
import { RECOVERY_RECORDS_GROQ, RESUMABLE_WATCH_REASONS } from '../src/server/api/payment/lateCaptureRecovery.js';

let fixture;
before(async () => {
  fixture = await createBookingContactFixture({ artifactName: 'payment-recovery-hold-sql' });
});
beforeEach(() => {
  fixture.setPaymentAmountOverrides({});
  fixture.setCheckoutPaymentStarted(true);
  fixture.setProviderLookupFailure(false);
  fixture.setRequestHook(null);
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

const startCheckout = async () => {
  const payload = await fixture.hold();
  const started = await fixture.start(payload);
  assert.equal(started.status, 200, JSON.stringify(started));
  return { payload, started, record: await recordFor(started) };
};

const ageHoldPast24h = async (slotHoldId, hours = 25) => {
  const expiresAt = new Date(Date.now() - hours * 60 * 60_000).toISOString();
  await fixture.database.sql.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update migration.source_documents set payload = jsonb_set(payload, '{expiresAt}', to_jsonb(${expiresAt}::text)) where legacy_sanity_id = ${slotHoldId}`;
    await sql`update commerce.slot_holds set expires_at = ${expiresAt} where legacy_sanity_id = ${slotHoldId}`;
    await sql`update commerce.slot_claims set expires_at = ${expiresAt} where hold_id = (select id from commerce.slot_holds where legacy_sanity_id = ${slotHoldId})`;
  });
};

const cleanFencedState = async () => {
  await fixture.database.sql`delete from commerce.reconcile_hold_cleanup_blocks`;
  await fixture.database.sql`delete from commerce.reconcile_cleanup_runs`;
};

const seedPaymentDoc = async (id, overrides = {}) => {
  await fixture.commerce.create({
    _id: id,
    _type: 'paymentRecord',
    backendOwner: 'supabase',
    cutoverGeneration: 0,
    provider: 'dodo',
    status: 'needs_recovery',
    providerOrderId: `sess_${id.replace(/[^a-zA-Z0-9]/g, '_')}`,
    providerIdempotencyKey: `idem_${id.replace(/[^a-zA-Z0-9]/g, '_')}`,
    sessionScope: `scope:${id}`,
    startClaimId: `claim.${id}`,
    updatedAt: '2026-09-10T00:00:00.000Z',
    nextRecoveryAt: '2026-09-10T00:00:00.000Z',
    pricingSnapshot: { currency: 'USD', grossAmount: 29.95, netAmount: 29.95 },
    providerPublicData: { currency: 'USD', productId: 'pdt_fixture', environment: 'test_mode', taxInclusive: false },
    ...overrides,
  });
  return fixture.commerce.getDocument(id);
};

const runGroqRecovery = async (docs, { dodoEnabled, now }) => {
  const res = await evaluate(parse(RECOVERY_RECORDS_GROQ), {
    dataset: docs,
    params: {
      type: 'paymentRecord',
      terminalCurrencyReasons: ['payment_currency_mismatch', 'payment_currency_invalid'],
      resumableWatchReasons: RESUMABLE_WATCH_REASONS,
      dodoEnabled,
      statuses: ['started', 'captured_client', 'captured_webhook', 'finalizing', 'email_partial', 'needs_recovery'],
      emailPartialStatus: 'email_partial',
      bookedStatus: 'booked',
      abandonedStatus: 'abandoned',
      now,
    },
  });
  return (await res.get()).map((d) => d._id);
};

test('SQL-vs-GROQ >50-row ID parity and Dodo-disabled filtering match', async () => {
  await cleanFencedState();
  const now = '2026-09-10T12:00:00.000Z';
  for (let i = 0; i < 55; i += 1) {
    await seedPaymentDoc(`paymentRecord.parity.ord.${String(i).padStart(3, '0')}`, {
      provider: i % 3 === 0 ? 'paypal' : 'dodo',
      status: 'needs_recovery',
      nextRecoveryAt: i % 5 === 0 ? '' : `2026-09-10T0${i % 9}:00:00.000Z`,
      updatedAt: `2026-09-10T00:${String(i).padStart(2, '0')}:00.000Z`,
    });
  }
  const hiId = 'paymentRecord.parity.ex_cleanup';
  const liveId = 'paymentRecord.parity.ex_live';
  await seedPaymentDoc(hiId, {
    status: 'failed',
    reconciliationRecoveryTerminal: true,
    resourceReleasePending: true,
    recoveryFailureCount: 12,
    providerPaymentState: 'failed',
    nextRecoveryAt: '2026-09-10T01:30:00.000Z',
  });
  await seedPaymentDoc(liveId, {
    status: 'needs_recovery',
    reconciliationRecoveryTerminal: true,
    providerPaymentState: 'processing',
    nextRecoveryAt: '9999-12-31T23:59:59.999Z',
  });

  const allDocs = (
    await fixture.database.sql`select payload from migration.source_documents where document_type = 'paymentRecord' and not tombstoned`
  ).map((r) => r.payload);
  for (const dodoEnabled of [true, false]) {
    const [{ rows: sqlRows }] = await fixture.database.sql`
      select public.roo_fetch_recovery_payment_documents(
        'supabase', array['started','captured_client','captured_webhook','finalizing','email_partial','needs_recovery'],
        'refunded', 'booked', 'abandoned', ${now}::timestamptz, 50, ${dodoEnabled}, null
      ) as rows`;
    const sqlIds = (sqlRows || []).map((r) => r._id);
    assert.deepEqual(sqlIds, await runGroqRecovery(allDocs, { dodoEnabled, now }));
    assert.equal(sqlIds.includes(hiId), true);
    assert.equal(sqlIds.includes(liveId), dodoEnabled);
  }
  await fixture.database.sql`delete from commerce.payment_records where legacy_sanity_id like 'paymentRecord.parity.%'`;
  await fixture.database.sql`delete from migration.source_documents where legacy_sanity_id like 'paymentRecord.parity.%'`;
});

test('exhaustion backstop, fenced blocks, SIGKILL run timeout, and expired-lease refusal protect holds', async () => {
  await cleanFencedState();
  const exhausted = await startCheckout();
  await fixture.commerce
    .patch(exhausted.record._id)
    .set({
      status: 'needs_recovery',
      resourceReleasePending: true,
      reconciliationRecoveryTerminal: true,
      recoveryFailureCount: 12,
      recoveryReason: 'resource_release_exhausted',
      providerPaymentState: 'unknown',
      nextRecoveryAt: '2099-01-01T00:00:00.000Z',
    })
    .commit();
  await ageHoldPast24h(exhausted.payload.slotHoldId, 26);
  const [{ res: backstop }] = await fixture.database.sql`select public.roo_cleanup_expired_supabase_holds(0, 100) as res`;
  assert.equal(backstop.expired_holds, 0);
  assert.equal((await holdFor(exhausted.payload)).phase, 'payment_pending');

  const blocked = await startCheckout();
  await ageHoldPast24h(blocked.payload.slotHoldId, 26);
  const workerCode = `
    import postgres from 'postgres';
    const sql = postgres({ host: ${JSON.stringify(fixture.database.host)}, port: ${fixture.database.pgPort}, database: 'postgres', max: 2, prepare: false });
    const [{ r }] = await sql\`select public.roo_start_reconcile_cleanup_run(1) as r\`;
    await sql\`select public.roo_fetch_recovery_payment_documents('supabase', array['started','needs_recovery'], 'refunded', 'booked', 'abandoned', now(), 50, true, \${r.run_id}::uuid)\`;
    process.send({ runId: r.run_id });
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const msg = await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Worker exited early: ${code}`)));
  });
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  await fixture.database.sql`update commerce.reconcile_cleanup_runs set lease_expires_at = clock_timestamp() - interval '5 seconds' where run_id = ${msg.runId}::uuid`;
  await fixture.database.sql`select public.roo_cleanup_expired_supabase_holds(0, 100)`;
  const [timedOut] = await fixture.database.sql`select state, fenced_seq from commerce.reconcile_cleanup_runs where run_id = ${msg.runId}::uuid`;
  assert.equal(timedOut.state, 'timed_out');
  assert.ok(timedOut.fenced_seq);
  assert.equal((await holdFor(blocked.payload)).phase, 'payment_pending');
  const [{ cl: refusedClear }] =
    await fixture.database.sql`select public.roo_clear_reconcile_cleanup_block(${msg.runId}::uuid, ${blocked.record._id}, true) as cl`;
  assert.equal(refusedClear.ok, false);
  assert.equal(refusedClear.reason, 'run_not_active');
  await fixture.database.sql`delete from commerce.reconcile_hold_cleanup_blocks where payment_record_id = ${blocked.record._id}`;
  const [{ res: clearedBlocked }] =
    await fixture.database.sql`select public.roo_cleanup_expired_supabase_holds(0, 100) as res`;
  assert.equal(clearedBlocked.expired_holds, 1);
  assert.equal((await holdFor(blocked.payload)).phase, 'expired');
});

test('advisory lock, row lock, and post-lock barrier recheck protect payment holds', async () => {
  await cleanFencedState();
  const c1 = await startCheckout();
  await fixture.commerce
    .patch(c1.record._id)
    .set({
      status: 'failed',
      providerPaymentState: 'failed',
      reconciliationRecoveryTerminal: true,
      providerRecoveryTerminal: true,
      nextRecoveryAt: '9999-12-31T23:59:59.999Z',
    })
    .commit();
  await ageHoldPast24h(c1.payload.slotHoldId, 26);

  let releaseAdvisory;
  const advHeld = new Promise((resolve) => {
    releaseAdvisory = resolve;
  });
  let advAcquired;
  const advReady = new Promise((resolve) => {
    advAcquired = resolve;
  });
  const txAdv = fixture.database.sql.begin(async (sql) => {
    await sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cms-reference-integrity', 0))`;
    advAcquired();
    await advHeld;
    await sql`update migration.source_documents set payload = jsonb_set(payload, '{providerPaymentState}', '"succeeded"'::jsonb) where legacy_sanity_id = ${c1.record._id}`;
  });
  await advReady;
  const cleanup1Promise = fixture.database.sql`select public.roo_cleanup_expired_supabase_holds(0, 100) as res`.execute();
  try {
    const deadline = Date.now() + 5000;
    let waiting = false;
    while (Date.now() < deadline) {
      const waiters = await fixture.database.sql`
        select pid from pg_stat_activity
        where wait_event_type = 'Lock' and wait_event = 'advisory'
          and query like '%roo_cleanup_expired_supabase_holds%'`;
      if (waiters.length > 0) {
        waiting = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(waiting, true);
  } finally {
    releaseAdvisory();
    await Promise.allSettled([txAdv, cleanup1Promise]);
  }
  await txAdv;
  const [{ res: r1 }] = await cleanup1Promise;
  assert.equal(r1.expired_holds, 0);
  assert.equal((await holdFor(c1.payload)).phase, 'payment_pending');

  const c2a = await startCheckout();
  const c2b = await startCheckout();
  for (const cx of [c2a, c2b]) {
    await fixture.commerce
      .patch(cx.record._id)
      .set({
        status: 'failed',
        providerPaymentState: 'failed',
        reconciliationRecoveryTerminal: true,
        providerRecoveryTerminal: true,
        nextRecoveryAt: '9999-12-31T23:59:59.999Z',
      })
      .commit();
  }
  await ageHoldPast24h(c2a.payload.slotHoldId, 27);
  await ageHoldPast24h(c2b.payload.slotHoldId, 26);
  await fixture.database.sql.unsafe(`
    create or replace function migration.test_barrier_promote_second_payment()
    returns trigger language plpgsql as $$
    begin
      if new.legacy_sanity_id = '${c2a.payload.slotHoldId}' and new.payload->>'phase' = 'expired' then
        update migration.source_documents
        set payload = jsonb_set(payload, '{providerPaymentState}', '"succeeded"'::jsonb)
        where legacy_sanity_id = '${c2b.record._id}';
      end if;
      return new;
    end;
    $$;
    drop trigger if exists trg_test_barrier_promote on migration.source_documents;
    create trigger trg_test_barrier_promote before update on migration.source_documents
    for each row execute function migration.test_barrier_promote_second_payment();
  `);
  try {
    const [{ res: r3 }] = await fixture.database.sql`select public.roo_cleanup_expired_supabase_holds(0, 100) as res`;
    assert.equal(r3.expired_holds, 1);
    assert.equal((await holdFor(c2a.payload)).phase, 'expired');
    assert.equal((await holdFor(c2b.payload)).phase, 'payment_pending');
  } finally {
    await fixture.database.sql.unsafe(`
      drop trigger if exists trg_test_barrier_promote on migration.source_documents;
      drop function if exists migration.test_barrier_promote_second_payment();
    `);
  }
  assert.equal((await cron()).status, 200);
});
