import { getDownloadBySlug } from "@/src/server/downloads/downloadCatalog";
import { contentDisposition, normalizeEtag } from "@/src/server/downloads/downloadRedirect";
import {
  createDownloadDataClient,
  validateBookingForDownloadToken,
} from "@/src/server/downloads/downloadAccess";
import {
  canRedirectToSignedBlobDownload,
  createSignedBlobDownloadUrl,
  createSignedCloudFrontDownloadUrl,
  createSignedR2DownloadUrl,
  createSignedSupabaseDownloadUrl,
  DOWNLOAD_STORAGE_BLOB,
  DOWNLOAD_STORAGE_CLOUDFRONT,
  DOWNLOAD_STORAGE_R2,
  DOWNLOAD_STORAGE_SUPABASE,
  getDownloadStorageBackend,
  streamDownload,
} from "@/src/server/downloads/downloadStorage";
import { verifyDownloadToken } from "@/src/server/downloads/downloadToken";
import { logSafeError } from "@/src/server/safeErrorLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const textHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const signers = new Map([
  [DOWNLOAD_STORAGE_BLOB, createSignedBlobDownloadUrl],
  [DOWNLOAD_STORAGE_CLOUDFRONT, createSignedCloudFrontDownloadUrl],
  [DOWNLOAD_STORAGE_R2, createSignedR2DownloadUrl],
  [DOWNLOAD_STORAGE_SUPABASE, createSignedSupabaseDownloadUrl],
]);

const jsonResponse = (payload, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...textHeaders,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });

const isAllowedTurboOrigin = (request, url) => {
  const secFetchSite = String(request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") return false;
  const origin = String(request.headers.get("origin") || "").trim();
  if (origin && origin !== url.origin) return false;
  return true;
};

const textResponse = (message, status = 400) =>
  new Response(message, {
    status,
    headers: {
      ...textHeaders,
      "Content-Type": "text/plain; charset=utf-8",
    },
  });

const clearAccessCookie = () =>
  [
    "download_access=",
    "Path=/api/downloads/file",
    "HttpOnly",
    "SameSite=Strict",
    process.env.NODE_ENV === "production" ? "Secure" : "",
    "Max-Age=0",
  ]
    .filter(Boolean)
    .join("; ");

const readCookie = (request, name) => {
  const prefix = `${name}=`;
  const match = String(request.headers.get("cookie") || "")
    .split(";")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(prefix));
  if (!match) return "";
  try {
    return decodeURIComponent(match.slice(prefix.length));
  } catch {
    return "";
  }
};

const readLegacyToken = (url) => {
  const deadline = new Date(
    String(process.env.PAYMENT_LEGACY_COMPLETION_UNTIL || "")
  ).getTime();
  if (!Number.isFinite(deadline) || deadline <= Date.now()) return "";
  return url.searchParams.get("token") || "";
};

export async function GET(request) {
  const url = new URL(request.url);
  const wantsTurbo =
    String(request.headers.get("x-roo-download-mode") || "").trim().toLowerCase() === "turbo";
  if (wantsTurbo && !isAllowedTurboOrigin(request, url)) {
    return textResponse("Cross-origin download handoff is not allowed.", 403);
  }
  const token = readCookie(request, "download_access") || readLegacyToken(url);
  if (url.searchParams.has("token") && !token) {
    return textResponse("This legacy download link expired.", 410);
  }
  const verified = verifyDownloadToken({ token });

  if (!verified.ok) {
    return textResponse("This download link is invalid or expired.", 403);
  }

  const download = getDownloadBySlug(verified.payload.slug);
  if (!download || download.fileName !== verified.payload.fileName) {
    return textResponse("Download not found.", 404);
  }

  const client = createDownloadDataClient();
  let booking;
  try {
    booking = await client.getDocument(verified.payload.bookingId);
  } catch (error) {
    logSafeError("Download booking lookup failed", error);
    return textResponse("Download is temporarily unavailable.", 503);
  }
  const access = validateBookingForDownloadToken({
    booking,
    emailHash: verified.payload.emailHash,
    download,
  });

  if (!access.ok) {
    return textResponse(access.error, access.status);
  }

  const backend = getDownloadStorageBackend(download);
  const sign = signers.get(backend);
  if (wantsTurbo && backend === DOWNLOAD_STORAGE_BLOB) {
    return jsonResponse(
      {
        ok: false,
        fallback: true,
        error: "Multi-stream download is unavailable for this storage backend.",
      },
      409,
      { Vary: "X-Roo-Download-Mode" },
    );
  }
  if (sign && canRedirectToSignedBlobDownload(download)) {
    try {
      const signedUrl = await sign(download);
      if (wantsTurbo) {
        return jsonResponse(
          {
            ok: true,
            url: signedUrl,
            fileName: download.fileName,
            sizeBytes: Number(download.sizeBytes || 0),
            etag: normalizeEtag(download.blobEtag || ""),
          },
          200,
          {
            "Referrer-Policy": "no-referrer",
            "Set-Cookie": clearAccessCookie(),
            Vary: "X-Roo-Download-Mode",
          },
        );
      }
      return new Response(null, {
        status: 307,
        headers: {
          "Cache-Control": "private, no-store",
          Location: signedUrl,
          "Referrer-Policy": "no-referrer",
          "Set-Cookie": clearAccessCookie(),
          Vary: "X-Roo-Download-Mode",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (error) {
      logSafeError("Signed download URL failed", error);
      const suppliedStatus = Number(error?.status || 0);
      const status = suppliedStatus >= 400 && suppliedStatus < 500 ? suppliedStatus : 503;
      return textResponse("Download file is not available.", status);
    }
  }

  if (wantsTurbo) {
    return jsonResponse(
      {
        ok: false,
        fallback: true,
        error: "Multi-stream download is unavailable for this storage backend.",
      },
      409,
      { Vary: "X-Roo-Download-Mode" },
    );
  }

  let downloadStream = null;
  try {
    downloadStream = await streamDownload(download);
  } catch (error) {
    logSafeError("Download stream failed", error);
    const suppliedStatus = Number(error?.status || 0);
    const status = suppliedStatus >= 400 && suppliedStatus < 500 ? suppliedStatus : 503;
    return textResponse("Download file is not available.", status);
  }

  const headers = {
    "Cache-Control": downloadStream.cacheControl || "private, no-store",
    "Content-Type": downloadStream.contentType || "application/zip",
    "Content-Disposition": contentDisposition(download.fileName),
    "X-Content-Type-Options": "nosniff",
    "Set-Cookie": clearAccessCookie(),
  };

  if (downloadStream.contentLength) {
    headers["Content-Length"] = String(downloadStream.contentLength);
  }
  if (downloadStream.etag) {
    headers.ETag = downloadStream.etag;
  }

  return new Response(downloadStream.stream, {
    status: 200,
    headers,
  });
}
