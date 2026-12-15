import { createPrivateKey, sign } from "node:crypto";
import { logSafeError } from "../safeErrorLog.js";
import envValue from "../supabase/envValue.cjs";
import { createS3Client, encodeObjectKey } from "./awsS3SigV4.js";
import {
  DEFAULT_DOWNLOAD_CONTENT_TYPE,
  hasMatchingDownloadBasename as canRedirectToSignedBlobDownload,
  isCloudFrontPath,
  normalizeCdnOrigin,
} from "./downloadCatalog.js";
import {
  normalizeEtag,
  safeHeaderFileName,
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

const matchesAttachment = (value, fileName) => {
  const [type, ...params] = String(value || "").split(";").map((part) => part.trim());
  if (type.toLowerCase() !== "attachment") return false;
  let name;
  let encoded;
  for (const param of params) {
    const plain = /^filename=(?:"([^"]+)"|([\w.-]+))$/i.exec(param);
    const extended = /^filename\*=UTF-8''(.+)$/i.exec(param);
    if (plain && name === undefined) {
      name = plain[1] || plain[2];
    } else if (extended && encoded === undefined) {
      try {
        encoded = decodeURIComponent(extended[1]);
      } catch {
        return false;
      }
    } else {
      return false;
    }
  }
  if (encoded === undefined) return name === fileName;
  return encoded === fileName && (!name || name === safeHeaderFileName(fileName));
};

export const assertS3DownloadHeaders = (download, headers) => {
  if (!headers?.get) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_HEADERS_MISSING");
  const length = headers.get("content-length");
  if (!/^\d+$/.test(length) || Number(length) <= 0 || !Number.isSafeInteger(Number(length))) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_SIZE_INVALID");
  }
  if (Number(length) !== download.sizeBytes) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_SIZE_MISMATCH");

  const etag = normalizeEtag(headers.get("etag"));
  if (!etag.trim()) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_ETAG_MISSING");
  if (download.blobEtag && etag !== normalizeEtag(download.blobEtag)) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_ETAG_MISMATCH");
  }
  const mediaType = (value) => String(value || "").split(";", 1)[0].trim().toLowerCase();
  if (mediaType(headers.get("content-type")) !== mediaType(download.contentType || DEFAULT_DOWNLOAD_CONTENT_TYPE)) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_CONTENT_TYPE_MISMATCH");
  }
  const digest = headers.get("x-amz-meta-sha256")?.toLowerCase();
  if (!digest) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_SHA256_MISSING");
  if (digest !== download.sha256) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_SHA256_MISMATCH");
  if (!matchesAttachment(headers.get("content-disposition"), download.fileName)) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_DISPOSITION_MISMATCH");
  }
  return etag;
};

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
