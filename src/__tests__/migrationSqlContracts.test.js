import fs from "node:fs";
import path from "node:path";
import {
  hasBoundedMigrationPrefix,
  hasBrowserDataGrant,
  hasBrowserGrantRecipient,
  hasServiceRoleOnlyGrant,
} from "../../scripts/lib/migration-sql-contracts.mjs";

const baselineMigrationPath = path.resolve(
  "supabase/migrations/20261128000000_expose_migration_history_to_service_role.sql"
);

describe("migration SQL release contracts", () => {
  test("requires timeout statements before every other statement", () => {
    expect(hasBoundedMigrationPrefix(
      "set lock_timeout = '5s';\nset statement_timeout = '120s';\nselect 1;"
    )).toBe(true);
    expect(hasBoundedMigrationPrefix(
      "select 1;\nset lock_timeout = '5s';\nset statement_timeout = '120s';\n"
    )).toBe(false);
  });

  test("detects browser roles and PUBLIC anywhere in a grant recipient list", () => {
    expect(hasBrowserDataGrant(
      "grant select on accounts.private_rows to service_role, authenticated;"
    )).toBe(true);
    expect(hasBrowserDataGrant(
      "grant select on accounts.private_rows to service_role, PUBLIC;"
    )).toBe(true);
    expect(hasBrowserDataGrant(
      "grant select on accounts.private_rows to anon with grant option;"
    )).toBe(true);
    expect(hasBrowserDataGrant(
      "grant execute on function public.private_rpc() to authenticated;"
    )).toBe(false);
    expect(hasBrowserGrantRecipient(
      "GRANT EXECUTE ON FUNCTION public.private_rpc() TO service_role, PUBLIC;"
    )).toBe(true);
    expect(hasBrowserGrantRecipient(
      "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO PUBLIC;"
    )).toBe(true);
    expect(hasBrowserGrantRecipient(
      "GRANT EXECUTE ON FUNCTION public.private_rpc() TO anon WITH GRANT OPTION;"
    )).toBe(true);
    expect(hasBrowserGrantRecipient(
      "GRANT EXECUTE ON FUNCTION public.private_rpc() TO service_role;"
    )).toBe(false);
  });

  test("requires one statement-specific service-role-only grant", () => {
    const target = /^grant\s+execute\s+on\s+function\s+public\.private_rpc\s*\(/i;
    expect(hasServiceRoleOnlyGrant(
      "grant execute on function public.private_rpc() to service_role;",
      target
    )).toBe(true);
    expect(hasServiceRoleOnlyGrant(
      "grant execute on function public.private_rpc() to service_role, anon;",
      target
    )).toBe(false);
    expect(hasServiceRoleOnlyGrant(
      "grant execute on function public.private_rpc() to anon;\n" +
        "grant execute on function public.other_rpc() to service_role;",
      target
    )).toBe(false);
  });

  test("expires Supabase holds through the fenced canonical mutation pipeline", () => {
    const migration = fs.readFileSync(baselineMigrationPath, "utf8");

    for (const required of [
      "migration.assert_commerce_write_fence(p_cutover_generation)",
      "for update of source skip locked",
      "public.roo_apply_commerce_document_mutations(",
      "'phase', 'expired'",
      "'holdNonce', gen_random_uuid()::text",
      "migration.project_commerce_document_ids(v_changed_ids)",
      "migration.cleanup_commerce_document_ids(v_changed_ids)",
      "TO service_role;",
    ]) {
      expect(migration).toContain(required);
    }
  });

  test("serializes holds and bookings through authoritative slot claims", () => {
    const migration = fs.readFileSync(baselineMigrationPath, "utf8");

    for (const required of [
      "project_commerce_document_ids_unserialized",
      "migration.reconcile_slot_claims_for_times(v_affected)",
      "pg_catalog.pg_advisory_xact_lock",
      "v_booking_count + v_hold_count > 1",
      "payment start requires an owned slot claim",
      "DEFERRABLE INITIALLY DEFERRED",
      "commerce.slot_holds",
      "commerce.booking_slots",
      "commerce.slot_claims",
    ]) {
      expect(migration).toContain(required);
    }
  });

  test("bounds commerce mutations before the original RPC acquires locks", () => {
    const migration = fs.readFileSync(baselineMigrationPath, "utf8");

    for (const required of [
      "jsonb_array_length(p_mutations) > 100",
      "pg_catalog.octet_length(p_mutations::text) > 1048576",
      "pg_catalog.octet_length(v_document::text) > 262144",
      "^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$",
      "position('..' in v_id) > 0",
      "migration.roo_apply_commerce_document_mutations_unbounded(",
      "notify pgrst, 'reload schema'",
    ]) {
      expect(migration).toContain(required);
    }
  });

  test("requires active licensing principals and revokes inactive sessions", () => {
    const migration = fs.readFileSync(baselineMigrationPath, "utf8");

    for (const required of [
      "accounts.require_active_principal_for_user",
      "principal.status = 'active'",
      "public.roo_claim_entitlement(",
      "public.roo_activate_device(",
      "public.roo_revoke_device(",
      "public.roo_entitlement_status(",
      "banned_until = 'infinity'::timestamptz",
      "delete from auth.refresh_tokens",
      "delete from auth.sessions",
      "principals_revoke_sessions_on_inactive",
    ]) {
      expect(migration).toContain(required);
    }
    expect(hasBoundedMigrationPrefix(migration)).toBe(true);
  });
});
