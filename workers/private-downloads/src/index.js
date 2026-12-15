const DEFAULT_ALLOWED_ORIGINS = ["https://www.rooindustries.com"];
const MAX_DOWNLOAD_TTL_SECONDS = 7 * 24 * 60 * 60 + 300;
const MAX_UPLOAD_TTL_SECONDS = 300;
const MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024;
const LOCK_TTL_MS = 15 * 60 * 1000;
const COMPLETING_STALE_MS = 30 * 1000;
const DEFAULT_CONTENT_TYPE = "application/zip";
const RESERVED_PREFIX = /^_(?:upload|locks)(?:\/|$)/i;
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

const normalizeEtag = (value) =>
  String(value || "").trim().replace(/^W\//, "").replace(/^"|"$/g, "");

const isStrongEtag = (value) => {
  const trimmed = String(value || "").trim();
  return Boolean(trimmed) && !trimmed.startsWith("W/") && normalizeEtag(trimmed).length > 0;
};

const ifRangeMatches = (ifRange, httpEtag) => {
  const trimmed = String(ifRange || "").trim();
  if (!trimmed) return true;
  if (!isStrongEtag(trimmed) || !isStrongEtag(httpEtag)) return false;
  return trimmed === String(httpEtag || "").trim();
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
  if (!parseAllowedOrigins(env).includes(origin)) return false;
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

export const validateObjectKey = (value) => {
  if (typeof value !== "string" || !value || !value.isWellFormed()) return null;
  if (value.startsWith("/") || value.endsWith("/") || RESERVED_PREFIX.test(value)) {
    return null;
  }
  if (/[\x00-\x1f\x7f\\]|%(?:2e|2f|5c)/i.test(value)) return null;
  const segments = value.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) return null;
  return value;
};

const decodePathKey = (pathname) => {
  const raw = String(pathname || "");
  if (!raw.startsWith("/") || raw.endsWith("/") || /%(?:2e|2f|5c)/i.test(raw)) {
    return null;
  }
  const segments = raw.slice(1).split("/");
  if (!segments.length) return null;
  const decoded = [];
  for (const segment of segments) {
    if (!segment) return null;
    try {
      decoded.push(decodeURIComponent(segment));
    } catch {
      return null;
    }
  }
  return validateObjectKey(decoded.join("/"));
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

const verifyUploadHeaders = async (request, url, env) => {
  const secret = String(env?.DOWNLOAD_UPLOAD_SECRET || "");
  if (secret.length < 32) return { ok: false, status: 404 };
  const expRaw = String(request.headers.get("X-Roo-Upload-Exp") || "");
  const sig = String(request.headers.get("X-Roo-Upload-Sig") || "");
  if (!/^\d{1,12}$/.test(expRaw)) {
    return { ok: false, status: 403 };
  }
  const exp = Number(expRaw);
  const now = Math.floor(Date.now() / 1000);
  if (exp <= now || exp > now + MAX_UPLOAD_TTL_SECONDS) {
    return { ok: false, status: 403 };
  }
  const isPartUpload = url.pathname === "/_upload/part" && request.method === "PUT";
  if (isPartUpload) {
    const rawLength = String(request.headers.get("X-Roo-Content-Length") || "").trim();
    const suppliedMd5 = String(request.headers.get("X-Roo-Content-Md5") || "").toLowerCase();
    if (!/^\d+$/.test(rawLength) || !/^[a-f0-9]{32}$/.test(suppliedMd5)) {
      return { ok: false, status: 403 };
    }
    const message = [
      request.method,
      url.pathname,
      canonicalUploadQuery(url.searchParams),
      expRaw,
      `${rawLength}:${suppliedMd5}`,
    ].join("\n");
    const valid = await verifyHmac(secret, message, sig);
    if (!valid) return { ok: false, status: 403 };
    const declaredLength = Number(rawLength);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 1) {
      return { ok: false, status: 400 };
    }
    if (declaredLength > MAX_UPLOAD_PART_BYTES) {
      return { ok: false, status: 413 };
    }
    const transportLength = request.headers.get("Content-Length");
    if (transportLength !== null) {
      const trimmedTransport = transportLength.trim();
      if (!/^\d+$/.test(trimmedTransport) || Number(trimmedTransport) !== declaredLength) {
        return { ok: false, status: 400 };
      }
    }
    return { ok: true, mode: "part", declaredLength, suppliedMd5 };
  }
  const suppliedDigest = String(
    request.headers.get("X-Roo-Content-Sha256") || "",
  ).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(suppliedDigest)) {
    return { ok: false, status: 403 };
  }
  const message = [
    request.method,
    url.pathname,
    canonicalUploadQuery(url.searchParams),
    expRaw,
    suppliedDigest,
  ].join("\n");
  const valid = await verifyHmac(secret, message, sig);
  return valid ? { ok: true, mode: "json", suppliedDigest } : { ok: false, status: 403 };
};

const readExactLengthBuffer = async (request, expectedLength) => {
  if (!request.body || typeof request.body.getReader !== "function") {
    const buffer = new Uint8Array(await request.arrayBuffer());
    return buffer.byteLength === expectedLength ? { buffer } : { lengthMismatch: true };
  }
  const reader = request.body.getReader();
  const combined = new Uint8Array(expectedLength);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (offset + value.byteLength > expectedLength) {
      await reader.cancel();
      return { lengthMismatch: true };
    }
    combined.set(value, offset);
    offset += value.byteLength;
  }
  return offset === expectedLength ? { buffer: combined } : { lengthMismatch: true };
};

const ABORT_PART_PIPE = new Error("Part upload aborted.");

const isFixedLengthError = (error) =>
  Boolean(
    error &&
      error !== ABORT_PART_PIPE &&
      (error instanceof TypeError ||
        error?.cause instanceof TypeError ||
        /FixedLengthStream/i.test(String(error?.message || ""))),
  );

const uploadStreamedPart = async (upload, partNumber, request, declaredLength) => {
  if (!request.body) {
    return { lengthMismatch: true };
  }
  if (typeof FixedLengthStream === "function") {
    const fixed = new FixedLengthStream(declaredLength);
    const pipeAbort = new AbortController();
    let pumpError = null;
    const pump = request.body
      .pipeTo(fixed.writable, { signal: pipeAbort.signal })
      .catch((error) => {
        pumpError = error;
      });
    try {
      const uploaded = await upload.uploadPart(partNumber, fixed.readable);
      await pump;
      if (pumpError) return { lengthMismatch: true };
      return { uploaded };
    } catch (error) {
      pipeAbort.abort(ABORT_PART_PIPE);
      await pump;
      if (isFixedLengthError(pumpError) || isFixedLengthError(error)) {
        return { lengthMismatch: true };
      }
      throw error;
    }
  }
  const exact = await readExactLengthBuffer(request, declaredLength);
  if (exact.lengthMismatch) return { lengthMismatch: true };
  const uploaded = await upload.uploadPart(partNumber, exact.buffer);
  return { uploaded };
};

const readBoundedBody = async (request, maxBytes) => {
  const rawLength = request.headers.get("Content-Length");
  let declaredLength = -1;
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength.trim())) return { invalidLength: true };
    declaredLength = Number(rawLength);
    if (declaredLength > maxBytes) return { tooLarge: true };
  }
  if (!request.body || typeof request.body.getReader !== "function") {
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > maxBytes) return { tooLarge: true };
    return { buffer: new Uint8Array(buffer) };
  }
  const reader = request.body.getReader();
  if (declaredLength >= 0) {
    const combined = new Uint8Array(declaredLength);
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (offset + value.byteLength > declaredLength) {
        await reader.cancel();
        return { tooLarge: true };
      }
      combined.set(value, offset);
      offset += value.byteLength;
    }
    return { buffer: offset === declaredLength ? combined : combined.subarray(0, offset) };
  }
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { buffer: combined };
};

const lockPathFor = (key) => `_locks/${key}`;

const readLock = async (bucket, key) => {
  const object = await bucket.get(lockPathFor(key));
  if (!object) return null;
  let data = null;
  try {
    data = JSON.parse(await new Response(object.body).text());
  } catch {
    data = null;
  }
  return { etag: object.etag, data };
};

const acquireLock = async (bucket, key, record) => {
  const lockKey = lockPathFor(key);
  const body = JSON.stringify(record);
  const created = await bucket.put(lockKey, body, {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (created) return { ok: true, etag: created.etag };
  const existing = await readLock(bucket, key);
  if (!existing) {
    const retryCreate = await bucket.put(lockKey, body, {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    return retryCreate ? { ok: true, etag: retryCreate.etag } : { ok: false };
  }
  if (existing.data && Number(existing.data.expiresAt) > Date.now()) {
    return { ok: false };
  }
  const replaced = await bucket.put(lockKey, body, {
    onlyIf: { etagMatches: existing.etag },
  });
  return replaced ? { ok: true, etag: replaced.etag } : { ok: false };
};

const releaseLock = async (bucket, key, match, { knownEtag = "", completedObject = null } = {}) => {
  const existing = await readLock(bucket, key);
  if (!existing?.data) return true;
  if (match.lockToken && existing.data.lockToken !== match.lockToken) return true;
  if (match.uploadId && existing.data.uploadId !== match.uploadId) return true;
  const targetEtag = knownEtag || existing.etag;
  const tombstone = completedObject
    ? { released: true, expiresAt: 0, completedUploadId: match.uploadId, completedObject }
    : { released: true, expiresAt: 0 };
  const written = await bucket.put(lockPathFor(key), JSON.stringify(tombstone), {
    onlyIf: { etagMatches: targetEtag },
  });
  return Boolean(written);
};

const finalizeCompletedLock = async (bucket, key, uploadId, knownEtag, completedObject) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await releaseLock(bucket, key, { uploadId }, { knownEtag, completedObject });
      return;
    } catch {
      if (attempt === 1) return;
    }
  }
};

const matchesUploadCommit = (object, lockData) =>
  Boolean(
    object &&
      lockData?.lockToken &&
      String(object.customMetadata?.uploadToken || "") === String(lockData.lockToken) &&
      (!lockData.sha256 ||
        String(object.customMetadata?.sha256 || "").toLowerCase() === lockData.sha256),
  );

const MAX_UPLOAD_CONTROL_BYTES = 1024 * 1024;

const handleUploadRoute = async (request, url, env) => {
  const auth = await verifyUploadHeaders(request, url, env);
  if (!auth.ok) return statusResponse(auth.status, request, env);
  const bucket = env?.PRIVATE_DOWNLOADS;
  if (!bucket) return statusResponse(503, request, env);

  if (auth.mode === "part") {
    const key = validateObjectKey(url.searchParams.get("key"));
    const uploadId = String(url.searchParams.get("uploadId") || "").trim();
    const partNumber = Number(url.searchParams.get("partNumber") || "");
    if (!key || !uploadId || !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      return jsonResponse(400, { ok: false, error: "Invalid part parameters." }, request, env);
    }
    const lock = await readLock(bucket, key);
    if (
      !lock?.data ||
      lock.data.uploadId !== uploadId ||
      lock.data.completing === true ||
      Number(lock.data.expiresAt) <= Date.now()
    ) {
      return jsonResponse(409, { ok: false, error: "Upload lock missing or expired." }, request, env);
    }
    if (Number(lock.data.expiresAt) - Date.now() < LOCK_TTL_MS / 2) {
      const refreshed = await bucket.put(
        lockPathFor(key),
        JSON.stringify({ ...lock.data, expiresAt: Date.now() + LOCK_TTL_MS }),
        { onlyIf: { etagMatches: lock.etag } },
      );
      if (!refreshed) {
        const latest = await readLock(bucket, key);
        if (
          !latest?.data ||
          latest.data.uploadId !== uploadId ||
          latest.data.completing === true ||
          Number(latest.data.expiresAt) <= Date.now()
        ) {
          return jsonResponse(409, { ok: false, error: "Upload lock missing or expired." }, request, env);
        }
      }
    }
    const upload = bucket.resumeMultipartUpload(key, uploadId);
    const result = await uploadStreamedPart(upload, partNumber, request, auth.declaredLength);
    if (result.lengthMismatch) {
      return jsonResponse(400, { ok: false, error: "Uploaded part length mismatch." }, request, env);
    }
    const actualPartMd5 = normalizeEtag(result.uploaded?.etag).toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(actualPartMd5) || actualPartMd5 !== auth.suppliedMd5) {
      return jsonResponse(400, { ok: false, error: "Uploaded part digest mismatch." }, request, env);
    }
    return jsonResponse(
      200,
      { ok: true, partNumber: result.uploaded.partNumber, etag: result.uploaded.etag },
      request,
      env,
    );
  }

  const bodyRead = await readBoundedBody(request, MAX_UPLOAD_CONTROL_BYTES);
  if (bodyRead.invalidLength) {
    return jsonResponse(400, { ok: false, error: "Invalid Content-Length." }, request, env);
  }
  if (bodyRead.tooLarge) {
    return jsonResponse(413, { ok: false, error: "Payload too large." }, request, env);
  }
  const bodyBuffer = bodyRead.buffer;
  const actualSha256 = await sha256Hex(bodyBuffer);
  if (actualSha256 !== auth.suppliedDigest) {
    return statusResponse(403, request, env);
  }

  if (url.pathname === "/_upload/start" && request.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyBuffer));
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON." }, request, env);
    }
    const key = validateObjectKey(payload?.key);
    const sha256 = String(payload?.sha256 || "").trim().toLowerCase();
    const contentType = String(payload?.contentType || DEFAULT_CONTENT_TYPE).trim();
    const contentDisposition = String(payload?.contentDisposition || "").trim();
    const ifNoneMatch = payload?.ifNoneMatch === "*";
    const ifMatch = String(payload?.ifMatch || "").trim();
    const clientRequestId = String(payload?.clientRequestId || "").trim();
    if (
      !key ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !contentDisposition ||
      (clientRequestId && !/^[a-zA-Z0-9_-]{16,64}$/.test(clientRequestId))
    ) {
      return jsonResponse(400, { ok: false, error: "Invalid upload metadata." }, request, env);
    }

    const lockToken = crypto.randomUUID();
    const initialLock = {
      lockToken,
      clientRequestId,
      sha256,
      uploadId: "",
      ifNoneMatch,
      ifMatch,
      expiresAt: Date.now() + LOCK_TTL_MS,
    };
    const acquired = await acquireLock(bucket, key, initialLock);
    if (!acquired.ok) {
      if (clientRequestId) {
        const existingLock = await readLock(bucket, key);
        const data = existingLock?.data;
        if (
          data &&
          Number(data.expiresAt) > Date.now() &&
          data.clientRequestId === clientRequestId &&
          data.sha256 === sha256 &&
          data.ifNoneMatch === ifNoneMatch &&
          data.ifMatch === ifMatch
        ) {
          if (data.uploadId) {
            return jsonResponse(200, { ok: true, key, uploadId: data.uploadId }, request, env);
          }
          return jsonResponse(503, { ok: false, error: "Upload start is still initializing." }, request, env);
        }
      }
      return jsonResponse(409, { ok: false, error: "Another upload is already in progress." }, request, env);
    }

    let createdUpload = null;
    try {
      const existing = await bucket.head(key);
      if (ifNoneMatch && existing) {
        await releaseLock(bucket, key, { lockToken });
        return jsonResponse(412, { ok: false, error: "Object already exists." }, request, env);
      }
      if (ifMatch && (!existing || existing.httpEtag !== ifMatch)) {
        await releaseLock(bucket, key, { lockToken });
        return jsonResponse(412, { ok: false, error: "Existing ETag mismatch." }, request, env);
      }
      const upload = await bucket.createMultipartUpload(key, {
        httpMetadata: {
          contentType,
          contentDisposition,
          cacheControl: "private, no-store",
        },
        customMetadata: { sha256, uploadToken: lockToken },
      });
      createdUpload = upload;
      const updated = await bucket.put(
        lockPathFor(key),
        JSON.stringify({ ...initialLock, uploadId: upload.uploadId, expiresAt: Date.now() + LOCK_TTL_MS }),
        { onlyIf: { etagMatches: acquired.etag } },
      );
      if (!updated) {
        await upload.abort();
        createdUpload = null;
        return jsonResponse(409, { ok: false, error: "Upload lock lost." }, request, env);
      }
      return jsonResponse(200, { ok: true, key: upload.key, uploadId: upload.uploadId }, request, env);
    } catch (error) {
      if (createdUpload) {
        try {
          const currentLock = await readLock(bucket, key);
          if (currentLock?.data?.uploadId === createdUpload.uploadId) {
            return jsonResponse(200, { ok: true, key: createdUpload.key, uploadId: createdUpload.uploadId }, request, env);
          }
          await createdUpload.abort();
        } catch {
          return statusResponse(500, request, env);
        }
      }
      try {
        await releaseLock(bucket, key, { lockToken });
      } catch {
        return statusResponse(500, request, env);
      }
      throw error;
    }
  }

  if (url.pathname === "/_upload/complete" && request.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyBuffer));
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON." }, request, env);
    }
    const key = validateObjectKey(payload?.key);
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
    const lock = await readLock(bucket, key);
    if (
      lock?.data?.released === true &&
      lock.data.completedUploadId === uploadId &&
      lock.data.completedObject
    ) {
      return jsonResponse(200, { ok: true, ...lock.data.completedObject }, request, env);
    }
    if (!lock?.data || lock.data.uploadId !== uploadId || Number(lock.data.expiresAt) <= Date.now()) {
      return jsonResponse(409, { ok: false, error: "Upload lock missing or expired." }, request, env);
    }
    const wasStaleTakeover = lock.data.completing === true;
    const completingAgeMs = Date.now() - Number(lock.data.completingAt || 0);
    if (wasStaleTakeover && completingAgeMs < COMPLETING_STALE_MS) {
      return jsonResponse(
        409,
        { ok: false, inProgress: true, error: "Upload completion already in progress." },
        request,
        env,
      );
    }
    const fenced = await bucket.put(
      lockPathFor(key),
      JSON.stringify({
        ...lock.data,
        completing: true,
        completingAt: Date.now(),
        expiresAt: Date.now() + LOCK_TTL_MS,
      }),
      { onlyIf: { etagMatches: lock.etag } },
    );
    if (!fenced) {
      return jsonResponse(409, { ok: false, error: "Upload lock changed during completion." }, request, env);
    }
    const restoreIncompleteLock = () =>
      bucket.put(
        lockPathFor(key),
        JSON.stringify({
          ...lock.data,
          completing: false,
          completingAt: 0,
          expiresAt: Date.now() + LOCK_TTL_MS,
        }),
        { onlyIf: { etagMatches: fenced.etag } },
      );
    let existing;
    try {
      existing = await bucket.head(key);
    } catch (error) {
      if (!wasStaleTakeover) {
        try {
          await restoreIncompleteLock();
        } catch {
          return statusResponse(503, request, env);
        }
      }
      throw error;
    }
    if (matchesUploadCommit(existing, lock.data)) {
      const recovered = { key: existing.key, size: existing.size, etag: existing.httpEtag };
      await finalizeCompletedLock(bucket, key, uploadId, fenced.etag, recovered);
      return jsonResponse(200, { ok: true, ...recovered }, request, env);
    }
    if (lock.data.ifNoneMatch && existing) {
      await releaseLock(bucket, key, { uploadId }, { knownEtag: fenced.etag });
      return jsonResponse(412, { ok: false, error: "Object already exists." }, request, env);
    }
    if (lock.data.ifMatch && (!existing || existing.httpEtag !== lock.data.ifMatch)) {
      await releaseLock(bucket, key, { uploadId }, { knownEtag: fenced.etag });
      return jsonResponse(412, { ok: false, error: "Existing ETag mismatch." }, request, env);
    }
    const upload = bucket.resumeMultipartUpload(key, uploadId);
    let object;
    try {
      object = await upload.complete(
        parts.map((part) => ({ partNumber: part.partNumber, etag: part.etag })),
      );
    } catch (error) {
      const afterHead = await bucket.head(key).catch(() => null);
      if (matchesUploadCommit(afterHead, lock.data)) {
        const recovered = { key: afterHead.key, size: afterHead.size, etag: afterHead.httpEtag };
        await finalizeCompletedLock(bucket, key, uploadId, fenced.etag, recovered);
        return jsonResponse(200, { ok: true, ...recovered }, request, env);
      }
      if (!wasStaleTakeover) {
        try {
          await restoreIncompleteLock();
        } catch {
          return statusResponse(503, request, env);
        }
      }
      throw error;
    }
    const completedObject = { key: object.key, size: object.size, etag: object.httpEtag };
    await finalizeCompletedLock(bucket, key, uploadId, fenced.etag, completedObject);
    return jsonResponse(200, { ok: true, ...completedObject }, request, env);
  }

  if (url.pathname === "/_upload/abort" && request.method === "POST") {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(bodyBuffer));
    } catch {
      return jsonResponse(400, { ok: false, error: "Invalid JSON." }, request, env);
    }
    const key = validateObjectKey(payload?.key);
    const uploadId = String(payload?.uploadId || "").trim();
    const clientRequestId = String(payload?.clientRequestId || "").trim();
    if (!key || (!uploadId && !/^[a-zA-Z0-9_-]{16,64}$/.test(clientRequestId))) {
      return jsonResponse(400, { ok: false, error: "Invalid abort payload." }, request, env);
    }
    if (uploadId) {
      const upload = bucket.resumeMultipartUpload(key, uploadId);
      await upload.abort();
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await releaseLock(bucket, key, { uploadId })) {
          return jsonResponse(200, { ok: true }, request, env);
        }
      }
      return jsonResponse(409, { ok: false, error: "Upload lock changed during abort." }, request, env);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const lock = await readLock(bucket, key);
      if (!lock?.data || lock.data.clientRequestId !== clientRequestId) {
        return jsonResponse(200, { ok: true }, request, env);
      }
      if (lock.data.completing === true) {
        return jsonResponse(
          409,
          { ok: false, inProgress: true, error: "Upload completion already in progress." },
          request,
          env,
        );
      }
      if (lock.data.uploadId) {
        await bucket.resumeMultipartUpload(key, lock.data.uploadId).abort();
      }
      const released = await releaseLock(
        bucket,
        key,
        { lockToken: lock.data.lockToken },
        { knownEtag: lock.etag },
      );
      if (released) return jsonResponse(200, { ok: true }, request, env);
    }
    return jsonResponse(409, { ok: false, error: "Upload lock changed during abort." }, request, env);
  }

  return statusResponse(405, request, env);
};

const verifyDownloadAuth = async (method, key, searchParams, env) => {
  const expRaw = String(searchParams.get("exp") || "");
  const sig = String(searchParams.get("sig") || "");
  if (!/^\d{1,12}$/.test(expRaw)) return null;
  const exp = Number(expRaw);
  const now = Math.floor(Date.now() / 1000);
  if (exp <= now || exp > now + MAX_DOWNLOAD_TTL_SECONDS) return null;

  const mode = String(searchParams.get("m") || "").trim().toLowerCase();
  if (mode === "head") {
    if (method !== "HEAD") return null;
    const ok = await verifyHmac(env?.DOWNLOAD_SIGNING_SECRET, `HEAD\n${key}\n${expRaw}`, sig);
    return ok ? { pinnedVersion: "" } : null;
  }

  const version = String(searchParams.get("v") || "").trim();
  if (!version || version.length > 256 || /[\x00-\x1f\x7f\s]/.test(version)) return null;
  const ok = await verifyHmac(
    env?.DOWNLOAD_SIGNING_SECRET,
    `GET\n${key}\n${version}\n${expRaw}`,
    sig,
  );
  return ok ? { pinnedVersion: version } : null;
};

const matchesPinnedVersion = (object, pinnedVersion) =>
  !pinnedVersion ||
  (isStrongEtag(object?.httpEtag) && normalizeEtag(object.httpEtag) === pinnedVersion);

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

const serveFullRepresentation = async (bucket, key, pinnedVersion, request, env) => {
  const object = await bucket.get(key);
  if (!object) return statusResponse(404, request, env);
  if (!matchesPinnedVersion(object, pinnedVersion)) {
    await object.body?.cancel();
    return statusResponse(409, request, env);
  }
  const headers = baseHeaders(request, env);
  populateObjectHeaders(headers, object, key);
  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
};

export const handleRequest = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/_upload/")) {
    try {
      return await handleUploadRoute(request, url, env);
    } catch {
      return jsonResponse(500, { ok: false, error: "Upload operation failed." }, request, env);
    }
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

  const key = decodePathKey(url.pathname);
  if (!key) return statusResponse(403, request, env);

  const auth = await verifyDownloadAuth(request.method, key, url.searchParams, env);
  if (!auth) return statusResponse(403, request, env);

  const bucket = env?.PRIVATE_DOWNLOADS;
  if (!bucket) return statusResponse(503, request, env);

  if (request.method === "HEAD") {
    const object = await bucket.head(key);
    if (!object) return statusResponse(404, request, env);
    if (!matchesPinnedVersion(object, auth.pinnedVersion)) {
      return statusResponse(409, request, env);
    }
    const headers = baseHeaders(request, env);
    populateObjectHeaders(headers, object, key);
    headers.set("Content-Length", String(object.size));
    return new Response(null, { status: 200, headers });
  }

  const parsedRange = parseRangeHeader(request.headers.get("Range"));
  const ifRange = request.headers.get("If-Range");

  if (parsedRange.kind === "unsatisfiable") {
    const meta = await bucket.head(key);
    if (!meta) return statusResponse(404, request, env);
    if (!matchesPinnedVersion(meta, auth.pinnedVersion)) {
      return statusResponse(409, request, env);
    }
    if (!ifRangeMatches(ifRange, meta.httpEtag)) {
      return serveFullRepresentation(bucket, key, auth.pinnedVersion, request, env);
    }
    return statusResponse(416, request, env, {
      "Content-Range": `bytes */${meta.size}`,
    });
  }

  const wantsRange =
    parsedRange.kind === "bounded" ||
    parsedRange.kind === "open" ||
    parsedRange.kind === "suffix";

  if (!wantsRange) {
    return serveFullRepresentation(bucket, key, auth.pinnedVersion, request, env);
  }

  let object;
  try {
    object = await bucket.get(key, { range: parsedRange.r2Range });
  } catch {
    const meta = await bucket.head(key);
    if (!meta) return statusResponse(404, request, env);
    if (!matchesPinnedVersion(meta, auth.pinnedVersion)) {
      return statusResponse(409, request, env);
    }
    if (!ifRangeMatches(ifRange, meta.httpEtag)) {
      return serveFullRepresentation(bucket, key, auth.pinnedVersion, request, env);
    }
    if (!resolveByteRange(parsedRange, meta.size)) {
      return statusResponse(416, request, env, {
        "Content-Range": `bytes */${meta.size}`,
      });
    }
    return statusResponse(503, request, env);
  }

  if (!object) return statusResponse(404, request, env);
  if (!matchesPinnedVersion(object, auth.pinnedVersion)) {
    await object.body?.cancel();
    return statusResponse(409, request, env);
  }
  if (!ifRangeMatches(ifRange, object.httpEtag)) {
    await object.body?.cancel();
    return serveFullRepresentation(bucket, key, auth.pinnedVersion, request, env);
  }

  const resolved = resolveByteRange(parsedRange, object.size);
  if (!resolved) {
    await object.body?.cancel();
    return statusResponse(416, request, env, {
      "Content-Range": `bytes */${object.size}`,
    });
  }

  const headers = baseHeaders(request, env);
  populateObjectHeaders(headers, object, key);
  headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${object.size}`);
  headers.set("Content-Length", String(resolved.length));
  return new Response(object.body, { status: 206, headers });
};

export default { fetch: handleRequest };
