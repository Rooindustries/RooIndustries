/** @jest-environment node */
const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { singleFileZip } = require("../../tests/fixtures/download-zip.cjs");

const exec = promisify(execFile);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const downloadSecret = "r2-script-download-secret-with-at-least-32-chars-01";
const uploadSecret = "r2-script-upload-secret-with-at-least-32-chars-02";
const workerOrigin = "https://roo-private-downloads.rooindustries.workers.dev";

let handleRequest;
let directory;
let server;
let bucket;
let state;
let file;
let settings;

const createMemoryR2 = () => {
  const store = new Map();
  const uploads = new Map();
  let counter = 0;
  return {
    store,
    uploads,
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
      const etag = `put-${++counter}`;
      const httpEtag = `"${etag}"`;
      store.set(key, {
        bytes,
        etag,
        httpEtag,
        httpMetadata: options.httpMetadata || {},
        customMetadata: options.customMetadata || {},
      });
      return { key, size: bytes.length, etag, httpEtag };
    },
    async delete(key) {
      store.delete(key);
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.length,
        etag: entry.etag,
        httpEtag: entry.httpEtag,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(entry.bytes);
            controller.close();
          },
        }),
      };
    },
    async createMultipartUpload(key, options) {
      const uploadId = `r2-up-${++counter}`;
      uploads.set(uploadId, { key, options, parts: new Map(), aborted: false });
      return { key, uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      const session = uploads.get(uploadId);
      if (!session || session.key !== key) throw new Error("Upload missing");
      return {
        async uploadPart(partNumber, data) {
          if (partNumber === state.failPart) throw new Error("Simulated part failure");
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
              if (!stored || stored.etag !== part.etag) throw new Error("Invalid part");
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

const listenGuarded = async (srv, port, host) => {
  const deadline = Date.now() + 25_000;
  while (true) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          srv.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          srv.off("error", onError);
          resolve();
        };
        srv.once("error", onError);
        srv.once("listening", onListening);
        srv.listen(port, host);
      });
      return;
    } catch (error) {
      if (error?.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

const run = async (...args) => {
  const guarded =
    process.env.TOOLING_NETWORK_GUARD === "1" && process.env.BASE_URL
      ? new URL(process.env.BASE_URL)
      : null;
  await listenGuarded(server, guarded ? Number(guarded.port) : 0, guarded?.hostname || "127.0.0.1");
  try {
    const entry = { slug: "utilities", storageBackend: "r2" };
    await fs.writeFile(
      settings,
      [
        `DOWNLOAD_CATALOG_JSON=${JSON.stringify([entry])}`,
        `DOWNLOAD_R2_ORIGIN=${workerOrigin}`,
        `DOWNLOAD_R2_ENDPOINT=http://${guarded?.hostname || "127.0.0.1"}:${server.address().port}`,
        `DOWNLOAD_R2_PART_BYTES=65536`,
        `DOWNLOAD_R2_SIGNING_SECRET=${downloadSecret}`,
        `DOWNLOAD_R2_UPLOAD_SECRET=${uploadSecret}`,
      ].join("\n"),
      { mode: 0o600 },
    );
    const cmd = ["scripts/upload-download-r2.mjs", "utilities", file, "--env", settings, ...args];
    const options = { env: { PATH: process.env.PATH, NODE_ENV: "test" }, timeout: 25_000 };
    const { stdout } = await exec(process.execPath, cmd, options);
    return JSON.parse(stdout);
  } finally {
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }
};

beforeAll(async () => {
  ({ handleRequest } = await import("../../workers/private-downloads/src/index.js"));
});

beforeEach(async () => {
  state = { calls: [], failPart: 0 };
  bucket = createMemoryR2();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "r2-download-"));
  file = path.join(directory, "utilities.zip");
  settings = path.join(directory, "private.fixture");
  await fs.writeFile(file, singleFileZip());

  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const reqUrl = new URL(req.url, workerOrigin);
    state.calls.push(`${req.method} ${reqUrl.pathname}`);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const workerReq = new Request(reqUrl.href, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const workerRes = await handleRequest(workerReq, {
      PRIVATE_DOWNLOADS: bucket,
      DOWNLOAD_SIGNING_SECRET: downloadSecret,
      DOWNLOAD_UPLOAD_SECRET: uploadSecret,
    });
    if (req.method === "POST" && reqUrl.pathname === "/_upload/start" && state.dropStartOnce) {
      state.dropStartOnce = false;
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "512" });
      res.flushHeaders();
      res.write('{"ok":tr', () => res.destroy());
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/_upload/complete" && state.dropCompleteOnce) {
      state.dropCompleteOnce = false;
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "512" });
      res.flushHeaders();
      res.write('{"ok":tr', () => res.destroy());
      return;
    }
    const responseHeaders = {};
    workerRes.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    res.writeHead(workerRes.status, responseHeaders);
    res.end(req.method === "HEAD" ? undefined : Buffer.from(await workerRes.arrayBuffer()));
  });
});

afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.rm(directory, { recursive: true, force: true });
});

test("dry run checks remote HEAD without uploading", async () => {
  await expect(run()).resolves.toMatchObject({
    ok: true,
    mode: "dry-run",
    readyToUpload: true,
    existingObject: false,
  });
  expect(state.calls).toEqual(["HEAD /downloads/utilities.zip"]);
}, 35_000);

test("uploads a multi-part ZIP, verifies HEAD metadata, refuses overwrite without flag, and recovers dropped start/complete", async () => {
  const bytes = singleFileZip(Buffer.alloc(200 * 1024, 5));
  await fs.writeFile(file, bytes);

  state.dropStartOnce = true;
  const uploaded = await run("--apply", "--concurrency", "4");
  expect(uploaded.mode).toBe("uploaded");
  expect(uploaded.catalogIntegrity).toMatchObject({
    storageBackend: "r2",
    cdnOrigin: workerOrigin,
    sizeBytes: bytes.length,
    sha256: digest(bytes),
  });
  expect(bucket.store.get("downloads/utilities.zip").bytes).toEqual(bytes);
  expect(state.calls.filter((call) => call === "POST /_upload/start")).toHaveLength(2);
  expect(state.calls.filter((call) => call === "PUT /_upload/part")).toHaveLength(4);

  await expect(run("--verify-only")).resolves.toMatchObject({ mode: "verified", sha256: digest(bytes) });
  await expect(run("--apply")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--overwrite"),
  });
  state.dropCompleteOnce = true;
  await expect(run("--apply", "--overwrite")).resolves.toMatchObject({ mode: "uploaded", sha256: digest(bytes) });
}, 35_000);

test("retries a failing part through the Worker and aborts multipart session cleanly without leaking secrets", async () => {
  await fs.writeFile(file, singleFileZip(Buffer.alloc(70 * 1024, 2)));
  state.failPart = 2;
  await expect(run("--apply", "--concurrency", "2")).rejects.toMatchObject({
    code: 1,
    stderr: expect.not.stringMatching(/r2-script-(?:download|upload)-secret/),
  });
  expect(state.calls.filter((call) => call === "PUT /_upload/part")).toHaveLength(5);
  expect(state.calls.at(-1)).toBe("POST /_upload/abort");
  expect([...bucket.uploads.values()][0].aborted).toBe(true);
}, 35_000);
