import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import integrity from "./download-blob-integrity.cjs";
import operatorEnvironment from "./lib/operator-environment.cjs";
import { logSafeError } from "../src/server/safeErrorLog.js";
import envValue from "../src/server/supabase/envValue.cjs";
import {
  completedUploadEtag,
  createS3Client,
  hasPublicAccessBlock,
  multipartUploadId,
} from "../src/server/downloads/awsS3SigV4.js";
import {
  downloadCatalogEntries,
  normalizeCatalogEntry,
  normalizeDownloadSlug,
} from "../src/server/downloads/downloadCatalog.js";
import { assertS3DownloadHeaders } from "../src/server/downloads/downloadCloudFront.js";
import { contentDisposition, normalizeEtag } from "../src/server/downloads/downloadRedirect.js";

const PART_BYTES = 16 * 1024 * 1024;
const CACHE_CONTROL = "public, max-age=0, s-maxage=604800";
const usage = "Usage: node scripts/upload-download-s3.mjs <slug> [local-zip-path] " +
  "--env <private-file> [--apply] [--overwrite] [--verify-only]";

class OperatorError extends Error {}

const readOptions = () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      env: { type: "string" },
      apply: { type: "boolean" },
      overwrite: { type: "boolean" },
      "verify-only": { type: "boolean" },
    },
  });
  const slug = normalizeDownloadSlug(positionals[0]);
  const { apply, overwrite, "verify-only": verifyOnly } = values;
  if (!slug || positionals.length > 2 || !values.env) throw new OperatorError(usage);
  if (overwrite && !apply) throw new OperatorError("--overwrite requires --apply.");
  if (apply && verifyOnly) throw new OperatorError("--apply and --verify-only are mutually exclusive.");
  const env = { NODE_ENV: process.env.NODE_ENV };
  operatorEnvironment.loadOperatorEnvironment(values.env, { env });
  const entries = downloadCatalogEntries(JSON.parse(env.DOWNLOAD_CATALOG_JSON));
  const matches = entries.filter((entry) => normalizeDownloadSlug(entry?.slug) === slug);
  if (matches.length !== 1) throw new OperatorError("Expected exactly one matching download catalog entry.");
  const [entry] = matches;
  const download = normalizeCatalogEntry({
    ...entry,
    storageBackend: "cloudfront",
    storageBucket: entry.storageBucket || envValue.readOutsideEnvValue(env, "DOWNLOAD_S3_BUCKET"),
  }, { requireIntegrity: false });
  if (!download) throw new OperatorError("Invalid download catalog entry.");
  const file = path.resolve(positionals[1] || path.join("downloads", download.fileName));
  return { env, download, file, apply, overwrite, verifyOnly };
};

const retry = async (send, signal) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const transient = !signal?.aborted && /_S3_(TIMEOUT|NETWORK_ERROR|HTTP_(408|429|5\d\d))$/.test(error.code);
      if (!transient || attempt === 3) throw error;
      await delay(250 * 2 ** attempt, undefined, signal ? { signal } : undefined);
    }
  }
};

const uploadParts = async (request, file, artifact, uploadId, signal) => {
  const parts = [];
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  try {
    for (let offset = 0; offset < artifact.sizeBytes; offset += PART_BYTES) {
      signal.throwIfAborted();
      const body = Buffer.allocUnsafe(Math.min(PART_BYTES, artifact.sizeBytes - offset));
      let filled = 0;
      while (filled < body.length) {
        const { bytesRead } = await handle.read(body, filled, body.length - filled);
        if (!bytesRead) throw new OperatorError("ZIP ended during upload.");
        filled += bytesRead;
      }
      hash.update(body);
      const partNumber = parts.length + 1;
      const { headers } = await retry(() => {
        signal.throwIfAborted();
        return request({ method: "PUT", query: { uploadId, partNumber }, body, signal });
      }, signal);
      const etag = normalizeEtag(headers.get("etag"));
      if (!/^[a-zA-Z0-9._-]+$/.test(etag)) throw new OperatorError("Missing or invalid S3 part ETag.");
      parts.push(`<Part><PartNumber>${partNumber}</PartNumber><ETag>"${etag}"</ETag></Part>`);
    }
    if ((await handle.stat()).size !== artifact.sizeBytes || hash.digest("hex") !== artifact.sha256) {
      throw new OperatorError("The verified ZIP changed during upload.");
    }
  } finally {
    await handle.close();
  }
  return `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`;
};

const upload = async ({ request, file, artifact, download, existing, signal }) => {
  const headers = {
    "content-type": download.contentType,
    "content-disposition": contentDisposition(download.fileName),
    "cache-control": CACHE_CONTROL,
    "x-amz-meta-sha256": artifact.sha256,
  };
  const condition = existing ? { "if-match": existing.headers.get("etag") } : { "if-none-match": "*" };
  if (existing && !condition["if-match"]) throw new OperatorError("Cannot overwrite without an existing ETag.");
  const start = await request({ method: "POST", query: { uploads: "" }, headers, signal });
  const uploadId = multipartUploadId(start.xml);
  const query = { uploadId };
  try {
    const body = await uploadParts(request, file, artifact, uploadId, signal);
    signal.throwIfAborted();
    const result = await request({
      method: "POST",
      query,
      headers: { "content-type": "application/xml", ...condition },
      body,
      signal,
    });
    return completedUploadEtag(result.xml);
  } catch (error) {
    try {
      await retry(() => request({ method: "DELETE", query, allowMissing: true }));
    } catch (abortError) {
      logSafeError("Failed to abort S3 multipart upload", abortError);
    }
    throw error;
  }
};

const print = (result) => console.log(JSON.stringify(result, null, 2));

const main = async () => {
  const { env, download, file, apply, overwrite, verifyOnly } = readOptions();
  const artifact = await integrity.inspectDownloadArtifact(file);
  if (download.sizeBytes && download.sizeBytes !== artifact.sizeBytes) {
    throw new OperatorError("Local ZIP size does not match catalog sizeBytes.");
  }
  if (download.sha256 && download.sha256 !== artifact.sha256) {
    throw new OperatorError("Local ZIP SHA-256 does not match catalog sha256.");
  }
  const { bucket, region, request } = createS3Client(download, { env, timeoutMs: 120_000 });
  const block = await request({ method: "GET", key: "", query: { publicAccessBlock: "" } });
  if (!hasPublicAccessBlock(block.xml)) throw new OperatorError("S3 must block all public access.");
  const existing = await request({ method: "HEAD", allowMissing: !verifyOnly });
  const { slug, blobPath, contentType } = download;
  if (!apply && !verifyOnly) {
    print({
      ok: true, mode: "dry-run", readyToUpload: !existing, existingObject: Boolean(existing),
      bucket, blobPath, ...artifact,
    });
    if (existing) process.exitCode = 1;
    return;
  }
  let remote = existing;
  let blobEtag = download.blobEtag;
  if (apply) {
    if (existing && !overwrite) throw new OperatorError("Object exists. Use --verify-only or --overwrite.");
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      blobEtag = await upload({ request, file, artifact, download, existing, signal: controller.signal });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    remote = await request({ method: "HEAD" });
  }
  const etag = assertS3DownloadHeaders({ ...download, ...artifact, blobEtag }, remote.headers);
  if (remote.headers.get("cache-control") !== CACHE_CONTROL) throw new OperatorError("S3 Cache-Control mismatch.");
  print({
    ok: true, mode: apply ? "uploaded" : "verified", slug, blobPath, contentType, etag, ...artifact,
    catalogIntegrity: {
      storageBackend: "cloudfront",
      storageBucket: bucket,
      storageRegion: region,
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
      blobEtag: etag,
    },
  });
};

main().catch((error) => {
  const message = error instanceof OperatorError ? error.message : "S3 download publication failed.";
  logSafeError(message, error);
  process.exitCode = 1;
});
