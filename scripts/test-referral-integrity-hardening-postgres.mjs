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
const pgBin = String(process.env.PG_BIN || "").trim() || spawnSync(
  process.env.PG_CONFIG || "pg_config",
  ["--bindir"],
  { encoding: "utf8" }
).stdout.trim();
// Honours a job-scoped scratch root when the runner sets one, so a sandboxed
// build writes its throwaway cluster inside its own workspace instead of /tmp.
const temporaryBase = process.env.ROO_JOB_DIR
  ? path.join(process.env.ROO_JOB_DIR, "tmp")
  : os.tmpdir();
const tempRoot = fs.mkdtempSync(
  path.join(temporaryBase, "roo-referral-integrity-")
);
const dataDir = path.join(tempRoot, "pgdata");
const postgresHost = process.env.ROO_TEST_POSTGRES_HOST || "127.0.0.1";
const port = await freeTcpPort(postgresHost);

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: process.env,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      [`${command} ${args.join(" ")} failed`, result.stdout, result.stderr]
        .filter(Boolean)
        .join("\n")
    );
  }
  return result.stdout;
};

const bootstrapPath = path.join(root, "scripts/fixtures/sanity-sql/platform-bootstrap.sql");
const migrationFiles = [
  "20261128000000_expose_migration_history_to_service_role.sql",
];

const digest = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

let started = false;
let sql = null;
try {
  run(path.join(pgBin, "initdb"), [
    "-D",
    dataDir,
    "--auth=trust",
    "--no-locale",
    "--encoding=UTF8",
  ]);
  fs.appendFileSync(path.join(dataDir, "pg_hba.conf"), "\nhost all all samehost trust\n");
  run(
    path.join(pgBin, "pg_ctl"),
    ["-D", dataDir, "-o", `-p ${port} -h ${postgresHost} -k ''`, "-w", "start"],
    { stdio: "ignore" }
  );
  started = true;
  const psql = (args) =>
    run(path.join(pgBin, "psql"), [
      "-h",
      postgresHost,
      "-p",
      String(port),
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ]);
  psql(["-f", bootstrapPath]);
  for (const file of migrationFiles) {
    psql(["-f", path.join(root, "supabase/migrations", file)]);
  }
  psql(["-c", "update migration.commerce_control set primary_backend='supabase', generation=1, starts_paused=false where singleton;"]);

  sql = postgres({
    host: [postgresHost],
    port: [port],
    database: "postgres",
    max: 8,
    prepare: false,
  });

  const sparseReferralId = "referral.sparse-overlay";
  const sparsePassword = `$2b$12$${"s".repeat(53)}`;
  const sparsePayload = {
    _id: sparseReferralId,
    _type: "referral",
    _rev: "sparse-r1",
    _createdAt: "2026-07-20T00:00:00.000Z",
    _updatedAt: "2026-07-20T00:00:00.000Z",
    creatorEmail: "sparse@example.com",
    creatorPassword: sparsePassword,
    registrationStatus: "active",
    customAgreement: { tier: "ambassador" },
    paidTotal: 10,
    owedTotal: 25,
  };
  await sql`
    insert into migration.source_documents(
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      source_created_at, source_updated_at, backend_owner, cutover_generation
    ) values(
      ${sparseReferralId}, 'referral', 'sparse-r1', ${"a".repeat(64)},
      ${sql.json(sparsePayload)}::jsonb,
      '2026-07-20T00:00:00Z', '2026-07-20T00:00:00Z', 'supabase', 1
    )
  `;
  const [sparseMutation] = await sql`
    select migration.roo_apply_commerce_document_mutations_unbounded(
      'referral-sparse-overlay',
      ${sql.json([
        {
          operation: "replace",
          id: sparseReferralId,
          expected_revision: "sparse-r1",
          document: {
            _id: sparseReferralId,
            _type: "referral",
            owedTotal: 75,
          },
        },
      ])}::jsonb,
      1
    ) result
  `;
  assert.equal(sparseMutation.result.results[0].creatorEmail, "sparse@example.com");
  assert.equal(sparseMutation.result.results[0].creatorPassword, sparsePassword);
  assert.equal(sparseMutation.result.results[0].registrationStatus, "active");
  assert.equal(sparseMutation.result.results[0].paidTotal, 10);
  assert.equal(sparseMutation.result.results[0].owedTotal, 75);
  assert.deepEqual(sparseMutation.result.results[0].customAgreement, {
    tier: "ambassador",
  });
  const [sparseSource] = await sql`
    select
      payload->>'creatorEmail' creator_email,
      payload->>'creatorPassword' creator_password,
      payload->>'registrationStatus' registration_status,
      payload->>'paidTotal' paid_total,
      payload->>'owedTotal' owed_total,
      payload->'customAgreement' custom_agreement
    from migration.source_documents
    where legacy_sanity_id=${sparseReferralId}
  `;
  assert.deepEqual(sparseSource, {
    creator_email: "sparse@example.com",
    creator_password: sparsePassword,
    registration_status: "active",
    paid_total: "10",
    owed_total: "75",
    custom_agreement: { tier: "ambassador" },
  });

  const lifecycleUserId = "10000000-0000-4000-8000-000000000001";
  const lifecycleReferralId = "referral.lifecycle";
  const lifecycleEmail = "lifecycle@example.com";
  const lifecycleSourceHash = "b".repeat(64);
  await sql`insert into auth.users(id) values(${lifecycleUserId}::uuid)`;
  await sql`
    insert into migration.source_documents(
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      backend_owner
    ) values(
      ${lifecycleReferralId}, 'referral', 'lifecycle-r1', ${lifecycleSourceHash},
      ${sql.json({
        _id: lifecycleReferralId,
        _type: "referral",
        creatorEmail: lifecycleEmail,
        registrationStatus: "pending_email",
        slug: { current: "lifecycle" },
      })}::jsonb,
      'supabase'
    )
  `;
  const creatorAccount = (registrationStatus, sourceRevision) => ({
    user_id: lifecycleUserId,
    primary_email: lifecycleEmail,
    display_name: "Lifecycle Creator",
    referral_code: "lifecycle",
    legacy_sanity_id: lifecycleReferralId,
    source_revision: sourceRevision,
    source_hash: lifecycleSourceHash,
    registration_status: registrationStatus,
  });
  await sql`
    select public.roo_upsert_native_creator_account(
      ${sql.json(creatorAccount("pending_email", "lifecycle-r1"))}::jsonb
    )
  `;
  const [pendingAccount] = await sql`
    select
      profile.status,
      creator.active creator_active,
      bool_and(alias.verified) aliases_verified,
      identity.email_verified
    from public.profiles profile
    join accounts.creator_profiles creator on creator.user_id=profile.user_id
    join accounts.login_aliases alias on alias.user_id=profile.user_id
    join accounts.identity_links identity on identity.user_id=profile.user_id
    where profile.user_id=${lifecycleUserId}::uuid
    group by profile.status, creator.active, identity.email_verified
  `;
  assert.deepEqual(pendingAccount, {
    status: "pending",
    creator_active: false,
    aliases_verified: false,
    email_verified: false,
  });
  await assert.rejects(
    sql`
      select public.roo_upsert_native_creator_account(
        ${sql.json(creatorAccount("active", "lifecycle-r1"))}::jsonb
      )
    `,
    (error) => error.code === "PT409"
  );

  await sql`
    update migration.source_documents
    set source_revision='lifecycle-r2',
        payload=payload || ${sql.json({
          registrationStatus: "active",
          emailVerifiedAt: "2026-07-20T00:00:00.000Z",
        })}::jsonb
    where legacy_sanity_id=${lifecycleReferralId}
  `;
  await sql`
    select public.roo_project_referral_account_shadow(array[${lifecycleReferralId}])
  `;
  const [activeAccount] = await sql`
    select
      profile.status,
      creator.active creator_active,
      bool_and(alias.verified) aliases_verified,
      identity.email_verified
    from public.profiles profile
    join accounts.creator_profiles creator on creator.user_id=profile.user_id
    join accounts.login_aliases alias on alias.user_id=profile.user_id
    join accounts.identity_links identity on identity.user_id=profile.user_id
    where profile.user_id=${lifecycleUserId}::uuid
    group by profile.status, creator.active, identity.email_verified
  `;
  assert.deepEqual(activeAccount, {
    status: "active",
    creator_active: true,
    aliases_verified: true,
    email_verified: true,
  });

  await sql`
    update public.profiles set status='disabled'
    where user_id=${lifecycleUserId}::uuid
  `;
  await sql`
    update accounts.creator_profiles set active=false
    where user_id=${lifecycleUserId}::uuid
  `;
  await sql`
    update migration.source_documents
    set source_revision='lifecycle-r3'
    where legacy_sanity_id=${lifecycleReferralId}
  `;
  await sql`
    select public.roo_upsert_native_creator_account(
      ${sql.json(creatorAccount("active", "lifecycle-r3"))}::jsonb
    )
  `;
  await sql`select public.roo_project_referral_account_shadow(array[${lifecycleReferralId}])`;
  const [disabledAccount] = await sql`
    select profile.status, creator.active creator_active
    from public.profiles profile
    join accounts.creator_profiles creator on creator.user_id=profile.user_id
    where profile.user_id=${lifecycleUserId}::uuid
  `;
  assert.deepEqual(disabledAccount, {
    status: "disabled",
    creator_active: false,
  });

  const emailReferralId = "referral.stale-email";
  const email = "dispatch@example.com";
  const token = "R".repeat(43);
  const tokenHash = digest(token);
  const emailHash = digest(email);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const emailDocument = {
    _id: emailReferralId,
    _type: "referral",
    creatorEmail: email,
    registrationStatus: "pending_email",
    registrationVerificationTokenHash: tokenHash,
    registrationVerificationExpiresAt: expiresAt,
  };
  const [dispatch] = await sql`
    select public.roo_enqueue_referral_email_mutation(
      ${sql.json([{ operation: "create", document: emailDocument }])}::jsonb,
      ${emailReferralId},
      'registration_verification',
      ${email},
      ${emailHash},
      ${tokenHash},
      ${sql.json({ token, name: "Dispatch Fixture" })}::jsonb,
      ${expiresAt}::timestamptz
    ) result
  `;
  await sql`
    update migration.source_documents
    set source_revision='stale-email-r2',
        payload=payload || '{"registrationStatus":"active"}'::jsonb
    where legacy_sanity_id=${emailReferralId}
  `;
  const [staleClaim] = await sql`
    select public.roo_claim_referral_email_dispatch(
      ${dispatch.result.idempotency_key},
      ${crypto.randomUUID()}::uuid,
      120
    ) result
  `;
  assert.equal(staleClaim.result.claimed, false);
  assert.equal(staleClaim.result.dead_letter, true);
  assert.equal(staleClaim.result.source_state_changed, true);
  const [staleDispatch] = await sql`
    select status, last_error_code, delivery_payload ? 'token' has_token
    from accounts.referral_email_dispatches
    where idempotency_key=${dispatch.result.idempotency_key}
  `;
  assert.deepEqual(staleDispatch, {
    status: "dead_letter",
    last_error_code: "source_state_changed",
    has_token: false,
  });
  const [staleRequeue] = await sql`
    select public.roo_requeue_referral_email_dispatch(
      ${emailReferralId},
      'registration_verification'
    ) result
  `;
  assert.equal(staleRequeue.result.requeued, false);
  assert.equal(
    staleRequeue.result.recovery_blocked_reason,
    "source_registration_not_pending"
  );

  const recoveryReferralId = "referral.accounting-loss";
  const recoveryHash = "c".repeat(64);
  await sql`
    insert into migration.source_documents(
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      backend_owner
    ) values(
      ${recoveryReferralId}, 'referral', 'loss-current-r1', ${recoveryHash},
      ${sql.json({
        _id: recoveryReferralId,
        _type: "referral",
        creatorEmail: "loss@example.com",
        registrationStatus: "active",
      })}::jsonb,
      'supabase'
    )
  `;
  const globalSequence = "9007199254740993";
  const commerceSequence = "9007199254740994";
  const globalEventKey = "20000000-0000-4000-8000-000000000001";
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into migration.document_mutation_mirror_outbox(
        sequence_no, event_key, document_ids, documents, canonical_hash, status, created_at, applied_at
      ) overriding system value values(
        ${globalSequence}::bigint,
        ${globalEventKey}::uuid,
        array[${recoveryReferralId}],
        ${tx.json([
          {
            _id: recoveryReferralId,
            _type: "referral",
            _rev: "loss-global-r1",
            creatorEmail: "loss@example.com",
            creatorPassword: `$2b$12$${"p".repeat(53)}`,
            paidTotal: 10,
            owedTotal: 25,
          },
        ])}::jsonb,
        ${"f".repeat(64)},
        'applied',
        '2026-07-20T01:00:00Z',
        '2026-07-20T01:00:01Z'
      )
    `;
  });
  const [snapshot] = await sql`
    select public.roo_referral_recovery_snapshot(
      ${recoveryReferralId}, 'global', ${globalSequence}::bigint
    ) result
  `;
  assert.equal(snapshot.result.sequence_no, globalSequence);
  assert.equal(snapshot.result.source_revision, "loss-global-r1");
  assert.deepEqual(snapshot.result.accounting, { paidTotal: 10, owedTotal: 25 });
  assert.deepEqual(snapshot.result.accounting_keys, ["owedTotal", "paidTotal"]);
  assert.match(snapshot.result.accounting_digest, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(snapshot.result).includes("creatorPassword"), false);
  assert.equal(JSON.stringify(snapshot.result).includes("loss@example.com"), false);

  const [unambiguousCandidates] =
    await sql`select public.roo_referral_accounting_loss_candidates() result`;
  const initialCandidate = unambiguousCandidates.result.find(
    (candidate) => candidate.referral_id === recoveryReferralId
  );
  assert.equal(initialCandidate.suggested_sequence_no, globalSequence);
  assert.deepEqual(initialCandidate.missing_accounting_keys, [
    "owedTotal",
    "paidTotal",
  ]);
  assert.equal(initialCandidate.later_accounting_change_count, 0);
  assert.equal(initialCandidate.unambiguous, true);

  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into migration.commerce_mirror_outbox(
        sequence_no, command_id, event_key, document_ids, documents, deleted_ids,
        canonical_hash, cutover_generation, status, created_at, mirrored_at
      ) overriding system value values(
        ${commerceSequence}::bigint,
        'recovery-commerce-event',
        ${`commerce-mirror:${"d".repeat(64)}`},
        array[${recoveryReferralId}],
        ${tx.json([
          {
            _id: recoveryReferralId,
            _type: "referral",
            _rev: "loss-commerce-r2",
            owedTotal: 30,
          },
        ])}::jsonb,
        '{}'::text[],
        ${"e".repeat(64)},
        1,
        'mirrored',
        '2026-07-20T02:00:00Z',
        '2026-07-20T02:00:01Z'
      )
    `;
  });
  const [ambiguousCandidates] =
    await sql`select public.roo_referral_accounting_loss_candidates() result`;
  const ambiguousCandidate = ambiguousCandidates.result.find(
    (candidate) => candidate.referral_id === recoveryReferralId
  );
  assert.equal(ambiguousCandidate.suggested_sequence_no, globalSequence);
  assert.equal(ambiguousCandidate.later_accounting_change_count, 1);
  assert.equal(ambiguousCandidate.unambiguous, false);

  const [mirrorState] = await sql`
    select public.roo_referral_mirror_domain_state(
      array[${recoveryReferralId}]
    ) result
  `;
  assert.deepEqual(mirrorState.result, [
    {
      referral_id: recoveryReferralId,
      source_revision: "loss-current-r1",
      source_hash: recoveryHash,
      global_sequence: globalSequence,
      commerce_sequence: commerceSequence,
    },
  ]);
  await assert.rejects(
    sql`
      select public.roo_referral_mirror_domain_state(
        array[${recoveryReferralId}, ${recoveryReferralId}]
      )
    `,
    (error) => error.code === "22023"
  );
  await assert.rejects(
    sql`
      select public.roo_referral_recovery_snapshot(
        'invalid-referral-id', 'global', 1
      )
    `,
    (error) => error.code === "22023"
  );

  await sql`
    insert into migration.source_documents(
      legacy_sanity_id, document_type, source_revision, source_hash, payload,
      backend_owner
    )
    select
      format('referral.limit_%s', lpad(value::text, 3, '0')),
      'referral',
      format('limit-r%s', value),
      repeat('f', 64),
      jsonb_build_object(
        '_id', format('referral.limit_%s', lpad(value::text, 3, '0')),
        '_type', 'referral'
      ),
      'supabase'
    from generate_series(1, 501) value
  `;
  await assert.rejects(
    sql`select public.roo_referral_mirror_domain_state(null::text[])`,
    (error) => error.code === "54000"
  );

  const [privileges] = await sql`
    select
      has_function_privilege(
        'anon',
        'public.roo_referral_recovery_snapshot(text,text,bigint)',
        'execute'
      ) anon_snapshot,
      has_function_privilege(
        'authenticated',
        'public.roo_referral_accounting_loss_candidates()',
        'execute'
      ) authenticated_candidates,
      has_function_privilege(
        'service_role',
        'public.roo_referral_recovery_snapshot(text,text,bigint)',
        'execute'
      ) service_snapshot,
      has_function_privilege(
        'service_role',
        'public.roo_referral_accounting_loss_candidates()',
        'execute'
      ) service_candidates,
      has_function_privilege(
        'service_role',
        'public.roo_referral_mirror_domain_state(text[])',
        'execute'
      ) service_mirror_state,
      has_function_privilege(
        'service_role',
        'migration.referral_accounting_patch(jsonb)',
        'execute'
      ) service_private_helper
  `;
  assert.deepEqual(privileges, {
    anon_snapshot: false,
    authenticated_candidates: false,
    service_snapshot: true,
    service_candidates: true,
    service_mirror_state: true,
    service_private_helper: false,
  });

  const [canonical] = await sql`
    select migration.canonical_business_document(
      ${sql.json({
        _id: recoveryReferralId,
        _type: "referral",
        _supabaseSequence: "99",
        _supabaseSequences: { global: "7", commerce: "8" },
        _supabaseRevision: "transport-r1",
        creatorPassword: sparsePassword,
        registrationVerificationTokenHash: "f".repeat(64),
        owedTotal: 30,
      })}::jsonb
    ) result
  `;
  assert.deepEqual(canonical.result, {
    _id: recoveryReferralId,
    _type: "referral",
    owedTotal: 30,
  });

  await sql.end();
  sql = null;
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        postgres: run(path.join(pgBin, "postgres"), ["--version"]).trim(),
        migrations: migrationFiles,
        checks: 30,
      },
      null,
      2
    )}\n`
  );
} finally {
  if (sql) await sql.end({ timeout: 1 });
  if (started) {
    spawnSync(
      path.join(pgBin, "pg_ctl"),
      ["-D", dataDir, "-m", "fast", "-w", "stop"],
      { encoding: "utf8" }
    );
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
