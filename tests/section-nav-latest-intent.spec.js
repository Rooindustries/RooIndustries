const { evaluateBrowserTask } = require("./fixtures/browser-task.cjs");
const { test, expect } = require("@playwright/test");
const { navLink } = require("./fixtures/nav-link.cjs");
const { waitForHydrated, waitForRouteCommitted } = require("./fixtures/react-hydration.cjs");

const CPU_THROTTLE_RATE = Number(process.env.NAV_CPU_THROTTLE_RATE || 4);
const FINAL_OFFSET_MAX = 160;

const SECTIONS = {
  benefits: "#services",
  faq: "#faq",
  plans: "#packages",
  howItWorks: "#how-it-works",
};

test.use({ javaScriptEnabled: true });
test.describe.configure({ mode: "default" });

test.beforeEach(async ({ context, page, baseURL }) => {
  const { guardBrowserContext } = await import("../scripts/lib/test-target-safety.mjs");
  await guardBrowserContext(context, [baseURL]);
  const session = await context.newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE_RATE });
});

const waitForLinks = async (page, ...links) => {
  await waitForRouteCommitted(page);
  for (const { selector } of links) await waitForHydrated(page, selector);
};

const openPage = async (page, route, surface) => {
  await page.goto(route, { waitUntil: "domcontentloaded" });
  const selector = surface === "mobile"
    ? 'button[aria-label="Open menu"]'
    : '[data-nav-surface="desktop"][data-nav-target="faq"]';
  await waitForLinks(page, { selector });
};

const clickSection = async (page, target, surface) => {
  const selector = surface === "mobile"
    ? `[data-nav-surface="mobile"][data-nav-target="${target}"]`
    : navLink(target);
  const link = page.locator(selector).first();
  if (surface !== "mobile") {
    await waitForLinks(page, { selector });
    await link.click();
    return;
  }
  const menuButton = page.locator('button[aria-label="Open menu"]');
  await expect(async () => {
    if ((await menuButton.getAttribute("aria-expanded")) !== "true") await menuButton.click();
    await waitForLinks(page, { selector });
    await link.click({ timeout: 1000 });
  }).toPass({ timeout: 15000 });
};

const readLanding = (page) =>
  page.evaluate(
    ({ hashes, maxOffset }) => {
      const onTop = hashes.find((hash) => {
        const element = document.querySelector(hash);
        return element && Math.abs(element.getBoundingClientRect().top) <= maxOffset;
      });
      return { path: window.location.pathname, hash: window.location.hash, onTop: onTop || "none" };
    },
    { hashes: Object.values(SECTIONS), maxOffset: FINAL_OFFSET_MAX },
  );

const expectLanded = async (page, hash, label) => {
  const landed = { path: "/", hash, onTop: hash };
  await expect
    .poll(() => readLanding(page).catch(() => null), {
      message: `${label} lands on ${hash}`, timeout: 8000, intervals: [100],
    })
    .toEqual(landed);
  await page.waitForTimeout(1000);
  expect(await readLanding(page), `${label} stays on ${hash}`).toEqual(landed);
};

const readRoute = (page) =>
  page.evaluate(() => ({ path: window.location.pathname, hash: window.location.hash, top: window.scrollY <= 160 }));

const expectOnRoute = async (page, path, label) => {
  const landed = { path, hash: "", top: true };
  await expect
    .poll(() => readRoute(page).catch(() => null), {
      message: `${label} lands on ${path}`, timeout: 8000, intervals: [100],
    })
    .toEqual(landed);
};

const NAVBAR = (target) => ({ selector: `[data-nav-surface="desktop"][data-nav-target="${target}"]` });
const ON_PAGE = (hash, text = "") => ({ selector: `#main-content a[href="/${hash}"]`, text });
const FOOTER = (path) => ({ selector: `footer a[href="${path}"]` });

const clickInQuickSuccession = async (page, first, second, gapMs = 10) => {
  await waitForLinks(page, first);
  return evaluateBrowserTask(
    page,
    ([firstLink, secondLink, gap]) =>
      new Promise((resolve, reject) => {
        const find = ({ selector, text }) =>
          [...document.querySelectorAll(selector)].find((element) => !text || element.textContent.includes(text));
        const firstElement = find(firstLink);
        if (!firstElement) {
          reject(new Error(`Missing ${firstLink.selector}`));
          return;
        }
        firstElement.click();
        const clickedAt = performance.now();
        const clickSecond = () => {
          const secondElement = find(secondLink);
          const hydrated = secondElement && Object.keys(secondElement).some((key) => key.startsWith("__reactProps$"));
          if (hydrated && performance.now() - clickedAt >= gap) {
            secondElement.click();
            resolve();
            return;
          }
          if (performance.now() - clickedAt > 15000) {
            reject(new Error(`Missing ${secondLink.selector}`));
            return;
          }
          requestAnimationFrame(clickSecond);
        };
        requestAnimationFrame(clickSecond);
      }),
    [first, second, gapMs],
  );
};

for (const surface of ["desktop", "mobile"]) {
  const viewport = surface === "mobile" ? { width: 390, height: 844 } : { width: 1536, height: 960 };

  test(`latest section click wins from /reviews on ${surface} and keeps Back/Forward history`, async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize(viewport);
    await openPage(page, "/reviews", surface);
    await clickSection(page, "benefits", surface);
    await page.waitForTimeout(10);
    await clickSection(page, "faq", surface);
    await expectLanded(page, SECTIONS.faq, `/reviews ${surface}`);
    await page.goBack();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/reviews");
    await page.goForward();
    await expectLanded(page, SECTIONS.faq, `/reviews ${surface} forward`);
  });
}

test("latest click wins between navbar and on-page section links on the homepage", async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 960 });
  await openPage(page, "/", "desktop");
  await clickInQuickSuccession(page, ON_PAGE("#packages"), NAVBAR("faq"));
  await expectLanded(page, "#faq", "on-page then navbar");
  await clickInQuickSuccession(page, NAVBAR("faq"), ON_PAGE("#how-it-works"));
  await expectLanded(page, "#how-it-works", "navbar then on-page");
});

test("route link clicked after a section link wins and keeps Back chain intact", async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 960 });
  await openPage(page, "/reviews", "desktop");
  await clickInQuickSuccession(page, NAVBAR("benefits"), FOOTER("/privacy"));
  await expectOnRoute(page, "/privacy", "section then privacy");
  await clickSection(page, "faq", "desktop");
  await expectLanded(page, SECTIONS.faq, "privacy to faq");
  await page.goBack();
  await expect.poll(() => new URL(page.url()).pathname).toBe("/privacy");
  await page.goBack();
  await expect.poll(() => new URL(page.url()).pathname).toBe("/reviews");
});

test("modifier click opens a section in a new tab and closes open dropdown menus", async ({ context, page }) => {
  await page.setViewportSize({ width: 1536, height: 960 });
  await openPage(page, "/faq", "desktop");
  const toggle = page.locator('button[aria-controls="desktop-proof-menu"]');
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const [opened] = await Promise.all([
    context.waitForEvent("page", { timeout: 15000 }),
    page.locator('#desktop-proof-menu a[href="/reviews"]').click({ modifiers: ["ControlOrMeta"] }),
  ]);
  await opened.waitForLoadState("domcontentloaded");
  expect(new URL(opened.url()).pathname).toBe("/reviews");
  await opened.close();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test.describe("reduced motion on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("an on-page section link jumps straight to the section", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await waitForRouteCommitted(page);
    const link = page.locator('#main-content a[href="/#packages"]', { hasText: "Tune My PC" }).first();
    await link.click();
    await expectLanded(page, "#packages", "reduced motion phone jump");
  });
});
