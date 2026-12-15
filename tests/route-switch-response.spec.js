const { test: base, expect } = require("@playwright/test");
const { heldRouteFixtures } = require("./fixtures/held-routes.cjs");
const { navLink } = require("./fixtures/nav-link.cjs");
const {
  targets, holdTarget, installMeasurement, armMeasurement, openPage, proofClick, finishSuperseded,
  openBooking, measuredResponse, watchBar, barWasSeen,
} = require("./fixtures/route-switch-response.cjs");

const test = base.extend(heldRouteFixtures);
const entries = [
  { id: 1, name: "Desktop Proof: Benchmarks", start: "/", target: "benchmarks", menu: "Proof", link: "Benchmarks" },
  { id: 2, name: "Desktop Referrals: Dashboard", start: "/reviews", target: "login", menu: "Referrals", link: "Dashboard" },
  { id: 3, name: "Desktop logo", start: "/reviews", target: "home", logo: true },
  { id: 4, name: "Phone Proof: Reviews", start: "/about", target: "reviews", mobile: true, menu: "Proof", link: "Reviews" },
  { id: 5, name: "Phone Benefits", start: "/reviews", target: "home", mobile: true, nav: "benefits" },
  { id: 6, name: "Footer About", start: "/reviews", target: "about", footer: "/about" },
];

test.use({ javaScriptEnabled: true, viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
test.describe.configure({ retries: 0 });
test.beforeEach(async ({ page, context, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL]);
  await installMeasurement(page);
});

test("Back, Forward and loaded page switches avoid a loading flash", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, "/about");
  await proofClick(page, "Benchmarks", true);
  await expect(page).toHaveURL(/\/benchmarks$/);
  await proofClick(page, "Reviews", true);
  await expect(page).toHaveURL(/\/reviews$/);
  await watchBar(page);
  const menu = page.getByRole("button", { name: "Open menu" });
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.goBack();
  await expect(page).toHaveURL(/\/benchmarks$/);
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  expect(await barWasSeen(page)).toBe(false);
  await watchBar(page);
  await page.goForward();
  await expect(page).toHaveURL(/\/reviews$/);
  expect(await barWasSeen(page)).toBe(false);
});

test("Reduced motion shows a static loading line without shifting the nav row", async ({ page, baseURL }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const held = await holdTarget(page, baseURL, "benchmarks", info.config.metadata.toolingDistDir);
  try {
    await openPage(page, "/about");
    await page.evaluate(() => document.fonts.ready);
    const row = page.locator("[data-nav-row]");
    const before = await row.evaluate((node) => ({ top: node.getBoundingClientRect().top, height: node.offsetHeight }));
    await page.locator('button[aria-controls="desktop-proof-menu"]').click();
    await armMeasurement(page, "benchmarks");
    await page.locator("#desktop-proof-menu").getByRole("link", { name: "Benchmarks" }).click();
    await held.waiting;
    await measuredResponse(page);
    const bar = page.getByRole("progressbar", { name: "Loading page" });
    await expect(bar).toBeVisible();
    expect(await bar.locator(":scope > *").first().evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
    expect(await row.evaluate((node) => ({ top: node.getBoundingClientRect().top, height: node.offsetHeight }))).toEqual(before);
    const finished = held.finished();
    held.release();
    await finished;
    await expect(page).toHaveURL(/\/benchmarks$/);
  } finally {
    held.release();
  }
});

for (const entry of entries) {
  test(`${entry.id}. ${entry.name}`, async ({ page, baseURL }, info) => {
    if (entry.mobile) await page.setViewportSize({ width: 390, height: 844 });
    const held = await holdTarget(page, baseURL, entry.target, info.config.metadata.toolingDistDir);
    try {
      await openPage(page, entry.start);
      if (entry.mobile && (entry.menu || entry.nav)) {
        await page.getByRole("button", { name: "Open menu" }).click();
      }
      const surface = entry.mobile ? "mobile" : "desktop";
      if (entry.menu) {
        await page.locator(`button[aria-controls="${surface}-${entry.menu.toLowerCase()}-menu"]`).click();
      }
      await armMeasurement(page, entry.target);
      if (entry.menu) {
        await page.locator(`#${surface}-${entry.menu.toLowerCase()}-menu`).getByRole("link", { name: entry.link, exact: true }).click();
      } else if (entry.nav) {
        await page.locator(entry.mobile ? `[data-nav-surface="mobile"][data-nav-target="${entry.nav}"]` : navLink(entry.nav)).click();
      } else if (entry.logo) {
        await page.locator('[data-nav-row] a[href="/"]:visible').click();
      } else {
        await page.locator(`footer a[href="${entry.footer}"]`).click();
      }
      await held.waiting;
      await measuredResponse(page);
      const second = entry.target === "benchmarks" ? "reviews" : "benchmarks";
      await proofClick(page, second === "reviews" ? "Reviews" : "Benchmarks", entry.mobile);
      await finishSuperseded(page, held, targets[second].route);
    } finally {
      held.release();
    }
  });
}

test("Booking modal route switch and close supersede held chunks", async ({ page, baseURL }, info) => {
  const held = await holdTarget(page, baseURL, "home", info.config.metadata.toolingDistDir);
  try {
    await openBooking(page);
    await page.getByRole("button", { name: "View My Plan" }).click();
    await armMeasurement(page, "home");
    await page.getByRole("link", { name: "Future Upgrade Path" }).click();
    await held.waiting;
    await measuredResponse(page);
    await page.locator("#booking-modal-close").click();
    await finishSuperseded(page, held, "/packages", "h2");
  } finally {
    held.release();
  }
});
