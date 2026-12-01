const { randomUUID } = require("node:crypto");
const { test, expect } = require("./fixtures/isolated-content-test.cjs");
const { createContentGate } = require("./fixtures/content-store-gate.cjs");

const PAGES = ["/", "/about", "/benchmarks", "/booking", "/contact", "/faq", "/meet-the-team", "/packages", "/payment", "/privacy", "/reviews", "/terms", "/tools"];
const BANNER_ID = "fixture-discordBanner";
const HOUR_CACHE = /^s-maxage=3600, stale-while-revalidate=\d+$/;

test("every prebuilt page shows a publish once the first visit after its page mark rebuilds it, and keeps its one-hour timer", async ({ page, request, baseURL }) => {
  const gate = createContentGate(request, baseURL);
  const original = await gate.document(BANNER_ID);
  const link = `https://discord.com/invite/pages${randomUUID().slice(0, 8)}`;
  const visit = async (path) => {
    const response = await page.goto(path);
    return { path, status: response.status(), cache: response.headers()["x-nextjs-cache"] ?? null, cacheControl: response.headers()["cache-control"] ?? "", body: await response.text() };
  };
  try {
    await gate.rebuild(PAGES);
    await gate.publish(original, { link });
    const writes = await (await request.get(`${gate.control}/test-page-writes`)).json();
    for (const path of PAGES) {
      const first = await visit(path);
      expect(first.status, path).toBe(200);
      expect(first.cache, `first visit to ${path} after the page mark`).toBe("STALE");
      const query = new URLSearchParams({ kind: "write", key: path, count: String(writes.filter((entry) => entry.key === path).length + 1) });
      expect((await request.get(`${gate.control}/await-test-event?${query}`)).ok(), `${path} rebuilt`).toBe(true);
      const rebuilt = await visit(path);
      expect(rebuilt.cache, path).toBe("HIT");
      expect(rebuilt.cacheControl, path).toMatch(HOUR_CACHE);
      expect(rebuilt.body, path).toContain(link);
      const navigation = await request.get(path, { headers: { rsc: "1" } });
      expect(navigation.headers()["x-nextjs-cache"], `${path} in-app navigation`).toBe("HIT");
      expect(await navigation.text(), `${path} in-app navigation`).toContain(link);
    }
  } finally {
    await gate.cleanup(
      () => gate.restore(BANNER_ID, original.document),
      () => gate.clearRounds(),
    );
  }
});
