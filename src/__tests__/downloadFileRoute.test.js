const mockCanRedirectToSignedBlobDownload = jest.fn();
const mockCreateSignedBlobUrl = jest.fn();
const mockCreateSignedCloudFrontUrl = jest.fn();
const mockCreateSignedR2Url = jest.fn();
const mockCreateSignedSupabaseUrl = jest.fn();
const mockGetDocument = jest.fn();
const mockGetDownloadBySlug = jest.fn();
const mockGetStorageBackend = jest.fn();
const mockLogSafeError = jest.fn();
const mockStreamDownload = jest.fn();
const mockValidateBooking = jest.fn();
const mockVerifyDownloadToken = jest.fn();

jest.mock("../server/downloads/downloadAccess", () => ({
  createDownloadDataClient: jest.fn(() => ({ getDocument: mockGetDocument })),
  validateBookingForDownloadToken: (...args) => mockValidateBooking(...args),
}));
jest.mock("../server/downloads/downloadCatalog", () => ({
  getDownloadBySlug: (...args) => mockGetDownloadBySlug(...args),
}));
jest.mock("../server/downloads/downloadStorage", () => ({
  canRedirectToSignedBlobDownload: (...args) =>
    mockCanRedirectToSignedBlobDownload(...args),
  createSignedBlobDownloadUrl: (...args) => mockCreateSignedBlobUrl(...args),
  createSignedCloudFrontDownloadUrl: (...args) => mockCreateSignedCloudFrontUrl(...args),
  createSignedR2DownloadUrl: (...args) => mockCreateSignedR2Url(...args),
  createSignedSupabaseDownloadUrl: (...args) =>
    mockCreateSignedSupabaseUrl(...args),
  DOWNLOAD_STORAGE_BLOB: "blob",
  DOWNLOAD_STORAGE_CLOUDFRONT: "cloudfront",
  DOWNLOAD_STORAGE_R2: "r2",
  DOWNLOAD_STORAGE_SUPABASE: "supabase",
  getDownloadStorageBackend: (...args) => mockGetStorageBackend(...args),
  streamDownload: (...args) => mockStreamDownload(...args),
}));
jest.mock("../server/downloads/downloadToken", () => ({
  verifyDownloadToken: (...args) => mockVerifyDownloadToken(...args),
}));
jest.mock("../server/safeErrorLog", () => ({
  logSafeError: (...args) => mockLogSafeError(...args),
}));

const { GET } = require("../../app/api/downloads/file/route.js");

const catalogDownload = {
  slug: "utilities",
  fileName: "utilities.zip",
  blobPath: "downloads/utilities.zip",
  storageBackend: "blob",
};

const authorizedPayload = {
  slug: "utilities",
  fileName: "utilities.zip",
  bookingId: "booking-private",
  emailHash: "email-hash",
};

const request = (cookie = "download_access=temporary-cookie-token", extraHeaders = {}) =>
  new Request("https://www.rooindustries.com/api/downloads/file", {
    headers: {
      ...(cookie ? { cookie } : {}),
      ...extraHeaders,
    },
  });

describe("download file route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyDownloadToken.mockReturnValue({
      ok: true,
      payload: authorizedPayload,
    });
    mockGetDownloadBySlug.mockReturnValue(catalogDownload);
    mockGetDocument.mockResolvedValue({ _id: "booking-private" });
    mockValidateBooking.mockReturnValue({ ok: true });
    mockGetStorageBackend.mockReturnValue("blob");
    mockCanRedirectToSignedBlobDownload.mockReturnValue(true);
    mockCreateSignedBlobUrl.mockResolvedValue(
      "https://store.private.blob.vercel-storage.com/downloads/utilities.zip" +
        "?vercel-blob-delegation=delegation&vercel-blob-signature=signed&download=1"
    );
  });

  test("redirects an authorized Blob download with private no-store headers", async () => {
    const response = await GET(request());
    const location = new URL(response.headers.get("location"));

    expect(response.status).toBe(307);
    expect(location.hostname).toBe("store.private.blob.vercel-storage.com");
    expect(location.pathname).toBe("/downloads/utilities.zip");
    expect(location.searchParams.get("download")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(response.headers.get("location")).not.toContain("booking-private");
    expect(response.headers.get("location")).not.toContain("email-hash");
    expect(response.headers.get("location")).not.toContain(
      "temporary-cookie-token"
    );
    expect(mockCreateSignedBlobUrl).toHaveBeenCalledWith(catalogDownload);
    expect(mockCreateSignedSupabaseUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("redirects a verified CloudFront file with the same private response headers", async () => {
    mockGetStorageBackend.mockReturnValue("cloudfront");
    const location = "https://fixture.cloudfront.net/downloads/utilities.zip?Expires=123&Signature=fixture";
    mockCreateSignedCloudFrontUrl.mockResolvedValue(location);
    const response = await GET(request());
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(location);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("set-cookie")).toContain("download_access=; Path=/api/downloads/file;");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(mockCreateSignedCloudFrontUrl).toHaveBeenCalledWith(catalogDownload);
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("a CloudFront metadata failure cannot redirect or fall through to streaming", async () => {
    mockGetStorageBackend.mockReturnValue("cloudfront");
    mockCreateSignedCloudFrontUrl.mockRejectedValue(new Error("Metadata mismatch"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("redirects an authorized Supabase download through the same gate", async () => {
    const supabaseDownload = {
      ...catalogDownload,
      storageBackend: "supabase",
      storageBucket: "optimization-builds-private",
    };
    mockGetDownloadBySlug.mockReturnValue(supabaseDownload);
    mockGetStorageBackend.mockReturnValue("supabase");
    mockCreateSignedSupabaseUrl.mockResolvedValue(
      "https://storage.test/storage/v1/object/sign/" +
        "optimization-builds-private/downloads/utilities.zip" +
        "?token=signed&download=utilities.zip"
    );

    const response = await GET(request());
    const location = new URL(response.headers.get("location"));

    expect(response.status).toBe(307);
    expect(location.pathname).toBe(
      "/storage/v1/object/sign/optimization-builds-private/" +
        "downloads/utilities.zip"
    );
    expect(location.searchParams.get("download")).toBe("utilities.zip");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(mockCreateSignedSupabaseUrl).toHaveBeenCalledWith(supabaseDownload);
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("falls back to streaming with the catalog filename when basenames differ", async () => {
    const mismatchedDownload = {
      ...catalogDownload,
      fileName: "catalog-name.zip",
      blobPath: "downloads/stored-name.zip",
    };
    mockGetDownloadBySlug.mockReturnValue(mismatchedDownload);
    mockVerifyDownloadToken.mockReturnValue({
      ok: true,
      payload: { ...authorizedPayload, fileName: "catalog-name.zip" },
    });
    mockCanRedirectToSignedBlobDownload.mockReturnValue(false);
    mockStreamDownload.mockResolvedValue({
      stream: "PK",
      contentType: "application/zip",
      contentLength: 2,
      etag: "blob-etag",
      cacheControl: "private, no-store",
    });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"catalog-name.zip\"; " +
        "filename*=UTF-8''catalog-name.zip"
    );
    expect(response.headers.get("content-length")).toBe("2");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedSupabaseUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).toHaveBeenCalledWith(mismatchedDownload);
  });

  test("redirects a verified R2 file with private response headers", async () => {
    mockGetStorageBackend.mockReturnValue("r2");
    const location = "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=123&sig=fixture";
    mockCreateSignedR2Url.mockResolvedValue(location);
    const response = await GET(request());
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(location);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(mockCreateSignedR2Url).toHaveBeenCalledWith(catalogDownload);
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("returns a same-origin JSON handoff for turbo mode and clears the cookie", async () => {
    const r2Download = {
      ...catalogDownload,
      storageBackend: "r2",
      sizeBytes: 3_695_688_658,
      blobEtag: '"r2-etag"',
    };
    mockGetDownloadBySlug.mockReturnValue(r2Download);
    mockGetStorageBackend.mockReturnValue("r2");
    const signed = "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=123&sig=fixture";
    mockCreateSignedR2Url.mockResolvedValue(signed);

    const response = await GET(
      request("download_access=temporary-cookie-token", {
        "x-roo-download-mode": "turbo",
        "sec-fetch-site": "same-origin",
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(response.headers.get("vary")).toContain("X-Roo-Download-Mode");
    await expect(response.json()).resolves.toEqual({
      ok: true,
      url: signed,
      fileName: "utilities.zip",
      sizeBytes: 3_695_688_658,
      etag: "r2-etag",
    });
  });

  test("rejects cross-origin turbo handoff and returns 409 fallback on local backend without clearing cookie", async () => {
    const crossSite = await GET(
      request("download_access=temporary-cookie-token", {
        "x-roo-download-mode": "turbo",
        "sec-fetch-site": "cross-site",
      }),
    );
    expect(crossSite.status).toBe(403);
    expect(mockGetDocument).not.toHaveBeenCalled();

    mockGetStorageBackend.mockReturnValue("local");
    const localFallback = await GET(
      request("download_access=temporary-cookie-token", {
        "x-roo-download-mode": "turbo",
        "sec-fetch-site": "same-origin",
      }),
    );
    expect(localFallback.status).toBe(409);
    expect(localFallback.headers.get("set-cookie")).toBeNull();
    await expect(localFallback.json()).resolves.toMatchObject({ ok: false, fallback: true });

    mockGetStorageBackend.mockReturnValue("blob");
    const blobFallback = await GET(
      request("download_access=temporary-cookie-token", {
        "x-roo-download-mode": "turbo",
        "sec-fetch-site": "same-origin",
      }),
    );
    expect(blobFallback.status).toBe(409);
    expect(blobFallback.headers.get("set-cookie")).toBeNull();
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test.each(["blob", "supabase", "cloudfront", "r2"])("never signs %s for an invalid token", async (backend) => {
    mockGetStorageBackend.mockReturnValue(backend);
    mockVerifyDownloadToken.mockReturnValue({
      ok: false,
      reason: "download_token_invalid_signature",
    });

    const response = await GET(request("download_access=invalid-token"));

    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(mockCreateSignedCloudFrontUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedR2Url).not.toHaveBeenCalled();
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedSupabaseUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test.each(["blob", "supabase", "cloudfront", "r2"])("never signs %s for a revoked booking", async (backend) => {
    mockGetStorageBackend.mockReturnValue(backend);
    mockValidateBooking.mockReturnValue({
      ok: false,
      status: 403,
      error: "This booking is not eligible for this download.",
    });

    const response = await GET(request());

    expect(response.status).toBe(403);
    expect(mockCreateSignedCloudFrontUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedR2Url).not.toHaveBeenCalled();
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedSupabaseUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("returns a temporary failure when the booking lookup rejects", async () => {
    const lookupError = new Error("booking backend unavailable");
    mockGetDocument.mockRejectedValue(lookupError);

    const response = await GET(request());

    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Download is temporarily unavailable.");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mockLogSafeError).toHaveBeenCalledWith(
      "Download booking lookup failed",
      lookupError
    );
    expect(mockValidateBooking).not.toHaveBeenCalled();
    expect(mockCreateSignedCloudFrontUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedSupabaseUrl).not.toHaveBeenCalled();
    expect(mockStreamDownload).not.toHaveBeenCalled();
  });

  test("preserves local streaming and attachment disposition", async () => {
    mockGetStorageBackend.mockReturnValue("local");
    mockStreamDownload.mockResolvedValue({
      stream: "PK",
      contentType: "application/zip",
      contentLength: 2,
      etag: "local-etag",
      cacheControl: "private, no-store",
    });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("2");
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"utilities.zip\"; filename*=UTF-8''utilities.zip"
    );
    expect(mockStreamDownload).toHaveBeenCalledTimes(1);
    expect(mockCreateSignedBlobUrl).not.toHaveBeenCalled();
    expect(mockCreateSignedSupabaseUrl).not.toHaveBeenCalled();
  });
});
