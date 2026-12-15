const DEFAULT_ALLOWED_ORIGINS = ["https://www.rooindustries.com"];
const MAX_DOWNLOAD_TTL_SECONDS = 7 * 24 * 60 * 60 + 300;
const MAX_UPLOAD_TTL_SECONDS = 300;
const MAX_UPLOAD_PART_BYTES = 64 * 1024 * 1024;
const DEFAULT_CONTENT_TYPE = "application/zip";
const encoder = new TextEncoder();

const keyCache = new Map();

const importHmacKey = (secret) => {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const promise = crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  if (keyCache.size > 4) keyCache.clear();
  keyCache.set(secret, promise);
  return promise;
};

const decodeBase64Url = (value) => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(value || ""))) return null;
  const padded = `${value}=`.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded);
  if (binary.length !== 32) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const verifyHmac = async (secret, message, signature) => {
  if (typeof secret !== "string" || secret.length < 32) return false;
  const sigBytes = decodeBase64Url(signature);
  if (!sigBytes) return false;
  const key = await importHmacKey(secret);
  return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(message));
};

const sha256Hex = async (buffer) => {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

const parseAllowedOrigins = (env) => {
  const raw = String(env?.ALLOWED_ORIGINS || "").trim();
  if (!raw) return DEFAULT_ALLOWED_ORIGINS;
  const allowLocal = env?.ALLOW_LOCAL_ORIGINS === "1";
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(
      (entry) =>
        /^https:\/\/[^/?#@\\\s]+$/i.test(entry) ||
        (allowLocal && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(entry)),
    );
};

const applyCorsHeaders = (headers, request, env) => {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  const allowed = parseAllowedOrigins(env);
  if (!allowed.includes(origin)) return false;
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Range, If-Range");
  headers.set(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, ETag, Accept-Ranges, Content-Disposition",
  );
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  return true;
};

const baseHeaders = (request, env) => {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "none",
  });
  applyCorsHeaders(headers, request, env);
  return headers;
};

const statusResponse = (status, request, env, extra = {}) => {
  const headers = baseHeaders(request, env);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(null, { status, headers });
};

const jsonResponse = (status, payload, request, env) => {
  const headers = baseHeaders(request, env);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(payload), { status, headers });
};

const decodeObjectKey = (pathname) => {
  const raw = String(pathname || "");
  if (!raw.startsWith("/") || raw.endsWith("/") || /%(?:2e|2f|5c)/i.test(raw)) {
    return null;
  }
  const segments = raw.slice(1).split("/");
  if (!segments.length) return null;
  const decoded = [];
  for (const segment of segments) {
    if (!segment) return null;
    let part;
    try {
      part = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.includes("/") ||
      part.includes("\\") ||
      /[\x00-\x1f\x7f]/.test(part)
    ) {
      return null;
    }
    decoded.push(part);
  }
  return decoded.join("/");
};

const parseRangeHeader = (headerValue) => {
  if (!headerValue) return { kind: "none" };
  const trimmed = String(headerValue).trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match || (!match[1] && !match[2])) return { kind: "ignore" };
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix)) return { kind: "ignore" };
    if (suffix <= 0) return { kind: "unsatisfiable" };
    return { kind: "suffix", suffix, r2Range: { suffix } };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 0) return { kind: "ignore" };
  if (!match[2]) {
    return { kind: "open", start, r2Range: { offset: start } };
  }
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) return { kind: "ignore" };
  return {
    kind: "bounded",
    start,
    end,
    r2Range: { offset: start, length: end - start + 1 },
  };
};

const resolveByteRange = (parsed, totalSize) => {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return null;
  if (parsed.kind === "suffix") {
    const length = Math.min(parsed.suffix, totalSize);
    return { start: totalSize - length, end: totalSize - 1, length };
  }
  if (parsed.start >= totalSize) return null;
  const end =
    parsed.kind === "bounded" ? Math.min(parsed.end, totalSize - 1) : totalSize - 1;
  return { start: parsed.start, end, length: end - parsed.start + 1 };
};

const canonicalUploadQuery = (searchParams) =>
  [...searchParams.entries()]
    .sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
    )
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

const verifyUploadRequest = async (request, url, env, bodySha256) => {
  const secret = String(env?.DOWNLOAD_UPLOAD_SECRET || "");
  if (secret.length < 32) return { ok: false, status: 404 };
  const expRaw = String(request.headers.get("X-Roo-Upload-Exp") || "");
  const sig = String(request.headers.get("X-Roo-Upload-Sig") || "");
  const suppliedDigest = String(
    request.headers.get("X-Roo-Content-Sha256") || "",
  ).toLowerCase();
  if (!/^\d{1,12}$/.test(expRaw) || suppliedDigest !== bodySha256) {
    return { ok: false, status: 403 };
  }
  const exp = Number(expRaw);
  const now = Math.floor(Date.now() / 1000);
  if (exp <= now || exp > now + MAX_UPLOAD_TTL_SECONDS) {
    return { ok: false, status: 403 };
  }
  const message = [
    request.method,
    url.pathname,
    canonicalUploadQuery(url.searchParams),
    expRaw,
    bodySha256,
  ].join("\n");
  const valid = await verifyHmac(secret, message, sig);
  return valid ? { ok: true } : { ok: false, status: 403 };
};

const handleUploadRoute = async (request, url, env) => {
  const secret = String(env?.DOWNLOAD_UPLOAD_SECRET || "");
  if (secret.length < 32) return statusResponse(404, request, env);
  const bucket = env?.PRIVATE_DOWNLOADS;
  if (!bucket) return statusResponse(503, request, env);

  const rawContentLength = request.headers.get("Content-Length");
  if (rawContentLength !== null && Number(rawContentLength) > MAX_UPLOAD_PART_BYTES) {
    return jsonResponse(413, { ok: false, error: "Payload too large." }, request, env);
  }
  const bodyBuffer = await request.arrayBuffer();
  if (bodyBuffer.byteLength > MAX_UPLOAD_PART_BYTES) {
    return jsonResponse(413, { ok: false, error: "Payload too large." }, request, env);
  }
  const bodySha256 = await sha256Hex(bodyBuffer);
  const auth = await verifyUploadRequest(request, url, env, bodySha256);
  if (!auth.ok) return statusResponse(auth.status, request, env);

  if (url.pathname === "/_upload/start" && request.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyBuffer));
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON." }, request, env);
    }
    const key = decodeObjectKey(`/${String(payload?.key || "")}`);
    const sha256 = String(payload?.sha256 || "").trim().toLowerCase();
    const contentType = String(payload?.contentType || DEFAULT_CONTENT_TYPE).trim();
    const contentDisposition = String(payload?.contentDisposition || "").trim();
    const ifNoneMatch = payload?.ifNoneMatch === "*";
    const ifMatch = String(payload?.ifMatch || "").trim();
    if (!key || !/^[a-f0-9]{64}$/.test(sha256) || !contentDisposition) {
      return jsonResponse(400, { ok: false, error: "Invalid upload metadata." }, request, env);
    }
    if (ifNoneMatch || ifMatch) {
      const existing = await bucket.head(key);
      if (ifNoneMatch && existing) {
        return jsonResponse(412, { ok: false, error: "Object already exists." }, request, env);
      }
      if (ifMatch && (!existing || existing.httpEtag !== ifMatch)) {
        return jsonResponse(412, { ok: false, error: "Existing ETag mismatch." }, request, env);
      }
    }
    const upload = await bucket.createMultipartUpload(key, {
      httpMetadata: {
        contentType,
        contentDisposition,
        cacheControl: "private, no-store",
      },
      customMetadata: { sha256 },
    });
    return jsonResponse(200, { ok: true, key: upload.key, uploadId: upload.uploadId }, request, env);
  }

  if (url.pathname === "/_upload/part" && request.method === "PUT") {
    const key = decodeObjectKey(`/${String(url.searchParams.get("key") || "")}`);
    const uploadId = String(url.searchParams.get("uploadId") || "").trim();
    const partNumber = Number(url.searchParams.get("partNumber") || "");
    if (!key || !uploadId || !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      return jsonResponse(400, { ok: false, error: "Invalid part parameters." }, request, env);
    }
    const upload = bucket.resumeMultipartUpload(key, uploadId);
    const uploaded = await upload.uploadPart(partNumber, bodyBuffer);
    return jsonResponse(
      200,
      { ok: true, partNumber: uploaded.partNumber, etag: uploaded.etag },
      request,
      env,
    );
  }

  if (url.pathname === "/_upload/complete" && request.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyBuffer));
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON." }, request, env);
    }
    const key = decodeObjectKey(`/${String(payload?.key || "")}`);
    const uploadId = String(payload?.uploadId || "").trim();
    const parts = Array.isArray(payload?.parts) ? payload.parts : null;
    if (
      !key ||
      !uploadId ||
      !parts?.length ||
      parts.some(
        (part) =>
          !Number.isSafeInteger(part?.partNumber) ||
          part.partNumber < 1 ||
          typeof part?.etag !== "string" ||
          !part.etag.trim(),
      )
    ) {
      return jsonResponse(400, { ok: false, error: "Invalid completion payload." }, request, env);
    }
    const upload = bucket.resumeMultipartUpload(key, uploadId);
    const object = await upload.complete(
      parts.map((part) => ({ partNumber: part.partNumber, etag: part.etag })),
    );
    return jsonResponse(
      200,
      { ok: true, key: object.key, size: object.size, etag: object.httpEtag },
      request,
      env,
    );
  }

  if (url.pathname === "/_upload/abort" && request.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyBuffer));
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON." }, request, env);
    }
    const key = decodeObjectKey(`/${String(payload?.key || "")}`);
    const uploadId = String(payload?.uploadId || "").trim();
    if (!key || !uploadId) {
      return jsonResponse(400, { ok: false, error: "Invalid abort payload." }, request, env);
    }
    const upload = bucket.resumeMultipartUpload(key, uploadId);
    await upload.abort();
    return jsonResponse(200, { ok: true }, request, env);
  }

  return statusResponse(405, request, env);
};

const verifyDownloadSignature = async (key, searchParams, env) => {
  const expRaw = String(searchParams.get("exp") || "");
  const sig = String(searchParams.get("sig") || "");
  if (!/^\d{1,12}$/.test(expRaw)) return false;
  const exp = Number(expRaw);
  const now = Math.floor(Date.now() / 1000);
  if (exp <= now || exp > now + MAX_DOWNLOAD_TTL_SECONDS) return false;
  return verifyHmac(env?.DOWNLOAD_SIGNING_SECRET, `${key}\n${expRaw}`, sig);
};

const populateObjectHeaders = (headers, object, key) => {
  const fileName = key.split("/").pop() || "download.zip";
  const safeName = fileName.replace(/[^\w.\- ]+/g, "_");
  headers.set("Accept-Ranges", "bytes");
  headers.set(
    "Content-Type",
    object.httpMetadata?.contentType || DEFAULT_CONTENT_TYPE,
  );
  headers.set(
    "Content-Disposition",
    object.httpMetadata?.contentDisposition || `attachment; filename="${safeName}"`,
  );
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  if (object.customMetadata?.sha256) {
    headers.set("x-amz-meta-sha256", object.customMetadata.sha256);
  }
};

export const handleRequest = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/_upload/")) {
    return handleUploadRoute(request, url, env);
  }

  if (request.method === "OPTIONS") {
    const headers = baseHeaders(request, env);
    if (!headers.has("Access-Control-Allow-Origin")) {
      return statusResponse(403, request, env);
    }
    return new Response(null, { status: 204, headers });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return statusResponse(405, request, env, { Allow: "GET, HEAD, OPTIONS" });
  }

  const key = decodeObjectKey(url.pathname);
  if (!key) return statusResponse(403, request, env);

  const authorized = await verifyDownloadSignature(key, url.searchParams, env);
  if (!authorized) return statusResponse(403, request, env);

  const bucket = env?.PRIVATE_DOWNLOADS;
  if (!bucket) return statusResponse(503, request, env);

  if (request.method === "HEAD") {
    const object = await bucket.head(key);
    if (!object) return statusResponse(404, request, env);
    const headers = baseHeaders(request, env);
    populateObjectHeaders(headers, object, key);
    headers.set("Content-Length", String(object.size));
    return new Response(null, { status: 200, headers });
  }

  const parsedRange = parseRangeHeader(request.headers.get("Range"));
  if (parsedRange.kind === "unsatisfiable") {
    const meta = await bucket.head(key);
    if (!meta) return statusResponse(404, request, env);
    return statusResponse(416, request, env, {
      "Content-Range": `bytes */${meta.size}`,
    });
  }

  const wantsRange =
    parsedRange.kind === "bounded" ||
    parsedRange.kind === "open" ||
    parsedRange.kind === "suffix";
  const ifRange = request.headers.get("If-Range");

  let object;
  if (wantsRange) {
    try {
      object = await bucket.get(key, { range: parsedRange.r2Range });
    } catch {
      const meta = await bucket.head(key);
      if (!meta) return statusResponse(404, request, env);
      if (!resolveByteRange(parsedRange, meta.size)) {
        return statusResponse(416, request, env, {
          "Content-Range": `bytes */${meta.size}`,
        });
      }
      return statusResponse(503, request, env);
    }
  } else {
    object = await bucket.get(key);
  }

  if (!object) return statusResponse(404, request, env);

  const trimmedIfRange = ifRange?.trim() || "";
  if (
    wantsRange &&
    trimmedIfRange &&
    (trimmedIfRange.startsWith("W/") || trimmedIfRange !== object.httpEtag)
  ) {
    await object.body?.cancel();
    object = await bucket.get(key);
    if (!object) return statusResponse(404, request, env);
    const headers = baseHeaders(request, env);
    populateObjectHeaders(headers, object, key);
    headers.set("Content-Length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  }

  const headers = baseHeaders(request, env);
  populateObjectHeaders(headers, object, key);

  if (wantsRange) {
    const resolved = resolveByteRange(parsedRange, object.size);
    if (!resolved) {
      await object.body?.cancel();
      return statusResponse(416, request, env, {
        "Content-Range": `bytes */${object.size}`,
      });
    }
    headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${object.size}`);
    headers.set("Content-Length", String(resolved.length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
};

export default { fetch: handleRequest };
