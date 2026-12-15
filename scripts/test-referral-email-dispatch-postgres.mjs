#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import postgres from "postgres";
import {
  buildReferralEmailIdempotencyKey,
  deliverReferralEmailDispatch,
  enqueueReferralEmailMutation,
} from "../src/server/api/ref/referralEmailDispatches.js";
import { freeTcpPort } from "./lib/free-tcp-port.mjs";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const pgBin =
  String(process.env.PG_BIN || "").trim() ||
  spawnSync(process.env.PG_CONFIG || "pg_config", ["--bindir"], { encoding: "utf8" }).stdout.trim();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "roo-referral-email-"));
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
    throw new Error([`${command} ${args.join(" ")} failed`, result.stdout, result.stderr].filter(Boolean).join("\n"));
  }
  return result.stdout;
};

let started = false;
let sql = null;
try {
  run(path.join(pgBin, "initdb"), ["-D", dataDir, "--auth=trust", "--no-locale", "--encoding=UTF8"]);
  fs.appendFileSync(path.join(dataDir, "pg_hba.conf"), "\nhost all all samehost trust\n");
  run(path.join(pgBin, "pg_ctl"), ["-D", dataDir, "-o", `-p ${port} -h ${postgresHost} -k ''`, "-w", "start"], {
    stdio: "ignore",
  });
  started = true;
  for (const sqlFile of [
    "scripts/fixtures/sanity-sql/platform-bootstrap.sql",
    "supabase/migrations/20261128000000_expose_migration_history_to_service_role.sql",
  ]) {
    run(path.join(pgBin, "psql"), [
      "-h",
      postgresHost,
      "-p",
      String(port),
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      path.join(root, sqlFile),
    ]);
  }

  sql = postgres({ host: [postgresHost], port: [port], database: "postgres", max: 8, prepare: false });
  const rpc = async (name, params) => {
    try {
      let rows;
      if (name === "roo_enqueue_referral_email_mutation") {
        rows = await sql`select public.roo_enqueue_referral_email_mutation(
          ${sql.json(params.p_mutations)}, ${params.p_referral_id}, ${params.p_dispatch_kind},
          ${params.p_recipient_email}, ${params.p_recipient_hash}, ${params.p_token_hash},
          ${sql.json(params.p_delivery_payload)}, ${params.p_expires_at}
        ) result`;
      } else if (name === "roo_claim_referral_email_dispatch") {
        rows = await sql`select public.roo_claim_referral_email_dispatch(
          ${params.p_idempotency_key}, ${params.p_lease_id}, ${params.p_lease_seconds}
        ) result`;
      } else if (name === "roo_claim_referral_email_dispatches") {
        rows = await sql`select public.roo_claim_referral_email_dispatches(
          ${params.p_lease_id}, ${params.p_limit}, ${params.p_lease_seconds}
        ) result`;
      } else if (name === "roo_complete_referral_email_dispatch") {
        rows = await sql`select public.roo_complete_referral_email_dispatch(
          ${params.p_idempotency_key}, ${params.p_lease_id}, ${params.p_success},
          ${params.p_provider_message_id}, ${params.p_error_code}, ${params.p_retry_delay_seconds}
        ) result`;
      } else if (name === "roo_requeue_referral_email_dispatch") {
        rows = await sql`select public.roo_requeue_referral_email_dispatch(
          ${params.p_referral_id}, ${params.p_dispatch_kind}
        ) result`;
      } else if (name === "roo_referral_email_readiness") {
        rows = await sql`select public.roo_referral_email_readiness() result`;
      } else {
        throw new Error(`Unexpected RPC ${name}`);
      }
      return { data: rows[0]?.result ?? null, error: null };
    } catch (error) {
      return { data: null, error: { code: error.code || "fixture_error", status: 500 } };
    }
  };
  const adminClient = { rpc };
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const registrationToken = "R".repeat(43);
  const registrationTokenHash = crypto.createHash("sha256").update(registrationToken).digest("hex");
  const registrationMutations = [
    { _id: "referralIdentityClaim.email.fixture", _type: "referralIdentityClaim" },
    { _id: "referralIdentityClaim.slug.fixture", _type: "referralIdentityClaim" },
    {
      _id: "referral.fixture",
      _type: "referral",
      name: "Fixture Creator",
      creatorEmail: "fixture@example.com",
      slug: { current: "fixture" },
      registrationStatus: "pending_email",
      registrationVerificationTokenHash: registrationTokenHash,
      registrationVerificationExpiresAt: expiresAt,
    },
  ].map((document) => ({ operation: "create", document }));

  const registration = await enqueueReferralEmailMutation({
    mutations: registrationMutations,
    referralId: "referral.fixture",
    dispatchKind: "registration_verification",
    recipientEmail: "fixture@example.com",
    token: registrationToken,
    name: "Fixture Creator",
    expiresAt,
    adminClient,
  });
  assert.equal(
    registration.idempotency_key,
    buildReferralEmailIdempotencyKey({
      dispatchKind: "registration_verification",
      referralId: "referral.fixture",
      recipientEmail: "fixture@example.com",
      token: registrationToken,
    })
  );
  const replay = await enqueueReferralEmailMutation({
    mutations: registrationMutations,
    referralId: "referral.fixture",
    dispatchKind: "registration_verification",
    recipientEmail: "fixture@example.com",
    token: registrationToken,
    name: "Fixture Creator",
    expiresAt,
    adminClient,
  });
  assert.equal(replay.idempotency_key, registration.idempotency_key);
  assert.equal(replay.replayed, true);

  const rollbackResult = await rpc("roo_enqueue_referral_email_mutation", {
    p_mutations: [{ operation: "unsupported", id: "broken" }],
    p_referral_id: "referral.rollback",
    p_dispatch_kind: "registration_verification",
    p_recipient_email: "rollback@example.com",
    p_recipient_hash: crypto.createHash("sha256").update("rollback@example.com").digest("hex"),
    p_token_hash: crypto.createHash("sha256").update("X".repeat(43)).digest("hex"),
    p_delivery_payload: { token: "X".repeat(43), name: "Rollback" },
    p_expires_at: expiresAt,
  });
  assert.equal(rollbackResult.error.code, "22023");

  const secondToken = "S".repeat(43);
  await enqueueReferralEmailMutation({
    mutations: [
      {
        operation: "create",
        document: {
          _id: "referral.concurrent-b",
          _type: "referral",
          creatorEmail: "second@example.com",
          registrationStatus: "pending_email",
          registrationVerificationTokenHash: crypto.createHash("sha256").update(secondToken).digest("hex"),
          registrationVerificationExpiresAt: expiresAt,
        },
      },
    ],
    referralId: "referral.concurrent-b",
    dispatchKind: "registration_verification",
    recipientEmail: "second@example.com",
    token: secondToken,
    name: "Second Fixture",
    expiresAt,
    adminClient,
  });

  const firstLease = crypto.randomUUID();
  const secondLease = crypto.randomUUID();
  let [claimed, secondClaim] = await Promise.all([
    rpc("roo_claim_referral_email_dispatches", {
      p_lease_id: firstLease,
      p_limit: 1,
      p_lease_seconds: 120,
    }),
    rpc("roo_claim_referral_email_dispatches", {
      p_lease_id: secondLease,
      p_limit: 1,
      p_lease_seconds: 120,
    }),
  ]);
  const concurrentKeys = [...claimed.data, ...secondClaim.data].map((row) => row.idempotency_key);
  assert.ok(concurrentKeys.length >= 1 && concurrentKeys.length <= 2);
  assert.equal(new Set(concurrentKeys).size, concurrentKeys.length);
  if (claimed.data.length === 0) {
    claimed = await rpc("roo_claim_referral_email_dispatches", {
      p_lease_id: firstLease,
      p_limit: 1,
      p_lease_seconds: 120,
    });
  }
  if (secondClaim.data.length === 0) {
    secondClaim = await rpc("roo_claim_referral_email_dispatches", {
      p_lease_id: secondLease,
      p_limit: 1,
      p_lease_seconds: 120,
    });
  }
  assert.equal(claimed.data.length, 1);
  assert.equal(secondClaim.data.length, 1);
  assert.notEqual(claimed.data[0].idempotency_key, secondClaim.data[0].idempotency_key);
  const wrongLease = await rpc("roo_complete_referral_email_dispatch", {
    p_idempotency_key: claimed.data[0].idempotency_key,
    p_lease_id: crypto.randomUUID(),
    p_success: true,
    p_provider_message_id: "wrong-lease",
    p_error_code: null,
    p_retry_delay_seconds: 60,
  });
  assert.equal(wrongLease.error.code, "PT409");
  const completed = await rpc("roo_complete_referral_email_dispatch", {
    p_idempotency_key: claimed.data[0].idempotency_key,
    p_lease_id: firstLease,
    p_success: true,
    p_provider_message_id: "provider-batch-1",
    p_error_code: null,
    p_retry_delay_seconds: 60,
  });
  assert.equal(completed.data.status, "sent");
  await assert.rejects(
    sql`update accounts.referral_email_dispatches set status='retry',sent_at=null,provider_message_id=null
      where idempotency_key=${claimed.data[0].idempotency_key}`,
    (error) => error.code === "23514"
  );

  const timeoutToken = "T".repeat(43);
  const timeoutDispatch = await enqueueReferralEmailMutation({
    mutations: [
      {
        operation: "create",
        document: {
          _id: "referral.timeout",
          _type: "referral",
          creatorEmail: "timeout@example.com",
          registrationStatus: "pending_email",
          registrationVerificationTokenHash: crypto.createHash("sha256").update(timeoutToken).digest("hex"),
          registrationVerificationExpiresAt: expiresAt,
        },
      },
    ],
    referralId: "referral.timeout",
    dispatchKind: "registration_verification",
    recipientEmail: "timeout@example.com",
    token: timeoutToken,
    name: "Timeout Fixture",
    expiresAt,
    adminClient,
  });
  const providerKeys = [];
  let failOnce = true;
  const resendClient = {
    emails: {
      send: async (_message, options) => {
        providerKeys.push(options.idempotencyKey);
        if (failOnce) {
          failOnce = false;
          const error = new Error("provider timeout");
          error.code = "provider_timeout";
          throw error;
        }
        return { data: { id: "provider-timeout-1" }, error: null };
      },
    },
  };
  assert.equal(
    (await deliverReferralEmailDispatch({ idempotencyKey: timeoutDispatch.idempotency_key, adminClient, resendClient })).retry,
    1
  );
  await sql`update accounts.referral_email_dispatches set next_attempt_at=now() where idempotency_key=${timeoutDispatch.idempotency_key}`;
  assert.equal(
    (await deliverReferralEmailDispatch({ idempotencyKey: timeoutDispatch.idempotency_key, adminClient, resendClient })).sent,
    1
  );
  assert.deepEqual(providerKeys, [timeoutDispatch.idempotency_key, timeoutDispatch.idempotency_key]);
  const [timeoutRow] = await sql`select status, delivery_payload ? 'token' has_token from accounts.referral_email_dispatches
    where idempotency_key=${timeoutDispatch.idempotency_key}`;
  assert.deepEqual(timeoutRow, { status: "sent", has_token: false });

  const deadToken = "D".repeat(43);
  const deadDispatch = await enqueueReferralEmailMutation({
    mutations: [
      {
        operation: "create",
        document: {
          _id: "referral.dead",
          _type: "referral",
          creatorEmail: "dead@example.com",
          registrationStatus: "pending_email",
          registrationVerificationTokenHash: crypto.createHash("sha256").update(deadToken).digest("hex"),
          registrationVerificationExpiresAt: expiresAt,
        },
      },
    ],
    referralId: "referral.dead",
    dispatchKind: "registration_verification",
    recipientEmail: "dead@example.com",
    token: deadToken,
    name: "Dead Letter",
    expiresAt,
    adminClient,
  });
  await sql`update accounts.referral_email_dispatches set attempt_count=max_attempts, next_attempt_at=now()
    where idempotency_key=${deadDispatch.idempotency_key}`;
  const exhausted = await rpc("roo_claim_referral_email_dispatch", {
    p_idempotency_key: deadDispatch.idempotency_key,
    p_lease_id: crypto.randomUUID(),
    p_lease_seconds: 120,
  });
  assert.equal(exhausted.data.dead_letter, true);
  const requeued = await rpc("roo_requeue_referral_email_dispatch", {
    p_referral_id: "referral.dead",
    p_dispatch_kind: "registration_verification",
  });
  assert.equal(requeued.data.requeued, true);
  assert.equal(requeued.data.status, "retry");

  const [security] = await sql`
    select
      (select relrowsecurity from pg_class where oid='accounts.referral_email_dispatches'::regclass) rls,
      has_table_privilege('anon','accounts.referral_email_dispatches','select') anon_select,
      has_table_privilege('service_role','accounts.referral_email_dispatches','select') service_select,
      has_function_privilege('anon','public.roo_referral_email_readiness()','execute') anon_execute,
      has_function_privilege('service_role','public.roo_referral_email_readiness()','execute') service_execute
  `;
  assert.deepEqual(security, {
    rls: true,
    anon_select: false,
    service_select: false,
    anon_execute: false,
    service_execute: true,
  });

  await sql.end();
  sql = null;
  process.stdout.write(JSON.stringify({ ok: true }) + "\n");
} finally {
  if (sql) await sql.end({ timeout: 1 });
  if (started) {
    spawnSync(path.join(pgBin, "pg_ctl"), ["-D", dataDir, "-m", "fast", "-w", "stop"], { encoding: "utf8" });
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
