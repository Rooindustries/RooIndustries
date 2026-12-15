const mockLogSafeError = jest.fn();

jest.mock("../server/safeErrorLog", () => ({
  logSafeError: (...args) => mockLogSafeError(...args),
}));

const {
  getDownloadBySlug,
  getPublicDownloadInfo,
  hasMatchingDownloadBasename,
  parseDownloadCatalog,
} = require("../server/downloads/downloadCatalog");

const catalogEnv = (entry) => ({
  DOWNLOAD_CATALOG_JSON: JSON.stringify([{
    sizeBytes: 3_650_722_816,
    sha256: "8".repeat(64),
    blobEtag: "verified-blob-etag",
    ...entry,
  }]),
});

describe("download catalog normalization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const cloudFront = {
    slug: "utilities",
    storageBackend: "cloudfront",
    storageBucket: "private-downloads",
    storageRegion: "eu-west-1",
    cdnOrigin: "https://downloads.rooindustries.com",
    allowedPackageTitles: ["Eligible"],
  };

  test("isolates cached CloudFront entries and exposes only public fields", () => {
    const env = catalogEnv(cloudFront);
    const [entry] = parseDownloadCatalog(env);
    expect(entry).toMatchObject(cloudFront);
    entry.allowedPackageTitles.push("Other");
    entry.storageBucket = "changed";
    const next = getDownloadBySlug("utilities", env);
    expect(next).toMatchObject(cloudFront);
    next.allowedPackageTitles.length = 0;
    expect(parseDownloadCatalog(env)[0]).toMatchObject(cloudFront);
    expect(getPublicDownloadInfo(next)).toEqual({
      slug: "utilities", fileName: "utilities.zip", title: next.title, description: next.description,
    });
    const changed = catalogEnv({ ...cloudFront, storageRegion: "us-west-2" });
    expect(getDownloadBySlug("utilities", changed).storageRegion).toBe("us-west-2");
  });

  test.each([
    { storageBucket: undefined }, { storageBucket: "bad..name" }, { storageBucket: "127.0.0.1" },
    { storageRegion: "eu-1" }, { cdnOrigin: "http://edge.test" }, { cdnOrigin: "https://edge.test/path" },
    { cdnOrigin: "https://me@edge.test" }, { cdnOrigin: "https://edge.test/#" },
    { blobPath: "archive/%2e%2e/utilities.zip" },
  ])("rejects invalid CloudFront catalog fields %j", (patch) => {
    expect(getDownloadBySlug("utilities", catalogEnv({ ...cloudFront, ...patch }))).toBeNull();
  });

  test("keeps an exact catalog filename and Blob basename mapping", () => {
    const env = catalogEnv({
      slug: "utilities",
      fileName: "utilities-2026.zip",
      blobPath: "customer-files/utilities-2026.zip",
      storageBackend: "blob",
    });

    expect(parseDownloadCatalog(env)).toEqual([
      expect.objectContaining({
        slug: "utilities",
        fileName: "utilities-2026.zip",
        blobPath: "customer-files/utilities-2026.zip",
      }),
    ]);
    expect(hasMatchingDownloadBasename(getDownloadBySlug("utilities", env))).toBe(
      true
    );
  });

  test("keeps a private Supabase bucket selection", () => {
    const env = catalogEnv({
      slug: "utilities",
      fileName: "utilities.zip",
      blobPath: "downloads/utilities.zip",
      storageBackend: "supabase",
      storageBucket: "optimization-builds-private",
    });

    expect(getDownloadBySlug("utilities", env)).toMatchObject({
      storageBackend: "supabase",
      storageBucket: "optimization-builds-private",
    });
  });

  test("rejects a Supabase catalog without an explicit private bucket", () => {
    const env = catalogEnv({
      slug: "utilities",
      fileName: "utilities.zip",
      blobPath: "downloads/utilities.zip",
      storageBackend: "supabase",
    });

    expect(getDownloadBySlug("utilities", env)).toBeNull();
  });

  test("rejects a configured filename and Blob basename mismatch", () => {
    const env = catalogEnv({
      slug: "utilities",
      fileName: "catalog-name.zip",
      blobPath: "downloads/stored-name.zip",
    });

    expect(parseDownloadCatalog(env)).toEqual([]);
    expect(getDownloadBySlug("utilities", env)).toBeNull();
    expect(mockLogSafeError).toHaveBeenCalledWith(
      "Download catalog entry is invalid",
      expect.objectContaining({ code: "download_catalog_entry_invalid" })
    );
  });

  test.each(["nested/utilities.zip", "nested\\utilities.zip"])(
    "rejects a filename containing path components: %s",
    (fileName) => {
      const env = catalogEnv({
        slug: "utilities",
        fileName,
        blobPath: "downloads/utilities.zip",
      });

      expect(getDownloadBySlug("utilities", env)).toBeNull();
    }
  );

  test("rejects Blob paths that normalize through a parent segment", () => {
    const env = catalogEnv({
      slug: "utilities",
      fileName: "utilities.zip",
      blobPath: "downloads/archive/../utilities.zip",
    });

    expect(getDownloadBySlug("utilities", env)).toBeNull();
  });

  test("retains default normalization for slugs without an invalid catalog entry", () => {
    const env = catalogEnv({
      slug: "broken-download",
      fileName: "catalog-name.zip",
      blobPath: "downloads/stored-name.zip",
    });

    expect(getDownloadBySlug("utilities", env)).toMatchObject({
      slug: "utilities",
      fileName: "utilities.zip",
      blobPath: "downloads/utilities.zip",
    });
  });

  test.each(["sizeBytes", "sha256", "blobEtag"])(
    "rejects a configured archive without mandatory %s integrity metadata",
    (missingField) => {
      const entry = {
        slug: "utilities",
        fileName: "utilities.zip",
        blobPath: "downloads/utilities.zip",
        sizeBytes: 3_650_722_816,
        sha256: "8".repeat(64),
        blobEtag: "verified-blob-etag",
      };
      delete entry[missingField];
      const env = {
        DOWNLOAD_CATALOG_JSON: JSON.stringify([entry]),
      };
      expect(getDownloadBySlug("utilities", env)).toBeNull();
    }
  );
});
