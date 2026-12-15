const DEFAULT_STREAMS = 12;
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const DEFAULT_STALL_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_RETRIES = 5;
const SPEED_WINDOW_MS = 3_000;

export const supportsTurboDownload = () =>
  typeof window !== "undefined" && typeof window.showSaveFilePicker === "function";

const normalizeEtag = (value) =>
  String(value || "").trim().replace(/^W\//, "").replace(/^"|"$/g, "");

export const parseContentRange = (headerValue) => {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(String(headerValue || "").trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    end >= total ||
    total <= 0
  ) {
    return null;
  }
  return { start, end, total };
};

export const formatBytes = (bytes) => {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)} GB`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)} MB`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
};

const typedError = (code, message) => Object.assign(new Error(message), { code });

const waitDelay = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(typedError("TURBO_ABORTED", "Download canceled."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(typedError("TURBO_ABORTED", "Download canceled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const isRetryableStatus = (status) =>
  status === 408 || status === 429 || (status >= 500 && status <= 599);

export const runTurboDownload = async ({
  url,
  fileHandle,
  expectedSizeBytes = 0,
  expectedEtag = "",
  streams = DEFAULT_STREAMS,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  signal: callerSignal,
  fetchImpl = fetch,
  onProgress,
}) => {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw typedError("TURBO_INVALID_URL", "Invalid download URL.");
  }
  if (!["https:", "http:"].includes(parsedUrl.protocol)) {
    throw typedError("TURBO_INVALID_URL", "Invalid download URL.");
  }
  if (typeof fileHandle?.createWritable !== "function") {
    throw typedError("TURBO_UNSUPPORTED", "Direct file saving is unavailable in this browser.");
  }
  if (callerSignal?.aborted) {
    throw typedError("TURBO_ABORTED", "Download canceled.");
  }

  const masterController = new AbortController();
  const forwardAbort = () => masterController.abort(callerSignal.reason);
  callerSignal?.addEventListener("abort", forwardAbort, { once: true });

  const probeController = new AbortController();
  const abortProbe = () => probeController.abort();
  masterController.signal.addEventListener("abort", abortProbe, { once: true });
  const probeTimer = setTimeout(() => probeController.abort(), stallTimeoutMs);
  let probeResponse;
  try {
    probeResponse = await fetchImpl(parsedUrl.href, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      cache: "no-store",
      signal: probeController.signal,
    });
  } catch {
    clearTimeout(probeTimer);
    masterController.signal.removeEventListener("abort", abortProbe);
    callerSignal?.removeEventListener("abort", forwardAbort);
    if (callerSignal?.aborted) throw typedError("TURBO_ABORTED", "Download canceled.");
    throw typedError(
      "TURBO_FALLBACK_REQUIRED",
      "Parallel download could not connect. Starting standard download instead.",
    );
  } finally {
    clearTimeout(probeTimer);
    masterController.signal.removeEventListener("abort", abortProbe);
  }

  if (probeResponse.status !== 206) {
    await probeResponse.body?.cancel?.().catch(() => {});
    callerSignal?.removeEventListener("abort", forwardAbort);
    if (probeResponse.status === 403 || probeResponse.status === 404) {
      throw typedError("TURBO_UNAUTHORIZED", "Download link expired or unavailable.");
    }
    throw typedError(
      "TURBO_FALLBACK_REQUIRED",
      "Parallel download is not supported by this endpoint. Starting standard download instead.",
    );
  }

  const probeRange = parseContentRange(probeResponse.headers.get("content-range"));
  const probeEtag = normalizeEtag(probeResponse.headers.get("etag"));
  const probeBytes = new Uint8Array(await probeResponse.arrayBuffer());
  if (!probeRange || probeRange.start !== 0 || probeRange.end !== 0 || probeBytes.byteLength !== 1) {
    callerSignal?.removeEventListener("abort", forwardAbort);
    throw typedError(
      "TURBO_FALLBACK_REQUIRED",
      "Parallel download probe returned an unexpected range.",
    );
  }

  const totalBytes = probeRange.total;
  if (expectedSizeBytes > 0 && totalBytes !== expectedSizeBytes) {
    callerSignal?.removeEventListener("abort", forwardAbort);
    throw typedError("TURBO_INTEGRITY_MISMATCH", "Download file size did not match expected metadata.");
  }
  const pinnedEtag = normalizeEtag(expectedEtag) || probeEtag;
  if (expectedEtag && probeEtag && probeEtag !== normalizeEtag(expectedEtag)) {
    callerSignal?.removeEventListener("abort", forwardAbort);
    throw typedError("TURBO_INTEGRITY_MISMATCH", "Download version changed before transfer started.");
  }

  const writable = await fileHandle.createWritable();
  let writeChain = Promise.resolve();
  let completed = false;
  let writtenBytes = 0;
  let transferredBytes = 0;
  const startedAt = Date.now();
  const samples = [{ t: startedAt, bytes: 0 }];
  let lastEmitAt = 0;

  const enqueueWrite = (position, data) => {
    const next = writeChain.then(() =>
      writable.write({ type: "write", position, data }),
    );
    writeChain = next.catch(() => {});
    return next;
  };

  const emitProgress = (force = false) => {
    if (typeof onProgress !== "function") return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 100) return;
    lastEmitAt = now;
    samples.push({ t: now, bytes: transferredBytes });
    while (samples.length > 2 && now - samples[0].t > SPEED_WINDOW_MS) {
      samples.shift();
    }
    const windowMs = Math.max(1, now - samples[0].t);
    const windowBytes = Math.max(0, transferredBytes - samples[0].bytes);
    const bytesPerSecond = (windowBytes * 1000) / windowMs;
    const elapsedMs = Math.max(1, now - startedAt);
    const averageBytesPerSecond = (transferredBytes * 1000) / elapsedMs;
    const remainingBytes = Math.max(0, totalBytes - transferredBytes);
    const etaSeconds = bytesPerSecond > 0 ? remainingBytes / bytesPerSecond : null;
    onProgress({
      transferredBytes,
      totalBytes,
      percent: Math.min(100, (transferredBytes / totalBytes) * 100),
      bytesPerSecond,
      averageBytesPerSecond,
      etaSeconds,
      elapsedMs,
    });
  };

  const safeChunkBytes = Math.max(1, Math.trunc(chunkBytes));
  const chunks = [];
  for (let start = 0; start < totalBytes; start += safeChunkBytes) {
    const end = Math.min(start + safeChunkBytes - 1, totalBytes - 1);
    chunks.push({ start, end, length: end - start + 1 });
  }
  const workerCount = Math.max(1, Math.min(Math.trunc(streams), chunks.length, 16));
  let nextIndex = 0;

  const fetchChunkOnce = async (chunk) => {
    const attemptController = new AbortController();
    let stalled = false;
    const onMasterAbort = () => attemptController.abort(masterController.signal.reason);
    if (masterController.signal.aborted) {
      throw typedError("TURBO_ABORTED", "Download canceled.");
    }
    masterController.signal.addEventListener("abort", onMasterAbort, { once: true });

    let stallTimer = null;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        attemptController.abort();
      }, stallTimeoutMs);
    };

    let attemptBytes = 0;
    let reader = null;
    resetStallTimer();
    try {
      const response = await fetchImpl(parsedUrl.href, {
        method: "GET",
        headers: { Range: `bytes=${chunk.start}-${chunk.end}` },
        cache: "no-store",
        signal: attemptController.signal,
      });

      if (response.status !== 206) {
        await response.body?.cancel?.().catch(() => {});
        const retryable = isRetryableStatus(response.status);
        throw Object.assign(
          typedError(
            retryable ? "TURBO_RETRYABLE_HTTP" : "TURBO_FATAL_HTTP",
            `Download server returned HTTP ${response.status}.`,
          ),
          { retryable },
        );
      }

      const contentRange = parseContentRange(response.headers.get("content-range"));
      if (
        !contentRange ||
        contentRange.start !== chunk.start ||
        contentRange.end !== chunk.end ||
        contentRange.total !== totalBytes
      ) {
        await response.body?.cancel?.().catch(() => {});
        throw typedError("TURBO_INTEGRITY_MISMATCH", "Chunk byte range mismatch.");
      }

      const responseEtag = normalizeEtag(response.headers.get("etag"));
      if (
        (probeEtag && responseEtag !== probeEtag) ||
        (!probeEtag && pinnedEtag && responseEtag && responseEtag !== pinnedEtag)
      ) {
        await response.body?.cancel?.().catch(() => {});
        throw typedError("TURBO_INTEGRITY_MISMATCH", "File changed during download.");
      }

      const buffer = new Uint8Array(chunk.length);
      if (response.body && typeof response.body.getReader === "function") {
        reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetStallTimer();
          if (!value || value.byteLength === 0) continue;
          if (attemptBytes + value.byteLength > chunk.length) {
            throw typedError("TURBO_INTEGRITY_MISMATCH", "Chunk exceeded requested size.");
          }
          buffer.set(value, attemptBytes);
          attemptBytes += value.byteLength;
          transferredBytes += value.byteLength;
          emitProgress();
        }
      } else {
        const part = new Uint8Array(await response.arrayBuffer());
        resetStallTimer();
        if (part.byteLength !== chunk.length) {
          throw Object.assign(
            typedError("TURBO_TRUNCATED_CHUNK", "Received incomplete chunk."),
            { retryable: true },
          );
        }
        buffer.set(part, 0);
        attemptBytes = part.byteLength;
        transferredBytes += part.byteLength;
        emitProgress();
      }

      if (attemptBytes !== chunk.length) {
        throw Object.assign(
          typedError("TURBO_TRUNCATED_CHUNK", "Received incomplete chunk."),
          { retryable: true },
        );
      }

      return buffer;
    } catch (error) {
      transferredBytes = Math.max(0, transferredBytes - attemptBytes);
      emitProgress();
      if (reader) await reader.cancel().catch(() => {});
      if (callerSignal?.aborted || masterController.signal.aborted) {
        throw typedError("TURBO_ABORTED", "Download canceled.");
      }
      if (stalled) {
        throw Object.assign(typedError("TURBO_STALL", "Chunk stalled."), { retryable: true });
      }
      if (error?.code) throw error;
      throw Object.assign(
        typedError("TURBO_NETWORK_ERROR", "Temporary network interruption."),
        { retryable: true },
      );
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      masterController.signal.removeEventListener("abort", onMasterAbort);
    }
  };

  const downloadChunkWithRetries = async (chunk) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetchChunkOnce(chunk);
      } catch (error) {
        if (!error?.retryable || attempt >= maxRetries || masterController.signal.aborted) {
          throw error;
        }
        await waitDelay(300 * 2 ** attempt, masterController.signal);
      }
    }
  };

  const worker = async () => {
    while (!masterController.signal.aborted) {
      const index = nextIndex++;
      if (index >= chunks.length) return;
      const chunk = chunks[index];
      const buffer = await downloadChunkWithRetries(chunk);
      if (masterController.signal.aborted) {
        throw typedError("TURBO_ABORTED", "Download canceled.");
      }
      await enqueueWrite(chunk.start, buffer);
      writtenBytes += buffer.byteLength;
    }
  };

  try {
    const runners = Array.from({ length: workerCount }, () => worker());
    try {
      await Promise.all(runners);
    } catch (error) {
      masterController.abort(error);
      await Promise.allSettled(runners);
      throw error;
    }
    if (writtenBytes !== totalBytes) {
      throw typedError("TURBO_INCOMPLETE", "Downloaded file size did not match expected total.");
    }
    await writeChain;
    await writable.close();
    completed = true;
    emitProgress(true);
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    return {
      totalBytes,
      elapsedMs,
      averageBytesPerSecond: (totalBytes * 1000) / elapsedMs,
      streams: workerCount,
    };
  } catch (error) {
    masterController.abort(error);
    await writeChain;
    if (!completed) await writable.abort().catch(() => {});
    throw error;
  } finally {
    callerSignal?.removeEventListener("abort", forwardAbort);
  }
};
