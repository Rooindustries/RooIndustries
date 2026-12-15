#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import postgres from "postgres";
import { freeTcpPort } from "./lib/free-tcp-port.mjs";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const pgBin =
  String(process.env.PG_BIN || "").trim() ||
  spawnSync(process.env.PG_CONFIG || "pg_config", ["--bindir"], { encoding: "utf8" }).stdout.trim();
const temporaryBase = process.env.ROO_JOB_DIR ? path.join(process.env.ROO_JOB_DIR, "tmp") : os.tmpdir();
const tempRoot = fs.mkdtempSync(path.join(temporaryBase, "roo-referral-integrity-"));
const dataDir = path.join(tempRoot, "pgdata");
const postgresHost = process.env.ROO_TEST_POSTGRES_HOST || "127.0.0.1";
const port = await freeTcpPort(postgresHost);

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", env: process.env, ...options });
  if (result.status !== 0) {
    throw new Error([`${command} ${args.join(" ")} failed`, result.stdout, result.stderr].filter(Boolean).join("\n"));
  }
  return result.stdout;
};

const digest = (value) => crypto.createHash("sha256").update(value).digest("hex");

let started = false;
let sql = null;
try {
  run(path.join(pgBin, "initdb"), ["-D", dataDir, "--auth=trust", "--no-locale", "--encoding=UTF8"]);
  fs.appendFileSync(path.join(dataDir, "pg_hba.conf"), "\nhost all all samehost trust\n");
  run(path.join(pgBin, "pg_ctl"), ["-D", dataDir, "-o", `-p ${port} -h ${postgresHost} -k ''`, "-w", "start"], {
    stdio: "ignore",
  });
  started = true;
  const psql = (args) =>
    run(path.join(pgBin, "psql"), ["-h", postgresHost, "-p", String(port), "-d", "postgres", "-v", "ON_ERROR_STOP=1", ...args]);
  psql(["-f", path.join(root, "scripts/fixtures/sanity-sql/platform-bootstrap.sql")]);
  psql(["-f", path.join(root, "supabase/migrations/20261128000000_expose_migration_history_to_service_role.sql")]);
  psql(["-c", "update migration.commerce_control set primary_backend='supabase', generation=1, starts_paused=false where singleton;"]);

  sql = postgres({ host: [postgresHost], port: [port], database: "postgres", max: 8, prepare: false });

  const sparseId = "referral.sparse-overlay";
  const sparsePassword = `$2b$12$${"s".repeat(53)}`;
  await sql`
    insert into migration.source_documents(
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      source_created_at, source_updated_at, backend_owner, cutover_generation
    ) values(
      ${sparseId}, 'referral', 'sparse-r1', ${"a".repeat(64)},
      ${sql.json({
        _id: sparseId,
        _type: "referral",
        _rev: "sparse-r1",
        creatorEmail: "sparse@example.com",
        creatorPassword: sparsePassword,
        registrationStatus: "active",
        paidTotal: 10,
        owedTotal: 25,
      })}::jsonb,
      '2026-07-20T00:00:00Z', '2026-07-20T00:00:00Z', 'supabase', 1
    )`;
  const sparseMutations = [
    { operation: "replace", id: sparseId, expected_revision: "sparse-r1", document: { _id: sparseId, _type: "referral", owedTotal: 75 } },
  ];
  const [sparseMutation] = await sql`
    select migration.roo_apply_commerce_document_mutations_unbounded(
      'referral-sparse-overlay',
      ${sql.json(sparseMutations)}::jsonb,
      1
    ) result`;
  assert.equal(sparseMutation.result.results[0].creatorEmail, "sparse@example.com");
  assert.equal(sparseMutation.result.results[0].creatorPassword, sparsePassword);
  assert.equal(sparseMutation.result.results[0].owedTotal, 75);

  const lifecycleUserId = "10000000-0000-4000-8000-000000000001";
  const lifecycleId = "referral.lifecycle";
  await sql`insert into auth.users(id) values(${lifecycleUserId}::uuid)`;
  const lifecycleDoc = {
    _id: lifecycleId,
    _type: "referral",
    creatorEmail: "lifecycle@example.com",
    registrationStatus: "pending_email",
    slug: { current: "lifecycle" },
  };
  await sql`
    insert into migration.source_documents(legacy_sanity_id, document_type, source_revision, source_hash, payload, backend_owner)
    values(${lifecycleId}, 'referral', 'lifecycle-r1', ${"b".repeat(64)}, ${sql.json(lifecycleDoc)}::jsonb, 'supabase')`;
  const creatorAccount = (registrationStatus, sourceRevision) => ({
    user_id: lifecycleUserId,
    primary_email: "lifecycle@example.com",
    display_name: "Lifecycle Creator",
    referral_code: "lifecycle",
    legacy_sanity_id: lifecycleId,
    source_revision: sourceRevision,
    source_hash: "b".repeat(64),
    registration_status: registrationStatus,
  });
  await sql`select public.roo_upsert_native_creator_account(${sql.json(creatorAccount("pending_email", "lifecycle-r1"))}::jsonb)`;
  await assert.rejects(
    sql`select public.roo_upsert_native_creator_account(${sql.json(creatorAccount("active", "lifecycle-r1"))}::jsonb)`,
    (error) => error.code === "PT409"
  );
  await sql`
    update migration.source_documents set source_revision='lifecycle-r2',
      payload=payload || '{"registrationStatus":"active","emailVerifiedAt":"2026-07-20T00:00:00.000Z"}'::jsonb
    where legacy_sanity_id=${lifecycleId}`;
  await sql`select public.roo_project_referral_account_shadow(array[${lifecycleId}])`;
  const [activeAccount] = await sql`
    select profile.status, creator.active creator_active
    from public.profiles profile join accounts.creator_profiles creator on creator.user_id=profile.user_id
    where profile.user_id=${lifecycleUserId}::uuid`;
  assert.deepEqual(activeAccount, { status: "active", creator_active: true });

  await sql`update public.profiles set status='disabled' where user_id=${lifecycleUserId}::uuid`;
  await sql`update accounts.creator_profiles set active=false where user_id=${lifecycleUserId}::uuid`;
  await sql`update migration.source_documents set source_revision='lifecycle-r3' where legacy_sanity_id=${lifecycleId}`;
  await sql`select public.roo_upsert_native_creator_account(${sql.json(creatorAccount("active", "lifecycle-r3"))}::jsonb)`;
  await sql`select public.roo_project_referral_account_shadow(array[${lifecycleId}])`;
  const [disabledAccount] = await sql`
    select profile.status, creator.active creator_active
    from public.profiles profile join accounts.creator_profiles creator on creator.user_id=profile.user_id
    where profile.user_id=${lifecycleUserId}::uuid`;
  assert.deepEqual(disabledAccount, { status: "disabled", creator_active: false });

  const emailId = "referral.stale-email";
  const token = "R".repeat(43);
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const emailMutations = [
    {
      operation: "create",
      document: {
        _id: emailId,
        _type: "referral",
        creatorEmail: "dispatch@example.com",
        registrationStatus: "pending_email",
        registrationVerificationTokenHash: digest(token),
        registrationVerificationExpiresAt: expiresAt,
      },
    },
  ];
  const [dispatch] = await sql`
    select public.roo_enqueue_referral_email_mutation(
      ${sql.json(emailMutations)}::jsonb,
      ${emailId}, 'registration_verification', 'dispatch@example.com', ${digest("dispatch@example.com")}, ${digest(token)},
      ${sql.json({ token, name: "Dispatch Fixture" })}::jsonb, ${expiresAt}::timestamptz
    ) result`;
  await sql`
    update migration.source_documents
    set source_revision='stale-r2', payload=payload || '{"registrationStatus":"active"}'::jsonb
    where legacy_sanity_id=${emailId}`;
  const [staleClaim] = await sql`select public.roo_claim_referral_email_dispatch(${dispatch.result.idempotency_key}, ${crypto.randomUUID()}::uuid, 120) result`;
  assert.equal(staleClaim.result.dead_letter, true);
  assert.equal(staleClaim.result.source_state_changed, true);

  const recoveryId = "referral.accounting-loss";
  const recoveryHash = "c".repeat(64);
  await sql`
    insert into migration.source_documents(legacy_sanity_id, document_type, source_revision, source_hash, payload, backend_owner)
    values(${recoveryId}, 'referral', 'loss-r1', ${recoveryHash},
      ${sql.json({ _id: recoveryId, _type: "referral", creatorEmail: "loss@example.com", registrationStatus: "active" })}::jsonb, 'supabase')`;
  const globalSeq = "9007199254740993";
  const outboxDocs = [
    {
      _id: recoveryId,
      _type: "referral",
      _rev: "loss-global-r1",
      creatorEmail: "loss@example.com",
      creatorPassword: sparsePassword,
      paidTotal: 10,
      owedTotal: 25,
    },
  ];
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into migration.document_mutation_mirror_outbox(
        sequence_no, event_key, document_ids, documents, canonical_hash, status, created_at, applied_at
      ) overriding system value values(
        ${globalSeq}::bigint, '20000000-0000-4000-8000-000000000001'::uuid, array[${recoveryId}],
        ${tx.json(outboxDocs)}::jsonb,
        ${"f".repeat(64)}, 'applied', '2026-07-20T01:00:00Z', '2026-07-20T01:00:01Z'
      )`;
  });
  const [snap] = await sql`select public.roo_referral_recovery_snapshot(${recoveryId}, 'global', ${globalSeq}::bigint) result`;
  assert.deepEqual(snap.result.accounting, { paidTotal: 10, owedTotal: 25 });
  assert.equal(JSON.stringify(snap.result).includes("creatorPassword"), false);
  const [candidates] = await sql`select public.roo_referral_accounting_loss_candidates() result`;
  assert.equal(candidates.result.find((c) => c.referral_id === recoveryId).unambiguous, true);

  const [mirrorState] = await sql`
    select public.roo_referral_mirror_domain_state(array[${recoveryId}]) result`;
  assert.deepEqual(mirrorState.result, [
    {
      referral_id: recoveryId,
      source_revision: "loss-r1",
      source_hash: recoveryHash,
      global_sequence: globalSeq,
      commerce_sequence: "0",
    },
  ]);
  await assert.rejects(
    sql`select public.roo_referral_mirror_domain_state(array[${recoveryId}, ${recoveryId}])`,
    (error) => error.code === "22023"
  );

  const [privileges] = await sql`
    select
      has_function_privilege('anon','public.roo_referral_recovery_snapshot(text,text,bigint)','execute') anon_snapshot,
      has_function_privilege('service_role','public.roo_referral_recovery_snapshot(text,text,bigint)','execute') service_snapshot,
      has_function_privilege('service_role','migration.referral_accounting_patch(jsonb)','execute') service_private_helper`;
  assert.deepEqual(privileges, { anon_snapshot: false, service_snapshot: true, service_private_helper: false });

  const [canonical] = await sql`
    select migration.canonical_business_document(${sql.json({
      _id: recoveryId,
      _type: "referral",
      _supabaseSequence: "99",
      creatorPassword: sparsePassword,
      owedTotal: 30,
    })}::jsonb) result`;
  assert.deepEqual(canonical.result, { _id: recoveryId, _type: "referral", owedTotal: 30 });

  await sql.end();
  sql = null;
  process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
} finally {
  if (sql) await sql.end({ timeout: 1 });
  if (started) {
    spawnSync(path.join(pgBin, "pg_ctl"), ["-D", dataDir, "-m", "fast", "-w", "stop"], { encoding: "utf8" });
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
