/** @jest-environment node */
const { createHash, createHmac } = require("node:crypto");
const {
  createSignedR2DownloadUrl,
  DOWNLOAD_STORAGE_R2,
  getDownloadStorageBackend,
  isDownloadAvailable,
  streamDownload,
  verifyR2DownloadMetadata,
} = require("../server/downloads/downloadStorage");
const { signR2DownloadPath, signR2HeadPath } = require("../server/downloads/downloadR2");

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
  let etagCounter = 0;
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
        etag: entry.etag,
        httpEtag: entry.httpEtag,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      };
    },
    async put(key, value, options = {}) {
      const existing = store.get(key);
      if (options?.onlyIf?.etagDoesNotMatch === "*" && existing) return null;
      if (options?.onlyIf?.etagMatches !== undefined) {
        if (/^"|"$/.test(String(options.onlyIf.etagMatches))) {
          throw new Error("onlyIf.etagMatches must be unquoted raw etag");
        }
        if (!existing || existing.etag !== options.onlyIf.etagMatches) {
          return null;
        }
      }
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      const etag = `put-${++etagCounter}`;
      const httpEtag = `"${etag}"`;
      store.set(key, { bytes, etag, httpEtag, httpMetadata: options.httpMetadata || {}, customMetadata: options.customMetadata || {} });
      return { key, size: bytes.length, etag, httpEtag };
    },
    async delete(key) {
      store.delete(key);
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
        } else if (offset >= entry.bytes.length) {
          slice = new Uint8Array(0);
        } else {
          const end = length === undefined ? entry.bytes.length : Math.min(offset + length, entry.bytes.length);
          slice = entry.bytes.subarray(offset, end);
        }
      }
      return {
        key,
        size: entry.bytes.length,
        etag: entry.etag,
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
          const buf =
            data && typeof data.getReader === "function"
              ? Buffer.from(await new Response(data).arrayBuffer())
              : Buffer.from(data);
          const etag = createHash("md5").update(buf).digest("hex");
          session.parts.set(partNumber, { bytes: buf, etag });
          return { partNumber, etag };
        },
        async complete(parts) {
          const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          const full = Buffer.concat(
            sorted.map((part) => {
              const stored = session.parts.get(part.partNumber);
              if (!stored || stored.etag !== part.etag) throw new Error("Part mismatch");
              return stored.bytes;
            }),
          );
          const etag = `${createHash("md5").update(full).digest("hex")}-${sorted.length}`;
          const httpEtag = `"${etag}"`;
          store.set(key, {
            bytes: full,
            etag,
            httpEtag,
            httpMetadata: session.options.httpMetadata,
            customMetadata: session.options.customMetadata,
          });
          return { key, size: full.length, etag, httpEtag };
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
  ])("verifies metadata via HEAD and mints version-pinned clamped TTL %s URL", async (ttl, duration) => {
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
    expect(headUrl.searchParams.get("m")).toBe("head");
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: "HEAD", redirect: "error", cache: "no-store" });

    const url = new URL(signed);
    const expires = 1_700_000_000 + duration;
    expect(url.origin).toBe(configured.cdnOrigin);
    expect(url.pathname).toBe(encodedPath);
    expect(url.searchParams.get("v")).toBe("r2-etag-588");
    expect(url.searchParams.get("exp")).toBe(String(expires));
    const expectedSig = createHmac("sha256", env.DOWNLOAD_R2_SIGNING_SECRET)
      .update(`GET\n${download.blobPath}\nr2-etag-588\n${expires}`)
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

  test("rejects reserved namespaces, unsafe origins, and short secrets without contacting R2", async () => {
    const fetchImpl = head();
    for (const blobPath of ["../utilities.zip", "_upload/utilities.zip", "_locks/utilities.zip"]) {
      await expect(createSignedR2DownloadUrl({ ...download, blobPath }, { env, fetchImpl }))
        .rejects.toMatchObject({ status: 404, code: "DOWNLOAD_R2_PATH_INVALID" });
    }
    await expect(
      createSignedR2DownloadUrl({ ...download, cdnOrigin: "https://untrusted.workers.dev" }, { env, fetchImpl }),
    ).rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_ORIGIN_INVALID" });
    await expect(
      createSignedR2DownloadUrl(download, { env: { ...env, DOWNLOAD_R2_SIGNING_SECRET: "short" }, fetchImpl }),
    ).rejects.toMatchObject({ status: 503, code: "DOWNLOAD_R2_SIGNING_SECRET_INVALID" });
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

  const makePopulatedBucket = (etag = '"zip-etag-1"') =>
    createMemoryR2Bucket({
      "downloads/utilities.zip": {
        bytes: payload,
        httpEtag: etag,
        httpMetadata: {
          contentType: "application/zip",
          contentDisposition: 'attachment; filename="utilities.zip"',
        },
        customMetadata: { sha256: payloadSha },
      },
    });

  const signedGetUrl = (key = "downloads/utilities.zip", etag = "zip-etag-1", offsetSeconds = 3600) =>
    signR2DownloadPath({
      origin,
      pathname: key,
      etag,
      secret,
      expires: Math.floor(Date.now() / 1000) + offsetSeconds,
    });

  const signedHeadUrl = (key = "downloads/utilities.zip", offsetSeconds = 60) =>
    signR2HeadPath({
      origin,
      pathname: key,
      secret,
      expires: Math.floor(Date.now() / 1000) + offsetSeconds,
    });

  const signUpload = (method, pathname, query, bodyBuf, { overrideLength, overrideMd5, extraHeaders = {} } = {}) => {
    const qs = Object.entries(query)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    const exp = String(Math.floor(Date.now() / 1000) + 120);
    const isPart = method === "PUT" && pathname === "/_upload/part";
    const headers = { "X-Roo-Upload-Exp": exp, ...extraHeaders };
    let binding;
    if (isPart) {
      const length = String(overrideLength ?? bodyBuf.length);
      const md5 = overrideMd5 ?? createHash("md5").update(bodyBuf).digest("hex");
      binding = `${length}:${md5}`;
      headers["X-Roo-Content-Length"] = length;
      headers["X-Roo-Content-Md5"] = md5;
    } else {
      const sha = createHash("sha256").update(bodyBuf).digest("hex");
      binding = sha;
      headers["X-Roo-Content-Sha256"] = sha;
    }
    headers["X-Roo-Upload-Sig"] = createHmac("sha256", uploadSecret)
      .update([method, pathname, qs, exp, binding].join("\n"))
      .digest("base64url");
    return new Request(`${origin}${pathname}${qs ? `?${qs}` : ""}`, {
      method,
      headers,
      body: bodyBuf,
    });
  };

  test("serves HEAD, version-pinned GET/206 ranges, and strict CORS", async () => {
    const bucket = makePopulatedBucket();
    const workerEnv = makeWorkerEnv(bucket);
    const url = signedGetUrl();
    const headUrl = signedHeadUrl();

    expect((await handleRequest(new Request(headUrl, { method: "GET" }), workerEnv)).status).toBe(403);
    const headRes = await handleRequest(new Request(headUrl, { method: "HEAD" }), workerEnv);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("x-amz-meta-sha256")).toBe(payloadSha);

    const optAllowed = await handleRequest(
      new Request(url, { method: "OPTIONS", headers: { Origin: "https://www.rooindustries.com" } }),
      workerEnv,
    );
    expect(optAllowed.status).toBe(204);
    expect(optAllowed.headers.get("access-control-allow-origin")).toBe("https://www.rooindustries.com");

    const optDenied = await handleRequest(
      new Request(url, { method: "OPTIONS", headers: { Origin: "https://evil.example" } }),
      workerEnv,
    );
    expect(optDenied.status).toBe(403);

    const bounded = await handleRequest(new Request(url, { headers: { Range: "bytes=5-14" } }), workerEnv);
    expect(bounded.status).toBe(206);
    expect(bounded.headers.get("content-range")).toBe(`bytes 5-14/${payload.length}`);
    expect(Buffer.from(await bounded.arrayBuffer())).toEqual(payload.subarray(5, 15));

    const suffix = await handleRequest(new Request(url, { headers: { Range: "bytes=-6" } }), workerEnv);
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(payload.subarray(payload.length - 6));
  });

  test("rejects overwritten objects with 409 and evaluates If-Range before both 416 paths", async () => {
    const bucket = makePopulatedBucket('"zip-etag-1"');
    const workerEnv = makeWorkerEnv(bucket);
    const url = signedGetUrl("downloads/utilities.zip", "zip-etag-1");

    const staleIfRangeZero = await handleRequest(
      new Request(url, { headers: { Range: "bytes=-0", "If-Range": '"stale-etag"' } }),
      workerEnv,
    );
    expect(staleIfRangeZero.status).toBe(200);
    expect(Buffer.from(await staleIfRangeZero.arrayBuffer())).toEqual(payload);

    const staleIfRangeOob = await handleRequest(
      new Request(url, { headers: { Range: "bytes=9999-", "If-Range": '"stale-etag"' } }),
      workerEnv,
    );
    expect(staleIfRangeOob.status).toBe(200);
    expect(Buffer.from(await staleIfRangeOob.arrayBuffer())).toEqual(payload);

    const matchingIfRangeOob = await handleRequest(
      new Request(url, { headers: { Range: "bytes=9999-", "If-Range": '"zip-etag-1"' } }),
      workerEnv,
    );
    expect(matchingIfRangeOob.status).toBe(416);

    bucket.store.get("downloads/utilities.zip").httpEtag = '"zip-etag-2"';
    const overwrittenRes = await handleRequest(new Request(url), workerEnv);
    expect(overwrittenRes.status).toBe(409);
  });

  test("authenticates uploads before reading body, blocks concurrent locks, and preserves literal %20 keys", async () => {
    const bucket = createMemoryR2Bucket();
    const workerEnv = makeWorkerEnv(bucket);

    let bodyRead = false;
    const unauthStream = new ReadableStream(
      {
        pull(controller) {
          bodyRead = true;
          controller.enqueue(new Uint8Array(1024));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const unauthReq = new Request(`${origin}/_upload/part?key=downloads%2Futilities.zip&uploadId=u1&partNumber=1`, {
      method: "PUT",
      headers: {
        "X-Roo-Upload-Exp": String(Math.floor(Date.now() / 1000) + 60),
        "X-Roo-Upload-Sig": "bad",
        "X-Roo-Content-Length": "1024",
        "X-Roo-Content-Md5": "a".repeat(32),
      },
      body: unauthStream,
      duplex: "half",
    });
    expect((await handleRequest(unauthReq, workerEnv)).status).toBe(403);
    expect(bodyRead).toBe(false);

    const literalKey = "downloads/literal%20name/utilities.zip";
    const startBody = Buffer.from(
      JSON.stringify({
        key: literalKey,
        sha256: payloadSha,
        contentType: "application/zip",
        contentDisposition: 'attachment; filename="utilities.zip"',
        ifNoneMatch: "*",
      }),
    );
    const firstStart = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
    expect(firstStart.status).toBe(200);
    const { uploadId } = await firstStart.json();

    const concurrentStart = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
    expect(concurrentStart.status).toBe(409);

    const oversizedPart = await handleRequest(
      signUpload("PUT", "/_upload/part", { key: literalKey, uploadId, partNumber: 1 }, payload, {
        overrideLength: 16 * 1024 * 1024 + 1,
      }),
      workerEnv,
    );
    expect(oversizedPart.status).toBe(413);

    const lengthMismatchPart = await handleRequest(
      signUpload("PUT", "/_upload/part", { key: literalKey, uploadId, partNumber: 1 }, payload, {
        overrideLength: payload.length + 1,
      }),
      workerEnv,
    );
    expect(lengthMismatchPart.status).toBe(400);

    const badMd5Part = await handleRequest(
      signUpload("PUT", "/_upload/part", { key: literalKey, uploadId, partNumber: 1 }, payload, {
        overrideMd5: "0".repeat(32),
      }),
      workerEnv,
    );
    expect(badMd5Part.status).toBe(400);

    const part = await handleRequest(
      signUpload("PUT", "/_upload/part", { key: literalKey, uploadId, partNumber: 1 }, payload),
      workerEnv,
    );
    expect(part.status).toBe(200);

    const completeBody = Buffer.from(
      JSON.stringify({ key: literalKey, uploadId, parts: [await part.json()] }),
    );
    const done = await handleRequest(signUpload("POST", "/_upload/complete", {}, completeBody), workerEnv);
    expect(done.status).toBe(200);
    const donePayload = await done.json();
    expect(bucket.store.has(literalKey)).toBe(true);
    expect(bucket.store.has("downloads/literal name/utilities.zip")).toBe(false);
    const releasedLock = JSON.parse(bucket.store.get(`_locks/${literalKey}`).bytes.toString());
    expect(releasedLock).toMatchObject({ released: true, expiresAt: 0, completedUploadId: uploadId });

    const retryComplete = await handleRequest(signUpload("POST", "/_upload/complete", {}, completeBody), workerEnv);
    expect(retryComplete.status).toBe(200);
    await expect(retryComplete.json()).resolves.toEqual(donePayload);

    const postReleaseConflict = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
    expect(postReleaseConflict.status).toBe(412);
  });

  test("streams PUT /_upload/part through FixedLengthStream, classifies readable truncation/overflow/R2 failures, and recovers start/complete errors", async () => {
    class MockFixedLengthStream {
      constructor(expected) {
        let seen = 0;
        let readController;
        this.readable = new ReadableStream({
          start(controller) {
            readController = controller;
          },
        });
        this.writable = new WritableStream({
          write(chunk) {
            seen += chunk.byteLength;
            if (seen > expected) {
              const overflow = new TypeError("FixedLengthStream overflow");
              readController.error(overflow);
              throw overflow;
            }
            readController.enqueue(chunk);
          },
          close() {
            if (seen !== expected) {
              readController.error(new TypeError("FixedLengthStream readable truncation"));
              return;
            }
            readController.close();
          },
          abort(reason) {
            readController.error(reason);
          },
        });
      }
    }
    const previous = globalThis.FixedLengthStream;
    globalThis.FixedLengthStream = MockFixedLengthStream;
    try {
      const bucket = createMemoryR2Bucket();
      const workerEnv = makeWorkerEnv(bucket);
      const clientRequestId = "req-idempotent-1234567890";
      const startBody = Buffer.from(
        JSON.stringify({
          key: "downloads/streamed.zip",
          clientRequestId,
          sha256: payloadSha,
          contentType: "application/zip",
          contentDisposition: 'attachment; filename="streamed.zip"',
          ifNoneMatch: "*",
        }),
      );
      const started = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
      expect(started.status).toBe(200);
      const { uploadId } = await started.json();

      const replayStart = await handleRequest(signUpload("POST", "/_upload/start", {}, startBody), workerEnv);
      expect(replayStart.status).toBe(200);
      await expect(replayStart.json()).resolves.toMatchObject({ ok: true, uploadId });

      const okPart = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId, partNumber: 1 }, payload),
        workerEnv,
      );
      expect(okPart.status).toBe(200);
      const partMeta = await okPart.json();

      const truncatedPart = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId, partNumber: 2 }, payload, {
          overrideLength: payload.length + 5,
        }),
        workerEnv,
      );
      expect(truncatedPart.status).toBe(400);

      const overflowPart = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId, partNumber: 2 }, payload, {
          overrideLength: payload.length - 5,
        }),
        workerEnv,
      );
      expect(overflowPart.status).toBe(400);

      const badTransportLength = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId, partNumber: 2 }, payload, {
          extraHeaders: { "Content-Length": String(payload.length + 1) },
        }),
        workerEnv,
      );
      expect(badTransportLength.status).toBe(400);

      const baseResume = bucket.resumeMultipartUpload.bind(bucket);
      let failUploadOnce = true;
      let failCompleteOnce = true;
      bucket.resumeMultipartUpload = (key, id) => {
        const inner = baseResume(key, id);
        return {
          ...inner,
          async uploadPart(partNumber, data) {
            if (failUploadOnce) {
              failUploadOnce = false;
              throw new Error("Transient R2 backend error");
            }
            return inner.uploadPart(partNumber, data);
          },
          async complete(parts) {
            if (failCompleteOnce) {
              failCompleteOnce = false;
              throw new Error("Transient R2 completion error");
            }
            return inner.complete(parts);
          },
        };
      };

      const r2FailurePart = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId, partNumber: 2 }, payload),
        workerEnv,
      );
      expect(r2FailurePart.status).toBe(500);

      const lockEntry = bucket.store.get("_locks/downloads/streamed.zip");
      const lockSnapshot = JSON.parse(lockEntry.bytes.toString());
      lockEntry.bytes = Buffer.from(JSON.stringify({ ...lockSnapshot, completing: true, completingAt: Date.now() }));
      const fencedPart = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId, partNumber: 2 }, payload),
        workerEnv,
      );
      expect(fencedPart.status).toBe(409);
      lockEntry.bytes = Buffer.from(JSON.stringify(lockSnapshot));

      const completeBody = Buffer.from(
        JSON.stringify({ key: "downloads/streamed.zip", uploadId, parts: [partMeta] }),
      );
      const firstComplete = await handleRequest(
        signUpload("POST", "/_upload/complete", {}, completeBody),
        workerEnv,
      );
      expect(firstComplete.status).toBe(500);

      const retryComplete = await handleRequest(
        signUpload("POST", "/_upload/complete", {}, completeBody),
        workerEnv,
      );
      expect(retryComplete.status).toBe(200);
      expect(bucket.store.has("downloads/streamed.zip")).toBe(true);

      const currentEtag = bucket.store.get("downloads/streamed.zip").httpEtag;
      const overwriteStart = await handleRequest(
        signUpload(
          "POST",
          "/_upload/start",
          {},
          Buffer.from(
            JSON.stringify({
              key: "downloads/streamed.zip",
              clientRequestId: "req-identical-overwrite-1234",
              sha256: payloadSha,
              contentType: "application/zip",
              contentDisposition: 'attachment; filename="streamed.zip"',
              ifMatch: currentEtag,
            }),
          ),
        ),
        workerEnv,
      );
      expect(overwriteStart.status).toBe(200);
      const { uploadId: overwriteId } = await overwriteStart.json();
      const overwritePart = await handleRequest(
        signUpload("PUT", "/_upload/part", { key: "downloads/streamed.zip", uploadId: overwriteId, partNumber: 1 }, payload),
        workerEnv,
      );
      expect(overwritePart.status).toBe(200);
      const overwritePartMeta = await overwritePart.json();

      const originalPut = bucket.put.bind(bucket);
      let failRecoveryTombstoneOnce = true;
      bucket.put = async (key, value, options) => {
        if (key === "_locks/downloads/streamed.zip" && String(value).includes('"released":true') && failRecoveryTombstoneOnce) {
          failRecoveryTombstoneOnce = false;
          throw new Error("Transient tombstone write failure");
        }
        return originalPut(key, value, options);
      };
      bucket.resumeMultipartUpload = (key, id) => {
        const inner = baseResume(key, id);
        return {
          ...inner,
          async complete(parts) {
            await inner.complete(parts);
            throw new Error("Post-commit response failure");
          },
        };
      };
      const identicalRecovery = await handleRequest(
        signUpload(
          "POST",
          "/_upload/complete",
          {},
          Buffer.from(JSON.stringify({ key: "downloads/streamed.zip", uploadId: overwriteId, parts: [overwritePartMeta] })),
        ),
        workerEnv,
      );
      expect(identicalRecovery.status).toBe(200);
      const recoveredLock = JSON.parse(bucket.store.get("_locks/downloads/streamed.zip").bytes.toString());
      expect(recoveredLock).toMatchObject({ released: true, completedUploadId: overwriteId });

      bucket.put = originalPut;
      bucket.resumeMultipartUpload = baseResume;
      const raceKey = "downloads/abort-race.zip";
      const raceReqId = "req-abort-race-1234567890";
      const raceLockToken = "token-abort-race";
      const raceUpload = await bucket.createMultipartUpload(raceKey, {
        httpMetadata: { contentType: "application/zip" },
        customMetadata: { sha256: payloadSha, uploadToken: raceLockToken },
      });
      await bucket.put(
        `_locks/${raceKey}`,
        JSON.stringify({
          lockToken: raceLockToken,
          clientRequestId: raceReqId,
          sha256: payloadSha,
          uploadId: "",
          ifNoneMatch: true,
          ifMatch: "",
          expiresAt: Date.now() + 60_000,
        }),
      );
      let simulateStartPublishOnce = true;
      bucket.put = async (key, value, options) => {
        if (key === `_locks/${raceKey}` && simulateStartPublishOnce) {
          simulateStartPublishOnce = false;
          await originalPut(
            key,
            JSON.stringify({
              lockToken: raceLockToken,
              clientRequestId: raceReqId,
              sha256: payloadSha,
              uploadId: raceUpload.uploadId,
              ifNoneMatch: true,
              ifMatch: "",
              expiresAt: Date.now() + 60_000,
            }),
          );
          return null;
        }
        return originalPut(key, value, options);
      };
      const abortRes = await handleRequest(
        signUpload("POST", "/_upload/abort", {}, Buffer.from(JSON.stringify({ key: raceKey, clientRequestId: raceReqId }))),
        workerEnv,
      );
      expect(abortRes.status).toBe(200);
      expect(bucket.uploads.get(raceUpload.uploadId).aborted).toBe(true);
      expect(JSON.parse(bucket.store.get(`_locks/${raceKey}`).bytes.toString())).toMatchObject({ released: true });
    } finally {
      if (previous === undefined) delete globalThis.FixedLengthStream;
      else globalThis.FixedLengthStream = previous;
    }
  });
});
