const { createHash, createVerify, generateKeyPairSync } = require("node:crypto");
const { createS3Client, isS3Bucket, signS3Request } = require("../server/downloads/awsS3SigV4");
const {
  createSignedCloudFrontDownloadUrl,
  DOWNLOAD_STORAGE_CLOUDFRONT,
  getDownloadStorageBackend,
  isDownloadAvailable,
  streamDownload,
  verifyCloudFrontDownloadMetadata,
} = require("../server/downloads/downloadStorage");

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const env = {
  NODE_ENV: "production",
  DOWNLOAD_CLOUDFRONT_ORIGIN: "https://edge.cloudfront.net/",
  DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID: "KEXAMPLE1234",
  DOWNLOAD_CLOUDFRONT_PRIVATE_KEY: pem,
  DOWNLOAD_S3_BUCKET: "archive-private",
  DOWNLOAD_S3_REGION: "eu-west-1",
  DOWNLOAD_S3_ACCESS_KEY_ID: "fixture-id",
  DOWNLOAD_S3_SECRET_ACCESS_KEY: "fixture-secret",
  DOWNLOAD_S3_SESSION_TOKEN: "fixture-session",
};
const download = {
  storageBackend: "cloudfront",
  blobPath: "releases/June !'()*/utilities.zip",
  fileName: "utilities.zip",
  sizeBytes: 3_692_474_026,
  sha256: "a".repeat(64),
  blobEtag: '"pinned-220"',
  contentType: "application/zip",
};
const path = "/releases/June%20%21%27%28%29%2A/utilities.zip";
const metadata = {
  "content-length": String(download.sizeBytes),
  "content-type": "application/zip",
  "content-disposition": `attachment; filename="utilities.zip"; filename*=UTF-8''utilities.zip`,
  "x-amz-meta-sha256": download.sha256,
  etag: 'W/"pinned-220"',
};
const head = (patch = {}, status = 200) => jest.fn(async () => {
  const headers = new Headers(metadata);
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) headers.delete(field);
    else headers.set(field, value);
  }
  return { status, headers };
});

test("matches the reference signature for a ranged S3 GET with fixture credentials", () => {
  const { headers } = signS3Request({
    origin: "https://examplebucket.s3.amazonaws.com",
    region: "us-east-1",
    accessKeyId: "fixture-id",
    secretAccessKey: "fixture-secret",
    method: "GET",
    key: "test.txt",
    headers: { Range: "bytes=0-9" },
    now: new Date("2013-05-24T00:00:00Z"),
  });
  expect(headers.authorization.split("Signature=")[1])
    .toBe("25767bc839cfdf67380fa32de2cc2cb1636391125b6e419f12d3f7231c217b42");
});

test("signs sorted RFC 3986 query parameters and the exact part bytes", () => {
  const body = Buffer.from([0, 255, 127]);
  const { url, headers } = signS3Request({
    origin: "https://fixture.s3.eu-west-1.amazonaws.com", region: "eu-west-1",
    accessKeyId: "fixture", secretAccessKey: "fixture", method: "PUT", key: download.blobPath, body,
    query: { uploadId: "a/b+c=! '()*", partNumber: 2 },
  });
  expect(url).toBe(
    `https://fixture.s3.eu-west-1.amazonaws.com${path}?partNumber=2&uploadId=a%2Fb%2Bc%3D%21%20%27%28%29%2A`
  );
  expect(headers["x-amz-content-sha256"]).toBe(createHash("sha256").update(body).digest("hex"));
});

test.each(["ab", "x".repeat(64), "a..b", "a.-b", "a-.b", "-bad", "bad-", "Bad", "a_b", "192.168.1.1"])(
  "rejects invalid bucket %s", (name) => expect(isS3Bucket(name)).toBe(false)
);

test("uses a fresh authenticated virtual-hosted HEAD and ignores production endpoint overrides", async () => {
  const fetchImpl = head();
  const result = await verifyCloudFrontDownloadMetadata(download, {
    env: { ...env, DOWNLOAD_S3_ENDPOINT: "http://127.0.0.1:1234" }, fetchImpl,
  });
  expect(result.etag).toBe("pinned-220");
  const [url, options] = fetchImpl.mock.calls[0];
  expect(url).toBe(`https://archive-private.s3.eu-west-1.amazonaws.com${path}`);
  expect(options).toMatchObject({ method: "HEAD", redirect: "error", cache: "no-store" });
  expect(options.signal.aborted).toBe(false);
  expect(options.headers["x-amz-security-token"]).toBe("fixture-session");
  expect(options.headers["x-amz-content-sha256"]).toBe(createHash("sha256").digest("hex"));
  expect(options.headers.authorization)
    .toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token");
});

test("uses path-style HTTPS addressing for dotted S3 buckets on object and bucket requests", async () => {
  const dotted = { ...download, storageBucket: "downloads.rooindustries.com" };
  const headFetch = head();
  await verifyCloudFrontDownloadMetadata(dotted, { env, fetchImpl: headFetch });
  const [headUrl, headOptions] = headFetch.mock.calls[0];
  expect(headUrl).toBe(`https://s3.eu-west-1.amazonaws.com/downloads.rooindustries.com${path}`);
  expect(headOptions.headers.host).toBe("s3.eu-west-1.amazonaws.com");

  const blockFetch = jest.fn(async () => ({
    status: 200,
    headers: new Headers(),
    text: async () => "<PublicAccessBlockConfiguration/>",
  }));
  const client = createS3Client(dotted, { env, fetchImpl: blockFetch });
  await client.request({ method: "GET", key: "", query: { publicAccessBlock: "" } });
  const [blockUrl, blockOptions] = blockFetch.mock.calls[0];
  expect(blockUrl).toBe("https://s3.eu-west-1.amazonaws.com/downloads.rooindustries.com?publicAccessBlock=");
  expect(blockOptions.headers.host).toBe("s3.eu-west-1.amazonaws.com");
});

test.each([
  [undefined, 86400], ["invalid", 86400], ["0", 86400], ["120000.5", 120000], ["999999", 604800],
  [" 172800\\n ", 172800],
])("verifies the exact CloudFront policy with TTL %s", async (ttl, duration) => {
  const fetchImpl = head();
  const configured = {
    ...download,
    cdnOrigin: "https://downloads.rooindustries.com", storageRegion: "us-west-2", storageBucket: "releases",
  };
  const url = new URL(await createSignedCloudFrontDownloadUrl(configured, {
    env: {
      ...env, DOWNLOAD_SIGNED_URL_TTL_SECONDS: ttl,
      DOWNLOAD_CLOUDFRONT_PRIVATE_KEY: ttl ? pem : pem.replaceAll("\n", "\\n"),
    },
    fetchImpl, nowMs: 1_700_000_000_999,
  }));
  expect(fetchImpl.mock.calls[0][0]).toBe(`https://releases.s3.us-west-2.amazonaws.com${path}`);
  expect(url.origin).toBe(configured.cdnOrigin);
  expect(url.pathname).toBe(path);
  const params = url.searchParams;
  const expires = 1_700_000_000 + duration;
  expect(params.get("Expires")).toBe(String(expires));
  expect(params.get("Key-Pair-Id")).toBe(env.DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID);
  expect(params.get("Hash-Algorithm")).toBe("SHA256");
  const signature = params.get("Signature");
  expect(signature).toMatch(/^[A-Za-z0-9~-]+__$/);
  const bytes = Buffer.from(signature.replaceAll("-", "+").replaceAll("_", "=").replaceAll("~", "/"), "base64");
  const policy = `{"Statement":[{"Resource":"${configured.cdnOrigin}${path}",` +
    `"Condition":{"DateLessThan":{"AWS:EpochTime":${expires}}}}]}`;
  expect(createVerify("RSA-SHA256").update(policy).verify(publicKey, bytes)).toBe(true);
  expect(createVerify("RSA-SHA256").update(policy + " ").verify(publicKey, bytes)).toBe(false);
});

test.each([
  ["content-length", null, "SIZE_INVALID"], ["content-length", "0", "SIZE_INVALID"],
  ["content-length", "1e3", "SIZE_INVALID"], ["content-length", "999", "SIZE_MISMATCH"],
  ["etag", null, "ETAG_MISSING"], ["etag", '"other"', "ETAG_MISMATCH"],
  ["content-type", null, "CONTENT_TYPE_MISMATCH"], ["content-type", "text/html", "CONTENT_TYPE_MISMATCH"],
  ["x-amz-meta-sha256", null, "SHA256_MISSING"], ["x-amz-meta-sha256", "f".repeat(64), "SHA256_MISMATCH"],
  ["content-disposition", null, "DISPOSITION_MISMATCH"],
  ["content-disposition", "inline; filename=utilities.zip", "DISPOSITION_MISMATCH"],
  ["content-disposition", "attachment; filename=other.zip", "DISPOSITION_MISMATCH"],
  ["content-disposition", "attachment; filename=utilities.zip; filename*=UTF-8''other.zip", "DISPOSITION_MISMATCH"],
  ["content-disposition", "attachment; filename*=UTF-8''%xy", "DISPOSITION_MISMATCH"],
])("refuses a bad %s (%s) before signing", async (field, value, reason) => {
  await expect(createSignedCloudFrontDownloadUrl(download, { env, fetchImpl: head({ [field]: value }) }))
    .rejects.toMatchObject({ status: 503, code: `DOWNLOAD_CLOUDFRONT_${reason}` });
});

test.each([204, 301, 403, 404, 500])("fails closed for HEAD %i", async (status) => {
  await expect(createSignedCloudFrontDownloadUrl(download, { env, fetchImpl: head({}, status) }))
    .rejects.toMatchObject({ status: 503, code: `DOWNLOAD_CLOUDFRONT_S3_HTTP_${status}` });
});

test("rejects a successful response without headers", async () => {
  const fetchImpl = async () => ({ status: 200 });
  await expect(createSignedCloudFrontDownloadUrl(download, { env, fetchImpl }))
    .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_HEADERS_MISSING" });
});

test("handles a hung request, caller cancellation, and sanitizes network errors", async () => {
  const hung = (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  await expect(createSignedCloudFrontDownloadUrl(download, { env, fetchImpl: hung, timeoutMs: 5 }))
    .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_S3_TIMEOUT" });
  const controller = new AbortController();
  const client = createS3Client(download, { env, fetchImpl: hung, timeoutMs: 60_000 });
  const pending = client.request({ method: "HEAD", signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_S3_ABORTED" });
  const failure = jest.fn().mockRejectedValue(new Error("fixture-secret"));
  await expect(createSignedCloudFrontDownloadUrl(download, { env, fetchImpl: failure })).rejects.toMatchObject({
    status: 503, code: "DOWNLOAD_CLOUDFRONT_S3_NETWORK_ERROR", message: "Download file is not available.",
  });
});

test("normalizes parameters on expected and remote content types", async () => {
  await expect(
    verifyCloudFrontDownloadMetadata(
      { ...download, contentType: "application/zip; charset=binary" },
      { env, fetchImpl: head({ "content-type": "application/zip" }) }
    )
  ).resolves.toMatchObject({ etag: "pinned-220" });
  await expect(
    verifyCloudFrontDownloadMetadata(
      { ...download, contentType: "application/zip; charset=binary" },
      { env, fetchImpl: head({ "content-type": "text/html; charset=utf-8" }) }
    )
  ).rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_CONTENT_TYPE_MISMATCH" });
});

test.each([
  { sizeBytes: 0 }, { sizeBytes: Number.MAX_SAFE_INTEGER + 1 }, { sizeBytes: 1.5 },
  { blobEtag: "" }, { blobEtag: 'W/""' }, { sha256: "x".repeat(64) }, { sha256: "" },
])("requires integrity pins %j before HEAD", async (patch) => {
  const fetchImpl = head();
  await expect(verifyCloudFrontDownloadMetadata({ ...download, ...patch }, { env, fetchImpl }))
    .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_INTEGRITY_UNPINNED" });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([
  "", "other.zip", "/utilities.zip", "../utilities.zip", "a/../utilities.zip",
  "a/%2e%2e/utilities.zip", "a\\utilities.zip", "a//utilities.zip", "utilities.zip/",
])("rejects invalid paths before contacting storage (%s)", async (blobPath) => {
  const fetchImpl = head();
  await expect(createSignedCloudFrontDownloadUrl({ ...download, blobPath }, { env, fetchImpl }))
    .rejects.toMatchObject({ status: 404 });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([
  "http://x.cloudfront.net", "https://x.cloudfront.net/a", "https://x.cloudfront.net/..",
  "https://user:pass@x.cloudfront.net", "https://x.cloudfront.net?", "https://x.cloudfront.net/#fragment",
  "https://untrusted.test", "https://x.cloudfront.net.invalid", "https://cloudfront.net",
])("rejects an unsafe CloudFront origin %s", async (cdnOrigin) => {
  await expect(createSignedCloudFrontDownloadUrl({ ...download, cdnOrigin }, { env, fetchImpl: head() }))
    .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_ORIGIN_INVALID" });
});

test.each([
  ["DOWNLOAD_S3_BUCKET", "a..b"], ["DOWNLOAD_S3_REGION", "bad.region"],
  ["DOWNLOAD_S3_ACCESS_KEY_ID", ""], ["DOWNLOAD_S3_SECRET_ACCESS_KEY", ""],
])("rejects invalid %s before contacting S3", async (field, value) => {
  const fetchImpl = head();
  await expect(createSignedCloudFrontDownloadUrl(download, { env: { ...env, [field]: value }, fetchImpl }))
    .rejects.toMatchObject({ status: 503 });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("refuses non-RSA keys, malformed PEM and invalid public key IDs", async () => {
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  for (const patch of [
    { DOWNLOAD_CLOUDFRONT_PRIVATE_KEY: ec.privateKey.export({ format: "pem", type: "pkcs8" }) },
    { DOWNLOAD_CLOUDFRONT_PRIVATE_KEY: "invalid" }, { DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID: "bad&test" },
  ]) {
    await expect(createSignedCloudFrontDownloadUrl(download, { env: { ...env, ...patch }, fetchImpl: head() }))
      .rejects.toMatchObject({ status: 503 });
  }
});

test("routes availability through a private HEAD and never proxies the ZIP", async () => {
  const testEnv = { ...env, NODE_ENV: "test", DOWNLOAD_STORAGE_BACKEND: "cloudfront" };
  expect(getDownloadStorageBackend({}, testEnv)).toBe(DOWNLOAD_STORAGE_CLOUDFRONT);
  const fetch = jest.spyOn(global, "fetch").mockImplementationOnce(head()).mockImplementationOnce(head({}, 403));
  try {
    await expect(isDownloadAvailable(download, testEnv)).resolves.toBe(true);
    await expect(isDownloadAvailable(download, testEnv)).resolves.toBe(false);
    await expect(streamDownload(download, testEnv))
      .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_CLOUDFRONT_REDIRECT_REQUIRED" });
  } finally {
    fetch.mockRestore();
  }
});
