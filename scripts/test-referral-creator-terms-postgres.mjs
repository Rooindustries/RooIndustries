#!/usr/bin/env node
import assert from "node:assert/strict";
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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "roo-referral-terms-"));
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

  sql = postgres({ host: [postgresHost], port: [port], database: "postgres", max: 2, prepare: false });
  const creatorId = "10000000-0000-4000-8000-000000000001";
  const legacyId = "referral.fixture";
  await sql.begin(async (tx) => {
    await tx`insert into auth.users(id, email) values(${creatorId}::uuid, 'fixture@example.com')`;
    await tx`
      insert into migration.source_documents(legacy_sanity_id, document_type, source_revision, source_hash, payload)
      values(${legacyId}, 'referral', 'revision-1', ${"a".repeat(64)}, ${tx.json({
        _id: legacyId,
        _type: "referral",
        name: "Fixture Creator",
        creatorEmail: "fixture@example.com",
        slug: { current: "fixture" },
        currentCommissionPercent: 10,
        currentDiscountPercent: 0,
        maxCommissionPercent: 15,
        successfulReferrals: 0,
        bypassUnlock: false,
      })})`;
    await tx`
      insert into accounts.creator_profiles(user_id, referral_code, legacy_sanity_id, source_revision, source_hash)
      values(${creatorId}, 'fixture', ${legacyId}, 'revision-1', ${"a".repeat(64)})`;
  });

  await sql`update migration.commerce_control set starts_paused=true where singleton`;
  await assert.rejects(
    sql`select public.roo_admin_update_creator_terms('terms-paused', ${creatorId}, 1, 2000, 1000, 1000, true, 'Paused', 1)`,
    (error) => error.code === "55006"
  );
  await sql`update migration.commerce_control set starts_paused=false where singleton`;

  await assert.rejects(
    sql`select public.roo_admin_update_creator_terms('terms-wrong-gen', ${creatorId}, 1, 2000, 1000, 1000, true, 'Wrong gen', 0)`,
    (error) => error.code === "PT409"
  );
  await sql`update migration.commerce_control set primary_backend='sanity' where singleton`;
  await assert.rejects(
    sql`select public.roo_admin_update_creator_terms('terms-sanity-primary', ${creatorId}, 1, 2000, 1000, 1000, true, 'Sanity primary', 1)`,
    (error) => error.code === "55000"
  );
  await sql`update migration.commerce_control set primary_backend='supabase' where singleton`;

  const [updated] = await sql`
    select public.roo_admin_update_creator_terms('terms-fixture-0001', ${creatorId}, 1, 2000, 1000, 1000, true, 'Agreement', 1) result`;
  assert.equal(updated.result.terms_version, 2);
  assert.equal(updated.result.total_basis_points, 2000);

  const [creator] = await sql`
    select total_basis_points, commission_basis_points, discount_basis_points,
      bypass_referral_requirement, terms_version
    from accounts.creator_profiles where user_id=${creatorId}`;
  assert.deepEqual(creator, {
    total_basis_points: 2000,
    commission_basis_points: 1000,
    discount_basis_points: 1000,
    bypass_referral_requirement: true,
    terms_version: "2",
  });
  const [source] = await sql`
    select payload->>'maxCommissionPercent' total,
      payload->>'currentCommissionPercent' commission,
      payload->>'currentDiscountPercent' discount,
      payload->>'bypassUnlock' bypass
    from migration.source_documents where legacy_sanity_id=${legacyId}`;
  assert.deepEqual(source, {
    total: "20.0000000000000000",
    commission: "10.0000000000000000",
    discount: "10.0000000000000000",
    bypass: "true",
  });

  const [replayed] = await sql`
    select public.roo_admin_update_creator_terms('terms-fixture-0001', ${creatorId}, 1, 2000, 1000, 1000, true, 'Agreement', 1) result`;
  assert.equal(replayed.result.replayed, true);

  const concurrent = await Promise.all([
    sql`select public.roo_admin_update_creator_terms('terms-fixture-0004', ${creatorId}, 2, 2000, 1200, 800, true, 'Concurrent', 1) result`,
    sql`select public.roo_admin_update_creator_terms('terms-fixture-0004', ${creatorId}, 2, 2000, 1200, 800, true, 'Concurrent', 1) result`,
  ]);
  assert.deepEqual(concurrent.map(([row]) => row.result.replayed).sort(), [false, true]);

  await assert.rejects(
    sql`select public.roo_admin_update_creator_terms('terms-stale', ${creatorId}, 2, 2000, 1000, 1000, false, 'Stale', 1)`,
    (error) => error.code === "PT409"
  );
  await assert.rejects(
    sql`select public.roo_admin_update_creator_terms('terms-invalid', ${creatorId}, 3, 1500, 1000, 1000, false, 'Invalid', 1)`,
    (error) => error.code === "22023"
  );
  await assert.rejects(
    sql`update accounts.creator_terms_audit set reason='mutated'`,
    (error) => error.code === "55000"
  );

  const termsFn =
    "public.roo_admin_update_creator_terms(text,uuid,bigint,integer,integer,integer,boolean,text,integer)";
  const [privileges] = await sql`
    select
      has_function_privilege('anon', ${termsFn}, 'execute') anon_execute,
      has_function_privilege('service_role', ${termsFn}, 'execute') service_execute`;
  assert.deepEqual(privileges, { anon_execute: false, service_execute: true });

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
