/** @jest-environment node */
const { createHash } = require("node:crypto");
const {
  formatBytes,
  parseContentRange,
  runTurboDownload,
} = require("../lib/turboDownload");

const createMockFileHandle = (size) => {
  const output = Buffer.alloc(size);
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  let closed = false;
  let aborted = false;
  return {
    output,
    get maxConcurrentWrites() {
      return maxConcurrentWrites;
    },
    get closed() {
      return closed;
    },
    get aborted() {
      return aborted;
    },
    async createWritable() {
      return {
        async write({ position, data }) {
          activeWrites += 1;
          maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
          await new Promise((resolve) => setTimeout(resolve, 2));
          Buffer.from(data).copy(output, position);
          activeWrites -= 1;
        },
        async close() {
          closed = true;
        },
        async abort() {
          aborted = true;
        },
      };
    },
  };
};

const createRangeFetch = (sourceBytes, { etag = '"v1"', failOnceRange = "", mutateEtagAfter = 0, statusOverride = 0 } = {}) => {
  let requests = 0;
  let failedOnce = false;
  return jest.fn(async (_url, options = {}) => {
    requests += 1;
    const rangeHeader = options?.headers?.Range || "";
    if (statusOverride) {
      return new Response(null, { status: statusOverride });
    }
    if (failOnceRange && rangeHeader === failOnceRange && !failedOnce) {
      failedOnce = true;
      return new Response(null, { status: 503 });
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    if (!match) return new Response(sourceBytes, { status: 200 });
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = sourceBytes.subarray(start, end + 1);
    const activeEtag = mutateEtagAfter && requests > mutateEtagAfter ? '"v2"' : etag;
    return new Response(slice, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${sourceBytes.length}`,
        "Content-Length": String(slice.length),
        ETag: activeEtag,
      },
    });
  });
};

describe("turbo multi-stream downloader", () => {
  test("parses strict Content-Range headers and formats byte sizes", () => {
    expect(parseContentRange("bytes 0-99/1000")).toEqual({ start: 0, end: 99, total: 1000 });
    expect(parseContentRange("bytes 10-5/100")).toBeNull();
    expect(parseContentRange("bytes 0-100/100")).toBeNull();
    expect(parseContentRange("bytes */100")).toBeNull();
    expect(formatBytes(3_695_688_658)).toBe("3.70 GB");
    expect(formatBytes(42_500_000)).toBe("42.5 MB");
  });

  test("downloads chunks in parallel, serializes disk writes, retries 503, and matches exact SHA-256", async () => {
    const source = Buffer.alloc(65_536);
    for (let i = 0; i < source.length; i++) source[i] = (i * 31 + 17) & 0xff;
    const expectedSha = createHash("sha256").update(source).digest("hex");
    const fileHandle = createMockFileHandle(source.length);
    const fetchImpl = createRangeFetch(source, { failOnceRange: "bytes=8192-16383" });
    const progressEvents = [];

    const result = await runTurboDownload({
      url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
      fileHandle,
      expectedSizeBytes: source.length,
      expectedEtag: "v1",
      streams: 4,
      chunkBytes: 8192,
      fetchImpl,
      onProgress: (event) => progressEvents.push(event),
    });

    expect(result.totalBytes).toBe(source.length);
    expect(fileHandle.closed).toBe(true);
    expect(fileHandle.aborted).toBe(false);
    expect(fileHandle.maxConcurrentWrites).toBe(1);
    expect(createHash("sha256").update(fileHandle.output).digest("hex")).toBe(expectedSha);
    expect(progressEvents.at(-1).percent).toBe(100);
    expect(progressEvents.every((e) => e.transferredBytes <= source.length)).toBe(true);
  });

  test("aborts writable without closing if ETag changes mid-download", async () => {
    const source = Buffer.alloc(32_768, 7);
    const fileHandle = createMockFileHandle(source.length);
    const fetchImpl = createRangeFetch(source, { mutateEtagAfter: 2 });

    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        streams: 2,
        chunkBytes: 8192,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "TURBO_INTEGRITY_MISMATCH" });

    expect(fileHandle.closed).toBe(false);
    expect(fileHandle.aborted).toBe(true);
  });

  test("aborts cleanly on caller cancel and discards partial file", async () => {
    const source = Buffer.alloc(32_768, 9);
    const fileHandle = createMockFileHandle(source.length);
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl = jest.fn(async (_url, options) => {
      calls += 1;
      if (calls === 1) {
        return new Response(source.subarray(0, 1), {
          status: 206,
          headers: { "Content-Range": `bytes 0-0/${source.length}`, ETag: '"v1"' },
        });
      }
      return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")));
        controller.abort();
      });
    });

    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        streams: 2,
        chunkBytes: 8192,
        signal: controller.signal,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "TURBO_ABORTED" });

    expect(fileHandle.closed).toBe(false);
    expect(fileHandle.aborted).toBe(true);
  });

  test("signals fallback when probe does not return 206, lacks a strong ETag, or stalls on probe body, and fails closed on 403", async () => {
    const source = Buffer.alloc(1024, 3);
    const fileHandle = createMockFileHandle(source.length);

    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        fetchImpl: createRangeFetch(source, { statusOverride: 200 }),
      }),
    ).rejects.toMatchObject({ code: "TURBO_FALLBACK_REQUIRED" });

    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        fetchImpl: createRangeFetch(source, { etag: 'W/"weak"' }),
      }),
    ).rejects.toMatchObject({ code: "TURBO_FALLBACK_REQUIRED" });

    const stalledBodyFetch = jest.fn(async (_url, options) => {
      const body = new ReadableStream({
        start() {},
        cancel() {},
      });
      options.signal.addEventListener("abort", () => {});
      return new Response(body, {
        status: 206,
        headers: { "Content-Range": `bytes 0-0/${source.length}`, ETag: '"strong-1"' },
      });
    });
    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        stallTimeoutMs: 25,
        fetchImpl: stalledBodyFetch,
      }),
    ).rejects.toMatchObject({ code: "TURBO_FALLBACK_REQUIRED" });

    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        fetchImpl: createRangeFetch(source, { statusOverride: 403 }),
      }),
    ).rejects.toMatchObject({ code: "TURBO_UNAUTHORIZED" });
  });

  test("cancel during final disk write aborts instead of closing the file", async () => {
    const source = Buffer.alloc(8192, 5);
    const controller = new AbortController();
    let closed = false;
    let aborted = false;
    const fileHandle = {
      async createWritable() {
        return {
          async write() {
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 10));
          },
          async close() {
            closed = true;
          },
          async abort() {
            aborted = true;
          },
        };
      },
    };

    await expect(
      runTurboDownload({
        url: "https://roo-private-downloads.rooindustries.workers.dev/downloads/utilities.zip?exp=1&sig=x",
        fileHandle,
        streams: 1,
        chunkBytes: 8192,
        signal: controller.signal,
        fetchImpl: createRangeFetch(source),
      }),
    ).rejects.toMatchObject({ code: "TURBO_ABORTED" });

    expect(closed).toBe(false);
    expect(aborted).toBe(true);
  });
});
