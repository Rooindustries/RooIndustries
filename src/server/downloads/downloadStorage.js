import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  getDownloadRootDir, hasMatchingDownloadBasename as canRedirectToSignedBlobDownload, resolveDownloadFilePath,
} from "./downloadCatalog.js";
import { normalizeEtag, signedDownloadTtlSeconds, unavailableDownloadError } from "./downloadRedirect.js";
import { isCloudFrontDownloadAvailable } from "./downloadCloudFront.js";
import { isR2DownloadAvailable } from "./downloadR2.js";
import { logSafeError } from "../safeErrorLog.js";
import { createSupabaseAdminClient } from "../supabase/adminClient.js";
import envValue from "../supabase/envValue.cjs";

const { readFirstOutsideEnvValue, readOutsideEnvValue } = envValue;
export { canRedirectToSignedBlobDownload, isCloudFrontDownloadAvailable, isR2DownloadAvailable };
export { createSignedCloudFrontDownloadUrl, verifyCloudFrontDownloadMetadata } from "./downloadCloudFront.js";
export { createSignedR2DownloadUrl, verifyR2DownloadMetadata } from "./downloadR2.js";

export const DOWNLOAD_STORAGE_BLOB = "blob";
export const DOWNLOAD_STORAGE_CLOUDFRONT = "cloudfront";
export const DOWNLOAD_STORAGE_LOCAL = "local";
export const DOWNLOAD_STORAGE_R2 = "r2";
export const DOWNLOAD_STORAGE_SUPABASE = "supabase";
export const DEFAULT_SUPABASE_DOWNLOAD_BUCKET = "optimization-builds-private";

const VALID_BACKENDS = new Set([
  DOWNLOAD_STORAGE_BLOB, DOWNLOAD_STORAGE_CLOUDFRONT, DOWNLOAD_STORAGE_LOCAL, DOWNLOAD_STORAGE_R2, DOWNLOAD_STORAGE_SUPABASE,
]);
const normalizeValue = (value) => String(value || "").trim();
const loadBlobSdk = async () => import("@vercel/blob");

export const hasBlobCredentials = (env = process.env) =>
  Boolean(normalizeValue(env.BLOB_READ_WRITE_TOKEN) || normalizeValue(env.BLOB_STORE_ID) || normalizeValue(env.VERCEL_OIDC_TOKEN));

const getSupabaseDownloadBucket = (download = {}, env = process.env) =>
  normalizeValue(download.storageBucket || env.DOWNLOAD_SUPABASE_BUCKET || DEFAULT_SUPABASE_DOWNLOAD_BUCKET);

export const getDownloadStorageBackend = (download = {}, env = process.env) => {
  const configured = normalizeValue(download.storageBackend || readOutsideEnvValue(env, "DOWNLOAD_STORAGE_BACKEND")).toLowerCase();
  if (VALID_BACKENDS.has(configured)) return configured;
  return hasBlobCredentials(env) ? DOWNLOAD_STORAGE_BLOB : DOWNLOAD_STORAGE_LOCAL;
};

const requirePinnedDownload = (download, prefix, etagTransform) => {
  const pathname = normalizeValue(download?.blobPath);
  if (!pathname || !canRedirectToSignedBlobDownload(download)) {
    throw Object.assign(unavailableDownloadError(), { status: 404 });
  }
  const expectedSize = Number(download?.sizeBytes || 0);
  const expectedEtag = etagTransform(download?.blobEtag);
  const expectedSha256 = normalizeValue(download?.sha256).toLowerCase();
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || !expectedEtag || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw unavailableDownloadError(`${prefix}_INTEGRITY_UNPINNED`);
  }
  return { pathname, expectedSize, expectedEtag };
};

const assertRemoteObjectPins = (download, metadata, { expectedSize, expectedEtag }, prefix, etagTransform) => {
  const remoteSize = Number(metadata?.size);
  if (!Number.isSafeInteger(remoteSize) || remoteSize <= 0) throw unavailableDownloadError(`${prefix}_SIZE_INVALID`);
  if (remoteSize !== expectedSize) throw unavailableDownloadError(`${prefix}_SIZE_MISMATCH`);
  if (etagTransform(metadata?.etag) !== expectedEtag) throw unavailableDownloadError(`${prefix}_ETAG_MISMATCH`);
  const expectedContentType = normalizeValue(download?.contentType).toLowerCase();
  const remoteContentType = normalizeValue(metadata?.contentType).split(";", 1)[0].toLowerCase();
  if (expectedContentType && remoteContentType !== expectedContentType) {
    throw unavailableDownloadError(`${prefix}_CONTENT_TYPE_MISMATCH`);
  }
};

const requireSignedDownloadPath = (download) => {
  const pathname = normalizeValue(download?.blobPath);
  if (!pathname || pathname.startsWith("/") || pathname.includes("..") || !canRedirectToSignedBlobDownload(download)) {
    throw Object.assign(new Error("Download file is not available."), { status: 404 });
  }
  return pathname;
};

const verifyBlobDownloadMetadata = async (download, { env = process.env } = {}) => {
  const pins = requirePinnedDownload(download, "DOWNLOAD_BLOB", normalizeValue);
  const { head } = await loadBlobSdk();
  const metadata = await head(pins.pathname, { token: normalizeValue(env.BLOB_READ_WRITE_TOKEN) || undefined });
  if (normalizeValue(metadata?.pathname) !== pins.pathname) throw unavailableDownloadError("DOWNLOAD_BLOB_PATH_MISMATCH");
  assertRemoteObjectPins(download, metadata, pins, "DOWNLOAD_BLOB", normalizeValue);
  return metadata;
};

const verifySupabaseDownloadMetadata = async (download, { env = process.env, client = createSupabaseAdminClient({ env }) } = {}) => {
  const pins = requirePinnedDownload(download, "DOWNLOAD_SUPABASE", normalizeEtag);
  const bucket = getSupabaseDownloadBucket(download, env);
  const { data: bucketMetadata, error: bucketError } = await client.storage.getBucket(bucket);
  if (bucketError || !bucketMetadata) throw unavailableDownloadError("DOWNLOAD_SUPABASE_BUCKET_UNAVAILABLE");
  if (bucketMetadata.public !== false) throw unavailableDownloadError("DOWNLOAD_SUPABASE_BUCKET_PUBLIC");
  if (bucketMetadata.id !== undefined && bucketMetadata.id !== bucket) throw unavailableDownloadError("DOWNLOAD_SUPABASE_BUCKET_MISMATCH");
  const { data: metadata, error } = await client.storage.from(bucket).info(pins.pathname);
  if (error || !metadata) throw unavailableDownloadError("DOWNLOAD_SUPABASE_METADATA_UNAVAILABLE");
  if ((metadata.name !== undefined && metadata.name !== pins.pathname) || (metadata.bucketId != null && metadata.bucketId !== bucket)) {
    throw unavailableDownloadError("DOWNLOAD_SUPABASE_PATH_MISMATCH");
  }
  assertRemoteObjectPins(download, metadata, pins, "DOWNLOAD_SUPABASE", normalizeEtag);
  return { ...metadata, bucket, pathname: pins.pathname };
};

const openLocalDownload = async (download, env) => {
  const filePath = resolveDownloadFilePath(download, env);
  const root = await fsp.realpath(getDownloadRootDir(env));
  const resolved = await fsp.realpath(filePath);
  if (!resolved.startsWith(`${root}${path.sep}`)) throw unavailableDownloadError("DOWNLOAD_LOCAL_PATH_INVALID");
  const file = await fsp.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = await fsp.realpath(`/proc/self/fd/${file.fd}`);
    if (!opened.startsWith(`${root}${path.sep}`)) throw unavailableDownloadError("DOWNLOAD_LOCAL_PATH_INVALID");
    const stats = await file.stat();
    if (!stats.isFile()) throw unavailableDownloadError("DOWNLOAD_LOCAL_FILE_INVALID");
    const expectedSize = Number(download.sizeBytes || 0);
    if (expectedSize && (!Number.isSafeInteger(expectedSize) || stats.size !== expectedSize)) {
      throw unavailableDownloadError("DOWNLOAD_LOCAL_SIZE_MISMATCH");
    }
    return { file, stats };
  } catch (error) {
    await file.close();
    throw error;
  }
};

const checkAvailability = async (fn, label) => {
  try {
    await fn();
    return true;
  } catch (error) {
    if (process.env.NODE_ENV !== "test") logSafeError(label, error);
    return false;
  }
};

export const isDownloadAvailable = async (download, env = process.env) => {
  const backend = getDownloadStorageBackend(download, env);
  if (backend === DOWNLOAD_STORAGE_BLOB) {
    return checkAvailability(() => verifyBlobDownloadMetadata(download, { env }), "Download blob availability check failed");
  }
  if (backend === DOWNLOAD_STORAGE_CLOUDFRONT) return isCloudFrontDownloadAvailable(download, env);
  if (backend === DOWNLOAD_STORAGE_R2) return isR2DownloadAvailable(download, env);
  if (backend === DOWNLOAD_STORAGE_SUPABASE) {
    return checkAvailability(() => verifySupabaseDownloadMetadata(download, { env }), "Download Supabase availability check failed");
  }
  let file;
  try {
    ({ file } = await openLocalDownload(download, env));
    return true;
  } catch {
    return false;
  } finally {
    await file?.close();
  }
};

const streamLocalDownload = async (download, env = process.env) => {
  const { file, stats } = await openLocalDownload(download, env);
  let directory, staged;
  const cleanup = async () => {
    await file.close().catch(() => {});
    if (staged) await fsp.unlink(staged).catch(() => {});
    if (directory) await fsp.rmdir(directory).catch(() => {});
  };
  try {
    let stream;
    if (download.sha256) {
      if (!/^[0-9a-f]{64}$/.test(download.sha256)) throw unavailableDownloadError("DOWNLOAD_LOCAL_INTEGRITY_INVALID");
      directory = await fsp.mkdtemp(path.join(os.tmpdir(), "roo-download-"));
      staged = path.join(directory, "verified.zip");
      const hash = crypto.createHash("sha256");
      let bytes = 0;
      await pipeline(
        file.createReadStream({ autoClose: false }),
        new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > stats.size) return callback(unavailableDownloadError("DOWNLOAD_LOCAL_SIZE_MISMATCH"));
            hash.update(chunk);
            callback(null, chunk);
          },
        }),
        fs.createWriteStream(staged, { flags: "wx", mode: 0o600 })
      );
      if (bytes !== stats.size || hash.digest("hex") !== download.sha256) throw unavailableDownloadError("DOWNLOAD_LOCAL_HASH_MISMATCH");
      await file.close();
      stream = fs.createReadStream(staged);
    } else {
      stream = file.createReadStream();
    }
    stream.once("close", () => { void cleanup(); });
    return {
      stream: Readable.toWeb(stream),
      contentType: download.contentType || "application/zip",
      contentLength: stats.size,
      etag: "",
      cacheControl: "private, no-store",
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
};

export const createSignedBlobDownloadUrl = async (download, { env = process.env, nowMs = Date.now() } = {}) => {
  const pathname = requireSignedDownloadPath(download);
  await verifyBlobDownloadMetadata(download, { env });
  const validUntil = Math.trunc(nowMs) + signedDownloadTtlSeconds(env.DOWNLOAD_SIGNED_URL_TTL_SECONDS) * 1000;
  const { getDownloadUrl, issueSignedToken, presignUrl } = await loadBlobSdk();
  const signedToken = await issueSignedToken({
    pathname, operations: ["get"], validUntil, token: normalizeValue(env.BLOB_READ_WRITE_TOKEN) || undefined,
  });
  const result = await presignUrl(signedToken, { operation: "get", pathname, access: "private", validUntil });
  let signedUrl, returnedPathname = "";
  try {
    signedUrl = new URL(String(result?.presignedUrl || ""));
    returnedPathname = decodeURIComponent(signedUrl.pathname.replace(/^\/+/, ""));
  } catch {
    throw new Error("Blob returned an invalid signed download URL.");
  }
  if (
    signedUrl.protocol !== "https:" || !signedUrl.hostname.endsWith(".private.blob.vercel-storage.com") ||
    signedUrl.username || signedUrl.password || signedUrl.hash || returnedPathname !== pathname ||
    !signedUrl.searchParams.has("vercel-blob-delegation") || !signedUrl.searchParams.has("vercel-blob-signature")
  ) {
    throw new Error("Blob returned an invalid signed download URL.");
  }
  return getDownloadUrl(signedUrl.toString());
};

export const createSignedSupabaseDownloadUrl = async (
  download,
  { env = process.env, client = createSupabaseAdminClient({ env }) } = {}
) => {
  const pathname = requireSignedDownloadPath(download);
  const metadata = await verifySupabaseDownloadMetadata(download, { env, client });
  const { data, error } = await client.storage
    .from(metadata.bucket)
    .createSignedUrl(pathname, signedDownloadTtlSeconds(env.DOWNLOAD_SIGNED_URL_TTL_SECONDS), { download: download.fileName });
  if (error || !data?.signedUrl) throw unavailableDownloadError("DOWNLOAD_SUPABASE_SIGNING_FAILED");
  const configuredUrl = new URL(readFirstOutsideEnvValue(env, ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"]));
  const signedUrl = new URL(data.signedUrl);
  let decodedPath = "";
  try {
    decodedPath = decodeURIComponent(signedUrl.pathname);
  } catch {
    throw new Error("Supabase returned an invalid signed download URL.");
  }
  if (
    signedUrl.protocol !== "https:" || signedUrl.origin !== configuredUrl.origin ||
    decodedPath !== `/storage/v1/object/sign/${metadata.bucket}/${pathname}` ||
    signedUrl.username || signedUrl.password || signedUrl.hash ||
    !normalizeValue(signedUrl.searchParams.get("token")) || signedUrl.searchParams.get("download") !== download.fileName
  ) {
    throw new Error("Supabase returned an invalid signed download URL.");
  }
  return signedUrl.toString();
};

export const streamDownload = async (download, env = process.env) => {
  const backend = getDownloadStorageBackend(download, env);
  if (backend === DOWNLOAD_STORAGE_BLOB) {
    const { get } = await loadBlobSdk();
    const result = await get(download.blobPath, { access: "private" });
    if (!result || result.statusCode !== 200 || !result.stream) {
      throw Object.assign(new Error("Download file is not available."), { status: 404 });
    }
    return {
      stream: result.stream,
      contentType: result.blob?.contentType || download.contentType || "application/zip",
      contentLength: result.blob?.size || 0,
      etag: result.blob?.etag || "",
      cacheControl: "private, no-store",
    };
  }
  if (backend === DOWNLOAD_STORAGE_CLOUDFRONT) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_REDIRECT_REQUIRED");
  if (backend === DOWNLOAD_STORAGE_R2) throw unavailableDownloadError("DOWNLOAD_R2_REDIRECT_REQUIRED");
  if (backend === DOWNLOAD_STORAGE_SUPABASE) throw unavailableDownloadError("DOWNLOAD_SUPABASE_REDIRECT_REQUIRED");
  return streamLocalDownload(download, env);
};
