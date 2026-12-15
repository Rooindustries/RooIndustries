const {
  test: bookingTest, expect, cookieBanner, acceptCookies, declineCookies, openCookieSettings,
  settleIdle, productionHostFixtures,
} = require("./fixtures/booking-flow.cjs");
const { posthogFixtures, postHogCode, named, pageviews, arrived, closeTab, expectLeavesFollowViews } =
  require("./fixtures/posthog.cjs");
const { holdChunks } = require("./fixtures/held-routes.cjs");

const eventId = "a".repeat(40);
const desktopChrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const customer = ["visitor@example.invalid", "fixture_visitor", "Ryzen 7700", "RTX 4070"];

const test = bookingTest.extend({ ...productionHostFixtures, ...posthogFixtures });

test.use({
  javaScriptEnabled: true,
  timezoneId: "Asia/Kolkata",
  viewport: { width: 1440, height: 900 },
  reducedMotion: "reduce",
  userAgent: desktopChrome,
  actionTimeout: 10000,
  navigationTimeout: 30000,
  trace: "off",
  video: "off",
});

const journeyOf = async (page) => {
  const cookie = (await page.context().cookies()).find(({ name }) => name === "roo_attr");
  return cookie ? JSON.parse(Buffer.from(cookie.value, "base64url").toString("utf8")).journeyId : undefined;
};
const receiptJourney = "8f0c6a52-7d1e-4b3a-9c2d-1e5f6a7b8c9d";
const receiptAttribution = (fields) => {
  const touch = { capturedAt: "2026-11-01T10:00:00.000Z", landingPath: "/packages", ...fields };
  return { version: 2, journeyId: receiptJourney, firstTouch: touch, lastTouch: { ...touch } };
};
const seeDetails = async (page) => {
  await page.getByRole("button", { name: "See What's Included" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect.poll(() => dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
};
const browserNow = (page) => page.evaluate(() => Date.now());
const interactUntilReplay = (page, seen, found) => {
  let step = 0;
  return expect.poll(async () => {
    step += 1;
    await page.mouse.move(300 + (step % 6) * 60, 380 + (step % 2) * 80);
    return seen.snapshots.some(found);
  }, { timeout: 20000 }).toBe(true);
};
const fullSnapshot = (item) => item.type === 2;
const sentBetween = (seen, from, to) => [
  ...seen.events.filter((event) => Date.parse(event.timestamp) > from && Date.parse(event.timestamp) < to),
  ...seen.snapshots.filter((item) => item.timestamp > from && item.timestamp < to),
];
const sentAt = (event) => Date.parse(event.timestamp);
const since = (from) => (event) => sentAt(event) >= from;
const storedOutbox = (page) => page.evaluate(() => sessionStorage.getItem("roo-posthog-outbox"));
const outbox = async (page) => JSON.parse(await storedOutbox(page))?.map((item) => item.event) ?? null;
const confirmedBooking = {
  ok: true, status: "booked", provider: "dodo", bookingId: "fixture-posthog-booking",
  emailDispatch: { allSent: true, client: { sent: true }, owner: { sent: true } },
  emailDispatchToken: "",
  analyticsReceipt: {
    eventId, packageTitle: "Performance Vertex Overhaul", paymentType: "paid",
    provider: "dodo", amount: 84.99, currency: "USD", referralCode: "", attribution: null,
  },
};
const idleStart = (page) => page.evaluate(() => new Promise((resolve) => {
  window.requestIdleCallback(() => resolve(), { timeout: 4000 });
}));
const pastPostHogStart = async (page, seen) => {
  for (const round of ["start", "first send"]) {
    await idleStart(page);
    await expect.poll(() => seen.loading.size, { message: round }).toBe(0);
  }
};
const pickSlot = async (page, time = "10:00 AM") => {
  await page.getByRole("button", { name: /^Earliest available:/ }).click();
  await page.getByRole("button", { name: time, exact: true }).click();
};
const reserveSlot = (page) => page.getByRole("button", { name: "Next", exact: true }).last().click();
const reachPayment = async (page, time) => {
  await pickSlot(page, time);
  await reserveSlot(page);
  await page.getByRole("textbox", { name: "Discord username", exact: true }).fill("fixture_visitor");
  await page.getByRole("textbox", { name: "Booking email", exact: true }).fill("visitor@example.invalid");
  await page.getByRole("textbox", { name: "PC specifications", exact: true }).fill("Ryzen 7700 / RTX 4070");
  await page.getByRole("textbox", { name: "Main game or application", exact: true }).fill("CS2");
  await page.getByRole("button", { name: "Review before payment", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Review your booking", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue to payment", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
};
const confirmBooking = async (page, baseURL, { receipt, time } = {}) => {
  await page.getByRole("link", { name: /Book Now/ }).first().click();
  await expect(page).toHaveURL((url) => url.pathname === "/booking");
  await reachPayment(page, time);
  let finalizeRoute;
  await page.route("**/api/payment/finalize", (route) => { finalizeRoute = route; });
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(`${baseURL}/__test/checkout-handoff`);
  await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag", { waitUntil: "domcontentloaded" });
  await expect.poll(() => Boolean(finalizeRoute)).toBe(true);
  const analyticsReceipt = { ...confirmedBooking.analyticsReceipt, ...receipt };
  await finalizeRoute.fulfill({ json: { ...confirmedBooking, analyticsReceipt } });
  await expect(page).toHaveURL(`${baseURL}/payment-success`);
};
const holdPostHog = (page, { origin, loopback }) =>
  holdChunks(page, { origin, fetchOrigin: loopback }, (body) => body.includes("[PostHog.js]"));

test.describe("production host", () => {
  test("PostHog records the booking funnel without customer details", async ({ page, posthog: seen, baseURL }) => {
    test.setTimeout(180000);

    await page.goto("/packages?utm_source=launch&utm_campaign=posthog");
    await acceptCookies(page);
    await expect.poll(() => pageviews(seen)).toContain(`${baseURL}/packages`);
    const landing = named(seen, "$pageview")[0];
    expect(landing.properties.$pathname).toBe("/packages");
    expect(landing.properties.utm_source).toBe("launch");

    await page.getByRole("button", { name: "See What's Included" }).first().click();
    await expect.poll(() => named(seen, "view_item").length).toBe(1);
    const viewed = named(seen, "view_item")[0].properties;
    expect(viewed.package).toBeTruthy();
    expect(viewed.surface).toBe("packages");
    const dialog = page.getByRole("dialog", { name: viewed.package });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole("link", { name: /Book Now/ }).first().click();
    await expect(page).toHaveURL((url) => url.pathname === "/booking");
    await expect.poll(() => pageviews(seen)).toContain(`${baseURL}/booking`);
    await expect.poll(() => named(seen, "package_selected").map((event) => event.properties.package))
      .toEqual([viewed.package]);
    expect(named(seen, "package_selected")[0].properties.$current_url).toBe(`${baseURL}/packages`);

    let finalizeRoute;
    await page.route("**/api/payment/finalize", (route) => { finalizeRoute = route; });
    await reachPayment(page);
    await interactUntilReplay(page, seen, fullSnapshot);
    await settleIdle(page);
    expect(named(seen, "checkout_started")).toEqual([]);

    await page.getByRole("button", { name: "Pay your way", exact: true }).click();
    await expect(page).toHaveURL(`${baseURL}/__test/checkout-handoff`);
    await expect.poll(() => named(seen, "checkout_started").length).toBe(1);
    await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag", { waitUntil: "domcontentloaded" });
    await expect.poll(() => Boolean(finalizeRoute)).toBe(true);
    await finalizeRoute.fulfill({ json: confirmedBooking });
    await expect(page).toHaveURL(`${baseURL}/payment-success`);
    await expect.poll(() => named(seen, "booking_completed").length).toBe(1);
    await expect.poll(() => named(seen, "$identify").length).toBe(1);
    expect(named(seen, "checkout_started")).toHaveLength(1);

    const completed = named(seen, "booking_completed")[0].properties;
    expect(completed).toMatchObject({
      event_id: eventId, payment_type: "paid", payment_provider: "dodo", amount: 84.99, currency: "USD",
    });
    expect(completed.distinct_id).toBe(eventId);
    const identify = named(seen, "$identify")[0];
    expect(identify.properties.distinct_id).toBe(eventId);

    const journeyId = await journeyOf(page);
    expect(identify.properties.$anon_distinct_id).toBe(journeyId);
    const anonymous = seen.events.filter((event) => event.properties.distinct_id !== eventId);
    expect(new Set(anonymous.map((event) => event.properties.distinct_id))).toEqual(new Set([journeyId]));

    for (const event of seen.events) {
      const url = event.properties.$current_url;
      expect(url.startsWith(`${baseURL}/`), url).toBe(true);
      expect(url).not.toMatch(/[?#]/);
    }
    expect(seen.posthogHosts).toEqual([]);
    const sent = JSON.stringify([seen.events, seen.snapshots]);
    for (const value of customer) expect(sent).not.toContain(value);
    const replay = JSON.stringify(seen.snapshots);
    expect(seen.snapshots.filter((item) => item.type === 3 && item.data.adds?.length).length).toBeGreaterThan(0);
    expect(replay).toContain(`${baseURL}/packages`);
    expect(replay).not.toContain("Review your booking");
    expect(replay).not.toContain("utm_source");

    const stored = await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)]);
    expect(stored.filter((key) => /^(ph_|__ph)/.test(key))).toEqual([]);
    expect((await page.context().cookies()).filter((cookie) => cookie.name.startsWith("ph_"))).toEqual([]);
  });

  test("a private landing waits, then starts with the journey after in-app navigation", async ({
    page, posthog: seen, baseURL,
  }) => {
    await page.goto("/referrals/login");
    await expect(page.locator("main")).toBeVisible();
    await acceptCookies(page);
    await pastPostHogStart(page, seen);
    expect(seen.requests).toEqual([]);
    expect(seen.posthogHosts).toEqual([]);

    await page.getByRole("link", { name: "Packages", exact: true }).first().click();
    await expect(page).not.toHaveURL(`${baseURL}/referrals/login`);
    const pathname = new URL(page.url()).pathname;
    await expect.poll(() => pageviews(seen)).toEqual([`${baseURL}${pathname}`]);
    const journeyId = await journeyOf(page);
    expect(new Set(seen.events.map((event) => event.properties.distinct_id))).toEqual(new Set([journeyId]));
    expect(seen.posthogHosts).toEqual([]);
  });

  test("page leaves follow page views during navigation and tab close", async ({ page, posthog: seen }) => {
    await page.goto("/packages");
    await acceptCookies(page);
    await expect.poll(async () => (await arrived(seen, "$pageview")).map((event) => event.properties.$pathname))
      .toEqual(["/packages"]);
    await page.goto("/about");
    await expect.poll(async () => (await arrived(seen, "$pageview")).map((event) => event.properties.$pathname))
      .toEqual(["/packages", "/about"]);
    await expect.poll(async () => (await arrived(seen, "$pageleave"))
      .map((event) => event.properties.$prev_pageview_pathname)).toContain("/packages");
    await closeTab(page);
    await expect.poll(async () => (await arrived(seen, "$pageleave"))
      .map((event) => event.properties.$prev_pageview_pathname)).toContain("/about");
    expectLeavesFollowViews(seen);
    expect(seen.posthogHosts).toEqual([]);
  });

  test("replay records nothing from a private page visited in the app", async ({ page, posthog: seen, baseURL }) => {
    await page.goto("/packages");
    await acceptCookies(page);
    await expect.poll(() => seen.requests.some((pathname) => pathname.startsWith("/ingest/static/")), {
      timeout: 20000,
    }).toBe(true);
    await interactUntilReplay(page, seen, fullSnapshot);

    await page.getByRole("button", { name: "Referrals", exact: true }).click();
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();
    await expect(page.locator("#ref-login-identifier")).toBeVisible();
    await page.waitForTimeout(500);
    const finalBack = await browserNow(page);
    await page.goBack();
    await expect(page).toHaveURL(`${baseURL}/packages`);
    const returned = await browserNow(page);
    await interactUntilReplay(page, seen, (item) => item.timestamp > returned + 3000);

    expect(JSON.stringify(seen.snapshots)).not.toContain("ref-login-identifier");
    expect(seen.snapshots.some((item) => item.type === 2 && item.timestamp >= finalBack)).toBe(true);
    expect(seen.events.filter((event) => !event.properties.$current_url.startsWith(`${baseURL}/packages`)))
      .toEqual([]);
  });

  test("checkout_started survives the redirect to the provider before PostHog has started", async ({
    page, posthog: seen, baseURL, productionHost,
  }) => {
    test.setTimeout(180000);
    const hold = await holdPostHog(page, productionHost);
    await page.goto("/packages");
    await acceptCookies(page);
    await page.getByRole("link", { name: /Book Now/ }).first().click();
    await expect(page).toHaveURL((url) => url.pathname === "/booking");
    await reachPayment(page);
    const paymentPath = new URL(page.url()).pathname;
    const clickedAt = await browserNow(page);
    await page.getByRole("button", { name: "Pay your way", exact: true }).click();
    await expect(page).toHaveURL(`${baseURL}/__test/checkout-handoff`);
    const leftAt = await browserNow(page);
    expect(hold.held).toBe(true);
    expect(seen.events).toEqual([]);
    hold.release();

    const returnedAt = await browserNow(page);
    await page.goto("/packages");
    await expect.poll(() => named(seen, "checkout_started").length).toBe(1);
    const started = named(seen, "checkout_started")[0];
    expect(started.properties.$current_url).toBe(`${baseURL}${paymentPath}`);
    expect(sentAt(started)).toBeGreaterThanOrEqual(clickedAt);
    expect(sentAt(started)).toBeLessThanOrEqual(leftAt);
    await expect.poll(() => pageviews(seen, since(returnedAt))).toEqual([`${baseURL}/packages`]);
    expect(named(seen, "checkout_started")).toHaveLength(1);
    expect(await outbox(page)).toBeNull();
  });
});

test.describe("cookie choice", () => {
  for (const choice of ["no choice", "Decline"]) {
    test(`${choice} sends nothing and downloads no PostHog code until Accept`, async ({
      page, posthog: seen, baseURL,
    }) => {
      await page.goto("/packages");
      await expect(cookieBanner(page)).toBeVisible();
      if (choice === "Decline") await declineCookies(page);
      await seeDetails(page);
      await pastPostHogStart(page, seen);
      expect(await postHogCode(seen)).toEqual([]);
      expect(seen.requests).toEqual([]);

      if (choice === "Decline") await openCookieSettings(page);
      await acceptCookies(page);
      await expect.poll(() => pageviews(seen)).toEqual([`${baseURL}/packages`]);
      expect((await postHogCode(seen)).length).toBeGreaterThan(0);
      await seeDetails(page);
      await expect.poll(() => named(seen, "view_item").length).toBe(1);
      await settleIdle(page);
      expect(named(seen, "view_item")).toHaveLength(1);
      expect(seen.posthogHosts).toEqual([]);
    });
  }

  test("Decline after Accept stops capture and replay until the next Accept", async ({
    page, posthog: seen, baseURL,
  }) => {
    await page.goto("/packages");
    await acceptCookies(page);
    await expect.poll(() => pageviews(seen)).toEqual([`${baseURL}/packages`]);
    await interactUntilReplay(page, seen, fullSnapshot);

    await openCookieSettings(page);
    await declineCookies(page);
    await expect(cookieBanner(page)).toBeHidden();
    const declinedAt = await browserNow(page);
    await seeDetails(page);
    for (let step = 0; step < 4; step += 1) await page.mouse.move(300 + step * 80, 420);
    await settleIdle(page);

    const acceptedAt = await browserNow(page);
    await openCookieSettings(page);
    await acceptCookies(page);
    await seeDetails(page);
    await expect.poll(() => named(seen, "view_item").length).toBe(1);
    await interactUntilReplay(page, seen, (item) => item.timestamp > acceptedAt);
    expect(sentBetween(seen, declinedAt, acceptedAt)).toEqual([]);
    expect(Date.parse(named(seen, "view_item")[0].timestamp)).toBeGreaterThan(acceptedAt);
  });

  test("Decline in another tab clears this tab's waiting list and its next event", async ({
    page, context, posthog: seen, baseURL, productionHost,
  }) => {
    const hold = await holdPostHog(page, productionHost);
    const here = () => seen.events.filter((event) => event.properties.$current_url === `${baseURL}/packages`);
    await page.goto("/packages");
    await acceptCookies(page);
    await expect.poll(() => outbox(page)).toEqual(["$pageview"]);
    const other = await context.newPage();
    await other.goto("/about", { waitUntil: "domcontentloaded" });
    await openCookieSettings(other);
    await declineCookies(other);
    await expect.poll(() => outbox(page)).toBeNull();
    await seeDetails(page);
    expect(await outbox(page)).toBeNull();
    hold.release();

    const acceptedAt = await browserNow(page);
    await openCookieSettings(other);
    await acceptCookies(other);
    await expect.poll(() => here().map((event) => event.event)).toEqual(["$pageview"]);
    expect(sentAt(here()[0])).toBeGreaterThan(acceptedAt);
    await other.close();
  });
});

test.describe("waiting list", () => {
  test("a creator code from the link is never stored, and reaches PostHog with the visit and the booking", async ({
    page, posthog: seen, baseURL, productionHost,
  }) => {
    test.setTimeout(180000);
    const hold = await holdPostHog(page, productionHost);
    await page.goto("/packages?ref=creatorref");
    await acceptCookies(page);
    await seeDetails(page);
    await expect.poll(() => outbox(page)).toEqual(["$pageview", "view_item"]);
    expect(await storedOutbox(page)).not.toContain("creatorref");
    const attribution = receiptAttribution({ creatorCode: "creatorref" });
    await confirmBooking(page, baseURL, { receipt: { referralCode: "typedcode", attribution } });
    await expect.poll(() => outbox(page)).toContain("booking_completed");

    hold.release();
    await expect.poll(() => named(seen, "booking_completed").length).toBe(1);
    expect(named(seen, "view_item")[0].properties).toMatchObject({ creator_code: "creatorref" });
    expect(named(seen, "booking_completed")[0].properties)
      .toMatchObject({ creator_code: "creatorref", referral_code: "typedcode", event_id: eventId });
  });
});
