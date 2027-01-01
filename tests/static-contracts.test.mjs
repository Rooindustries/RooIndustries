import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRequire, registerHooks } from "node:module";
import {
  extractGrantStatements,
  hasBoundedMigrationPrefix,
  hasBrowserGrantRecipient,
} from "../scripts/lib/migration-sql-contracts.mjs";

const require = createRequire(import.meta.url);
const {
  assertRemoteBlobMetadata,
  inspectZipArchive,
} = require("../scripts/download-blob-integrity.cjs");
const { singleFileZip } = require("./fixtures/download-zip.cjs");

test("migration SQL contracts enforce timeout prefix and detect browser grants", () => {
  assert.equal(
    hasBoundedMigrationPrefix("set lock_timeout = '5s';\nset statement_timeout = '120s';\nselect 1;"),
    true,
  );
  assert.equal(
    hasBoundedMigrationPrefix("select 1;\nset lock_timeout = '5s';\nset statement_timeout = '120s';\n"),
    false,
  );
  const grants = extractGrantStatements(
    "GRANT EXECUTE ON FUNCTION public.private_rpc() TO service_role, PUBLIC;\n" +
      "GRANT SELECT ON public.profiles TO service_role;",
  );
  assert.equal(grants.length, 2);
  assert.equal(hasBrowserGrantRecipient(grants[0]), true);
  assert.equal(hasBrowserGrantRecipient(grants[1]), false);
  assert.equal(
    hasBrowserGrantRecipient("GRANT EXECUTE ON FUNCTION public.private_rpc() TO anon WITH GRANT OPTION;"),
    true,
  );
  assert.equal(
    hasBrowserGrantRecipient(
      "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;",
    ),
    true,
  );
});

test("download ZIP integrity accepts valid archives and rejects truncated or corrupted files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-zip-integrity-"));
  try {
    const validZip = singleFileZip(Buffer.from("payload-bytes"));
    const validPath = path.join(dir, "valid.zip");
    await fs.writeFile(validPath, validZip);
    const inspected = await inspectZipArchive(validPath);
    assert.deepEqual(inspected, {
      sizeBytes: validZip.length,
      entryCount: 1,
      zip64: false,
    });

    const truncatedPath = path.join(dir, "truncated.zip");
    await fs.writeFile(truncatedPath, validZip.subarray(0, validZip.length - 4));
    await assert.rejects(() => inspectZipArchive(truncatedPath), {
      code: "DOWNLOAD_ZIP_TRUNCATED",
    });

    const corrupt = Buffer.from(validZip);
    const cdOffset = validZip.readUInt32LE(validZip.length - 6);
    corrupt.writeUInt32LE(0xdeadbeef, cdOffset);
    const corruptPath = path.join(dir, "corrupt.zip");
    await fs.writeFile(corruptPath, corrupt);
    await assert.rejects(() => inspectZipArchive(corruptPath), {
      code: "DOWNLOAD_ZIP_INVALID",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("remote blob metadata check rejects mismatched pathname, size, etag, and content type", () => {
  const base = {
    pathname: "downloads/utilities.zip",
    uploadResult: { pathname: "downloads/utilities.zip", etag: "etag-1" },
    remoteMetadata: {
      pathname: "downloads/utilities.zip",
      size: 1024,
      etag: "etag-1",
      contentType: "application/zip; charset=binary",
    },
    localArtifact: { sizeBytes: 1024 },
    contentType: "application/zip",
  };
  assert.equal(assertRemoteBlobMetadata(base), true);
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, pathname: "other.zip" } }),
    { code: "DOWNLOAD_BLOB_PATH_MISMATCH" },
  );
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, size: 999 } }),
    { code: "DOWNLOAD_BLOB_SIZE_MISMATCH" },
  );
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, etag: "etag-2" } }),
    { code: "DOWNLOAD_BLOB_ETAG_MISMATCH" },
  );
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, contentType: "text/plain" } }),
    { code: "DOWNLOAD_BLOB_CONTENT_TYPE_MISMATCH" },
  );
});

test("serializeJsonLd escapes hostile script-closing and line-separator payloads", async () => {
  const { transformSync } = require("next/dist/build/swc");
  const source = await fs.readFile(path.resolve("src/next/JsonLd.jsx"), "utf8");
  const { code } = transformSync(source, {
    filename: "JsonLd.jsx",
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      transform: { react: { runtime: "automatic" } },
      target: "es2022",
    },
    module: { type: "commonjs" },
  });
  const mod = { exports: {} };
  new Function("exports", "require", "module", code)(mod.exports, require, mod);
  const payload = {
    name: "</script><script>alert(1)</script>&\u2028\u2029",
    nested: { html: "<!-- <img src=x onerror=alert(1)> -->" },
  };
  const serialized = mod.exports.serializeJsonLd(payload);
  assert.doesNotMatch(serialized, /<\/script/i);
  assert.doesNotMatch(serialized, /[<>]/);
  assert.doesNotMatch(serialized, /[\u2028\u2029]/);
  assert.equal(serialized.includes("\\u003c/script\\u003e"), true);
  assert.equal(serialized.includes("\\u0026"), true);
  assert.deepEqual(JSON.parse(serialized), payload);
});

test("recovery reports an oversized or missing record and still handles the rest", async (t) => {
  Object.assign(process.env, {
    SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SERVICE_ROLE_KEY: "fixture", CRON_SECRET: "fixture-cron",
  });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); } catch (error) {
        if (!specifier.startsWith(".")) throw error;
        try { return nextResolve(`${specifier}.js`, context); } catch { return nextResolve(`${specifier}.ts`, context); }
      }
    },
  });
  t.after(() => hooks.deregister());
  const errors = t.mock.method(console, "error", () => {});
  const { createCommerceStore } = await import("../src/server/commerce/store.js");
  const { SupabaseDocumentClient } = await import("../src/server/supabase/documentClient.js");
  const { reconcilePaymentSessions } = await import("../src/server/api/payment/flow.js");
  const { reconcileBookingEmailDispatches } = await import("../src/server/api/ref/bookingEmails.js");
  const ids = (type, count) => Array.from({ length: count }, (_, index) => `${type}.${index}`);
  const payments = ids("paymentRecord", 50).map((_id, index) => ({
    _id, _type: "paymentRecord", _rev: "1", provider: "paypal", status: "email_partial",
    bookingId: "booking.0", emailDispatch: { suppressed: true }, pad: "x".repeat(index ? 6000 : 260_000),
  }));
  const bookings = ids("booking", 99).map((_id, index) => ({
    _id, _type: "booking", _rev: "1", status: "cancelled",
    emailDispatchLastError: "booking_inactive", pad: "x".repeat(index === 1 ? 260_000 : 3000),
  }));
  bookings.push({ _id: "booking.due", _type: "booking", status: "cancelled", emailDispatchStatus: "retry" });
  const cleared = [];
  const rpc = async (name, args) => {
    const data = {
      roo_start_reconcile_cleanup_run: () => ({ run_id: "run" }),
      roo_fetch_recovery_payment_documents: () => payments,
      roo_clear_reconcile_cleanup_block: () => (cleared.push(args.p_payment_record_id), { ok: true }),
      roo_list_email_dispatch_recovery_bookings: () => ids("booking", 100),
      roo_fetch_shadow_documents_targeted: () => [...payments, ...bookings].filter((doc) =>
        (!args.p_document_types || args.p_document_types.includes(doc._type)) &&
        (!args.p_ids || args.p_ids.includes(doc._id)) &&
        args.p_filters.every(({ path: key, value }) => [value].flat().includes(doc[key]))),
    }[name]?.();
    return { data: data ?? [], error: null };
  };
  const client = createCommerceStore({ client: new SupabaseDocumentClient({ commerceOnly: true, shadowClient: { rpc } }) });

  const { httpStatus, body } = await reconcilePaymentSessions({
    client, req: { headers: { authorization: "Bearer fixture-cron" } },
  });
  assert.deepEqual(cleared, ids("paymentRecord", 50).slice(1).sort());
  assert.deepEqual([httpStatus, body.summary.failed, body.summary.reconcileRunCompleted], [503, 1, false]);

  const emails = await reconcileBookingEmailDispatches({ client });
  assert.deepEqual(emails, { scanned: 1, sent: 0, pending: 3 });
  const reported = errors.mock.calls.map(({ arguments: [, error] }) => error?.documentId).filter(Boolean);
  assert.deepEqual(reported, ["paymentRecord.0", "booking.1", "booking.99"]);
});
