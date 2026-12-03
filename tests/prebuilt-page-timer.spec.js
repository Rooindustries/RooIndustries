const { test, expect } = require("@playwright/test");
const { fixtureOrigin } = require("./fixtures/fixture-ports.cjs");
const { PUBLIC_CONTENT_RESOURCES } = require("../src/lib/publicContentQueries.js");

test.skip(process.env.TOOLING_PAGE_TIMER !== "1", "Needs its own server with the fixture clock: npm run test:pages:timer.");

const PAGES = ["/", "/about", "/benchmarks", "/booking", "/contact", "/faq", "/meet-the-team", "/packages", "/payment", "/privacy", "/reviews", "/terms", "/tools"];
const CONTENT_READ = /^\/rest\/v1\/rpc\/roo_(read_public_content_revision|fetch_public_content_documents|asset_manifest_for_refs)$/;
const HOUR_CACHE = /^s-maxage=3600, stale-while-revalidate=\d+$/;
const MINUTE = 60 * 1000;
const SECTIONS = PUBLIC_CONTENT_RESOURCES.filter((resource) => resource !== "package" && resource !== "upgrade-link");
const VISITOR_SECTIONS = ["discord-banner", "reviews", "about", "services", "packages-list", "packages-settings", "how-it-works", "supported-games", "faq-settings", "faq-questions"];

test("a prebuilt page is served from the cache without reading content until it is an hour old, then rebuilds once", async ({ page, request, baseURL }) => {
  const fixture = fixtureOrigin(baseURL, "TOOLING_CONTENT_PORT");
  const setClock = async (clockNow) => expect((await request.post(`${fixture}/__fixture`, { data: { clockNow } })).ok()).toBe(true);
  const contentReads = async () => (await (await request.get(`${fixture}/__fixture`)).json()).requests.filter((call) => CONTENT_READ.test(call.path)).length;
  const visit = async (path) => {
    const response = await page.goto(path);
    return { status: response.status(), cache: response.headers()["x-nextjs-cache"] ?? null, cacheControl: response.headers()["cache-control"] ?? "" };
  };
  const read = async (path, headers) => {
    const response = await request.get(path, { headers });
    return { status: response.status(), cache: response.headers()["x-nextjs-cache"] ?? null };
  };
  const builtBefore = Date.now();
  try {
    await setClock(builtBefore + 2 * MINUTE);
    for (const path of PAGES) {
      const reads = await contentReads();
      expect(await visit(path), `${path} two minutes after its build`).toEqual({ status: 200, cache: "HIT", cacheControl: expect.stringMatching(HOUR_CACHE) });
      expect(await read(path, { rsc: "1" }), `${path} in-app navigation two minutes after its build`).toEqual({ status: 200, cache: "HIT" });
      expect(await read(`${path}?utm_source=timer&ref=friend`, { accept: "text/html" }), `${path} with a campaign query two minutes after its build`).toEqual({ status: 200, cache: "HIT" });
      expect(await contentReads(), `content reads for ${path} two minutes after its build`).toBe(reads);
    }

    await setClock(builtBefore + 61 * MINUTE);
    for (const path of PAGES) {
      const reads = await contentReads();
      expect(await visit(path), `${path} an hour after its build`).toMatchObject({ status: 200, cache: "STALE" });
      await expect.poll(async () => (await visit(path)).cache, { timeout: 20000, message: `${path} rebuilt` }).toBe("HIT");
      const rebuilt = await contentReads();
      expect(rebuilt, `content reads for the ${path} rebuild`).toBeGreaterThan(reads);
      expect(await visit(path), `${path} after its rebuild`).toEqual({ status: 200, cache: "HIT", cacheControl: expect.stringMatching(HOUR_CACHE) });
      expect(await read(path, { rsc: "1" }), `${path} in-app navigation after its rebuild`).toEqual({ status: 200, cache: "HIT" });
      expect(await contentReads(), `content reads for ${path} after its rebuild`).toBe(rebuilt);
    }
  } finally {
    await setClock(null);
  }
});

test("a visitor gets every content section from prebuilt output without reading content until it is an hour old, then each rebuilds once", async ({ browser, request, baseURL }) => {
  const fixture = fixtureOrigin(baseURL, "TOOLING_CONTENT_PORT");
  const setClock = async (clockNow) => expect((await request.post(`${fixture}/__fixture`, { data: { clockNow } })).ok()).toBe(true);
  const contentReads = async () => (await (await request.get(`${fixture}/__fixture`)).json()).requests.filter((call) => CONTENT_READ.test(call.path)).length;
  const section = async (resource, query = "") => {
    const response = await request.get(`/api/content/${resource}${query}`);
    expect(response.headers()["set-cookie"], resource).toBeUndefined();
    expect(response.headers()["content-type"], resource).toBe("application/json");
    expect(response.headers()["cache-control"], resource).toBe("public, max-age=0, must-revalidate, s-maxage=3600");
    return { status: response.status(), cache: response.headers()["x-nextjs-cache"] ?? null };
  };
  const context = await browser.newContext({ baseURL, javaScriptEnabled: true });
  const visitor = await context.newPage();
  const answers = [];
  visitor.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/content/")) answers.push({ section: pathname.slice("/api/content/".length), status: response.status(), cache: response.headers()["x-nextjs-cache"] ?? null });
  });
  const visit = async (path, sections) => {
    const seen = answers.length;
    await visitor.goto(path);
    await expect.poll(() => [...new Set(answers.slice(seen).map((answer) => answer.section))].sort(), { timeout: 20000, message: `${path} content requests` }).toEqual(expect.arrayContaining([...sections].sort()));
  };
  const builtBefore = Date.now();
  try {
    await setClock(builtBefore + 2 * MINUTE);
    const reads = await contentReads();
    await visit("/about", VISITOR_SECTIONS);
    await visitor.locator('a[data-nav-surface="bar"][data-nav-target="plans"]').click();
    await expect(visitor).toHaveURL(/\/#packages$/);
    await visitor.goBack();
    await expect(visitor).toHaveURL(/\/about$/);
    await visit("/tools", ["discord-banner"]);
    expect(answers.length, "content requests the visitor made").toBeGreaterThan(VISITOR_SECTIONS.length);
    for (const answer of answers) expect(answer, `${answer.section} as the visitor got it two minutes after the build`).toEqual({ section: answer.section, status: 200, cache: "HIT" });
    for (const resource of SECTIONS) {
      expect(await section(resource), `${resource} two minutes after the build`).toEqual({ status: 200, cache: "HIT" });
      expect(await section(resource, "?utm_source=timer"), `${resource} with a query two minutes after the build`).toEqual({ status: 200, cache: "HIT" });
    }
    expect(await contentReads(), "content reads for prebuilt sections two minutes after the build").toBe(reads);

    await setClock(builtBefore + 61 * MINUTE);
    for (const resource of SECTIONS) {
      const before = await contentReads();
      expect(await section(resource), `${resource} an hour after the build`).toEqual({ status: 200, cache: "STALE" });
      await expect.poll(async () => (await section(resource)).cache, { timeout: 20000, message: `${resource} rebuilt` }).toBe("HIT");
      const rebuilt = await contentReads();
      expect(rebuilt, `content reads for the ${resource} rebuild`).toBeGreaterThan(before);
      expect(await section(resource), `${resource} after its rebuild`).toEqual({ status: 200, cache: "HIT" });
      expect(await contentReads(), `content reads for ${resource} after its rebuild`).toBe(rebuilt);
    }
    answers.length = 0;
    await visitor.evaluate(() => sessionStorage.clear());
    await visit("/terms", VISITOR_SECTIONS);
    for (const answer of answers) expect(answer, `${answer.section} as the visitor got it after the rebuild`).toEqual({ section: answer.section, status: 200, cache: "HIT" });
  } finally {
    await context.close();
    await setClock(null);
  }
});
