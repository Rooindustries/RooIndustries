const { waitForHydrated, waitForRouteCommitted } = require("./fixtures/react-hydration.cjs");
const { test, expect } = require("@playwright/test");

test.use({ javaScriptEnabled: true });

const routes = [
  "/", "/packages", "/reviews", "/tools", "/guides", "/guides/razer-cortex-vs-remote-pc-optimization",
  "/guides/single-pc-streaming-obs-frametimes",
  "/guides/valorant-overwatch-2-windows-bios-settings",
  "/guides/ddr5-ram-timing-tuning-vs-upgrade",
  "/guides/hone-vs-remote-pc-optimization",
  "/faq", "/benchmarks",
  "/booking", "/payment", "/upgrade-xoc", "/downloads/optimizer-pack-v1", "/tourney",
  "/referrals/login", "/referrals/register", "/referrals/forgot", "/referrals/reset",
];
const paymentSmokeData = {
  packageTitle: "Performance Vertex Overhaul",
  packagePrice: "$84.99",
  startTimeUTC: "2099-01-05T04:30:00.000Z",
  displayDate: "Monday, January 5, 2099",
  displayTime: "10:00 AM",
  localTimeZone: "Asia/Kolkata",
  slotHoldId: "hold_smoke_test",
  slotHoldToken: "hold_token_smoke_test",
  slotHoldExpiresAt: "2099-01-05T05:30:00.000Z",
};
const waitForPerformanceProfile = async (page) => {
  await page.waitForFunction(() => document.documentElement.classList.contains("low-performance-mode"), null, { timeout: 10000 });
};

test.beforeEach(async ({ context, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL]);
});

test.describe("Route smoke", () => {
  for (const route of routes) {
    test(`loads ${route}`, async ({ page }) => {
      const consoleErrors = [];
      page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      if (route === "/payment") {
        await page.addInitScript(data => sessionStorage.setItem("checkout_booking_state", JSON.stringify(data)), paymentSmokeData);
        await page.route("**/api/payment/providers", request => request.fulfill({ json: { ok: true, providers: { dodo: { enabled: false, mode: "test" }, paypal: { enabled: false }, razorpay: { enabled: false } } } }));
      }
      const response = await page.goto(route, { waitUntil: "domcontentloaded" });
      expect(response?.status()).toBeLessThan(400);
      await expect(page.locator("main")).toBeVisible();
      expect((await page.title()).length).toBeGreaterThan(8);
      if (route === "/packages" || route === "/upgrade-xoc") await expect(page.locator("h1")).toHaveCount(1);
      if (route === "/") {
        await expect(page.getByRole("heading", { name: /Fixture Hero Heading One/ })).toBeVisible();
        await expect(page.locator(".home-tourney-announcement")).toHaveCount(0);
        await expect(page.locator("#top").getByRole("link", { name: /tune my pc/i })).toHaveAttribute("href", "/#packages");
      }
      if (route === "/booking") await expect(page.getByText("Select a Date and Time for Your Session")).toBeVisible();
      if (route === "/payment") {
        await expect(page.getByRole("heading", { name: /complete payment/i })).toBeVisible();
        await expect(page.getByText("Performance Vertex Overhaul", { exact: true }).first()).toBeVisible();
        expect(new URL(page.url()).searchParams.has("data")).toBe(false);
      }
      if (route === "/tourney") {
        await expect(page.locator('main[data-tourney-state="results"]')).toBeVisible();
        await expect(page.getByRole("heading", { name: "6v6 Legacy Series", exact: true })).toBeVisible();
        await expect(page.getByRole("status")).toContainText("Event complete");
        await expect(page.getByRole("heading", { name: "Our winners" })).toBeVisible();
        const podium = page.getByRole("list", { name: "Tournament podium" });
        await expect(podium.getByRole("listitem")).toHaveCount(3);
        await expect(podium.getByRole("heading", { name: "GetSkii’d" })).toBeVisible();
        await expect(podium.getByRole("heading", { name: "Rents Due" })).toBeVisible();
        await expect(page.locator(".tourney-final-score")).toHaveAttribute("aria-label", "Grand final: GetSkii’d 4, Rents Due 1");
        await expect(page.getByRole("heading", { name: "Stay Tuned." })).toBeVisible();
        await expect(page.getByRole("link", { name: /sign in|register/i })).toHaveCount(0);
        await expect(page.getByRole("switch")).toBeVisible();
      }
      if (route === "/booking" || route === "/payment") {
        await page.waitForTimeout(750);
        expect(consoleErrors.filter(entry => /hydration|getServerSnapshot|react error #418/i.test(entry))).toEqual([]);
      }
    });
  }

  for (const route of ["login", "register", "forgot", "reset", "manage"]) {
    test(`retired tourney ${route} returns 404`, async ({ page }) => {
      const response = await page.goto(`/tourney/${route}`);
      expect(response?.status()).toBe(404);
      await expect(page.locator("body")).toContainText(/not found|404/i);
    });
  }
  test("tourney results are a prebuilt page", async ({ request }) => {
    const response = await request.get("/tourney", { headers: { accept: "text/html" }, maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()["x-nextjs-prerender"]).toMatch(/^1(, 1)*$/);
    expect(response.headers()["cache-control"]).not.toMatch(/private|no-store/);
    expect(await response.text()).toContain("tourney-podium");
  });
  for (const route of ["bracket", "roster"]) {
    test(`legacy tourney ${route} redirects to results`, async ({ page }) => {
      const response = await page.goto(`/tourney/${route}`);
      expect(response?.status()).toBe(200);
      expect(new URL(page.url()).pathname).toBe("/tourney");
      await expect(page.locator('main[data-tourney-state="results"]')).toBeVisible();
    });
  }
  test("/heroes sends visitors to the APK download and stays out of search", async ({ request }) => {
    const redirect = await request.get("/heroes?ref=fixture-creator", { maxRedirects: 0 });
    expect(redirect.status()).toBe(307);
    expect(redirect.headers()["location"]).toBe("https://pub-99f86e1f979a41369198297a22e49cef.r2.dev/RespawnablesHeroes.apk");
    expect(redirect.headers()["x-robots-tag"]).toBe("noindex");
  });

  test("legacy /index.html entry redirects to the homepage", async ({ page, request }) => {
    const redirect = await request.get("/index.html?ref=fixture-creator", { maxRedirects: 0 });
    expect(redirect.status()).toBe(308);
    expect(redirect.headers()["location"]).toBe("/?ref=fixture-creator");
    const response = await page.goto("/index.html");
    expect(response?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.getByRole("heading", { name: /Fixture Hero Heading One/ })).toBeVisible();
  });
  test("/pricing permanently redirects to /packages, strips sensitive params first, and handles slash variants in one hop", async ({ page, request, baseURL }) => {
    for (const source of [
      "/pricing?email=fixture%40example.invalid&token=fixture-token&ref=fixture-creator",
      "/pricing/?EMAIL=fixture%40example.invalid&token=fixture-token&ref=fixture-creator",
    ]) {
      const cleaned = await request.get(source, { maxRedirects: 0 });
      expect(cleaned.status(), source).toBe(307);
      expect(cleaned.headers()["vercel-cdn-cache-control"], source).toBe("no-store");
      const cleanedLocation = new URL(cleaned.headers()["location"], baseURL);
      expect(cleanedLocation.searchParams.has("email"), source).toBe(false);
      expect(cleanedLocation.searchParams.has("EMAIL"), source).toBe(false);
      expect(cleanedLocation.searchParams.has("token"), source).toBe(false);
      expect(cleanedLocation.searchParams.get("ref"), source).toBe("fixture-creator");

      const forwarded = await request.get(`${cleanedLocation.pathname}${cleanedLocation.search}`, { maxRedirects: 0 });
      expect(forwarded.status(), source).toBe(308);
      const target = new URL(forwarded.headers()["location"], baseURL);
      expect(target.pathname, source).toBe("/packages");
      expect(target.search, source).toBe("?ref=fixture-creator");
    }

    for (const [source, expectedSearch] of [
      ["/pricing?ref=fixture-creator&utm_source=chatgpt.com", "?ref=fixture-creator&utm_source=chatgpt.com"],
      ["/Pricing?utm_source=chatgpt.com", "?utm_source=chatgpt.com"],
      ["/pricing/?ref=fixture-creator&utm_source=chatgpt.com", "?ref=fixture-creator&utm_source=chatgpt.com"],
      ["/Pricing/?utm_source=chatgpt.com", "?utm_source=chatgpt.com"],
    ]) {
      const redirect = await request.get(source, { maxRedirects: 0 });
      expect(redirect.status(), source).toBe(308);
      const location = new URL(redirect.headers()["location"], baseURL);
      expect(location.pathname, source).toBe("/packages");
      expect(location.search, source).toBe(expectedSearch);
    }

    const redirect = await request.get("/pricing/?ref=fixture-creator&utm_source=chatgpt.com", { maxRedirects: 0 });
    const destination = new URL(redirect.headers()["location"], baseURL);
    const response = await page.goto(`${destination.pathname}${destination.search}`);
    expect(response?.status()).toBe(200);
    const landed = new URL(page.url());
    expect(landed.pathname).toBe("/packages");
    expect(landed.searchParams.get("ref")).toBe("fixture-creator");
    expect(landed.searchParams.get("utm_source")).toBe("chatgpt.com");
    await expect(page.getByRole("heading", { name: "PC Game Optimization Packages", exact: true })).toBeVisible();
  });
  test("unknown route renders not found", async ({ page }) => {
    const response = await page.goto("/definitely-not-a-real-route");
    expect(response?.status()).toBe(404);
    await expect(page.locator("body")).toContainText(/not found|404/i);
  });
  test("home desktop exposes the document scrollbar", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 }); await page.goto("/");
    const metrics = await page.evaluate(() => {
      const root = document.documentElement, body = document.body;
      return { height: root.scrollHeight, viewport: innerHeight, overflow: getComputedStyle(root).overflowY, bodyOverflow: getComputedStyle(body).overflowY, scrollbar: getComputedStyle(root).scrollbarWidth, bodyScrollbar: getComputedStyle(body).scrollbarWidth };
    });
    expect(metrics.height).toBeGreaterThan(metrics.viewport);
    for (const value of [metrics.overflow, metrics.bodyOverflow]) expect(value).not.toBe("hidden");
    for (const value of [metrics.scrollbar, metrics.bodyScrollbar]) expect(value).not.toBe("none");
  });
  test("completed tourney mobile conversion and podium fit", async ({ page }) => {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 }); await page.goto("/tourney"); await waitForPerformanceProfile(page);
      await expect(page.locator(".tourney-brand-copy")).toBeHidden();
      await expect(page.getByRole("link", { name: "Get your PC Optimized" })).toBeVisible();
      await expect(page.getByRole("switch")).toBeVisible();
      const metrics = await page.evaluate(() => ({ width: innerWidth, documentWidth: document.documentElement.scrollWidth, boxes: [...document.querySelectorAll(".tourney-podium-finish,.tourney-nav .nav-cta,[role=switch]")].map(node => { const box = node.getBoundingClientRect(); return { left: box.left, right: box.right, width: box.width }; }) }));
      expect(metrics.documentWidth, `${width}px document overflow`).toBeLessThanOrEqual(width + 1);
      expect(metrics.boxes).toHaveLength(5);
      for (const box of metrics.boxes) { expect(box.width).toBeGreaterThan(0); expect(box.left).toBeGreaterThanOrEqual(0); expect(box.right).toBeLessThanOrEqual(width + 1); }
    }
  });
  test("home mobile navbar tagline fits narrow phones", async ({ page }) => {
    for (const width of [320, 340, 360, 375, 390]) {
      await page.setViewportSize({ width, height: 844 }); await page.goto("/"); await waitForPerformanceProfile(page);
      const metrics = await page.evaluate(() => {
        const nav = document.querySelector(".site-nav");
        const tagline = [...(nav?.querySelectorAll("div") || [])].find(node => node.textContent?.trim() === "Precision Performance Engineering");
        const controls = nav?.querySelector(".nav-cta")?.parentElement;
        return { width: innerWidth, documentWidth: document.documentElement.scrollWidth, overflow: tagline.scrollWidth > tagline.clientWidth + 1, taglineRight: tagline.getBoundingClientRect().right, controlsRight: controls.getBoundingClientRect().right };
      });
      expect(metrics.overflow, `${width}px tagline overflow`).toBe(false);
      expect(metrics.taglineRight).toBeLessThan(metrics.controlsRight);
      expect(metrics.controlsRight).toBeLessThanOrEqual(width + 1);
      expect(metrics.documentWidth).toBeLessThanOrEqual(width + 1);
    }
  });
  test("tourney theme switch persists both themes", async ({ page }) => {
    await page.addInitScript(() => { if (!sessionStorage.getItem("smoke-theme-seeded")) { localStorage.setItem("roo-theme", "default"); sessionStorage.setItem("smoke-theme-seeded", "1"); } });
    await page.goto("/tourney");
    const toggle = page.getByRole("switch"); await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect((await page.locator(".tourney-page").evaluate(node => getComputedStyle(node).getPropertyValue("--tourney-accent").trim())).toLowerCase()).toBe("#22d3ee");
    await toggle.click(); await expect(toggle).toHaveAttribute("aria-checked", "true"); await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect((await page.locator(".tourney-page").evaluate(node => getComputedStyle(node).getPropertyValue("--tourney-accent").trim())).toLowerCase()).toBe("#d4af37");
    await page.reload(); await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.click(); await expect(toggle).toHaveAttribute("aria-checked", "false"); await expect(page.locator("html")).toHaveAttribute("data-theme", "default");
    expect((await page.locator(".tourney-page").evaluate(node => getComputedStyle(node).getPropertyValue("--tourney-accent").trim())).toLowerCase()).toBe("#22d3ee");
    await page.reload(); await expect(toggle).toHaveAttribute("aria-checked", "false"); await expect(page.locator("html")).toHaveAttribute("data-theme", "default");
  });
  for (const route of ["/tourney", "/reviews"]) {
    test(`theme switch on ${route} toggles the theme the page shows`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.addInitScript(() => localStorage.setItem("roo-theme", "default"));
      await page.goto(route);
      const toggle = page.getByRole("switch");
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await toggle.click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "default");
      expect(await page.evaluate(() => localStorage.getItem("roo-theme"))).toBe("default");
    });
    test(`theme on ${route} survives a storage event when storage cannot be read`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.addInitScript(() => {
        const getItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (key === "roo-theme") throw new DOMException("Blocked", "SecurityError");
          return getItem.call(this, key);
        };
      });
      await page.goto(route);
      await waitForHydrated(page, "[role=switch]");
      const toggle = page.getByRole("switch");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", { key: "roo-theme" })));
      await expect(page.locator("html")).toHaveAttribute("data-theme", "default");
      await expect(toggle).toHaveAttribute("aria-checked", "false");
    });
  }
});

test("desktop nav marks the current page inside its menus", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [route, menu, item] of [["/reviews", "Proof", "Reviews"], ["/referrals/login", "Referrals", "Dashboard"]]) {
    await page.goto(route);
    const button = page.locator(`header nav button[aria-controls="desktop-${menu.toLowerCase()}-menu"]`);
    await button.click();
    const panel = page.locator(`#desktop-${menu.toLowerCase()}-menu`);
    await expect(panel.getByRole("link", { name: item, exact: true }), route).toHaveAttribute("aria-current", "page");
  }
});

test("phone menu marks the current page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [route, item] of [["/meet-the-team", "Meet the Team"], ["/packages", "Packages"]]) {
    await page.goto(route);
    await waitForRouteCommitted(page);
    const toggle = page.getByRole("button", { name: "Open menu", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const menu = page.locator("#mobile-site-menu");
    await expect(menu.getByRole("link", { name: item, exact: true }), route).toHaveAttribute("aria-current", "page");
  }
});

test("desktop nav links stay quiet so Packages is the only filled item", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const theme of ["dark", "default"]) {
    await page.addInitScript((value) => localStorage.setItem("roo-theme", value), theme);
    await page.goto("/reviews");
    const links = page.locator("header nav").first().locator(":scope > a, :scope > div > button, :scope > button");
    const items = await links.evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node);
        const alpha = style.backgroundColor.match(/[\d.]+/g)?.[3];
        return {
          name: node.textContent.trim(),
          current: node.getAttribute("aria-current") || node.getAttribute("aria-expanded"),
          shadow: style.boxShadow,
          borderWidth: style.borderTopWidth,
          image: style.backgroundImage,
          alpha: alpha === undefined ? 1 : Number(alpha),
        };
      }));
    expect(items.length, theme).toBeGreaterThan(3);
    for (const item of items) {
      expect({ shadow: item.shadow, borderWidth: item.borderWidth, image: item.image }, `${theme} ${item.name}`)
        .toEqual({ shadow: "none", borderWidth: "0px", image: "none" });
      expect(item.alpha, `${theme} ${item.name}`).toBeLessThan(0.2);
    }
    const cta = page.locator("header .nav-cta").first();
    const ctaImage = await cta.evaluate((node) => getComputedStyle(node).backgroundImage);
    expect(ctaImage, theme).not.toBe("none");
  }
});

test("footer Guides link reaches the Razer Cortex comparison and live package prices", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const footerGuides = page.locator("footer").last().getByRole("link", { name: "Guides" });
  await footerGuides.scrollIntoViewIfNeeded();
  await footerGuides.click();
  await expect(page).toHaveURL(/\/guides$/);
  await expect(page.getByRole("heading", { level: 1, name: "PC Optimization Guides" })).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/guides$/);
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(0);

  await page.getByRole("link", { name: /Razer Cortex vs Remote PC Optimization/i }).click();
  await expect(page).toHaveURL(/\/guides\/razer-cortex-vs-remote-pc-optimization$/);
  await expect(page.getByRole("heading", { level: 1, name: "Razer Cortex vs Remote PC Optimization" })).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/guides\/razer-cortex-vs-remote-pc-optimization$/);
  const articleScripts = await page.locator('script[type="application/ld+json"]').allTextContents();
  expect(articleScripts.map((text) => JSON.parse(text)["@type"])).toEqual(["Article"]);
  await expect(page.locator("table")).toContainText(/Vertex Essentials \(\$[\d.]+\), Performance Vertex Overhaul \(\$[\d.]+\), Performance Vertex Max \(\$[\d.]+\)/);
  await expect(page.locator("table")).toContainText("Results proof");
  await expect(page.locator("table")).toContainText(/Windows reoptimization every 6 months/);

  const checkComparisonTable = async (viewport) => {
    await page.setViewportSize(viewport);
    const layoutCheck = await page.evaluate(() => {
      const clientWidth = document.documentElement.clientWidth;
      const thead = document.querySelector("table thead");
      const scrollBox = document.querySelector('[role="region"][aria-labelledby="comparison-heading"]');
      const headers = [...document.querySelectorAll("table thead th")];
      const hiddenHeaders = headers.filter((el) => getComputedStyle(el).display === "none").length;
      const cells = [...document.querySelectorAll("table td, table th")];
      const maxCellRight = Math.max(0, ...cells.map((el) => el.getBoundingClientRect().right));
      return {
        theadDisplay: thead ? getComputedStyle(thead).display : "missing",
        headerCount: headers.length,
        hiddenHeaders,
        overflow: document.documentElement.scrollWidth - clientWidth,
        regionOverflow: scrollBox ? scrollBox.scrollWidth - scrollBox.clientWidth : 999,
        maxCellRight,
        clientWidth,
      };
    });
    expect(layoutCheck.theadDisplay).not.toBe("none");
    expect(layoutCheck.headerCount).toBe(3);
    expect(layoutCheck.hiddenHeaders).toBe(0);
    expect(layoutCheck.overflow).toBeLessThanOrEqual(0);
    expect(layoutCheck.regionOverflow).toBeLessThanOrEqual(0);
    expect(layoutCheck.maxCellRight).toBeLessThanOrEqual(layoutCheck.clientWidth + 1);
  };
  await checkComparisonTable({ width: 390, height: 844 });
  await checkComparisonTable({ width: 1280, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });

  await page.getByRole("link", { name: "All guides" }).click();
  await expect(page).toHaveURL(/\/guides$/);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/guides$/);
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(0);

  await page.getByRole("link", { name: /Single-PC Streaming with OBS/i }).click();
  await expect(page).toHaveURL(/\/guides\/single-pc-streaming-obs-frametimes$/);
  await expect(page.getByRole("heading", { level: 1, name: "Single-PC Streaming with OBS: Fix Frame Stutter and RAM Overhead" })).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/guides\/single-pc-streaming-obs-frametimes$/);
  const obsArticleScripts = await page.locator('script[type="application/ld+json"]').allTextContents();
  expect(obsArticleScripts.map((text) => JSON.parse(text)["@type"])).toEqual(["Article"]);
  await expect(page.locator("table")).toContainText(/Vertex Essentials \(\$[\d.]+\), Performance Vertex Overhaul \(\$[\d.]+\), Performance Vertex Max \(\$[\d.]+\)/);
  await expect(page.locator("table")).toContainText("Results proof");
  await expect(page.locator("table")).toContainText(/Windows reoptimization every 6 months/);
  await checkComparisonTable({ width: 390, height: 844 });
  await checkComparisonTable({ width: 1280, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "All guides" }).click();
  await expect(page).toHaveURL(/\/guides$/);

  await page.getByRole("link", { name: /Windows and BIOS Settings for Valorant and Overwatch 2 FPS/i }).click();
  await expect(page).toHaveURL(/\/guides\/valorant-overwatch-2-windows-bios-settings$/);
  await expect(page.getByRole("heading", { level: 1, name: "Windows and BIOS Settings for Valorant and Overwatch 2 FPS" })).toBeVisible();
  await expect(page.locator("table")).toContainText(/Vertex Essentials \(\$[\d.]+\), Performance Vertex Overhaul \(\$[\d.]+\), Performance Vertex Max \(\$[\d.]+\)/);
  await checkComparisonTable({ width: 390, height: 844 });
  await checkComparisonTable({ width: 1280, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "All guides" }).click();
  await expect(page).toHaveURL(/\/guides$/);

  await page.getByRole("link", { name: /DDR5 RAM Timing Tuning vs Buying a \$400 Kit/i }).click();
  await expect(page).toHaveURL(/\/guides\/ddr5-ram-timing-tuning-vs-upgrade$/);
  await expect(page.getByRole("heading", { level: 1, name: "DDR5 RAM Timing Tuning vs Buying a $400 Kit" })).toBeVisible();
  await expect(page.locator("table")).toContainText(/Vertex Essentials \(\$[\d.]+\), Performance Vertex Overhaul \(\$[\d.]+\), Performance Vertex Max \(\$[\d.]+\)/);
  await checkComparisonTable({ width: 390, height: 844 });
  await checkComparisonTable({ width: 1280, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "All guides" }).click();
  await expect(page).toHaveURL(/\/guides$/);

  await page.getByRole("link", { name: /Hone vs Remote PC Optimization: Subscription vs One-Time/i }).click();
  await expect(page).toHaveURL(/\/guides\/hone-vs-remote-pc-optimization$/);
  await expect(page.getByRole("heading", { level: 1, name: "Hone vs Remote PC Optimization: Subscription vs One-Time" })).toBeVisible();
  await expect(page.locator("table")).toContainText(/Vertex Essentials \(\$[\d.]+\), Performance Vertex Overhaul \(\$[\d.]+\), Performance Vertex Max \(\$[\d.]+\)/);
  await checkComparisonTable({ width: 390, height: 844 });
  await checkComparisonTable({ width: 1280, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "All guides" }).click();
  await expect(page).toHaveURL(/\/guides$/);

  await page.getByRole("link", { name: "View packages" }).click();
  await expect(page).toHaveURL(/\/packages$/);
  await page.setViewportSize({ width: 1280, height: 900 });
  const packageCards = await page.locator(".ri-package-card").evaluateAll((cards) =>
    cards.map((card) => {
      const title = card.querySelector("h3")?.textContent?.trim() || "";
      const row = [...card.querySelectorAll(".ri-package-bullets li")].find((li) =>
        li.textContent.includes("Windows reoptimization every 6 months")
      );
      return {
        title,
        hasRow: Boolean(row),
        checked: Boolean(row?.querySelector(".ri-package-check")),
        excluded: Boolean(row?.querySelector(".ri-package-empty")),
      };
    })
  );
  const essentials = packageCards.find((card) => card.title === "Vertex Essentials");
  const overhaul = packageCards.find((card) => card.title === "Performance Vertex Overhaul");
  const max = packageCards.find((card) => card.title === "Performance Vertex Max");
  expect(essentials).toEqual({ title: "Vertex Essentials", hasRow: true, checked: false, excluded: true });
  expect(overhaul).toEqual({ title: "Performance Vertex Overhaul", hasRow: true, checked: false, excluded: true });
  expect(max).toEqual({ title: "Performance Vertex Max", hasRow: true, checked: true, excluded: false });
});
