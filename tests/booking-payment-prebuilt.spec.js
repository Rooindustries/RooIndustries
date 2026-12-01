const { waitForRouteCommitted: hydrated } = require("./fixtures/react-hydration.cjs");
const { test, expect } = require("./fixtures/booking-flow.cjs");
const fs = require("node:fs/promises");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", reducedMotion: "reduce", trace: "off", video: "off" });

const PROBE = "leakprobe";
const CACHE_SHAPES = {
  "/booking": [
    "?package=essentials",
    "?package=overhaul",
    "?package=max",
    `?ref=${PROBE}`,
    `?utm_source=${PROBE}&utm_medium=${PROBE}&utm_campaign=${PROBE}&gclid=${PROBE}&fbclid=${PROBE}&msclkid=${PROBE}&ttclid=${PROBE}`,
    `?prefillFromXoc=1&title=${PROBE}&price=1&tag=${PROBE}&xoc=${PROBE}`,
  ],
  "/payment": [
    `?dodo_return=1&dodo_session=${PROBE}`,
    `?dodo_cancel=1&dodo_session=${PROBE}`,
    `?ref=${PROBE}`,
    "?internalPayments=1",
    "?internalPayments=0",
  ],
};
const SENSITIVE_KEYS = ["data", "email", "holdtoken", "orderid", "payment", "paymentaccesstoken", "paymentflow", "paymenttoken", "token"];
const HYDRATION = /hydrat|did not match|server rendered|server HTML|#418|#423|#425/i;

const record = async (testInfo, name, value) => {
  const artifact = testInfo.outputPath(`${name}.json`);
  await fs.writeFile(artifact, JSON.stringify(value, null, 2));
  await testInfo.attach(name, { path: artifact, contentType: "application/json" });
};

const read = async (request, url) => {
  const response = await request.get(url, { headers: { accept: "text/html" }, maxRedirects: 0 });
  return {
    url,
    status: response.status(),
    cache: response.headers()["x-nextjs-cache"] ?? null,
    prerender: response.headers()["x-nextjs-prerender"] ?? null,
    cacheControl: response.headers()["cache-control"] ?? null,
    body: await response.text(),
  };
};

for (const [route, shapes] of Object.entries(CACHE_SHAPES)) {
  test(`every query on ${route} is served from the one prebuilt page`, async ({ request }, testInfo) => {
    let plain = await read(request, route);
    if (plain.cache === "STALE") {
      await expect.poll(async () => (plain = await read(request, route)).cache, { timeout: 20000 }).toBe("HIT");
    }
    const responses = [];
    for (const search of shapes) responses.push(await read(request, `${route}${search}`));
    await record(testInfo, `${route.slice(1)}-prebuilt`, [plain, ...responses].map(({ body, ...rest }) => ({ ...rest, bytes: body.length, leaked: body.includes(PROBE), samePage: body === plain.body })));
    for (const response of [plain, ...responses]) {
      expect(response.status, response.url).toBe(200);
      expect(response.prerender, response.url).toMatch(/^1(, 1)*$/);
      expect(response.cache, response.url).toMatch(/^(HIT|STALE)$/);
      expect(response.cacheControl, response.url).toMatch(/^s-maxage=3600, stale-while-revalidate=\d+$/);
      expect(response.body.includes(PROBE), response.url).toBe(false);
      expect(response.body === plain.body, response.url).toBe(true);
    }
  });

  test(`a sensitive key on ${route} is redirected to the clean address and never cached`, async ({ request }, testInfo) => {
    const results = [];
    for (const key of SENSITIVE_KEYS) {
      const response = await request.get(`${route}?package=max&${key}=${PROBE}&ref=friend`, { headers: { accept: "text/html" }, maxRedirects: 0 });
      const location = new URL(response.headers().location, "http://localhost");
      results.push({ key, status: response.status(), location: `${location.pathname}${location.search}`, cdn: response.headers()["vercel-cdn-cache-control"] ?? null });
    }
    await record(testInfo, `${route.slice(1)}-sensitive`, results);
    for (const result of results) {
      expect(result, result.key).toEqual({ key: result.key, status: 307, location: `${route}?package=max&ref=friend`, cdn: "no-store" });
    }
  });
}

test.describe("query shapes in the browser", () => {
  const address = (page) => {
    const url = new URL(page.url());
    return `${url.pathname}${url.search}`;
  };

  const watch = async (page, testInfo) => {
    const messages = [];
    page.on("pageerror", (error) => messages.push(`pageerror: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error" || (message.type() === "warning" && HYDRATION.test(message.text()))) messages.push(`${message.type()}: ${message.text()}`);
    });
    await page.addInitScript(() => {
      const shifts = window.__shapeShifts = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) shifts.push(entry.value);
      }).observe({ type: "layout-shift", buffered: true });
      document.addEventListener("DOMContentLoaded", () => {
        window.__routeAtLoad = document.querySelector("#main-content [data-route-key]");
      });
    });
    let loads = 0;
    const firstPaint = async () => {
      await hydrated(page);
      await page.waitForTimeout(1000);
      const state = await page.evaluate(() => ({
        address: `${window.location.pathname}${window.location.search}`,
        serverRoute: Boolean(window.__routeAtLoad),
        sameRoute: Boolean(window.__routeAtLoad?.isConnected) && document.querySelector("#main-content [data-route-key]") === window.__routeAtLoad,
        shift: window.__shapeShifts.reduce((sum, value) => sum + value, 0),
      }));
      loads += 1;
      await record(testInfo, `first-paint-${loads}`, { ...state, messages });
      expect(messages, state.address).toEqual([]);
      expect(state.serverRoute, state.address).toBe(true);
      expect(state.sameRoute, state.address).toBe(true);
      expect(state.shift, state.address).toBeLessThan(0.1);
    };
    for (const load of ["goto", "reload"]) {
      const original = page[load].bind(page);
      page[load] = async (...args) => {
        const response = await original(...args);
        await firstPaint();
        return response;
      };
    }
    return messages;
  };

  const packageTitle = (page) => page.getByRole("dialog").locator(".ri-booking-package-title");
  const session = (page, key) => page.evaluate((name) => sessionStorage.getItem(name), key);
  const withoutTime = ({ capturedAt, ...touch }) => touch;

  for (const width of [360, 390, 1440]) {
    test.describe(`at ${width}px`, () => {
      test.use({ viewport: { width, height: width < 1000 ? 844 : 900 } });

      for (const [slug, title] of [["essentials", "Vertex Essentials"], ["overhaul", "Performance Vertex Overhaul"], ["max", "Performance Vertex Max"]]) {
        test(`a full load of /booking?package=${slug} preselects that package`, async ({ page, flow }, testInfo) => {
          void flow;
          const messages = await watch(page, testInfo);
          await page.goto(`/booking?package=${slug}`);
          await expect(packageTitle(page)).toHaveText(title);
          expect(address(page)).toBe(`/booking?package=${slug}`);
          expect(messages).toEqual([]);
        });
      }

      test("a full load of plain /booking opens the default package", async ({ page, flow }, testInfo) => {
        void flow;
        const messages = await watch(page, testInfo);
        await page.goto("/booking");
        await expect(packageTitle(page)).toHaveText("Performance Vertex Overhaul");
        expect(address(page)).toBe("/booking");
        expect(messages).toEqual([]);
      });

      test("a creator link to /booking saves the code and applies it at review", async ({ page, flow }, testInfo) => {
        const messages = await watch(page, testInfo);
        await flow.reserve("/booking?ref=friend");
        await expect.poll(() => session(page, "referral_session")).toBe("friend");
        await flow.details();
        await page.getByRole("button", { name: "Review before payment", exact: true }).click();
        await expect(page.getByRole("button", { name: "Remove referral code friend", exact: true })).toBeVisible();
        await page.goto("/booking?ref=friend");
        expect(messages).toEqual([]);
      });

      test("a campaign landing on /booking records its campaign tags and keeps the other click ids in the address", async ({ page, flow }, testInfo) => {
        const messages = await watch(page, testInfo);
        const search = "?utm_source=newsletter&utm_medium=cpc&utm_campaign=winter&utm_content=variant&utm_term=pc&gclid=goog-fixture&fbclid=meta-fixture&msclkid=bing-fixture&ttclid=tiktok-fixture";
        const touch = { landingPath: "/booking", source: "newsletter", medium: "cpc", campaign: "winter", content: "variant", term: "pc", gclid: "goog-fixture", fbclid: "meta-fixture" };
        await flow.reserve(`/booking${search}`);
        expect(address(page)).toBe(`/booking${search}`);
        const stored = JSON.parse(await session(page, "sales_attribution"));
        await flow.details();
        await page.getByRole("button", { name: "Review before payment", exact: true }).click();
        await flow.payment();
        await page.getByRole("button", { name: "Pay your way", exact: true }).click();
        await expect(page).toHaveURL(/checkout-handoff$/);
        const sent = flow.startBodies()[0].bookingPayload.salesAttribution;
        await record(testInfo, "booking-campaign-attribution", { stored, sent });
        expect(withoutTime(stored.lastTouch)).toEqual(touch);
        expect(withoutTime(sent.lastTouch)).toEqual(touch);
        expect(messages).toEqual([]);
      });

      test("XOC hand-off keys are dropped from the booking address", async ({ page, flow }, testInfo) => {
        void flow;
        const messages = await watch(page, testInfo);
        await page.goto("/booking?package=max&prefillFromXoc=1&title=Fake&price=1&tag=Sale&xoc=1");
        await expect(packageTitle(page)).toHaveText("Performance Vertex Max");
        expect(address(page)).toBe("/booking?package=max");
        expect(messages).toEqual([]);
      });

      test("/payment reached from a held slot keeps the booking through a reload", async ({ page, flow }, testInfo) => {
        const messages = await watch(page, testInfo);
        await flow.review();
        await flow.payment();
        await expect(page).toHaveURL(/\/payment$/);
        await page.reload();
        await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
        await expect(page.getByRole("dialog")).toContainText("Performance Vertex Overhaul");
        expect(messages).toEqual([]);
      });

      test("a creator link to /payment pre-applies the code", async ({ page, flow }, testInfo) => {
        const messages = await watch(page, testInfo);
        await flow.review();
        await flow.payment();
        await page.goto("/payment?ref=friend");
        await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
        await expect.poll(() => flow.state.calls.some(({ path, query }) => path === "/api/ref/validateReferral" && /friend/.test(query))).toBe(true);
        await expect.poll(() => session(page, "referral_session")).toBe("friend");
        expect(messages).toEqual([]);
      });

      for (const [value, stored] of [["1", "1"], ["0", null]]) {
        test(`/payment?internalPayments=${value} ${value === "1" ? "turns on" : "turns off"} internal payments for the tab`, async ({ page, flow }, testInfo) => {
          const messages = await watch(page, testInfo);
          await flow.review();
          await flow.payment();
          await page.evaluate((flag) => { if (flag === "0") sessionStorage.setItem("roo_internal_payments", "1"); }, value);
          await page.goto(`/payment?internalPayments=${value}`);
          await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
          await expect.poll(() => session(page, "roo_internal_payments")).toBe(stored);
          expect(messages).toEqual([]);
        });
      }

      test("a Dodo return to /payment finishes the booking", async ({ page, flow }, testInfo) => {
        const messages = await watch(page, testInfo);
        await flow.review();
        await flow.payment();
        await page.getByRole("button", { name: "Pay your way", exact: true }).click();
        await expect(page).toHaveURL(/checkout-handoff$/);
        const finalized = [];
        let answer;
        const answered = new Promise((resolve) => { answer = resolve; });
        await page.route("**/api/payment/finalize", async (route) => {
          finalized.push(route.request().postDataJSON());
          await answered;
          return route.fulfill({ json: { ok: true, status: "booked", bookingId: "booking.fixture-return", emailDispatchToken: "", bookingSummary: { bookingId: "booking.fixture-return", packageTitle: "Performance Vertex Overhaul", startTimeUTC: new Date(Date.now() + 3 * 86400000).toISOString(), localTimeZone: "Asia/Kolkata" } } });
        });
        await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag");
        answer();
        await expect(page.getByRole("heading", { name: "Payment Successful", exact: true })).toBeVisible();
        await expect(page).toHaveURL(/\/payment-success$/);
        await record(testInfo, "payment-dodo-return", { finalized: finalized.length });
        expect(finalized).toHaveLength(1);
        expect(messages).toEqual([]);
      });

      test("a Dodo cancel back to /payment keeps the visitor on the payment page", async ({ page, flow }, testInfo) => {
        const messages = await watch(page, testInfo);
        await flow.review();
        await flow.payment();
        await page.getByRole("button", { name: "Pay your way", exact: true }).click();
        await expect(page).toHaveURL(/checkout-handoff$/);
        const cancels = [];
        await page.route("**/api/payment/cancel", (route) => {
          cancels.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, status: "abandoned", provider: "dodo", providerPaymentState: "cancelled", cancelled: true, captured: false, terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false } });
        });
        await page.goto("/payment?dodo_cancel=1&dodo_session=fixture-dodo-tag");
        await expect.poll(() => cancels.length).toBe(1);
        await expect(page).toHaveURL(/\/payment$/);
        await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
        expect(messages).toEqual([]);
      });
    });
  }
});
