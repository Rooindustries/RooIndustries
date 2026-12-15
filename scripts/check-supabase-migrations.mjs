#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { retrySqlFailures } from "./lib/check-retry-sql.mjs";
import {
  extractGrantStatements,
  grantRecipients,
  hasBoundedMigrationPrefix,
} from "./lib/migration-sql-contracts.mjs";

const migrationsDirectory = path.resolve(process.cwd(), "supabase/migrations");
const files = fs
  .readdirSync(migrationsDirectory)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const failures = retrySqlFailures(migrationsDirectory, files);
const versions = new Set();
const localByVersion = new Map();

if (files.length === 0) {
  failures.push("No migration files found in supabase/migrations.");
}

const allowedBrowserGrant =
  /^grant\s+(?:select|update\s*\(\s*(?:display_name|avatar_url|timezone)\s*\))\s+on\s+(?:table\s+)?public\.profiles\s+to\s+authenticated\s*;$/i;

let combinedSql = "";
for (const file of files) {
  const match = file.match(/^(\d{14})_[a-z0-9_]+\.sql$/);
  if (!match) failures.push(`Invalid migration filename: ${file}`);
  if (match && versions.has(match[1])) {
    failures.push(`Duplicate migration version: ${match[1]}`);
  }
  if (match) {
    versions.add(match[1]);
    localByVersion.set(match[1], file.slice(15, -4));
  }
  const sql = fs.readFileSync(path.join(migrationsDirectory, file), "utf8");
  if (!sql.trim()) {
    failures.push(`Empty migration: ${file}`);
    continue;
  }
  if (!hasBoundedMigrationPrefix(sql)) {
    failures.push(`Migration lacks bounded timeouts: ${file}`);
  }
  for (const statement of extractGrantStatements(sql)) {
    const recipients = grantRecipients(statement);
    const hasBrowserRole =
      recipients.includes("anon") || recipients.includes("authenticated");
    if (!hasBrowserRole) continue;
    if (!allowedBrowserGrant.test(statement)) {
      failures.push(`Unexpected browser grant in ${file}: ${statement}`);
    }
  }
  for (const match of sql.matchAll(/(?:^|\n)\s*(alter\s+default\s+privileges\b[\s\S]*?\bgrant\b[\s\S]*?;)/gim)) {
    const recipients = grantRecipients(match[1].trim());
    if (recipients.includes("anon") || recipients.includes("authenticated")) {
      failures.push(`Unexpected browser default-privilege grant in ${file}: ${match[1].trim()}`);
    }
  }
  combinedSql += `\n${sql}`;
}

if (!/create(?:\s+or\s+replace)?\s+function\s+public\.roo_migration_history\s*\(\s*\)/i.test(combinedSql)) {
  failures.push("Missing public.roo_migration_history() definition.");
}
if (!/grant\s+(?:execute|all)\s+on\s+function\s+public\.roo_migration_history\s*\(\s*\)\s+to\s+service_role\s*;/i.test(combinedSql)) {
  failures.push("public.roo_migration_history() lacks service_role grant.");
}
const firstFunctionIndex = combinedSql.search(/create(?:\s+or\s+replace)?\s+function\s+/i);
const globalDefaultRevokeIndex = combinedSql.search(
  /alter\s+default\s+privileges\s+for\s+role\s+postgres\s+revoke\s+execute\s+on\s+functions\s+from\s+public,\s*anon,\s*authenticated\s*;/i,
);
if (globalDefaultRevokeIndex === -1 || (firstFunctionIndex !== -1 && globalDefaultRevokeIndex > firstFunctionIndex)) {
  failures.push("Global default function execute privileges are not revoked before function creation.");
}
const defaultRevokeIndex = combinedSql.search(
  /alter\s+default\s+privileges\s+for\s+role\s+postgres\s+in\s+schema\s+public\s+revoke\s+execute\s+on\s+functions\s+from\s+public,\s*anon,\s*authenticated\s*;/i,
);
if (defaultRevokeIndex === -1 || (firstFunctionIndex !== -1 && defaultRevokeIndex > firstFunctionIndex)) {
  failures.push("Default public function execute privileges are not revoked before function creation.");
}
const profilesRevokeIndex = combinedSql.search(
  /revoke\s+all\s+on\s+table\s+public\.profiles\s+from\s+public,\s*anon,\s*authenticated\s*;/i,
);
const profilesGrantMatches = Array.from(
  combinedSql.matchAll(/grant\s+[^\n;]*?\bon\s+(?:table\s+)?public\.profiles\s+to\s+authenticated\s*;/gi),
);
const firstProfilesGrantIndex = profilesGrantMatches.length > 0 ? profilesGrantMatches[0].index : -1;
if (
  profilesRevokeIndex === -1 ||
  (firstProfilesGrantIndex !== -1 && profilesRevokeIndex > firstProfilesGrantIndex)
) {
  failures.push("public.profiles revoke from public, anon, authenticated must precede authenticated grants.");
}
for (const match of combinedSql.matchAll(/(?:^|\n)\s*create(?:\s+or\s+replace)?\s+function\s+([^\s(]+)\s*\([\s\S]*?\bas\s+(\$[A-Za-z0-9_]*\$)[\s\S]*?\2([\s\S]*?);/gi)) {
  const options = `${match[0].slice(0, match[0].indexOf(match[2]))} ${match[3]}`;
  if (/\bsecurity\s+definer\b/i.test(options) && !/\bset\s+search_path\s*(?:=|to)\s*(?:''|"")/i.test(options)) {
    failures.push(`SECURITY DEFINER function lacks empty SET search_path: ${match[1]}`);
  }
}

const hostedHistoryRaw = String(
  process.env.SUPABASE_HOSTED_MIGRATIONS_JSON || "",
).trim();
if (hostedHistoryRaw) {
  try {
    const hostedHistory = JSON.parse(hostedHistoryRaw);
    if (!Array.isArray(hostedHistory)) {
      throw new Error("history must be an array");
    }
    const hostedByVersion = new Map();
    for (const entry of hostedHistory) {
      const version = String(entry?.version || "").trim();
      const name = String(entry?.name || "").trim();
      if (!/^\d{14}$/.test(version) || !/^[a-z0-9_]+$/.test(name)) {
        failures.push("Hosted migration history contains an invalid entry.");
        continue;
      }
      hostedByVersion.set(version, name);
    }
    for (const [version, name] of localByVersion) {
      if (!hostedByVersion.has(version)) {
        failures.push(`Local migration is missing from hosted history: ${version}_${name}.sql`);
      } else if (hostedByVersion.get(version) !== name) {
        failures.push(
          `Hosted migration name mismatch: ${version}_${name}.sql != ${version}_${hostedByVersion.get(version)}.sql`,
        );
      }
    }
  } catch (error) {
    failures.push(`Hosted migration history could not be parsed: ${error.message}`);
  }
}

if (failures.length > 0) {
  console.error(JSON.stringify({ ok: false, failures }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, migrations: files.length }, null, 2));
