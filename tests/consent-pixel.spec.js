const {
  test, expect, cookieBanner: banner, settleIdle: settle, bookingEventId, routePaidStart,
  declineCookies, openCookieSettings, productionHostFixtures,
} = require("./fixtures/booking-flow.cjs");

const pixelId = String(process.env.TOOLING_META_PIXEL_ID || "").trim();
const fakeFbevents = `(function () {
  var fbq = window.fbq;
  var record = function (args) {
    var copy = JSON.parse(JSON.stringify(args));
    (window.__metaCalls = window.__metaCalls || []).push(copy);
    if (window.__recordMeta) window.__recordMeta(copy);
  };
  var domain = "; path=/; max-age=7776000; domain=." + location.hostname.split(".").slice(-2).join(".");
  var click = new URLSearchParams(location.search).get("fbclid");
  document.cookie = "_fbp=fb.1." + Date.now() + ".1234567890" + domain;
  if (click) document.cookie = "_fbc=fb.1." + Date.now() + "." + click + domain;
  fbq.callMethod = function () { record(Array.prototype.slice.call(arguments)); };
  fbq.queue.splice(0).forEach(record);
})();`;
const paidEventId = bookingEventId("fixture-consent-paid-record");
const freeEventId = bookingEventId("fixture-consent-free-record");
const overhaul = "Performance Vertex Overhaul";

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", reducedMotion: "reduce", actionTimeout: 10000 });

let meta;

test.beforeEach(async ({ page, context, flow }) => {
  expect(flow.state.calls).toEqual([]);
  meta = { scripts: [], beacons: [], calls: [] };
  await context.exposeBinding("__recordMeta", ({ page: source }, args) => meta.calls.push({
    path: new URL(source.url()).pathname, tab: source === page ? "first" : "other", args,
  }));
  await context.route("https://connect.facebook.net/**", (route) => {
    meta.scripts.push(route.request().url());
    return route.fulfill({ contentType: "application/javascript", body: fakeFbevents });
  });
  await context.route("https://www.facebook.com/**", (route) => {
    meta.beacons.push(route.request().url());
    return route.fulfill({ status: 204, body: "" });
  });
  await page.route("**/api/ref/sendBookingEmails", (route) =>
    route.fulfill({ json: { ok: true, emailDispatch: { allSent: true } } }));
  await page.addInitScript(() => {
    const shifts = window.__consentShifts = { bannerSources: 0, bannerAt: null };
    new MutationObserver(() => {
      if (shifts.bannerAt !== null || !document.querySelector("[data-consent-banner]")) return;
      shifts.bannerAt = performance.now();
    }).observe(document, { childList: true, subtree: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        const nodes = entry.sources.map((source) =>
          source.node?.nodeType === Node.TEXT_NODE ? source.node.parentElement : source.node);
        if (nodes.some((node) => node?.closest?.("[data-consent-banner]"))) shifts.bannerSources += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
});

const overhaulCard = (page) => page.locator(".ri-package-card")
  .filter({ has: page.getByRole("heading", { name: overhaul, exact: true }) });
const overhaulDetails = (page) => overhaulCard(page).locator(".ri-package-details-button");
const shownPrice = async (locator) => Number((await locator.first().textContent()).replace(/[^0-9.]/g, ""));
const closeDetails = async (page) => {
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
};
const tracked = (name) => meta.calls.filter(({ args }) => args[0] === "track" && args[1] === name);

async function expectBannerPlacement(page) {
  const box = await banner(page).locator("> div").boundingBox();
  const view = await page.evaluate(() => ({
    width: window.innerWidth, height: window.innerHeight, scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
  expect(view.scrollWidth).toBeLessThanOrEqual(view.width);
  if (view.width < 640) expect(box.height).toBeLessThanOrEqual(128);
  const link = banner(page).getByRole("link", { name: "Privacy Policy" });
  const button = (name) => banner(page).getByRole("button", { name, exact: true });
  for (const control of [link, button("Accept"), button("Decline")]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
}

async function expectNoBannerShift(page) {
  await page.waitForTimeout(500);
  const shifts = await page.evaluate(() => window.__consentShifts);
  expect(shifts.bannerAt).not.toBeNull();
  expect(shifts.bannerSources).toBe(0);
  expect(await banner(page).evaluate((node) => getComputedStyle(node).position)).toBe("fixed");
}

const journeyId = "12345678-1234-4123-8123-123456789abc";
const touch = { capturedAt: "2026-09-11T10:00:00.000Z", landingPath: "/", source: "meta" };
const encodeCookie = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const adCookieValues = {
  roo_attr: encodeCookie({ version: 2, journeyId, firstTouch: touch }),
  roo_attr_last: encodeCookie({ journeyId, lastTouch: touch }),
};
const adCookies = async (context) => Object.fromEntries((await context.cookies())
  .filter(({ name }) => Object.hasOwn(adCookieValues, name)).map(({ name, value }) => [name, value]));
const setAdCookies = (context, url) =>
  context.addCookies(Object.entries(adCookieValues).map(([name, value]) => ({ name, value, url })));
const sessionJourney = (page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem("sales_attribution"))?.journeyId);
const closeBooking = async (page) => {
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
};
const routeFreeQuote = async (page, startResponse) => {
  const quote = { grossAmount: 84.99, netAmount: 0, isFree: true };
  const providers = {
    dodo: { enabled: true, mode: "test" }, paypal: { enabled: false }, razorpay: { enabled: false },
  };
  await page.route("**/api/payment/quote", (route) =>
    route.fulfill({ json: { ok: true, quoteFingerprint: "fixture-free-quote", providers, quote } }));
  await page.route("**/api/payment/start", (route) => route.fulfill({ json: { ...startResponse, quote } }));
};
const payAndReturn = async (page, flow) => {
  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
  await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag", { waitUntil: "domcontentloaded" });
};

if (!pixelId) {
  for (const width of [390, 1280]) {
    test.describe(`cookie banner at ${width}px`, () => {
      test.use({ viewport: { width, height: 844 } });

      test("shows without layout shift, persists Accept/Decline, and stays off while booking dialog is open", async ({
        page,
      }) => {
        await page.goto("/packages");
        await expect(banner(page)).toBeVisible();
        await expect(banner(page).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "/privacy");
        await expectBannerPlacement(page);
        await expectNoBannerShift(page);
        await declineCookies(page);
        await expect(banner(page)).toHaveCount(0);
        await page.reload();
        await settle(page);
        await expect(banner(page)).toHaveCount(0);
        expect(await page.evaluate(() => localStorage.getItem("roo-consent"))).toBe("denied");

        await openCookieSettings(page);
        await expect(banner(page)).toBeVisible();
        await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
        await expect(banner(page)).toHaveCount(0);
        expect(await page.evaluate(() => localStorage.getItem("roo-consent"))).toBe("granted");
        expect(meta.scripts).toEqual([]);
        expect(meta.beacons).toEqual([]);

        await openCookieSettings(page);
        await expect(banner(page)).toBeVisible();
        await page.goto("/booking");
        await expect(page.getByRole("dialog")).toBeVisible();
        await settle(page);
        await expect(banner(page)).toHaveCount(0);
        await closeBooking(page);
        await expect(banner(page)).toBeVisible();
      });
    });
  }

  test("Decline and Cookie settings remove ad cookies and staff pages skip consent UI", async ({
    page, context, baseURL,
  }) => {
    await setAdCookies(context, baseURL);
    await page.goto("/admin/content");
    await expect(page.getByRole("heading", { name: "Site content", exact: true })).toBeVisible();
    await settle(page);
    await expect(banner(page)).toHaveCount(0);
    expect(await adCookies(context)).toEqual(adCookieValues);

    await page.goto("/referrals/login");
    await expect(banner(page)).toBeVisible();
    await expect.poll(() => adCookies(context)).toEqual({});
    expect(await sessionJourney(page)).toBe(journeyId);
    await setAdCookies(context, baseURL);
    await declineCookies(page);
    await expect.poll(() => adCookies(context)).toEqual({});
  });

  test("the Markdown privacy page has the cookie notice and the CSP allows Meta, not Formspree", async ({ page }) => {
    const markdown = await (await page.request.get("/markdown?path=/privacy")).text();
    expect(markdown).toContain("## Cookies and browser storage");
    expect(markdown).toContain("roo\\_attr and roo\\_attr\\_last cookies keep the first and the latest ad");
    const csp = (await page.request.get("/privacy")).headers()["content-security-policy"];
    expect(csp).toContain("form-action 'self';");
    expect(csp).not.toContain("formspree");
    expect(csp).toMatch(/script-src [^;]*https:\/\/connect\.facebook\.net/);
    expect(csp).toMatch(/img-src [^;]*https:\/\/www\.facebook\.com/);
    expect(csp).toMatch(/connect-src [^;]*https:\/\/www\.facebook\.com https:\/\/connect\.facebook\.net/);
  });
} else {
  const paidReceipt = {
    eventId: paidEventId, paymentType: "paid", provider: "dodo", amount: 84.99, currency: "USD",
    packageTitle: overhaul, referralCode: "", attribution: null,
  };
  const paidFinalize = {
    ok: true, status: "booked", provider: "dodo", bookingId: "fixture-consent-paid",
    emailDispatch: { allSent: true, client: { sent: true }, owner: { sent: true } }, emailDispatchToken: "",
    analyticsReceipt: paidReceipt,
  };

  test.describe("Meta pixel build", () => {
    test.use({ viewport: { width: 1280, height: 900 } });

    test("nothing reaches Meta before a choice, after Decline, or on staff pages", async ({ page }) => {
      await page.goto("/packages");
      await expect(banner(page)).toBeVisible();
      await settle(page);
      expect(await page.evaluate(() => typeof window.fbq)).toBe("undefined");
      await declineCookies(page);
      await page.goto("/booking?package=overhaul");
      await expect(page.locator(".ri-booking-package-title")).toHaveText(overhaul);
      await settle(page);
      expect(meta.scripts).toEqual([]);
      expect(meta.calls).toEqual([]);

      await page.evaluate(() => localStorage.setItem("roo-consent", "granted"));
      await page.goto("/admin/content");
      await expect(page.getByRole("heading", { name: "Site content", exact: true })).toBeVisible();
      await settle(page);
      expect(meta.scripts).toEqual([]);
    });

    test("after Accept the pixel sends PageView, ViewContent, InitiateCheckout and Purchase", async ({
      page, flow, baseURL,
    }) => {
      await routePaidStart(page, baseURL);
      let finalizeRoute;
      await page.route("**/api/payment/finalize", (route) => { finalizeRoute = route; });
      await page.goto("/packages");
      await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
      await expect.poll(() => meta.scripts).toEqual(["https://connect.facebook.net/en_US/fbevents.js"]);
      await expect.poll(() => tracked("PageView").length).toBe(1);
      expect(meta.calls.slice(0, 4).map(({ args }) => args)).toEqual([
        ["consent", "grant"], ["set", "autoConfig", false, pixelId], ["init", pixelId], ["track", "PageView"],
      ]);

      const cardPrice = await shownPrice(overhaulCard(page).locator(".ri-price-current"));
      await overhaulDetails(page).click();
      await expect.poll(() => tracked("ViewContent").length).toBe(1);
      expect(tracked("ViewContent")[0].args[2]).toMatchObject({
        content_name: overhaul, content_ids: ["overhaul"], value: cardPrice, currency: "USD",
      });
      await closeDetails(page);

      await payAndReturn(page, flow);
      expect(tracked("InitiateCheckout")).toHaveLength(1);
      await expect.poll(() => Boolean(finalizeRoute)).toBe(true);
      await finalizeRoute.fulfill({ json: paidFinalize });
      await expect(page).toHaveURL(/\/payment-success$/);
      await expect.poll(() => tracked("Purchase").length).toBe(1);
      const [, , data, options] = tracked("Purchase")[0].args;
      expect(options).toEqual({ eventID: paidEventId });
      expect(data).toMatchObject({ value: 84.99, currency: "USD", content_ids: ["overhaul"] });
      expect(JSON.stringify(meta.calls)).not.toMatch(/visitor@example\.invalid|fixture_visitor|Ryzen/);
    });

    test("a free booking sends no Purchase", async ({ page, flow }) => {
      await routeFreeQuote(page, {
        ok: true, status: "booked", provider: "free", bookingId: "fixture-consent-free",
        emailDispatch: { allSent: true, client: { sent: true }, owner: { sent: true } }, emailDispatchToken: "",
        analyticsReceipt: { ...paidReceipt, eventId: freeEventId, paymentType: "free", provider: "free", amount: 0 },
      });
      await page.goto("/");
      await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
      await expect.poll(() => tracked("PageView").length).toBe(1);
      await flow.review();
      await flow.payment();
      await page.getByRole("button", { name: "Confirm Free Booking", exact: true }).click();
      await expect(page).toHaveURL(/\/thank-you$/);
      await settle(page);
      expect(tracked("Purchase")).toEqual([]);
      expect(tracked("InitiateCheckout")).toEqual([]);
    });

    const fromFirstTab = () => meta.calls.filter(({ tab }) => tab === "first");
    const productionTest = test.extend(productionHostFixtures);
    const metaCookies = async (context) => (await context.cookies())
      .filter(({ name }) => name === "_fbp" || name === "_fbc").map(({ name, domain }) => `${name} ${domain}`).sort();
    const metaSet = ["_fbc .rooindustries.com", "_fbp .rooindustries.com"];

    test("cross-tab Accept starts the pixel and cross-tab Decline revokes it and clears ad cookies", async ({
      page, context,
    }) => {
      await page.goto("/packages?utm_source=meta&utm_campaign=spring");
      await expect(banner(page)).toBeVisible();
      const other = await context.newPage();
      await other.goto("/reviews");
      await banner(other).getByRole("button", { name: "Accept", exact: true }).click();
      await expect(banner(page)).toHaveCount(0);
      await expect.poll(() => fromFirstTab().filter(({ args }) => args[1] === "PageView").length).toBe(1);

      await openCookieSettings(other);
      await declineCookies(other);
      await expect.poll(() => adCookies(context)).toEqual({});
      await expect.poll(() => fromFirstTab().some(({ args }) => args.join() === "consent,revoke")).toBe(true);
    });

    productionTest("Decline and Cookie settings remove Meta cookies", async ({ page, context }) => {
      await page.goto("/packages?fbclid=FixtureClickId");
      await banner(page).getByRole("button", { name: "Accept", exact: true }).click();
      await expect.poll(() => metaCookies(context)).toEqual(metaSet);
      await openCookieSettings(page);
      await expect.poll(() => metaCookies(context)).toEqual([]);
      await context.addCookies(["_fbp", "_fbc"].map((name) => ({
        name, value: `fb.1.1.${name}`, domain: ".rooindustries.com", path: "/",
      })));
      await declineCookies(page);
      await expect.poll(() => metaCookies(context)).toEqual([]);
    });
  });
}
