import { createHash, createHmac, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import integrity from "./download-blob-integrity.cjs";
import operatorEnvironment from "./lib/operator-environment.cjs";
import { logSafeError } from "../src/server/safeErrorLog.js";
import envValue from "../src/server/supabase/envValue.cjs";
import {
  downloadCatalogEntries,
  normalizeCatalogEntry,
  normalizeDownloadSlug,
} from "../src/server/downloads/downloadCatalog.js";
import {
  assertR2DownloadHeaders,
  r2Origin,
  r2SigningSecret,
  signR2HeadPath,
} from "../src/server/downloads/downloadR2.js";
import { contentDisposition, normalizeEtag } from "../src/server/downloads/downloadRedirect.js";

const PART_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const PART_REQUEST_TIMEOUT_MS = 300_000;
const COMPLETE_RECONCILE_MS = 30_000;
const UPLOAD_SIG_TTL_SECONDS = 180;
const usage = "Usage: node scripts/upload-download-r2.mjs <slug> [local-zip-path] " +
  "--env <private-file> [--apply] [--overwrite] [--verify-only] [--concurrency <1-4>]";

class OperatorError extends Error {}

const readUploadSecret = (env) => {
  const secret = envValue.readOutsideEnvValue(env, "DOWNLOAD_R2_UPLOAD_SECRET");
  return secret.length >= 32 && /^\S+$/.test(secret) ? secret : "";
};

const resolvePartBytes = (env) => {
  if (env.NODE_ENV === "test") {
    const raw = envValue.readOutsideEnvValue(env, "DOWNLOAD_R2_PART_BYTES");
    if (raw) {
      const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(value) || value < 1024 || value > PART_BYTES) {
        throw new OperatorError("Invalid DOWNLOAD_R2_PART_BYTES.");
      }
      return value;
    }
  }
  return PART_BYTES;
};

const resolveWorkerEndpoint = (origin, env) => {
  if (env.NODE_ENV === "test") {
    const override = envValue.readOutsideEnvValue(env, "DOWNLOAD_R2_ENDPOINT");
    if (override) {
      const parsed = new URL(override);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new OperatorError("Invalid DOWNLOAD_R2_ENDPOINT.");
      }
      return parsed.origin;
    }
  }
  return origin;
};

const canonicalQuery = (query) =>
  Object.entries(query || {})
    .sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey
        ? String(aVal).localeCompare(String(bVal))
        : aKey.localeCompare(bKey),
    )
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");

const readOptions = () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      env: { type: "string" },
      apply: { type: "boolean" },
      overwrite: { type: "boolean" },
      "verify-only": { type: "boolean" },
      concurrency: { type: "string" },
    },
  });
  const slug = normalizeDownloadSlug(positionals[0]);
  const { apply, overwrite, "verify-only": verifyOnly } = values;
  if (!slug || positionals.length > 2 || !values.env) throw new OperatorError(usage);
  if (overwrite && !apply) throw new OperatorError("--overwrite requires --apply.");
  if (apply && verifyOnly) throw new OperatorError("--apply and --verify-only are mutually exclusive.");
  const concurrency = values.concurrency ? Number(values.concurrency) : 2;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new OperatorError("--concurrency must be an integer between 1 and 4.");
  }
  const env = { NODE_ENV: process.env.NODE_ENV };
  operatorEnvironment.loadOperatorEnvironment(values.env, { env });
  const entries = downloadCatalogEntries(JSON.parse(env.DOWNLOAD_CATALOG_JSON));
  const matches = entries.filter((entry) => normalizeDownloadSlug(entry?.slug) === slug);
  if (matches.length !== 1) throw new OperatorError("Expected exactly one matching download catalog entry.");
  const [entry] = matches;
  const download = normalizeCatalogEntry({ ...entry, storageBackend: "r2" }, { requireIntegrity: false });
  if (!download) throw new OperatorError("Invalid download catalog entry.");
  const file = path.resolve(positionals[1] || path.join("downloads", download.fileName));
  return { env, download, file, apply, overwrite, verifyOnly, concurrency };
};

const createWorkerClient = ({ origin, endpoint, downloadSecret, uploadSecret }) => {
  const sendUpload = async ({
    method,
    pathname,
    query = {},
    body = Buffer.alloc(0),
    contentType,
    signal,
    timeoutMs = REQUEST_TIMEOUT_MS,
  }) => {
    if (!uploadSecret) throw new OperatorError("DOWNLOAD_R2_UPLOAD_SECRET must be at least 32 characters.");
    const queryString = canonicalQuery(query);
    const exp = String(Math.floor(Date.now() / 1000) + UPLOAD_SIG_TTL_SECONDS);
    const bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const isPartUpload = method === "PUT" && pathname === "/_upload/part";
    const digestHeaders = {};
    let digestBinding;
    if (isPartUpload) {
      const contentMd5 = createHash("md5").update(bodyBuffer).digest("hex");
      digestBinding = `${bodyBuffer.length}:${contentMd5}`;
      digestHeaders["X-Roo-Content-Md5"] = contentMd5;
      digestHeaders["X-Roo-Content-Length"] = String(bodyBuffer.length);
    } else {
      const contentSha256 = createHash("sha256").update(bodyBuffer).digest("hex");
      digestBinding = contentSha256;
      digestHeaders["X-Roo-Content-Sha256"] = contentSha256;
    }
    const message = [method, pathname, queryString, exp, digestBinding].join("\n");
    const sig = createHmac("sha256", uploadSecret).update(message).digest("base64url");
    const url = `${endpoint}${pathname}${queryString ? `?${queryString}` : ""}`;
    const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response;
    let text;
    try {
      response = await fetch(url, {
        method,
        redirect: "error",
        cache: "no-store",
        signal: combinedSignal,
        headers: {
          "X-Roo-Upload-Exp": exp,
          "X-Roo-Upload-Sig": sig,
          ...digestHeaders,
          ...(contentType ? { "Content-Type": contentType } : {}),
        },
        body: bodyBuffer,
      });
      text = await response.text();
    } catch {
      if (signal?.aborted) throw Object.assign(new Error("Upload canceled."), { code: "R2_ABORTED" });
      throw Object.assign(
        new Error("R2 upload request failed."),
        { code: timeoutSignal.aborted ? "R2_TIMEOUT" : "R2_NETWORK_ERROR" },
      );
    }
    let json = null;
    if (text && text.trim().startsWith("{")) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!response.ok) {
      throw Object.assign(
        new Error(json?.error || `R2 upload HTTP ${response.status}.`),
        {
          code: `R2_HTTP_${response.status}`,
          status: response.status,
          inProgress: json?.inProgress === true,
        },
      );
    }
    return json;
  };

  const headDownload = async (pathname, { allowMissing = false, signal, timeoutMs = 30_000 } = {}) => {
    if (!downloadSecret) throw new OperatorError("DOWNLOAD_R2_SIGNING_SECRET must be at least 32 characters.");
    const expires = Math.floor(Date.now() / 1000) + 60;
    const signed = new URL(signR2HeadPath({ origin, pathname, secret: downloadSecret, expires }));
    const headUrl = `${endpoint}${signed.pathname}${signed.search}`;
    const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response;
    try {
      response = await fetch(headUrl, {
        method: "HEAD",
        redirect: "error",
        cache: "no-store",
        signal: combinedSignal,
      });
    } catch {
      if (signal?.aborted) throw Object.assign(new Error("Canceled."), { code: "R2_ABORTED" });
      throw Object.assign(new Error("R2 HEAD request failed."), { code: "R2_NETWORK_ERROR" });
    }
    if (allowMissing && response.status === 404) return null;
    if (response.status !== 200) {
      throw Object.assign(new Error(`R2 HEAD returned HTTP ${response.status}.`), { code: `R2_HTTP_${response.status}` });
    }
    return response;
  };

  return { sendUpload, headDownload };
};

const isTransientR2Error = (error, signal) =>
  !signal?.aborted && /^R2_(TIMEOUT|NETWORK_ERROR|HTTP_(408|429|5\d\d))$/.test(error?.code || "");

const retry = async (send, signal) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (!isTransientR2Error(error, signal) || attempt === 3) throw error;
      await delay(250 * 2 ** attempt, undefined, signal ? { signal } : undefined);
    }
  }
};

const uploadParts = async ({ client, file, artifact, key, uploadId, concurrency, partBytes, signal }) => {
  const partCount = Math.ceil(artifact.sizeBytes / partBytes);
  const uploadedParts = new Array(partCount);
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  const partsController = new AbortController();
  const forwardAbort = () => partsController.abort(signal.reason);
  if (signal.aborted) {
    partsController.abort(signal.reason);
  } else {
    signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const inFlight = new Set();
  let firstError = null;
  try {
    for (let index = 0; index < partCount; index++) {
      if (firstError) throw firstError;
      partsController.signal.throwIfAborted();
      const offset = index * partBytes;
      const length = Math.min(partBytes, artifact.sizeBytes - offset);
      const body = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(body, filled, length - filled, offset + filled);
        if (!bytesRead) throw new OperatorError("ZIP ended during upload.");
        filled += bytesRead;
      }
      hash.update(body);
      const partNumber = index + 1;
      const runPart = (async () => {
        try {
          const result = await retry(() => {
            partsController.signal.throwIfAborted();
            return client.sendUpload({
              method: "PUT",
              pathname: "/_upload/part",
              query: { key, uploadId, partNumber },
              body,
              contentType: "application/octet-stream",
              signal: partsController.signal,
              timeoutMs: PART_REQUEST_TIMEOUT_MS,
            });
          }, partsController.signal);
          if (!result?.etag) throw new OperatorError("Missing R2 part ETag.");
          uploadedParts[index] = { partNumber, etag: result.etag };
        } catch (error) {
          if (!firstError) {
            firstError = error;
            partsController.abort(error);
          }
        }
      })();
      const tracked = runPart.finally(() => inFlight.delete(tracked));
      inFlight.add(tracked);
      if (inFlight.size >= concurrency) {
        await Promise.race(inFlight);
        if (firstError) throw firstError;
      }
    }
    await Promise.all(inFlight);
    if (firstError) throw firstError;
    if ((await handle.stat()).size !== artifact.sizeBytes || hash.digest("hex") !== artifact.sha256) {
      throw new OperatorError("The verified ZIP changed during upload.");
    }
  } finally {
    partsController.abort();
    await Promise.allSettled(inFlight);
    signal.removeEventListener("abort", forwardAbort);
    await handle.close();
  }
  return uploadedParts;
};

const completeWithReconciliation = async ({
  client,
  download,
  artifact,
  uploadId,
  parts,
  priorEtag,
  priorSha256,
  signal,
  state,
}) => {
  let deadline = 0;
  let sawAmbiguousFailure = false;
  for (let attempt = 0; ; attempt++) {
    const remainingBeforeSend = deadline ? deadline - Date.now() : REQUEST_TIMEOUT_MS;
    if (deadline && remainingBeforeSend <= 0) {
      throw Object.assign(new Error("R2 completion reconciliation timed out."), { code: "R2_TIMEOUT" });
    }
    state.completionUncertain = true;
    try {
      const done = await client.sendUpload({
        method: "POST",
        pathname: "/_upload/complete",
        contentType: "application/json",
        body: JSON.stringify({ key: download.blobPath, uploadId, parts }),
        signal,
        timeoutMs: remainingBeforeSend,
      });
      const completedEtag = normalizeEtag(done?.etag || "");
      if (!completedEtag) throw new OperatorError("Missing completed R2 ETag.");
      state.completionUncertain = false;
      return completedEtag;
    } catch (error) {
      const transient = isTransientR2Error(error, signal);
      const inProgress = !signal?.aborted && error?.status === 409 && error?.inProgress === true;
      const ambiguousConflict =
        sawAmbiguousFailure && !signal?.aborted && (error?.status === 409 || error?.status === 412);
      if (transient || inProgress) {
        if (!deadline) deadline = Date.now() + COMPLETE_RECONCILE_MS;
        sawAmbiguousFailure = true;
      }
      if (!transient && !inProgress && !ambiguousConflict) {
        if (!sawAmbiguousFailure && !signal?.aborted && [400, 403, 412].includes(error?.status)) {
          state.completionUncertain = false;
        }
        throw error;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || (ambiguousConflict && !inProgress)) {
        if (remainingMs > 0) {
          const remote = await client
            .headDownload(download.blobPath, {
              allowMissing: true,
              signal,
              timeoutMs: remainingMs,
            })
            .catch(() => null);
          if (remote) {
            const remoteEtag = normalizeEtag(remote.headers.get("etag"));
            const remoteChanged = !priorEtag || remoteEtag !== priorEtag || priorSha256 !== artifact.sha256;
            if (remoteEtag && remoteChanged) {
              try {
                const verifiedEtag = assertR2DownloadHeaders(
                  { ...download, ...artifact, blobEtag: "" },
                  remote.headers,
                );
                state.completionUncertain = false;
                return verifiedEtag;
              } catch {
                throw error;
              }
            }
          }
        }
        throw error;
      }
      const waitMs = Math.min(remainingMs, Math.min(5_000, 500 * 2 ** attempt));
      await delay(waitMs, undefined, signal ? { signal } : undefined);
    }
  }
};

const print = (result) => console.log(JSON.stringify(result, null, 2));

const main = async () => {
  const { env, download, file, apply, overwrite, verifyOnly, concurrency } = readOptions();
  const artifact = await integrity.inspectDownloadArtifact(file);
  if (download.sizeBytes && download.sizeBytes !== artifact.sizeBytes) {
    throw new OperatorError("Local ZIP size does not match catalog sizeBytes.");
  }
  if (download.sha256 && download.sha256 !== artifact.sha256) {
    throw new OperatorError("Local ZIP SHA-256 does not match catalog sha256.");
  }
  const origin = r2Origin(download, env);
  if (!origin) throw new OperatorError("Valid DOWNLOAD_R2_ORIGIN or cdnOrigin is required.");
  const downloadSecret = r2SigningSecret(env);
  const uploadSecret = readUploadSecret(env);
  const endpoint = resolveWorkerEndpoint(origin, env);
  const client = createWorkerClient({ origin, endpoint, downloadSecret, uploadSecret });

  const existing = await client.headDownload(download.blobPath, { allowMissing: !verifyOnly });
  const { slug, blobPath, contentType } = download;
  if (!apply && !verifyOnly) {
    print({
      ok: true,
      mode: "dry-run",
      readyToUpload: !existing,
      existingObject: Boolean(existing),
      origin,
      blobPath,
      ...artifact,
    });
    if (existing) process.exitCode = 1;
    return;
  }

  let remote = existing;
  let blobEtag = download.blobEtag;
  if (apply) {
    if (existing && !overwrite) throw new OperatorError("Object exists. Use --verify-only or --overwrite.");
    const priorEtag = normalizeEtag(existing?.headers.get("etag") || "");
    const priorSha256 = String(existing?.headers.get("x-amz-meta-sha256") || "").toLowerCase();
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    let uploadId = "";
    const clientRequestId = randomUUID();
    let startAttempted = false;
    const uploadState = { completionUncertain: false };
    try {
      startAttempted = true;
      const start = await retry(
        () =>
          client.sendUpload({
            method: "POST",
            pathname: "/_upload/start",
            contentType: "application/json",
            body: JSON.stringify({
              key: blobPath,
              clientRequestId,
              sha256: artifact.sha256,
              contentType,
              contentDisposition: contentDisposition(download.fileName),
              ...(existing ? { ifMatch: existing.headers.get("etag") || "" } : { ifNoneMatch: "*" }),
            }),
            signal: controller.signal,
          }),
        controller.signal,
      );
      uploadId = String(start?.uploadId || "");
      if (!uploadId) throw new OperatorError("R2 did not return an uploadId.");
      const parts = await uploadParts({
        client,
        file,
        artifact,
        key: blobPath,
        uploadId,
        concurrency,
        partBytes: resolvePartBytes(env),
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      blobEtag = await completeWithReconciliation({
        client,
        download,
        artifact,
        uploadId,
        parts,
        priorEtag,
        priorSha256,
        signal: controller.signal,
        state: uploadState,
      });
    } catch (error) {
      if ((uploadId || startAttempted) && !uploadState.completionUncertain) {
        try {
          await retry(() =>
            client.sendUpload({
              method: "POST",
              pathname: "/_upload/abort",
              contentType: "application/json",
              body: JSON.stringify(
                uploadId ? { key: blobPath, uploadId } : { key: blobPath, clientRequestId },
              ),
            }),
          );
        } catch (abortError) {
          logSafeError("Failed to abort R2 multipart upload", abortError);
        }
      }
      throw error;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    remote = await client.headDownload(blobPath);
  }

  const etag = assertR2DownloadHeaders({ ...download, ...artifact, blobEtag }, remote.headers);
  print({
    ok: true,
    mode: apply ? "uploaded" : "verified",
    slug,
    origin,
    blobPath,
    contentType,
    etag,
    ...artifact,
    catalogIntegrity: {
      storageBackend: "r2",
      cdnOrigin: origin,
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
      blobEtag: etag,
    },
  });
};

main().catch((error) => {
  const message = error instanceof OperatorError ? error.message : "R2 download publication failed.";
  logSafeError(message, error);
  process.exitCode = 1;
});
