const testHost = process.env.ROO_TEST_HOST || "127.0.0.1";
const { test: base, expect } = require("@playwright/test");
const { heldRouteFixtures, holdChunks } = require("./fixtures/held-routes.cjs");
const { targets, openPage, proofClick } = require("./fixtures/route-switch-response.cjs");
const { waitForHydrated } = require("./fixtures/react-hydration.cjs");
const { navLink } = require("./fixtures/nav-link.cjs");

const test = base.extend(heldRouteFixtures);

const BASE_URL = process.env.BASE_URL;
if (!BASE_URL) {
  throw new Error("BASE_URL is required for section-nav reliability tests.");
}
let testUrl;
try {
  testUrl = new URL(BASE_URL);
} catch {
  testUrl = null;
}
if (
  !testUrl ||
  !["http:", "https:"].includes(testUrl.protocol) ||
  !["localhost", "127.0.0.1", "[::1]", testHost].includes(testUrl.hostname)
) {
  throw new Error(`Unexpected BASE_URL for mission-critical nav suite: ${BASE_URL}`);
}

test.use({ javaScriptEnabled: true });

const FINAL_OFFSET_MAX = 140;
const VIEWPORTS = [
  { name: "desktop", viewport: { width: 1536, height: 960 }, hashLatencyMaxMs: 500, settleMaxMs: 1200 },
  { name: "mobile", viewport: { width: 390, height: 844 }, hashLatencyMaxMs: 900, settleMaxMs: 2200 },
];
const ORIGINS = ["/benchmarks", "/reviews", "/packages", "/tools", "/"];
const ACTIONS = [
  { label: "Benefits", hash: "#services", target: "benefits" },
  { label: "Plans", hash: "#packages", target: "plans" },
  { label: "FAQ", hash: "#faq", target: "faq" },
];

const nowMs = () => Date.now();

const waitForHash = async (page, expectedHash, timeoutMs) => {
  const start = nowMs();
  while (nowMs() - start <= timeoutMs) {
    const current = new URL(page.url());
    if (current.pathname === "/" && current.hash === expectedHash) return { ok: true, latencyMs: nowMs() - start };
    await page.waitForTimeout(25);
  }
  return { ok: false, latencyMs: nowMs() - start };
};

const measureOffset = async (page, hash) =>
  page.evaluate((selector) => {
    const el = document.querySelector(selector);
    return el ? Math.round(el.getBoundingClientRect().top) : null;
  }, hash);

const waitForTargetSettle = async (page, hash, timeoutMs) => {
  const start = nowMs();
  let top = null;
  let lastTop = null;
  let stableSince = null;
  while (nowMs() - start <= timeoutMs) {
    top = await measureOffset(page, hash);
    if (top !== null && Math.abs(top) <= FINAL_OFFSET_MAX) {
      if (stableSince === null || lastTop === null || Math.abs(top - lastTop) > 1) stableSince = nowMs();
      if (nowMs() - stableSince >= 150) return { ok: true, timeToTargetMs: nowMs() - start, top };
    } else {
      stableSince = null;
    }
    lastTop = top;
    await page.waitForTimeout(50);
  }
  return { ok: false, timeToTargetMs: nowMs() - start, top };
};

const clickNav = async (page, target, viewportName) => {
  if (viewportName === "mobile") {
    const menuButtonSelector = 'button[aria-label="Open menu"]';
    await waitForHydrated(page, menuButtonSelector);
    const menuButton = page.getByRole("button", { name: "Open menu" });
    await menuButton.click();
    await expect(menuButton).toHaveAttribute("aria-expanded", "true");
    const mobileLink = page.locator(`[data-nav-surface="mobile"][data-nav-target="${target}"]`).first();
    await mobileLink.waitFor({ state: "visible" });
    await mobileLink.click();
    return;
  }
  await page.locator(navLink(target)).first().click();
};

const getDesktopNavRowMetrics = async (page) =>
  page.evaluate(() => {
    const nav = document.querySelector('nav:has([data-nav-surface="desktop"])');
    if (!nav) return null;
    const desktopLinks = [...nav.querySelectorAll('[data-nav-surface="desktop"]')];
    const proofButton = [...nav.querySelectorAll("button")].find((button) => button.textContent?.includes("Proof"));
    const items = [
      ...desktopLinks.map((el) => ({ label: el.textContent?.trim() || "", top: Math.round(el.getBoundingClientRect().top) })),
      proofButton ? { label: "Proof", top: Math.round(proofButton.getBoundingClientRect().top) } : null,
    ].filter(Boolean);
    return { navHeight: Math.round(nav.getBoundingClientRect().height), items };
  });

const holdBenchmarks = async (page, baseURL) => {
  let reached;
  const waiting = new Promise((resolve) => { reached = resolve; });
  const held = await holdChunks(page, { origin: baseURL }, (body) => {
    const match = body.toString().startsWith('"use strict";') && body.includes(targets.benchmarks.marker);
    if (match) reached();
    return match;
  });
  return { waiting, release: held.release };
};

for (const viewportCfg of VIEWPORTS) {
  test(`section nav reliability matrix (${viewportCfg.name})`, async ({ page }) => {
    test.setTimeout(180000);
    await page.setViewportSize(viewportCfg.viewport);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    for (const origin of ORIGINS) {
      for (const action of ACTIONS) {
        await page.goto(origin, { waitUntil: "domcontentloaded" });
        await clickNav(page, action.target, viewportCfg.name);
        const hashResult = await waitForHash(page, action.hash, viewportCfg.hashLatencyMaxMs + 1200);
        await page.waitForSelector(action.hash, { state: "attached" });
        const settleResult = await waitForTargetSettle(page, action.hash, viewportCfg.settleMaxMs + 1800);
        expect(hashResult.ok, `${viewportCfg.name}:${origin}:${action.label} hash`).toBe(true);
        expect(settleResult.ok, `${viewportCfg.name}:${origin}:${action.label} settle`).toBe(true);
        expect(new URL(page.url()).pathname).toBe("/");
        expect(Math.abs(settleResult.top ?? Infinity)).toBeLessThanOrEqual(FINAL_OFFSET_MAX);
      }
    }
    expect(errors).toEqual([]);
  });
}

test("in-app route transitions keep browser path synchronized for section links", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[0].viewport);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await waitForHydrated(page, 'button[aria-controls="desktop-proof-menu"]');
  await page.getByRole("button", { name: "Proof" }).first().click();
  await page.getByRole("link", { name: "Reviews" }).first().click();
  await page.waitForURL(`${BASE_URL}/reviews`);

  for (const action of ACTIONS) {
    await clickNav(page, action.target, "desktop");
    const hashResult = await waitForHash(page, action.hash, 1700);
    const settleResult = await waitForTargetSettle(page, action.hash, 2600);
    expect(hashResult.ok).toBe(true);
    expect(settleResult.ok).toBe(true);
    expect(new URL(page.url()).pathname).toBe("/");
  }
});

test("desktop navbar stays on a single visual row", async ({ page }) => {
  await page.setViewportSize({ width: 2048, height: 903 });
  await page.goto("/", { waitUntil: "networkidle" });
  const metrics = await getDesktopNavRowMetrics(page);
  expect(metrics).not.toBeNull();
  const tops = metrics.items.map((item) => item.top);
  const maxDelta = Math.max(...tops.map((top) => Math.abs(top - tops[0])));
  expect(metrics.navHeight).toBeLessThanOrEqual(70);
  expect(maxDelta).toBeLessThanOrEqual(2);
});

test("an abandoned section request does not carry into a later homepage visit", async ({ page }) => {
  await page.setViewportSize(VIEWPORTS[0].viewport);
  await page.goto("/reviews", { waitUntil: "domcontentloaded" });
  const sectionLink = navLink("faq");
  await waitForHydrated(page, sectionLink);
  const request = await page.evaluate((selector) => {
    document.querySelector(selector).click();
    const saved = sessionStorage.getItem("roo_pending_section");
    window.location.assign("/tools");
    return saved;
  }, sectionLink);
  expect(request).not.toBeNull();
  await page.waitForURL(`${BASE_URL}/tools`);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await waitForHydrated(page, sectionLink);
  await expect.poll(() => page.evaluate(() => ({
    hash: window.location.hash,
    top: window.scrollY <= 140,
    pending: sessionStorage.getItem("roo_pending_section"),
  }))).toEqual({ hash: "", top: true, pending: null });
});

test("clicked navigation stays active while page chunk is held and Proof stays open when reopened", async ({
  page, baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const held = await holdBenchmarks(page, baseURL);
  try {
    await openPage(page, "/");
    await proofClick(page, "Benchmarks");
    await held.waiting;
    await expect(page.locator('#desktop-proof-menu a[href="/benchmarks"]')).toHaveAttribute("aria-current", "page", { timeout: 3000 });
    const proof = page.locator('button[aria-controls="desktop-proof-menu"]');
    await proof.click();
    await expect(proof).toHaveAttribute("aria-expanded", "true");
    held.release();
    await expect(page).toHaveURL(/\/benchmarks$/);
    await expect(page.getByRole("heading", { name: "Performance Benchmarks" })).toBeVisible();
    await expect(proof).toHaveAttribute("aria-expanded", "true", { timeout: 3000 });
  } finally {
    held.release();
  }
});

test("Back and Forward close the open phone menu", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, "/about");
  await proofClick(page, "Benchmarks", true);
  await expect(page).toHaveURL(/\/benchmarks$/);
  await proofClick(page, "Reviews", true);
  await expect(page).toHaveURL(/\/reviews$/);
  const menu = page.getByRole("button", { name: "Open menu" });
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.goBack();
  await expect(page).toHaveURL(/\/benchmarks$/);
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await menu.click();
  await page.goForward();
  await expect(page).toHaveURL(/\/reviews$/);
  await expect(menu).toHaveAttribute("aria-expanded", "false");
});

test("a reset link removes its query token before navigation and history", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    window.history.replaceState(window.history.state, "", "/referrals/reset?token=abc123");
  });
  await openPage(page, "/referrals/reset");
  await expect(page).toHaveURL(/\/referrals\/reset$/);
  await proofClick(page, "Reviews");
  await expect(page).toHaveURL(/\/reviews$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/referrals\/reset$/);
});
