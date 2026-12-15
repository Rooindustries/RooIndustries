import { createHmac } from "node:crypto";
import { logSafeError } from "../safeErrorLog.js";
import envValue from "../supabase/envValue.cjs";
import {
  hasMatchingDownloadBasename as canRedirectToSignedBlobDownload,
  isR2Path,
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
const DEFAULT_HEAD_TIMEOUT_MS = 15_000;
const HEAD_SIGNATURE_TTL_SECONDS = 60;

export const r2Origin = (download = {}, env = process.env) => {
  const origin = normalizeCdnOrigin(
    download.cdnOrigin ?? readOutsideEnvValue(env, "DOWNLOAD_R2_ORIGIN"),
  );
  if (!origin) return "";
  const host = new URL(origin).hostname;
  return env.NODE_ENV === "test" ||
    /^[a-z0-9-]+\.rooindustries\.workers\.dev$/.test(host) ||
    /^(?:[a-z0-9-]+\.)+rooindustries\.com$/.test(host)
    ? origin
    : "";
};

export const r2SigningSecret = (env = process.env) => {
  const secret = readOutsideEnvValue(env, "DOWNLOAD_R2_SIGNING_SECRET");
  return secret.length >= 32 && /^\S+$/.test(secret) ? secret : "";
};

const verifyBuiltSignedUrl = (href, origin, pathname, checks) => {
  const url = new URL(href);
  let decodedPath = "";
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    throw unavailableDownloadError("DOWNLOAD_R2_SIGNED_URL_INVALID");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    decodedPath !== `/${pathname}` ||
    checks.some(([key, expected]) => url.searchParams.get(key) !== expected)
  ) {
    throw unavailableDownloadError("DOWNLOAD_R2_SIGNED_URL_INVALID");
  }
  return url.href;
};

export const signR2HeadPath = ({ origin, pathname, secret, expires }) => {
  if (!Number.isSafeInteger(expires) || expires <= 0) {
    throw unavailableDownloadError("DOWNLOAD_R2_SIGNED_URL_INVALID");
  }
  const encodedPath = encodeObjectKey(pathname);
  const signature = createHmac("sha256", secret)
    .update(`HEAD\n${pathname}\n${expires}`)
    .digest("base64url");
  return verifyBuiltSignedUrl(
    `${origin}/${encodedPath}?m=head&exp=${expires}&sig=${encodeURIComponent(signature)}`,
    origin,
    pathname,
    [
      ["m", "head"],
      ["exp", String(expires)],
      ["sig", signature],
    ],
  );
};

export const signR2DownloadPath = ({ origin, pathname, etag, secret, expires }) => {
  const version = normalizeEtag(etag);
  if (
    !Number.isSafeInteger(expires) ||
    expires <= 0 ||
    !version ||
    version.length > 256 ||
    /[\x00-\x1f\x7f\s]/.test(version)
  ) {
    throw unavailableDownloadError("DOWNLOAD_R2_SIGNED_URL_INVALID");
  }
  const encodedPath = encodeObjectKey(pathname);
  const signature = createHmac("sha256", secret)
    .update(`GET\n${pathname}\n${version}\n${expires}`)
    .digest("base64url");
  return verifyBuiltSignedUrl(
    `${origin}/${encodedPath}?v=${encodeURIComponent(version)}&exp=${expires}&sig=${encodeURIComponent(signature)}`,
    origin,
    pathname,
    [
      ["v", version],
      ["exp", String(expires)],
      ["sig", signature],
    ],
  );
};

export const assertR2DownloadHeaders = (download, headers) =>
  assertSignedDownloadHeaders(download, headers, "DOWNLOAD_R2");

const resolveHeadTarget = (origin, env) => {
  if (env.NODE_ENV === "test") {
    const endpoint = readOutsideEnvValue(env, "DOWNLOAD_R2_ENDPOINT");
    if (endpoint) {
      let parsed;
      try {
        parsed = new URL(endpoint);
      } catch {
        throw unavailableDownloadError("DOWNLOAD_R2_ENDPOINT_INVALID");
      }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw unavailableDownloadError("DOWNLOAD_R2_ENDPOINT_INVALID");
      }
      return parsed.origin;
    }
  }
  return origin;
};

export const verifyR2DownloadMetadata = async (download, options = {}) => {
  const {
    env = process.env,
    fetchImpl = fetch,
    nowMs = Date.now(),
    timeoutMs = DEFAULT_HEAD_TIMEOUT_MS,
    signal: callerSignal,
  } = options;
  const pathname = download?.blobPath;
  if (!isR2Path(pathname) || !canRedirectToSignedBlobDownload(download)) {
    throw unavailableDownloadError("DOWNLOAD_R2_PATH_INVALID", 404);
  }
  const sizeBytes = Number(download.sizeBytes);
  const sha256 = String(download.sha256 || "").trim().toLowerCase();
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    !normalizeEtag(download.blobEtag).trim() ||
    !/^[a-f0-9]{64}$/.test(sha256)
  ) {
    throw unavailableDownloadError("DOWNLOAD_R2_INTEGRITY_UNPINNED");
  }
  const origin = r2Origin(download, env);
  if (!origin) throw unavailableDownloadError("DOWNLOAD_R2_ORIGIN_INVALID");
  const secret = r2SigningSecret(env);
  if (!secret) throw unavailableDownloadError("DOWNLOAD_R2_SIGNING_SECRET_INVALID");

  const headExpires = Math.floor(nowMs / 1000) + HEAD_SIGNATURE_TTL_SECONDS;
  const signedHref = signR2HeadPath({ origin, pathname, secret, expires: headExpires });
  const headOrigin = resolveHeadTarget(origin, env);
  const headUrl = headOrigin === origin
    ? signedHref
    : `${headOrigin}${new URL(signedHref).pathname}${new URL(signedHref).search}`;

  if (callerSignal?.aborted) throw unavailableDownloadError("DOWNLOAD_R2_ABORTED");
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  let response;
  try {
    response = await fetchImpl(headUrl, {
      method: "HEAD",
      redirect: "error",
      cache: "no-store",
      signal,
    });
  } catch {
    if (callerSignal?.aborted) throw unavailableDownloadError("DOWNLOAD_R2_ABORTED");
    throw unavailableDownloadError(
      timeoutSignal.aborted ? "DOWNLOAD_R2_TIMEOUT" : "DOWNLOAD_R2_NETWORK_ERROR",
    );
  }
  if (response.status !== 200) {
    throw unavailableDownloadError(`DOWNLOAD_R2_HTTP_${response.status}`);
  }
  const etag = assertR2DownloadHeaders({ ...download, sizeBytes, sha256 }, response.headers);
  return { origin, pathname, sizeBytes, etag, sha256 };
};

export const createSignedR2DownloadUrl = async (download, options = {}) => {
  const { env = process.env, nowMs = Date.now() } = options;
  const { origin, pathname, etag } = await verifyR2DownloadMetadata(download, options);
  const secret = r2SigningSecret(env);
  if (!secret) throw unavailableDownloadError("DOWNLOAD_R2_SIGNING_SECRET_INVALID");
  const ttl = signedDownloadTtlSeconds(readOutsideEnvValue(env, "DOWNLOAD_SIGNED_URL_TTL_SECONDS"));
  const expires = Math.floor(nowMs / 1000) + ttl;
  return signR2DownloadPath({ origin, pathname, etag, secret, expires });
};

export const isR2DownloadAvailable = async (download, env = process.env) => {
  try {
    await verifyR2DownloadMetadata(download, { env });
    return true;
  } catch (error) {
    if (env.NODE_ENV !== "test") logSafeError("R2 download availability check failed", error);
    return false;
  }
};
