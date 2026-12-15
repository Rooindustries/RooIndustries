const { waitForRouteCommitted } = require("./fixtures/react-hydration.cjs");
const { test, expect } = require("@playwright/test");
const { fixturePort } = require("./fixtures/fixture-ports.cjs");

test.use({ javaScriptEnabled: true, viewport: { width: 390, height: 844 }, serviceWorkers: "block", trace: "off", video: "off" });

test.beforeEach(async ({ context, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  const contentURL = new URL(baseURL);
  contentURL.port = String(fixturePort("TOOLING_CONTENT_PORT"));
  await guardBrowserContext(context, [baseURL, contentURL.origin]);
});

for (const route of ["/reviews", "/tools", "/packages", "/about"]) {
  test(`${route} loads its own page graph without deferred bundles`, async ({ page }) => {
    const scripts = [];
    const pending = [];
    page.on("response", (response) => {
      if (response.request().resourceType() !== "script") return;
      pending.push(response.body().then((body) => scripts.push({ url: response.url(), body })).catch(() => {}));
    });
    await page.goto(route);
    await waitForRouteCommitted(page);
    await page.waitForTimeout(700);
    await Promise.all(pending);
    const deferredMarkers = ["deferred-section-content", "ri-faq-question", "package-details-modal-title",
      "/api/contact", "[@portabletext/react]"];
    for (const marker of deferredMarkers) {
      expect(scripts.filter(({ body }) => body.includes(marker)).map(({ url }) => url), marker).toEqual([]);
    }
  });
}

const navigateFromMenu = async (page, route) => {
  if (route === "/") {
    await page.locator('header a[href="/"]:visible').first().click();
    return;
  }
  if (route === "/tools") {
    const menu = page.getByRole("button", { name: "Open menu", exact: true });
    if (await menu.getAttribute("aria-expanded") === "true") await menu.click();
    await page.locator('footer a[href="/tools"]').click();
    return;
  }
  const menu = page.getByRole("button", { name: "Open menu", exact: true });
  if (await menu.getAttribute("aria-expanded") !== "true") await menu.click();
  if (route === "/reviews" || route === "/benchmarks") {
    const proof = page.locator('#mobile-site-menu button[aria-controls="mobile-proof-menu"]');
    if (await proof.getAttribute("aria-expanded") !== "true") await proof.click();
  }
  await page.locator(`#mobile-site-menu a[href="${route}"]`).click();
};

const expectPage = async (page, route) => {
  if (route === "/") {
    await expect(page.locator("#top h1")).toBeVisible();
    await expect(page.locator("#services")).toBeAttached();
    return;
  }
  const headings = {
    "/reviews": "Community Reviews",
    "/benchmarks": "Performance Benchmarks",
    "/tools": "All Tools & Utilities",
    "/meet-the-team": "Meet the Team",
  };
  await expect(page.locator("#main-content").getByRole("heading", { name: headings[route], exact: true })).toBeVisible();
};

test("top-nav pages navigate in-app and preserve Back/Forward history", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await waitForRouteCommitted(page);
  await expectPage(page, "/");
  await page.evaluate(() => { window.__routeEntryDocument = true; });
  for (const destination of ["/reviews", "/benchmarks", "/tools", "/meet-the-team"]) {
    await navigateFromMenu(page, destination);
    await expect(page).toHaveURL(new RegExp(`${destination}$`));
    await expectPage(page, destination);
    expect(await page.evaluate(() => window.__routeEntryDocument)).toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`${destination}$`));
    await page.goBack();
  }
  expect(errors).toEqual([]);
});

test("delayed and failed home chunk imports preserve current or newer route cleanly", async ({ page }) => {
  await page.goto("/about");
  await waitForRouteCommitted(page);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let intercepted = 0;
  await page.route("**/_next/static/chunks/**", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    if (body.includes("deferred-section-content")) {
      intercepted += 1;
      await gate;
      await route.abort("failed");
      return;
    }
    await route.fulfill({ response, body });
  });
  try {
    await page.locator('header a[href="/"]:visible').first().click();
    await expect.poll(() => intercepted).toBeGreaterThan(0);
    await expect(page.getByRole("heading", { name: "About Roo Industries", exact: true })).toBeVisible();
    await page.locator('footer a[href="/tools"]').click();
    await expect(page).toHaveURL(/\/tools$/);
    await expect(page.getByRole("heading", { name: "All Tools & Utilities", exact: true })).toBeVisible();
    release();
    await page.waitForTimeout(400);
    await expect(page).toHaveURL(/\/tools$/);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("package details keyboard focus, FAQ hash history, and referral login notices work cleanly", async ({ page }) => {
  await page.goto("/packages");
  await waitForRouteCommitted(page);
  const button = page.locator(".ri-package-details-button").first();
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button).toBeFocused();

  await page.goto("/#faq");
  await waitForRouteCommitted(page);
  const question = page.locator("#faq button[aria-expanded]").first();
  await question.click();
  await expect(question).toHaveAttribute("aria-expanded", "true");
  await page.evaluate(() => { window.location.hash = "packages"; });
  await page.goBack();
  await expect(page).toHaveURL(/#faq$/);
  await expect(question).toHaveAttribute("aria-expanded", "true");

  await page.goto("/referrals/login?oauth=unlinked&provider=discord");
  await expect(page.getByRole("heading", { name: "No account linked yet", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/referrals\/login$/);
  await page.getByRole("button", { name: "Log in and link", exact: true }).click();
  await expect(page.getByLabel("Referral code or login email", { exact: true })).toBeFocused();

  await page.goto("/referrals/login?notice=email-confirmed");
  await expect(page.getByText("Email confirmed. Log in to open your creator dashboard.")).toBeVisible();
  await expect(page).toHaveURL(/\/referrals\/login$/);
});
