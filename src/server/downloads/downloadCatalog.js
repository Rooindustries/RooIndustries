import path from "node:path";
import posixPath from "node:path/posix";
import { logSafeError } from "../safeErrorLog.js";
import { isAwsRegion, isS3Bucket } from "./awsS3SigV4.js";

const DEFAULT_DOWNLOAD_ROOT = "downloads";
const DEFAULT_DOWNLOAD_CONTENT_TYPE = "application/zip";
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const VALID_BACKENDS = ["blob", "cloudfront", "local", "r2", "supabase"];

const titleFromSlug = (slug) =>
  String(slug || "").split("-").filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
const asArray = (value) => (!value ? [] : Array.isArray(value) ? value : [value]);
const normalizeStorageBackend = (value) => {
  const n = String(value || "").trim().toLowerCase();
  return VALID_BACKENDS.includes(n) ? n : "";
};

export const normalizeCdnOrigin = (value) => {
  if (typeof value !== "string" || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(value)) return "";
  try { return new URL(value).origin; } catch { return ""; }
};

const normalizeStorageBucket = (value) => {
  const n = String(value || "").trim();
  if (!n) return "";
  return /^[A-Za-z0-9_!.*'() &$@=;:+,?-]{1,100}$/.test(n) ? n : null;
};

export const normalizeDownloadSlug = (value) => {
  const n = String(value || "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return n && SLUG_PATTERN.test(n) ? n : "";
};

const sanitizeFileName = (value, fallback) => {
  const fileName = String(value || fallback || "").trim();
  if (
    !fileName || fileName !== path.basename(fileName) ||
    fileName.includes("/") || fileName.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(fileName) || !fileName.toLowerCase().endsWith(".zip")
  ) return "";
  return fileName;
};

const sanitizeBlobPath = (value, fallback) => {
  const raw = String(value || fallback || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!raw) return "";
  const normalized = posixPath.normalize(raw);
  if (
    normalized === "." || normalized.startsWith("../") || normalized.includes("/../") ||
    raw.split("/").includes("..") || normalized.split("/").includes("..")
  ) return "";
  return normalized;
};

export const hasMatchingDownloadBasename = (download = {}) => {
  const rawFileName = String(download.fileName || "");
  const rawBlobPath = String(download.blobPath || "");
  const fileName = rawFileName.trim();
  const blobPath = sanitizeBlobPath(rawBlobPath);
  return Boolean(fileName && blobPath && rawFileName === fileName && rawBlobPath === blobPath && posixPath.basename(blobPath) === fileName);
};

export const isCloudFrontPath = (key) =>
  typeof key === "string" && key.length > 0 && key.isWellFormed() && key === sanitizeBlobPath(key) &&
  !key.endsWith("/") && !/[\x00-\x1f\x7f]|%(?:2e|2f|5c)/i.test(key);

export const isR2Path = (key) => isCloudFrontPath(key) && !/^_(?:upload|locks)(?:\/|$)/i.test(key);

const normalizeExpectedSize = (entry = {}) => {
  const raw = entry.sizeBytes ?? entry.size;
  if (raw === undefined || raw === null || raw === "") return 0;
  const size = Number(raw);
  return Number.isSafeInteger(size) && size > 0 ? size : -1;
};

const normalizeSha256 = (value) => {
  const n = String(value || "").trim().toLowerCase();
  return !n ? "" : /^[a-f0-9]{64}$/.test(n) ? n : null;
};

const normalizeEtag = (value) => {
  const n = String(value || "").trim();
  return !n ? "" : n.length <= 256 && !/[\x00-\x1f\x7f]/.test(n) ? n : null;
};

export const normalizeCatalogEntry = (entry = {}, { requireIntegrity = true } = {}) => {
  const slug = normalizeDownloadSlug(entry.slug);
  if (!slug) return null;
  const fileName = sanitizeFileName(entry.fileName || entry.filename, `${slug}.zip`);
  if (!fileName) return null;
  const blobPath = sanitizeBlobPath(entry.blobPath, `downloads/${fileName}`);
  if (!blobPath || !hasMatchingDownloadBasename({ fileName, blobPath })) return null;
  const sizeBytes = normalizeExpectedSize(entry);
  const sha256 = normalizeSha256(entry.sha256);
  const blobEtag = normalizeEtag(entry.blobEtag ?? entry.etag);
  const storageBackend = normalizeStorageBackend(entry.storageBackend || entry.backend);
  const storageBucket = normalizeStorageBucket(entry.storageBucket);
  const storageRegion = entry.storageRegion;
  const cdnOrigin = normalizeCdnOrigin(entry.cdnOrigin);
  if (
    sizeBytes < 0 || sha256 === null || blobEtag === null || storageBucket === null ||
    (storageRegion !== undefined && !isAwsRegion(storageRegion)) ||
    (entry.cdnOrigin !== undefined && !cdnOrigin) ||
    (storageBackend === "cloudfront" && (!isS3Bucket(entry.storageBucket) || !isCloudFrontPath(entry.blobPath ?? blobPath))) ||
    (storageBackend === "r2" && !isR2Path(entry.blobPath ?? blobPath)) ||
    (storageBackend === "supabase" && !storageBucket) ||
    (requireIntegrity && (sizeBytes <= 0 || !sha256 || !blobEtag))
  ) return null;

  return {
    slug,
    title: String(entry.title || "").trim() || `${titleFromSlug(slug)} Download`,
    description:
      String(entry.description || "").trim() ||
      "Enter the Order ID and booking email from your Roo Industries confirmation email to start the download.",
    fileName,
    blobPath,
    storageBucket,
    storageBackend,
    ...(storageRegion && { storageRegion }),
    ...(cdnOrigin && { cdnOrigin }),
    contentType: String(entry.contentType || "").trim() || DEFAULT_DOWNLOAD_CONTENT_TYPE,
    sizeBytes,
    sha256,
    blobEtag,
    allowedPackageTitles: asArray(entry.allowedPackageTitles || entry.packages).map((item) => String(item || "").trim()).filter(Boolean),
  };
};

export const downloadCatalogEntries = (parsed) =>
  Array.isArray(parsed)
    ? parsed
    : Object.entries(parsed || {}).map(([slug, value]) => ({ slug, ...(value && typeof value === "object" ? value : {}) }));

const parseCatalog = (raw) => {
  if (!raw) return { entries: [], invalidSlugs: new Set(), malformed: false };
  try {
    const entries = [];
    const invalidSlugs = new Set();
    for (const sourceEntry of downloadCatalogEntries(JSON.parse(raw))) {
      const normalized = normalizeCatalogEntry(sourceEntry);
      if (normalized) { entries.push(normalized); continue; }
      const configuredSlug = normalizeDownloadSlug(sourceEntry?.slug);
      if (configuredSlug) invalidSlugs.add(configuredSlug);
      logSafeError("Download catalog entry is invalid", Object.assign(new Error("Download catalog entry is invalid."), { code: "download_catalog_entry_invalid" }));
    }
    return { entries, invalidSlugs, malformed: false };
  } catch (error) {
    logSafeError("Download catalog configuration is invalid", error);
    return { entries: [], invalidSlugs: new Set(), malformed: true };
  }
};

let cachedCatalog;
const readDownloadCatalog = (env) => {
  const raw = String(env.DOWNLOAD_CATALOG_JSON || "");
  if (cachedCatalog?.raw !== raw) cachedCatalog = { raw, ...parseCatalog(raw.trim()) };
  return cachedCatalog;
};

const cloneEntry = (entry) => ({ ...entry, allowedPackageTitles: [...entry.allowedPackageTitles] });

export const getDownloadBySlug = (slug, env = process.env) => {
  const normalizedSlug = normalizeDownloadSlug(slug);
  if (!normalizedSlug) return null;
  const catalog = readDownloadCatalog(env);
  const configured = catalog.entries.find((entry) => entry.slug === normalizedSlug);
  if (configured) return cloneEntry(configured);
  if (catalog.malformed || catalog.invalidSlugs.has(normalizedSlug)) return null;
  return normalizeCatalogEntry({ slug: normalizedSlug }, { requireIntegrity: false });
};

export const getDownloadRootDir = (env = process.env) =>
  path.resolve(process.cwd(), String(env.DOWNLOAD_ROOT_DIR || DEFAULT_DOWNLOAD_ROOT));

export const resolveDownloadFilePath = (download, env = process.env) => {
  if (!download?.fileName) throw new Error("Download file name is required.");
  const rootDir = getDownloadRootDir(env);
  const filePath = path.resolve(rootDir, download.fileName);
  if (filePath !== rootDir && !filePath.startsWith(`${rootDir}${path.sep}`)) {
    throw new Error("Download file path escapes the download root.");
  }
  return filePath;
};

export const getPublicDownloadInfo = ({ slug, title, description, fileName }) => ({ slug, title, description, fileName });
