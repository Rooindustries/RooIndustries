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
const flags = ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"];
const uploadId = "fixture+/=";
const key = "/downloads/utilities.zip";
const cache = "public, max-age=0, s-maxage=604800";
const disposition = `attachment; filename="utilities.zip"; filename*=UTF-8''utilities.zip`;
let directory;
let server;
let state;
let file;
let settings;

const handle = async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  state.calls.push(req.method);
  const finish = (status, body = "", headers = {}) => {
    res.writeHead(status, headers);
    res.end(body);
  };
  if (
    !req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ") ||
    req.headers["x-amz-content-sha256"] !== digest(bytes)
  ) return finish(403);
  if (req.method === "GET" && pathname === "/" && searchParams.has("publicAccessBlock")) {
    if (state.blockXml) return finish(200, state.blockXml);
    const block = flags.map((name) => `<${name}>${name !== state.publicFlag}</${name}>`).join("");
    return finish(200, `<PublicAccessBlockConfiguration>${block}</PublicAccessBlockConfiguration>`);
  }
  if (pathname !== key) return finish(400);
  if (req.method === "HEAD") {
    if (state.headError) return finish(state.headError);
    if (!state.object) return finish(404);
    return finish(200, "", { ...state.object, ...state.overrides });
  }
  if (req.method === "POST" && searchParams.has("uploads")) {
    state.headers = req.headers;
    return finish(200, `<?xml version="1.0"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/">` +
      `<UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }
  if (searchParams.get("uploadId") !== uploadId) return finish(400);
  if (req.method === "PUT") {
    const part = Number(searchParams.get("partNumber"));
    if (part === state.failPart) return finish(500);
    state.parts.push(bytes);
    return finish(200, "", { etag: `"part-${part}"` });
  }
  if (req.method === "DELETE") return finish(204);
  if (req.method !== "POST") return finish(400);
  if (state.completionError) return finish(200, "<Error><Code>InternalError</Code></Error>");
  state.complete = bytes.toString();
  state.condition = req.headers["if-none-match"] || req.headers["if-match"];
  const body = Buffer.concat(state.parts);
  state.object = {
    "content-length": String(body.length),
    "content-type": state.headers["content-type"],
    "content-disposition": state.headers["content-disposition"],
    "cache-control": state.headers["cache-control"],
    "x-amz-meta-sha256": state.headers["x-amz-meta-sha256"],
    etag: '"uploaded-2"',
  };
  return finish(200, '<CompleteMultipartUploadResult><ETag>"uploaded-2"</ETag></CompleteMultipartUploadResult>');
};

const run = async (...args) => {
  const cmd = ["scripts/upload-download-s3.mjs", "utilities", file, "--env", settings, ...args];
  const options = { env: { PATH: process.env.PATH, NODE_ENV: "test" }, timeout: 12000 };
  const { stdout } = await exec(process.execPath, cmd, options);
  return JSON.parse(stdout);
};

const listenGuarded = async (srv, port, host) => {
  const deadline = Date.now() + 55_000;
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

beforeEach(async () => {
  state = { calls: [], parts: [] };
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "s3-download-"));
  file = path.join(directory, "utilities.zip");
  settings = path.join(directory, "private.fixture");
  await fs.writeFile(file, singleFileZip());
  server = http.createServer(handle);
  const guarded = process.env.TOOLING_NETWORK_GUARD === "1" && process.env.BASE_URL
    ? new URL(process.env.BASE_URL)
    : null;
  await listenGuarded(server, guarded ? Number(guarded.port) : 0, guarded?.hostname || "127.0.0.1");
  const entry = { slug: "utilities", storageBucket: "private-fixture", storageRegion: "eu-west-1" };
  await fs.writeFile(settings, [
    `DOWNLOAD_CATALOG_JSON=${JSON.stringify([entry])}`,
    `DOWNLOAD_S3_ENDPOINT=http://${guarded?.hostname || "127.0.0.1"}:${server.address().port}`,
    "DOWNLOAD_S3_ACCESS_KEY_ID=fixture-id",
    "DOWNLOAD_S3_SECRET_ACCESS_KEY=fixture-secret",
  ].join("\n"), { mode: 0o600 });
}, 60_000);

afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.rm(directory, { recursive: true, force: true });
});

test("dry run checks the private bucket and object without writes", async () => {
  await expect(run()).resolves.toMatchObject({ mode: "dry-run", readyToUpload: true, existingObject: false });
  expect(state.calls).toEqual(["GET", "HEAD"]);
});

test.each(flags)("requires %s before any object access", async (flag) => {
  state.publicFlag = flag;
  await expect(run("--apply")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("block all") });
  expect(state.calls).toEqual(["GET"]);
});

test.each([
  "<Error><Code>AccessDenied</Code></Error>",
  "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls></PublicAccessBlockConfiguration>",
])("rejects invalid or incomplete access block responses (%s)", async (xml) => {
  state.blockXml = xml;
  await expect(run("--apply")).rejects.toMatchObject({ code: 1 });
  expect(state.calls).toEqual(["GET"]);
});

test("verify-only fails for a missing object without starting an upload", async () => {
  await expect(run("--verify-only")).rejects.toMatchObject({ code: 1, stdout: "" });
  expect(state.calls).toEqual(["GET", "HEAD"]);
});

test.each([403, 500])("does not mistake HEAD %s for an absent object", async (status) => {
  state.headError = status;
  await expect(run("--apply")).rejects.toMatchObject({ code: 1 });
  expect(state.calls).toEqual(["GET", "HEAD"]);
});

test("uploads a full ZIP in 16 MiB parts and verifies its metadata again without writing", async () => {
  const bytes = singleFileZip(Buffer.alloc(16 * 1024 * 1024, 7));
  await fs.writeFile(file, bytes);
  const result = await run("--apply");
  expect(result.mode).toBe("uploaded");
  expect(result.catalogIntegrity).toEqual({
    storageBackend: "cloudfront", storageBucket: "private-fixture", storageRegion: "eu-west-1",
    sizeBytes: bytes.length, sha256: digest(bytes), blobEtag: "uploaded-2",
  });
  expect(state.calls).toEqual(["GET", "HEAD", "POST", "PUT", "PUT", "POST", "HEAD"]);
  expect(state.parts[0].length).toBe(16 * 1024 * 1024);
  expect(digest(Buffer.concat(state.parts))).toBe(digest(bytes));
  expect(state.condition).toBe("*");
  expect(state.complete).toContain('<PartNumber>2</PartNumber><ETag>"part-2"</ETag>');
  expect(state.object).toMatchObject({
    "content-type": "application/zip", "cache-control": cache,
    "content-disposition": disposition, "x-amz-meta-sha256": digest(bytes),
  });
  state.calls.length = 0;
  await expect(run("--verify-only")).resolves.toEqual({ ...result, mode: "verified" });
  expect(state.calls).toEqual(["GET", "HEAD"]);
}, 20000);

test("refuses overwrite by default and conditions replacement on the observed ETag", async () => {
  state.object = { etag: '"prior"' };
  await expect(run("--apply")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--overwrite") });
  expect(state.calls).toEqual(["GET", "HEAD"]);
  await expect(run("--apply", "--overwrite")).resolves.toMatchObject({ mode: "uploaded" });
  expect(state.condition).toBe('"prior"');
});

test("retries a failed second part then aborts the same upload", async () => {
  await fs.writeFile(file, singleFileZip(Buffer.alloc(16 * 1024 * 1024)));
  state.failPart = 2;
  await expect(run("--apply")).rejects.toMatchObject({
    code: 1, stderr: expect.not.stringMatching(/fixture-id|secret/),
  });
  expect(state.calls).toEqual(["GET", "HEAD", "POST", "PUT", "PUT", "PUT", "PUT", "PUT", "DELETE"]);
}, 15000);

test("aborts on a completion error embedded in HTTP 200", async () => {
  state.completionError = true;
  await expect(run("--apply")).rejects.toMatchObject({ code: 1 });
  expect(state.calls.at(-1)).toBe("DELETE");
});

test.each([
  ["etag", '"different"'], ["cache-control", "public"], ["content-length", "5"],
  ["content-type", "text/html"], ["content-disposition", "inline"], ["x-amz-meta-sha256", "0".repeat(64)],
])("does not publish pins when post-upload %s differs", async (name, value) => {
  state.overrides = { [name]: value };
  await expect(run("--apply")).rejects.toMatchObject({ code: 1, stdout: "" });
  expect(state.calls.at(-1)).toBe("HEAD");
});

test("rejects an invalid ZIP before contacting S3", async () => {
  await fs.writeFile(file, "not a ZIP");
  await expect(run("--apply")).rejects.toMatchObject({ code: 1 });
  expect(state.calls).toEqual([]);
});
