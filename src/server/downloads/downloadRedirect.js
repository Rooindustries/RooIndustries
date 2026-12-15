const DAY_SECONDS = 24 * 60 * 60;
const DEFAULT_CONTENT_TYPE = "application/zip";

export const signedDownloadTtlSeconds = (value) => {
  const configured = Number(value);
  if (!Number.isFinite(configured)) return DAY_SECONDS;
  return Math.min(7 * DAY_SECONDS, Math.max(DAY_SECONDS, Math.trunc(configured)));
};

export const unavailableDownloadError = (code = "DOWNLOAD_FILE_UNAVAILABLE", status = 503) =>
  Object.assign(new Error("Download file is not available."), { status, code });

export const normalizeEtag = (value) =>
  String(value || "").trim().replace(/^W\//, "").replace(/^"|"$/g, "");

export const encodeRfc3986 = (value) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );

export const encodeObjectKey = (key) =>
  key.split("/").map(encodeRfc3986).join("/");

export const safeHeaderFileName = (value) =>
  String(value || "download.zip").replace(/[^\w.\- ]+/g, "_");

export const contentDisposition = (value) => {
  const fileName = String(value || "download.zip");
  return `attachment; filename="${safeHeaderFileName(fileName)}"; filename*=UTF-8''${encodeRfc3986(fileName)}`;
};

export const matchesAttachment = (value, fileName) => {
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

export const assertSignedDownloadHeaders = (download, headers, prefix) => {
  if (!headers?.get) throw unavailableDownloadError(`${prefix}_HEADERS_MISSING`);
  const length = headers.get("content-length");
  if (!/^\d+$/.test(length) || Number(length) <= 0 || !Number.isSafeInteger(Number(length))) {
    throw unavailableDownloadError(`${prefix}_SIZE_INVALID`);
  }
  if (Number(length) !== download.sizeBytes) throw unavailableDownloadError(`${prefix}_SIZE_MISMATCH`);

  const etag = normalizeEtag(headers.get("etag"));
  if (!etag.trim()) throw unavailableDownloadError(`${prefix}_ETAG_MISSING`);
  if (download.blobEtag && etag !== normalizeEtag(download.blobEtag)) {
    throw unavailableDownloadError(`${prefix}_ETAG_MISMATCH`);
  }
  const mediaType = (value) => String(value || "").split(";", 1)[0].trim().toLowerCase();
  if (mediaType(headers.get("content-type")) !== mediaType(download.contentType || DEFAULT_CONTENT_TYPE)) {
    throw unavailableDownloadError(`${prefix}_CONTENT_TYPE_MISMATCH`);
  }
  const digest = headers.get("x-amz-meta-sha256")?.toLowerCase();
  if (!digest) throw unavailableDownloadError(`${prefix}_SHA256_MISSING`);
  if (digest !== download.sha256) throw unavailableDownloadError(`${prefix}_SHA256_MISMATCH`);
  if (!matchesAttachment(headers.get("content-disposition"), download.fileName)) {
    throw unavailableDownloadError(`${prefix}_DISPOSITION_MISMATCH`);
  }
  return etag;
};
