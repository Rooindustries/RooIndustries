import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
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
