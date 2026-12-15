const {
  test: bookingTest, expect, cookieBanner: banner, settleIdle: settle, bookingEventId, routePaidStart: routeStart,
  declineCookies, acceptCookies, productionHostFixtures,
} = require("./fixtures/booking-flow.cjs");
const { posthogFixtures, named } = require("./fixtures/posthog.cjs");

const safety = () => import("../scripts/lib/test-target-safety.mjs");
const overhaul = "Performance Vertex Overhaul";
const paidEventId = bookingEventId("fixture-analytics-paid-record");
const freeEventId = bookingEventId("fixture-analytics-free-record");
const journeyId = "8f0c6a52-7d1e-4b3a-9c2d-1e5f6a7b8c9d";
const touch = {
  capturedAt: "2026-11-01T10:00:00.000Z", landingPath: "/", source: "meta",
  fbclid: "FbRawClickId123", gclid: "GRawClickId456",
};
const paidReceipt = {
  eventId: paidEventId, paymentType: "paid", provider: "dodo", amount: 84.99, currency: "USD",
  packageTitle: overhaul, referralCode: "",
  attribution: { version: 2, journeyId, firstTouch: touch, lastTouch: touch },
};
const freeReceipt = { ...paidReceipt, eventId: freeEventId, paymentType: "free", provider: "free", amount: 0 };
const confirmed = (analyticsReceipt) => ({
  ok: true, status: "booked", provider: analyticsReceipt?.provider || "dodo", bookingId: "fixture-analytics-booking",
  emailDispatch: { allSent: true, client: { sent: true }, owner: { sent: true } }, emailDispatchToken: "",
  analyticsReceipt,
});
const personalData = /visitor@example\.invalid|fixture_visitor|Ryzen|RTX 4070|FbRawClickId123|GRawClickId456/;
const insightsScript = "/_vercel/insights/script.js";

const test = bookingTest.extend({
  analyticsThrows: [false, { option: true }],
  ...productionHostFixtures,
  ...posthogFixtures,
  vercel: [async ({ context, analyticsThrows }, use) => {
    const vercel = { calls: [], scripts: [], served: [] };
    await context.exposeFunction("__recordVercel", (path, method, payload) =>
      vercel.calls.push({ path, method, payload }));
    await context.addInitScript((throws) => {
      window.va = (method, payload) => {
        if (method === "beforeSend") window.__vercelBeforeSend = payload;
        window.__recordVercel(location.pathname, method, method === "beforeSend" ? typeof payload : payload);
        if (throws && method === "event") throw new Error("Analytics script failure");
      };
    }, analyticsThrows);
    await context.route(`**${insightsScript}`, (route) => {
      vercel.scripts.push(route.request().url());
      return route.fulfill({
        contentType: "application/javascript",
        body: analyticsThrows ? 'throw new Error("Analytics script failure");' : "",
      });
    });
    context.on("response", (response) => {
      const type = response.request().resourceType();
      if (!["document", "fetch", "xhr", "script"].includes(type)) return;
      const { pathname } = new URL(response.url());
      vercel.served.push(response.serverAddr().then((address) => ({ pathname, type, address })));
    });
    await use(vercel);
    const served = await Promise.all(vercel.served);
    const checked = served.filter(({ type, pathname, address }) =>
      address || (type === "document" && pathname !== "/__test/checkout-handoff"));
    expect(checked.map(({ pathname, address }) => [pathname, address?.ipAddress]))
      .toEqual(checked.map(({ pathname }) => [pathname, "127.0.0.1"]));
  }, { auto: true }],
});

test.use({
  javaScriptEnabled: true, timezoneId: "Asia/Kolkata", viewport: { width: 1280, height: 900 },
  reducedMotion: "reduce", actionTimeout: 10000,
});

const events = (vercel, name) =>
  vercel.calls.filter(({ method, payload }) => method === "event" && payload?.name === name);
const sentOnce = async (page, vercel, name) => {
  await expect.poll(() => events(vercel, name).length).toBe(1);
  await settle(page);
  expect(events(vercel, name)).toHaveLength(1);
  return events(vercel, name)[0];
};
const overhaulCard = (page) => page.locator(".ri-package-card")
  .filter({ has: page.getByRole("heading", { name: overhaul, exact: true }) });
const routeFinalize = async (page, receipt) => {
  const finalize = { calls: 0 };
  await page.route("**/api/payment/finalize", (route) => {
    finalize.calls += 1;
    return route.fulfill({ json: confirmed(receipt) });
  });
  return finalize;
};
const startCheckout = async (page, flow) => {
  await flow.review("/booking?package=overhaul");
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
};
const payAndReturn = async (page, flow) => {
  await startCheckout(page, flow);
  await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
  await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag");
  await expect(page).toHaveURL(/\/payment-success$/);
  await expect(page.getByRole("heading", { name: "Payment Successful", exact: true })).toBeVisible();
};

test("the analytics script and its page cleanup load only on the production host", async ({
  page, vercel, baseURL, productionHost,
}) => {
  await page.goto(`${productionHost.loopback}/packages`);
  await overhaulCard(page).locator(".ri-package-details-button").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await settle(page);
  expect(vercel.calls).toEqual([]);
  expect(vercel.scripts).toEqual([]);

  await page.goto("/packages");
  await expect.poll(() => vercel.scripts).toEqual([`${baseURL}${insightsScript}`]);
  await expect.poll(() => vercel.calls.some(({ method }) => method === "beforeSend")).toBe(true);
  const paths = [
    "/payment-success?payment=fixture-token&email=visitor%40example.invalid#receipt",
    "/packages?utm_source=meta&fbclid=FbRawClickId123",
    "/referrals/dashboard?token=fixture-token", "/admin/bookings",
  ];
  const cleaned = await page.evaluate(({ origin, list }) =>
    list.map((path) => window.__vercelBeforeSend({ type: "pageview", url: `${origin}${path}` })),
    { origin: baseURL, list: paths },
  );
  expect(cleaned).toEqual([
    { type: "pageview", url: `${baseURL}/payment-success` },
    { type: "pageview", url: `${baseURL}/packages` },
    null, null,
  ]);
});

test("view_item, checkout_started, and booking_completed emit clean funnel events without PII", async ({
  page, flow, vercel, baseURL,
}) => {
  await page.goto("/packages?utm_source=meta&fbclid=FbRawClickId123&gclid=GRawClickId456");
  await expect(banner(page)).toBeVisible();
  await declineCookies(page);
  await overhaulCard(page).locator(".ri-package-details-button").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const details = await sentOnce(page, vercel, "view_item");
  expect(details.payload.data).toMatchObject({
    package: overhaul, package_slug: "overhaul", currency: "USD", surface: "packages",
    campaign_source: "meta", has_fbclid: true, has_gclid: true,
  });
  await page.keyboard.press("Escape");

  await routeStart(page, baseURL);
  const finalize = await routeFinalize(page, paidReceipt);
  await payAndReturn(page, flow);
  const completed = await sentOnce(page, vercel, "booking_completed");
  expect(completed.payload.data).toMatchObject({
    event_id: paidEventId, package: overhaul, payment_type: "paid", payment_provider: "dodo",
    amount: 84.99, currency: "USD", journey_id: journeyId, campaign_source: "meta",
  });
  expect(events(vercel, "checkout_started")).toHaveLength(1);
  expect(finalize.calls).toBe(1);
  expect(JSON.stringify(vercel.calls)).not.toMatch(personalData);
});

test("a free receipt sends free_booking_completed to Vercel and PostHog without booking_completed", async ({
  page, flow, vercel, posthog,
}) => {
  await page.route("**/api/payment/quote", (route) => route.fulfill({ json: {
    ok: true, quoteFingerprint: "fixture-free-quote",
    providers: { dodo: { enabled: true, mode: "test" }, paypal: { enabled: false }, razorpay: { enabled: false } },
    quote: { grossAmount: 84.99, netAmount: 0, isFree: true },
  } }));
  await page.route("**/api/payment/start", (route) => route.fulfill({ json: {
    ...confirmed(freeReceipt), quote: { grossAmount: 84.99, netAmount: 0, isFree: true },
  } }));
  await page.goto("/packages");
  await acceptCookies(page);
  await flow.review("/booking?package=overhaul");
  await flow.payment();
  await page.getByRole("button", { name: "Confirm Free Booking", exact: true }).click();
  await expect(page).toHaveURL(/\/thank-you$/);
  const free = await sentOnce(page, vercel, "free_booking_completed");
  expect(free.payload.data).toMatchObject({ event_id: freeEventId, payment_type: "free", amount: 0 });
  expect(events(vercel, "booking_completed")).toEqual([]);
  await expect.poll(() => named(posthog, "free_booking_completed").map(({ properties }) => properties.event_id))
    .toEqual([freeEventId]);
  expect(named(posthog, "booking_completed")).toEqual([]);
});

test("checkout_started stays unsent when payment start fails and malformed receipts emit no completion", async ({
  page, flow, vercel, baseURL,
}) => {
  flow.state.failures["/api/payment/start"] = 500;
  await startCheckout(page, flow);
  await expect.poll(() => flow.startBodies().length).toBe(1);
  await settle(page);
  expect(events(vercel, "checkout_started")).toEqual([]);

  delete flow.state.failures["/api/payment/start"];
  await page.evaluate(() => sessionStorage.clear());
  flow.state.holds.clear();
  flow.state.bookedSlots = [];
  await routeStart(page, baseURL);
  await routeFinalize(page, { ...paidReceipt, amount: -84.99 });
  await payAndReturn(page, flow);
  await settle(page);
  expect(events(vercel, "checkout_started")).toHaveLength(1);
  expect(events(vercel, "booking_completed")).toEqual([]);
});

test.describe("with an analytics script that throws", () => {
  test.use({ analyticsThrows: true });

  test("the page and the booking still work", async ({ page, flow, vercel, baseURL }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await routeStart(page, baseURL);
    await routeFinalize(page, paidReceipt);
    await page.goto("/packages");
    await expect.poll(() => vercel.scripts.length).toBe(1);
    await payAndReturn(page, flow);
    await sentOnce(page, vercel, "booking_completed");
    expect(errors.length).toBeGreaterThan(0);
  });
});

test("the guard refuses the production host without the loopback mapping", async ({ playwright, baseURL }) => {
  const { guardBrowserContext } = await safety();
  const browser = await playwright.chromium.launch({ args: [] });
  try {
    const context = await browser.newContext();
    await expect(guardBrowserContext(context, [baseURL])).rejects.toThrow("needs the loopback mapping");
  } finally {
    await browser.close();
  }
});
