import fs from "node:fs";
import process from "node:process";
import envValue from "../src/server/supabase/envValue.cjs";
import { productionVersions } from "./lib/production-migration-versions.mjs";

if (envValue.readEnvValue(process.env, "VERCEL_ENV").toLowerCase() !== "production") process.exit(0);

const { createSupabaseAdminClient } = await import("../src/server/supabase/adminClient.js");

const keys = ["SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"]
  .map((name) => envValue.readOutsideEnvValue(process.env, name))
  .filter(Boolean)
  .flatMap((key) => [key, JSON.stringify(key).slice(1, -1)]);

const block = (reason) => {
  const redacted = keys.reduce((text, key) => text.replaceAll(key, "[service key]"), String(reason));
  console.error(`[migrations] Production build blocked: ${redacted}`);
  process.exit(1);
};

let client;
try {
  client = createSupabaseAdminClient();
} catch (error) {
  block(error.message);
}

const { data, error, status } = await client.rpc("roo_migration_history");
if (error) {
  if (status === 0) {
    const cause = String(error.details).match(/^Caused by: (.+)$/m)?.[1];
    block(`Supabase could not be reached (${cause || error.message}).`);
  }
  if (error.code === "PGRST202") {
    block(`public.roo_migration_history() is missing. Apply supabase/migrations/20261128000000_expose_migration_history_to_service_role.sql to production first.`);
  }
  if (status === 401 || status === 403) block(`Supabase refused the service key (HTTP ${status}: ${error.message}).`);
  block(`production's migration history could not be read (HTTP ${status} ${error.code}: ${error.message}).`);
}
const validRow = (row) =>
  typeof row?.version === "string" && /^\d+$/.test(row.version) && (row.name === null || typeof row.name === "string");
if (!Array.isArray(data) || !data.every(validRow)) block("Supabase returned an unexpected migration history.");

const hostedByVersion = new Map(data.map((row) => [row.version, row.name]));
const files = fs
  .readdirSync(new URL("../supabase/migrations/", import.meta.url))
  .filter((file) => file.endsWith(".sql"))
  .sort();
const missing = files.flatMap((file) => {
  const versions = [file.slice(0, 14), productionVersions.get(file.slice(0, 14))].filter(Boolean);
  const name = file.slice(15, -4);
  if (versions.some((version) => hostedByVersion.get(version) === name)) return [];
  const renamed = versions
    .filter((version) => hostedByVersion.has(version))
    .map((version) => `production records ${version} as ${hostedByVersion.get(version)}`);
  return [renamed.length > 0 ? `${file} (${renamed.join("; ")})` : file];
});
if (missing.length > 0) {
  block(
    `these migrations are not in production's history:\n- ${missing.join("\n- ")}\n` +
      "Apply each one to production with its supabase_migrations.schema_migrations row, then deploy again.",
  );
}
console.log(`[migrations] All ${files.length} migrations are in production's history.`);
