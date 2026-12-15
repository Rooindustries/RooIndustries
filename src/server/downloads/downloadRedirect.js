const DAY_SECONDS = 24 * 60 * 60;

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

export const safeHeaderFileName = (value) =>
  String(value || "download.zip").replace(/[^\w.\- ]+/g, "_");

export const contentDisposition = (value) => {
  const fileName = String(value || "download.zip");
  return `attachment; filename="${safeHeaderFileName(fileName)}"; filename*=UTF-8''${encodeRfc3986(fileName)}`;
};
