const { createHash, createHmac } = require("node:crypto");
const {
  createSignedR2DownloadUrl,
  DOWNLOAD_STORAGE_R2,
  getDownloadStorageBackend,
  isDownloadAvailable,
  streamDownload,
  verifyR2DownloadMetadata,
} = require("../server/downloads/downloadStorage");
const { signR2DownloadPath } = require("../server/downloads/downloadR2");

const env = {
  NODE_ENV: "production",
  DOWNLOAD_R2_ORIGIN: "https://roo-private-downloads.rooindustries.workers.dev/",
  DOWNLOAD_R2_SIGNING_SECRET: "r2-signing-secret-with-at-least-32-characters-1234",
};
const download = {
  storageBackend: "r2",
  blobPath: "downloads/June !'()*/utilities.zip",
  fileName: "utilities.zip",
  sizeBytes: 3_695_688_658,
  sha256: "a".repeat(64),
  blobEtag: '"r2-etag-588"',
  contentType: "application/zip",
};
const encodedPath = "/downloads/June%20%21%27%28%29%2A/utilities.zip";
const metadata = {
  "content-length": String(download.sizeBytes),
  "content-type": "application/zip",
  "content-disposition": `attachment; filename="utilities.zip"; filename*=UTF-8''utilities.zip`,
  "x-amz-meta-sha256": download.sha256,
  etag: '"r2-etag-588"',
};
const head = (patch = {}, status = 200) =>
  jest.fn(async () => {
    const headers = new Headers(metadata);
    for (const [field, value] of Object.entries(patch)) {
      if (value === null) headers.delete(field);
      else headers.set(field, value);
    }
    return { status, headers };
  });

const createMemoryR2Bucket = (initialObjects = {}) => {
  const store = new Map(Object.entries(initialObjects));
  const uploads = new Map();
  let uploadCounter = 0;
  let canceledBodies = 0;

  const makeStream = (bytes) =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
      cancel() {
        canceledBodies += 1;
      },
    });

  return {
    store,
    uploads,
    get canceledBodies() {
      return canceledBodies;
    },
    async head(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.length,
        httpEtag: entry.httpEtag,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      };
    },
    async get(key, options = {}) {
      const entry = store.get(key);
      if (!entry) return null;
      let slice = entry.bytes;
      if (options?.range) {
        const { offset, length, suffix } = options.range;
        if (suffix !== undefined) {
          const take = Math.min(suffix, entry.bytes.length);
          slice = entry.bytes.subarray(entry.bytes.length - take);
        } else {
          if (offset >= entry.bytes.length) {
            return {
              key,
              size: entry.bytes.length,
              httpEtag: entry.httpEtag,
              httpMetadata: entry.httpMetadata,
              customMetadata: entry.customMetadata,
              body: makeStream(new Uint8Array(0)),
            };
          }
          const end = length === undefined ? entry.bytes.length : Math.min(offset + length, entry.bytes.length);
          slice = entry.bytes.subarray(offset, end);
        }
      }
      return {
        key,
        size: entry.bytes.length,
        httpEtag: entry.httpEtag,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        body: makeStream(slice),
      };
    },
    async createMultipartUpload(key, options) {
      const uploadId = `upload-${++uploadCounter}`;
      uploads.set(uploadId, { key, options, parts: new Map(), aborted: false });
      return { key, uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      const session = uploads.get(uploadId);
      if (!session || session.key !== key) throw new Error("Upload not found");
      return {
        async uploadPart(partNumber, data) {
          const buf = Buffer.from(data);
          const etag = createHash("md5").update(buf).digest("hex");
          session.parts.set(partNumber, { bytes: buf, etag });
          return { partNumber, etag };
        },
        async complete(parts) {
          const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          const buffers = sorted.map((part) => {
            const stored = session.parts.get(part.partNumber);
            if (!stored || stored.etag !== part.etag) throw new Error("Part mismatch");
            return stored.bytes;
          });
          const full = Buffer.concat(buffers);
          const httpEtag = `"${createHash("md5").update(full).digest("hex")}-${sorted.length}"`;
          store.set(key, {
            bytes: full,
            httpEtag,
            httpMetadata: session.options.httpMetadata,
            customMetadata: session.options.customMetadata,
          });
          return { key, size: full.length, httpEtag };
        },
        async abort() {
          session.aborted = true;
          session.parts.clear();
        },
      };
    },
  };
};

describe("private R2 download backend", () => {
  test.each([
    [undefined, 86400],
    ["invalid", 86400],
    ["0", 86400],
    ["120000.5", 120000],
    ["999999", 604800],
  ])("verifies metadata via signed HEAD and mints clamped TTL %s URL", async (ttl, duration) => {
    const fetchImpl = head();
    const configured = { ...download, cdnOrigin: "https://downloads.rooindustries.com" };
    const signed = await createSignedR2DownloadUrl(configured, {
      env: { ...env, DOWNLOAD_SIGNED_URL_TTL_SECONDS: ttl },
      fetchImpl,
      nowMs: 1_700_000_000_999,
    });
    const headUrl = new URL(fetchImpl.mock.calls[0][0]);
    expect(headUrl.origin).toBe(configured.cdnOrigin);
    expect(headUrl.pathname).toBe(encodedPath);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "HEAD", redirect: "error", cache: "no-store" });
    expect(headUrl.searchParams.get("exp")).toBe(String(1_700_000_000 + 60));

    const url = new URL(signed);
    const expires = 1_700_000_000 + duration;
    expect(url.origin).toBe(configured.cdnOrigin);
    expect(url.pathname).toBe(encodedPath);
    expect(url.searchParams.get("exp")).toBe(String(expires));
    const expectedSig = createHmac("sha256", env.DOWNLOAD_R2_SIGNING_SECRET)
      .update(`${download.blobPath}\n${expires}`)
      .digest("base64url");
    expect(url.searchParams.get("sig")).toBe(expectedSig);
  });

  test.each([
    ["content-length", null, "SIZE_INVALID"],
    ["content-length", "999", "SIZE_MISMATCH"],
    ["etag", null, "ETAG_MISSING"],
    ["etag", '"other"', "ETAG_MISMATCH"],
    ["content-type", "text/html", "CONTENT_TYPE_MISMATCH"],
    ["x-amz-meta-sha256", null, "SHA256_MISSING"],
    ["x-amz-meta-sha256", "b".repeat(64), "SHA256_MISMATCH"],
    ["content-disposition", "inline; filename=utilities.zip", "DISPOSITION_MISMATCH"],
  ])("refuses bad %s (%s) before signing", async (field, value, reason) => {
    await expect(createSignedR2DownloadUrl(download, { env, fetchImpl: head({ [field]: value }) }))
      .rejects.toMatchObject({ status: 503, code: `DOWNLOAD_R2_${reason}` });
  });

  test("handles timeout, abort, HTTP status, and sanitizes network errors", async () => {
    const hung = (_, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    await expect(createSignedR2DownloadUrl(download, { env, fetchImpl: hung, timeoutMs: 5 }))
      .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_TIMEOUT" });

    const controller = new AbortController();
    const pending = verifyR2DownloadMetadata(download, { env, fetchImpl: hung, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_ABORTED" });

    await expect(createSignedR2DownloadUrl(download, { env, fetchImpl: head({}, 403) }))
      .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_HTTP_403" });

    const failing = jest.fn().mockRejectedValue(new Error(env.DOWNLOAD_R2_SIGNING_SECRET));
    await expect(createSignedR2DownloadUrl(download, { env, fetchImpl: failing })).rejects.toMatchObject({
      status: 503,
      code: "DOWNLOAD_R2_NETWORK_ERROR",
      message: "Download file is not available.",
    });
  });

  test.each([
    "http://roo-private-downloads.rooindustries.workers.dev",
    "https://untrusted.workers.dev",
    "https://roo-private-downloads.rooindustries.workers.dev/extra",
  ])("rejects unsafe R2 origin %s", async (cdnOrigin) => {
    await expect(createSignedR2DownloadUrl({ ...download, cdnOrigin }, { env, fetchImpl: head() }))
      .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_ORIGIN_INVALID" });
  });

  test("rejects short signing secret and invalid paths without contacting R2", async () => {
    const fetchImpl = head();
    await expect(
      createSignedR2DownloadUrl(download, {
        env: { ...env, DOWNLOAD_R2_SIGNING_SECRET: "too-short" },
        fetchImpl,
      }),
    ).rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_SIGNING_SECRET_INVALID" });
    await expect(
      createSignedR2DownloadUrl({ ...download, blobPath: "../utilities.zip" }, { env, fetchImpl }),
    ).rejects.toMatchObject({ status: 404, code: "DOWNLOAD_R2_PATH_INVALID" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("routes availability through HEAD and refuses streaming proxy", async () => {
    const testEnv = { ...env, NODE_ENV: "test", DOWNLOAD_STORAGE_BACKEND: "r2" };
    expect(getDownloadStorageBackend({}, testEnv)).toBe(DOWNLOAD_STORAGE_R2);
    const spy = jest.spyOn(global, "fetch").mockImplementationOnce(head()).mockImplementationOnce(head({}, 404));
    try {
      await expect(isDownloadAvailable(download, testEnv)).resolves.toBe(true);
      await expect(isDownloadAvailable(download, testEnv)).resolves.toBe(false);
      await expect(streamDownload(download, testEnv))
        .rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_REDIRECT_REQUIRED" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("private R2 Cloudflare Worker", () => {
  let handleRequest;
  beforeAll(async () => {
    ({ handleRequest } = await import("../../workers/private-downloads/src/index.js"));
  });

  const secret = "worker-signing-secret-with-at-least-32-chars-9999";
  const uploadSecret = "worker-upload-secret-with-at-least-32-chars-8888";
  const origin = "https://roo-private-downloads.rooindustries.workers.dev";
  const payload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  const payloadSha = createHash("sha256").update(payload).digest("hex");

  const makeWorkerEnv = (bucket) => ({
    PRIVATE_DOWNLOADS: bucket,
    DOWNLOAD_SIGNING_SECRET: secret,
    DOWNLOAD_UPLOAD_SECRET: uploadSecret,
  });

  const makePopulatedBucket = () =>
    createMemoryR2Bucket({
      "downloads/utilities.zip": {
        bytes: payload,
        httpEtag: '"zip-etag-1"',
        httpMetadata: {
          contentType: "application/zip",
          contentDisposition: 'attachment; filename="utilities.zip"',
        },
        customMetadata: { sha256: payloadSha },
      },
    });

  const signedUrl = (key = "downloads/utilities.zip", offsetSeconds = 3600) =>
    signR2DownloadPath({
      origin,
      pathname: key,
      secret,
      expires: Math.floor(Date.now() / 1000) + offsetSeconds,
    });

  test("serves HEAD, full GET, bounded/open/suffix 206 ranges, and strict CORS", async () => {
    const bucket = makePopulatedBucket();
    const workerEnv = makeWorkerEnv(bucket);
    const url = signedUrl();

    const optAllowed = await handleRequest(
      new Request(url, { method: "OPTIONS", headers: { Origin: "https://www.rooindustries.com" } }),
      workerEnv,
    );
    expect(optAllowed.status).toBe(204);
    expect(optAllowed.headers.get("access-control-allow-origin")).toBe("https://www.rooindustries.com");
    expect(optAllowed.headers.get("access-control-expose-headers")).toContain("Content-Range");

    const optDenied = await handleRequest(
      new Request(url, { method: "OPTIONS", headers: { Origin: "https://evil.example" } }),
      workerEnv,
    );
    expect(optDenied.status).toBe(403);
    expect(optDenied.headers.get("access-control-allow-origin")).toBeNull();

    const headRes = await handleRequest(new Request(url, { method: "HEAD" }), workerEnv);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(payload.length));
    expect(headRes.headers.get("x-amz-meta-sha256")).toBe(payloadSha);
    expect(headRes.headers.get("etag")).toBe('"zip-etag-1"');

    const fullRes = await handleRequest(
      new Request(url, { headers: { Origin: "https://www.rooindustries.com" } }),
      workerEnv,
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
    expect(fullRes.headers.get("access-control-allow-origin")).toBe("https://www.rooindustries.com");
    expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(payload);

    const bounded = await handleRequest(new Request(url, { headers: { Range: "bytes=5-14" } }), workerEnv);
    expect(bounded.status).toBe(206);
    expect(bounded.headers.get("content-range")).toBe(`bytes 5-14/${payload.length}`);
    expect(bounded.headers.get("content-length")).toBe("10");
    expect(Buffer.from(await bounded.arrayBuffer())).toEqual(payload.subarray(5, 15));

    const openRange = await handleRequest(new Request(url, { headers: { Range: "bytes=30-" } }), workerEnv);
    expect(openRange.status).toBe(206);
    expect(openRange.headers.get("content-range")).toBe(`bytes 30-${payload.length - 1}/${payload.length}`);
    expect(Buffer.from(await openRange.arrayBuffer())).toEqual(payload.subarray(30));

    const suffix = await handleRequest(new Request(url, { headers: { Range: "bytes=-6" } }), workerEnv);
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(`bytes ${payload.length - 6}-${payload.length - 1}/${payload.length}`);
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(payload.subarray(payload.length - 6));
  });

  test("handles 416, If-Range mismatches, invalid signatures, and stream cleanup", async () => {
    const bucket = makePopulatedBucket();
    const workerEnv = makeWorkerEnv(bucket);
    const url = signedUrl();

    const oob = await handleRequest(new Request(url, { headers: { Range: "bytes=9999-" } }), workerEnv);
    expect(oob.status).toBe(416);
    expect(oob.headers.get("content-range")).toBe(`bytes */${payload.length}`);
    expect(bucket.canceledBodies).toBe(1);

    const ifRangeMismatch = await handleRequest(
      new Request(url, { headers: { Range: "bytes=0-3", "If-Range": '"stale-etag"' } }),
      workerEnv,
    );
    expect(ifRangeMismatch.status).toBe(200);
    expect(Buffer.from(await ifRangeMismatch.arrayBuffer())).toEqual(payload);
    expect(bucket.canceledBodies).toBe(2);

    const expired = await handleRequest(new Request(signedUrl("downloads/utilities.zip", -10)), workerEnv);
    expect(expired.status).toBe(403);

    const tampered = new URL(url);
    tampered.searchParams.set("exp", String(Number(tampered.searchParams.get("exp")) + 1));
    expect((await handleRequest(new Request(tampered.href), workerEnv)).status).toBe(403);

    expect((await handleRequest(new Request(`${origin}/downloads/../secret.zip`), workerEnv)).status).toBe(403);
    expect((await handleRequest(new Request(url, { method: "DELETE" }), workerEnv)).status).toBe(405);
  });

  test("supports authenticated multipart upload and disables /_upload when secret is unset", async () => {
    const bucket = createMemoryR2Bucket();
    const disabledEnv = { PRIVATE_DOWNLOADS: bucket, DOWNLOAD_SIGNING_SECRET: secret };
    expect(
      (await handleRequest(new Request(`${origin}/_upload/start`, { method: "POST", body: "{}" }), disabledEnv)).status,
    ).toBe(404);

    const workerEnv = makeWorkerEnv(bucket);
    const signUpload = (method, pathname, query, bodyBuf) => {
      const qs = Object.entries(query)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join("&");
      const exp = String(Math.floor(Date.now() / 1000) + 120);
      const sha = createHash("sha256").update(bodyBuf).digest("hex");
      const sig = createHmac("sha256", uploadSecret)
        .update([method, pathname, qs, exp, sha].join("\n"))
        .digest("base64url");
      return new Request(`${origin}${pathname}${qs ? `?${qs}` : ""}`, {
        method,
        headers: {
          "X-Roo-Upload-Exp": exp,
          "X-Roo-Upload-Sig": sig,
          "X-Roo-Content-Sha256": sha,
        },
        body: bodyBuf,
      });
    };

    const startBody = Buffer.from(
      JSON.stringify({
        key: "downloads/utilities.zip",
        sha256: payloadSha,
        contentType: "application/zip",
        contentDisposition: 'attachment; filename="utilities.zip"',
        ifNoneMatch: "*",
      }),
    );
    const startRes = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
    expect(startRes.status).toBe(200);
    const { uploadId } = await startRes.json();

    const part1 = await handleRequest(
      signUpload("PUT", "/_upload/part", { key: "downloads/utilities.zip", uploadId, partNumber: 1 }, payload.subarray(0, 16)),
      workerEnv,
    );
    const part2 = await handleRequest(
      signUpload("PUT", "/_upload/part", { key: "downloads/utilities.zip", uploadId, partNumber: 2 }, payload.subarray(16)),
      workerEnv,
    );
    expect(part1.status).toBe(200);
    expect(part2.status).toBe(200);

    const completeBody = Buffer.from(
      JSON.stringify({
        key: "downloads/utilities.zip",
        uploadId,
        parts: [await part1.json(), await part2.json()],
      }),
    );
    const doneRes = await handleRequest(signUpload("POST", "/_upload/complete", {}, completeBody), workerEnv);
    expect(doneRes.status).toBe(200);
    const done = await doneRes.json();
    expect(done.size).toBe(payload.length);

    const conflictRes = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
    expect(conflictRes.status).toBe(412);

    const downloadRes = await handleRequest(new Request(signedUrl()), workerEnv);
    expect(downloadRes.status).toBe(200);
    expect(Buffer.from(await downloadRes.arrayBuffer())).toEqual(payload);
  });
});
