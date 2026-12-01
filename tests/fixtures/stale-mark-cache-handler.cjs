const fs = require("node:fs");
const FileSystemCache = require("next/dist/server/lib/incremental-cache/file-system-cache.js").default;

const marks = (globalThis[Symbol.for("roo.test.pageMarks")] ||= { at: 0 });

const clockShift = () => {
  if (!process.env.TOOLING_CLOCK_FILE) return 0;
  const time = JSON.parse(fs.readFileSync(process.env.TOOLING_CLOCK_FILE, "utf8"));
  return time === null ? 0 : time - (performance.timeOrigin + performance.now());
};

module.exports = class StaleMarkCache extends FileSystemCache {
  async set(key, data, ctx) {
    const controls = globalThis[Symbol.for("roo.test.controls")];
    const trace = controls?.trace();
    if (data?.kind === "APP_PAGE" && controls?.pageStoreHolds.delete(trace)) {
      await fetch(`${process.env.ROO_CONTENT_TEST_CONTROL_URL}/store-holds`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trace, rpc: "page-store" }) });
    }
    const result = await super.set(key, data, ctx);
    if (["APP_PAGE", "APP_ROUTE"].includes(data?.kind) && process.env.ROO_CONTENT_TEST_CONTROL_URL) {
      const route = key.split("/$/").at(-1);
      await fetch(`${process.env.ROO_CONTENT_TEST_CONTROL_URL}/test-page-write`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: route === "index" ? "/" : `/${route}` }) });
    }
    return result;
  }

  async get(key, ctx) {
    const data = await super.get(key, ctx);
    const tags = String(data?.value?.headers?.["x-next-cache-tags"] || "").split(",");
    if (data && data.lastModified > 0 && tags.some((tag) => data.lastModified < (marks.deleted?.[tag] ?? 0))) return null;
    if (data && data.lastModified > 0 && data.lastModified < marks.at && tags.includes("_N_T_/layout")) return { ...data, lastModified: -1 };
    const shift = clockShift();
    return data && shift ? { ...data, lastModified: data.lastModified - shift } : data;
  }
};
