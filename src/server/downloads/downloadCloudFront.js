import { createPrivateKey, sign } from "node:crypto";
import { logSafeError } from "../safeErrorLog.js";
import envValue from "../supabase/envValue.cjs";
import { createS3Client } from "./awsS3SigV4.js";
import {
  hasMatchingDownloadBasename as canRedirectToSignedBlobDownload,
  isCloudFrontPath,
  normalizeCdnOrigin,
} from "./downloadCatalog.js";
import {
  assertSignedDownloadHeaders,
  encodeObjectKey,
  normalizeEtag,
  signedDownloadTtlSeconds,
  unavailableDownloadError,
} from "./downloadRedirect.js";

const { readOutsideEnvValue } = envValue;

export const cloudFrontOrigin = (download, env) => {
  const origin = normalizeCdnOrigin(download.cdnOrigin ?? readOutsideEnvValue(env, "DOWNLOAD_CLOUDFRONT_ORIGIN"));
  if (!origin) return "";
  const host = new URL(origin).hostname;
  return env.NODE_ENV === "test" || /^(?:[a-z0-9-]+\.)+(?:cloudfront\.net|rooindustries\.com)$/.test(host)
    ? origin
    : "";
};

export const cloudFrontKeyPairId = (env) => {
  const id = readOutsideEnvValue(env, "DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID");
  return /^[A-Z0-9]{8,32}$/.test(id) ? id : "";
};

export const cloudFrontPrivateKey = (env) => {
  const pem = readOutsideEnvValue(env, "DOWNLOAD_CLOUDFRONT_PRIVATE_KEY").replaceAll("\\n", "\n");
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "rsa" ? key : null;
  } catch {
    return null;
  }
};

export const assertS3DownloadHeaders = (download, headers) =>
  assertSignedDownloadHeaders(download, headers, "DOWNLOAD_CLOUDFRONT");

export const verifyCloudFrontDownloadMetadata = async (download, options = {}) => {
  const pathname = download?.blobPath;
  if (!isCloudFrontPath(pathname) || !canRedirectToSignedBlobDownload(download)) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_PATH_INVALID", 404);
  }
  const sizeBytes = Number(download.sizeBytes);
  const sha256 = String(download.sha256 || "").trim().toLowerCase();
  if (
    !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 ||
    !normalizeEtag(download.blobEtag).trim() || !/^[a-f0-9]{64}$/.test(sha256)
  ) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_INTEGRITY_UNPINNED");
  }
  const { bucket, region, request } = createS3Client(download, options);
  const { headers } = await request({ method: "HEAD" });
  const etag = assertS3DownloadHeaders({ ...download, sizeBytes, sha256 }, headers);
  return { bucket, region, pathname, sizeBytes, etag, sha256 };
};

export const createSignedCloudFrontDownloadUrl = async (download, options = {}) => {
  const { env = process.env, nowMs = Date.now() } = options;
  const { pathname } = await verifyCloudFrontDownloadMetadata(download, options);
  const origin = cloudFrontOrigin(download, env);
  if (!origin) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_ORIGIN_INVALID");
  const keyPairId = cloudFrontKeyPairId(env);
  if (!keyPairId) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID_INVALID");
  const privateKey = cloudFrontPrivateKey(env);
  if (!privateKey) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_PRIVATE_KEY_INVALID");

  const baseUrl = `${origin}/${encodeObjectKey(pathname)}`;
  const ttl = signedDownloadTtlSeconds(readOutsideEnvValue(env, "DOWNLOAD_SIGNED_URL_TTL_SECONDS"));
  const expires = Math.floor(nowMs / 1000) + ttl;
  const policy = JSON.stringify({
    Statement: [{ Resource: baseUrl, Condition: { DateLessThan: { "AWS:EpochTime": expires } } }],
  });
  const signature = sign("RSA-SHA256", Buffer.from(policy), privateKey).toString("base64")
    .replaceAll("+", "-").replaceAll("=", "_").replaceAll("/", "~");
  const url = new URL(`${baseUrl}?Expires=${expires}&Signature=${signature}` +
    `&Key-Pair-Id=${encodeURIComponent(keyPairId)}&Hash-Algorithm=SHA256`);
  const params = url.searchParams;
  if (
    url.protocol !== "https:" || url.origin !== origin || url.username || url.password || url.hash ||
    decodeURIComponent(url.pathname) !== `/${pathname}` ||
    !Number.isSafeInteger(expires) || expires <= 0 || params.get("Expires") !== String(expires) ||
    !params.get("Signature") || params.get("Key-Pair-Id") !== keyPairId || params.get("Hash-Algorithm") !== "SHA256"
  ) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_SIGNED_URL_INVALID");
  }
  return url.href;
};

export const isCloudFrontDownloadAvailable = async (download, env = process.env) => {
  try {
    await verifyCloudFrontDownloadMetadata(download, { env });
    return true;
  } catch (error) {
    if (env.NODE_ENV !== "test") logSafeError("CloudFront download availability check failed", error);
    return false;
  }
};
