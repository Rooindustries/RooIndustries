const { randomUUID } = require("node:crypto");
const { test, expect } = require("./fixtures/isolated-content-test.cjs");
const { createContentGate } = require("./fixtures/content-store-gate.cjs");
const { PREBUILT_ROUTES } = require("../src/lib/routes");

const PAGES = PREBUILT_ROUTES.filter((route) => route !== "/tourney");
const BANNER = "/api/content/discord-banner";
const PACKAGES = "/api/content/packages-list";
const BANNER_ID = "fixture-discordBanner";
const PACKAGE_ID = "tooling-package-0";
const READS = "^roo_(read_public_content_revision|fetch_public_content_documents|asset_manifest_for_refs)$";

const section = async (reader, path) => {
  const response = await reader.content(path);
  return { status: response.status(), cache: response.headers()["x-nextjs-cache"] ?? null, data: response.ok() ? (await response.json()).data : null };
};

const visitor = async (browser, baseURL) => {
  const context = await browser.newContext({ baseURL, javaScriptEnabled: true });
  const page = await context.newPage();
  const answers = new Map();
  page.on("response", async (response) => {
    const { pathname } = new URL(response.url());
    if (!pathname.startsWith("/api/content/")) return;
    answers.set(pathname, response.json().then((body) => body.data, () => null));
  });
  return { page, answer: (path) => answers.get(path), close: () => context.close() };
};

test("a committed publish reaches every content section on the next full load and in-app navigation, on every page that shows it", async ({ browser, request, baseURL }) => {
  test.setTimeout(300000);
  const gate = createContentGate(request, baseURL);
  const banner = await gate.document(BANNER_ID);
  const pkg = await gate.document(PACKAGE_ID);
  const link = `https://discord.com/invite/sections${randomUUID().slice(0, 8)}`;
  const price = `$${100 + Math.floor(Math.random() * 800)}.${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
  try {
    expect((await section(gate.traced(), BANNER)).cache).toMatch(/^(HIT|MISS|STALE)$/);
    await gate.publish(banner, { link });
    await gate.publish(pkg, { price });
    expect(await section(gate.traced(), BANNER), "the banner right after the publish").toMatchObject({ status: 200, data: { link } });
    const listed = await section(gate.traced(), PACKAGES);
    expect(listed.status, "the packages section right after the publish").toBe(200);
    expect(listed.data.find((row) => row._id === PACKAGE_ID)?.price, "the packages section right after the publish").toBe(price);

    for (const path of PAGES) {
      const fresh = await visitor(browser, baseURL);
      try {
        await fresh.page.goto(path);
        await expect(fresh.page.locator("a.ri-discord-guide-link"), `${path} banner link`).toHaveAttribute("href", link);
      } finally {
        await fresh.close();
      }
    }

    const navigating = await visitor(browser, baseURL);
    try {
      await navigating.page.goto("/about");
      await expect.poll(async () => (await navigating.answer(PACKAGES))?.find((row) => row._id === PACKAGE_ID)?.price, { message: "packages prefetched for in-app navigation" }).toBe(price);
      await navigating.page.locator('a[data-nav-surface="bar"][data-nav-target="plans"]').click();
      await expect(navigating.page).toHaveURL(/\/#packages$/);
      await expect(navigating.page.locator(".ri-packages-section").getByText(price).first()).toBeVisible();
      await navigating.page.goBack();
      await expect(navigating.page).toHaveURL(/\/about$/);
      await expect(navigating.page.locator("a.ri-discord-guide-link")).toHaveAttribute("href", link);
    } finally {
      await navigating.close();
    }
  } finally {
    await gate.cleanup(
      () => gate.restore(BANNER_ID, banner.document),
      () => gate.restore(PACKAGE_ID, pkg.document),
      () => gate.clearRounds(),
    );
  }
});

test("a publish the store rejects changes no content section a visitor sees", async ({ browser, request, baseURL }) => {
  test.setTimeout(120000);
  const gate = createContentGate(request, baseURL);
  const banner = await gate.document(BANNER_ID);
  const before = (await section(gate.traced(), BANNER)).data;
  const down = gate.traced();
  await down.rules([{ rpc: ".", action: "fail" }]);
  const attempt = await down.cms("/api/admin/content/publish", gate.replaceCommand(banner, { link: "https://discord.com/invite/neverpublished" }));
  expect(attempt.status).toBe(503);
  await expect.poll(() => down.purges(), { timeout: 10000 }).toHaveLength(2);
  expect((await down.purges()).map(({ operation }) => operation)).toEqual(["invalidateByTag", "invalidateByTag"]);
  expect(await section(gate.traced(), BANNER), "the banner after the rejected publish").toMatchObject({ status: 200, data: before });
  const fresh = await visitor(browser, baseURL);
  try {
    await fresh.page.goto("/about");
    await expect.poll(() => fresh.answer(BANNER)).toEqual(before);
    await expect(fresh.page.locator("a.ri-discord-guide-link")).not.toHaveAttribute("href", "https://discord.com/invite/neverpublished");
  } finally {
    await fresh.close();
    await down.reset();
  }
});

test("a rebuild that falls back or is not confirmed is never stored: the last good answer keeps serving and the next good read replaces it", async ({ request, baseURL }) => {
  test.setTimeout(240000);
  const gate = createContentGate(request, baseURL);
  const banner = await gate.document(BANNER_ID);
  const suffix = randomUUID().slice(0, 8);
  const links = Object.fromEntries(["kept", "fallback", "unconfirmed", "next"].map((name) => [name, `https://discord.com/invite/${name}${suffix}`]));
  const linkNow = async () => (await section(gate.traced(), BANNER)).data?.link;
  const markStale = async () => {
    const marker = gate.traced();
    await marker.rules([{ rpc: ".", action: "fail" }]);
    expect((await marker.cms("/api/admin/content/publish", gate.replaceCommand(await gate.document(BANNER_ID), { link: "https://discord.com/invite/rejected" }))).status).toBe(503);
    await expect.poll(() => marker.purges(), { timeout: 10000 }).toHaveLength(2);
    await marker.reset();
  };
  const neverStored = async (unwanted) => {
    const seen = [];
    await expect.poll(async () => {
      seen.push(await linkNow());
      return seen.at(-1);
    }, { timeout: 90000, intervals: [1000, 2000, 5000] }).toBe(links.next);
    expect(seen, `answers while ${unwanted} was refused`).not.toContain(links[unwanted]);
    expect(seen[0], "the first answer after the refused rebuild").toBe(links.kept);
  };
  try {
    await gate.publish(banner, { link: links.kept });
    expect(await linkNow()).toBe(links.kept);

    await gate.publishElsewhere(await gate.document(BANNER_ID), { link: links.fallback });
    const writes = (await (await request.get(`${gate.control}/test-page-writes`)).json()).filter((entry) => entry.key === "/about").length;
    await markStale();
    expect((await request.get("/about", { headers: { accept: "text/html" } })).headers()["x-nextjs-cache"]).toBe("STALE");
    expect((await request.get(`${gate.control}/await-test-event?${new URLSearchParams({ kind: "write", key: "/about", count: String(writes + 1) })}`)).ok()).toBe(true);
    await gate.publishElsewhere(await gate.document(BANNER_ID), { link: links.next });
    await markStale();
    const failing = gate.traced();
    await failing.rules([{ rpc: "^roo_read_public_content_revision$", action: "fail" }]);
    expect(await section(failing, BANNER), "a visitor while the store fails").toMatchObject({ status: 200, cache: "STALE", data: { link: links.kept } });
    await expect.poll(async () => (await failing.calls()).includes("roo_read_public_content_revision"), { timeout: 15000 }).toBe(true);
    await failing.close();
    await neverStored("fallback");

    await gate.publish(await gate.document(BANNER_ID), { link: links.kept });
    expect(await linkNow()).toBe(links.kept);
    await gate.publishElsewhere(await gate.document(BANNER_ID), { link: links.unconfirmed });
    await markStale();
    const moving = gate.traced();
    await moving.rules([{ rpc: "^roo_read_public_content_revision$", action: "pass", times: 1 }, { rpc: "^roo_read_public_content_revision$", action: "hold", times: 1 }]);
    expect(await section(moving, BANNER), "a visitor while the revision check is late").toMatchObject({ status: 200, cache: "STALE", data: { link: links.kept } });
    await moving.waitForHold();
    await gate.publishElsewhere(await gate.document(BANNER_ID), { link: links.next });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await moving.release();
    await moving.close();
    await neverStored("unconfirmed");
  } finally {
    await gate.cleanup(
      () => gate.restore(BANNER_ID, banner.document),
      () => gate.clearRounds(),
    );
  }
});
