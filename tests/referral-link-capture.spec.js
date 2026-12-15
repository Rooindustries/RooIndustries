const fs = require("node:fs");
const path = require("node:path");
const {
  test, expect, expectConfirmedTotal, cookieBanner, acceptCookies, settleIdle,
} = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", viewport: { width: 390, height: 844 } });

const storedReferral = (page) => page.evaluate(() => sessionStorage.getItem("referral_session"));
const storedAttribution = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("sales_attribution")));
const settle = async (page) => {
  await page.waitForLoadState("networkidle");
  await settleIdle(page);
};
const AD_COOKIES = ["roo_attr", "roo_attr_last"];
const adCookies = async (page) => (await page.context().cookies()).filter(({ name }) => AD_COOKIES.includes(name));
const decodeCookie = (cookie) => JSON.parse(Buffer.from(cookie.value, "base64url").toString("utf8"));
const cookieAttribution = async (page) => {
  const cookies = await adCookies(page);
  const [first, last] = AD_COOKIES.map((name) => cookies.find((cookie) => cookie.name === name));
  if (!first || !last) return null;
  const stored = decodeCookie(first);
  const { journeyId, lastTouch, ...rest } = decodeCookie(last);
  expect(stored.lastTouch).toBeUndefined();
  expect(rest).toEqual({});
  expect(journeyId).toBe(stored.journeyId);
  return { ...stored, lastTouch };
};
const readRefCookie = async (page) => {
  const cookie = (await page.context().cookies()).find(({ name }) => name === "roo_ref");
  return cookie ? { cookie, entry: JSON.parse(decodeURIComponent(cookie.value)) } : null;
};
const withoutTime = ({ capturedAt, ...touch }) => {
  expect(Number.isFinite(Date.parse(capturedAt))).toBe(true);
  return touch;
};

const firstLanding = {
  utm_source: "meta.ads", utm_medium: "paid social", utm_campaign: "spring sale", utm_content: "ad+1",
  utm_term: "2026", fbclid: "IwAR.fixture_1", gclid: "Cj0K.fixture-2", ref: "friend",
};
const firstTouch = {
  landingPath: "/", creatorCode: "friend", source: "meta.ads", medium: "paid social", campaign: "spring sale",
  content: "ad+1", term: "2026", fbclid: "IwAR.fixture_1", gclid: "Cj0K.fixture-2",
};
const secondTouch = { landingPath: "/packages", creatorCode: "friend", source: "newsletter", campaign: "winter.deal" };

for (const landing of ["/?ref=friend", "/reviews?ref=friend"]) {
  test(`a creator link to ${landing.split("?")[0]} keeps the code for a booking started elsewhere`, async ({
    page, flow,
  }) => {
    await page.goto(landing);
    await expect.poll(() => storedReferral(page)).toBe("friend");
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await flow.review();
    await expect(page.getByRole("button", { name: "Remove referral code friend", exact: true })).toBeVisible();
  });
}

test("a referral removed in the booking dialog stays removed", async ({ page, flow }) => {
  await page.goto("/booking?ref=friend");
  await page.getByRole("button", { name: /^Earliest available:/ }).click();
  await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).last().click();
  await flow.details();
  await page.getByRole("button", { name: "Review before payment", exact: true }).click();
  await page.getByRole("button", { name: "Remove referral code friend", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove referral code friend", exact: true })).toHaveCount(0);
  await expect.poll(() => storedReferral(page)).toBeNull();
});

test("an ad landing keeps first and last touch through checkout, in a cookie only after consent", async ({
  page, flow,
}) => {
  await page.goto(`/?${new URLSearchParams(firstLanding)}`);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("sales_attribution"))).not.toBeNull();
  const landing = JSON.parse(await page.evaluate(() => sessionStorage.getItem("sales_attribution")));
  expect(landing.version).toBe(2);
  expect(withoutTime(landing.firstTouch)).toEqual(firstTouch);
  expect(withoutTime(landing.lastTouch)).toEqual(firstTouch);
  expect(await adCookies(page)).toEqual([]);

  await acceptCookies(page);
  await expect.poll(() => cookieAttribution(page)).not.toBeNull();
  for (const cookie of await adCookies(page)) {
    expect(Math.abs(cookie.expires - (Date.now() / 1000 + 90 * 86400))).toBeLessThan(300);
    expect(cookie.sameSite).toBe("Lax");
    expect(cookie.path).toBe("/");
  }
  expect(await cookieAttribution(page)).toEqual(landing);
  expect(await page.evaluate(() => sessionStorage.getItem("sales_attribution"))).toBeNull();

  await page.goto("/packages?utm_source=newsletter&utm_campaign=winter.deal");
  await expect.poll(async () => (await cookieAttribution(page)).lastTouch.source).toBe("newsletter");
  const relanded = await cookieAttribution(page);
  expect(relanded.journeyId).toBe(landing.journeyId);
  expect(relanded.firstTouch).toEqual(landing.firstTouch);
  expect(withoutTime(relanded.lastTouch)).toEqual(secondTouch);

  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Checkout handoff", exact: true })).toBeVisible();
  const [start] = flow.startBodies();
  const { ref, ...startWithoutRef } = start.bookingPayload.salesAttribution;
  expect(startWithoutRef).toEqual(relanded);
  expect(withoutTime(ref)).toEqual({ source: "friend" });
});

test("attribution keeps only safe labels and skips pages outside the sales journey", async ({ page }) => {
  for (const route of ["/meet-the-team", "/tourney"]) {
    await page.goto(`${route}?utm_source=meta&email=private@example.invalid`);
    await settle(page);
    expect(await storedAttribution(page)).toBeNull();
  }
  const unsafe = new URLSearchParams({
    utm_source: "buyer@example.invalid", utm_campaign: "https://example.invalid/?token=secret",
    utm_content: "Alice Customer", fbclid: "bad id!", ref: "winton",
  });
  await page.goto(`/?${unsafe}`);
  await expect.poll(() => storedAttribution(page)).not.toBeNull();
  const landing = await storedAttribution(page);
  expect(withoutTime(landing.lastTouch))
    .toEqual({ landingPath: "/", creatorCode: "winton", content: "Alice Customer" });
  expect(JSON.stringify(landing)).not.toMatch(/example\.invalid|token|bad id/);
});

test("inline head capture script matches public/ref-capture.js and captures roo_ref without API traffic", async ({
  page, flow,
}) => {
  const scriptFile = fs.readFileSync(path.join(process.cwd(), "public/ref-capture.js"), "utf8");
  expect(scriptFile).not.toMatch(/\bfetch\s*\(/);

  for (const route of ["/?ref=gads-max", "/packages?ref=chatgpt-ads", "/reviews?ref=friend"]) {
    await page.goto("/robots.txt");
    await page.context().clearCookies();
    await page.evaluate(() => localStorage.removeItem("roo_ref"));
    await page.goto(route);
    const inlineScripts = await page.locator("head script").evaluateAll((nodes) => nodes.map((n) => n.textContent || ""));
    expect(inlineScripts).toContain(scriptFile);
    const stored = await readRefCookie(page);
    expect(stored?.entry?.source).toBe(new URLSearchParams(route.split("?")[1]).get("ref"));
    expect(stored.cookie.path).toBe("/");
    expect(stored.cookie.sameSite).toBe("Lax");
  }
  expect(flow.state.calls.filter((c) => c.path.includes("/api/ref/"))).toEqual([]);

  await page.goto("/robots.txt");
  await page.context().clearCookies();
  await page.evaluate(() => localStorage.removeItem("roo_ref"));
  await page.goto("/admin?ref=gads-max");
  expect(await readRefCookie(page)).toBeNull();
});

test("ad-only visit captures roo_ref synchronously without creatorCode or discount validation and reaches checkout", async ({
  page, flow,
}) => {
  await page.goto("/?ref=gads-max");
  const refData = await readRefCookie(page);
  expect(withoutTime(refData.entry)).toEqual({ source: "gads-max" });
  expect(await storedReferral(page)).toBeNull();
  await expect.poll(() => storedAttribution(page)).not.toBeNull();
  expect((await storedAttribution(page)).firstTouch.creatorCode).toBeUndefined();

  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Checkout handoff", exact: true })).toBeVisible();
  expect(flow.state.calls.filter((c) => c.path.includes("validateReferral") || c.path.includes("validateCoupon"))).toEqual([]);
  const [start] = flow.startBodies();
  expect(start.bookingPayload.salesAttribution.ref).toEqual(refData.entry);
  expect(start.bookingPayload.salesAttribution.firstTouch.creatorCode).toBeUndefined();
});

test("non-sales routes capture roo_ref under declined and accepted consent without overriding saved referral", async ({
  page,
}) => {
  await page.goto("/meet-the-team?ref=gads-max");
  await cookieBanner(page).getByRole("button", { name: "Decline", exact: true }).click();
  await expect(cookieBanner(page)).toBeHidden();
  expect((await readRefCookie(page))?.entry?.source).toBe("gads-max");
  expect(await storedAttribution(page)).toBeNull();

  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await page.goto("/tourney?ref=chatgpt-ads");
  await cookieBanner(page).getByRole("button", { name: "Accept", exact: true }).click();
  await expect(cookieBanner(page)).toBeHidden();
  expect((await readRefCookie(page))?.entry?.source).toBe("chatgpt-ads");

  await page.goto("/?ref=friend");
  await expect.poll(() => storedReferral(page)).toBe("friend");
  await page.goto("/booking?ref=gads-max");
  expect(await storedReferral(page)).toBe("friend");
});

test("booking draft referral takes precedence over URL ref and stays isolated per package", async ({ page, flow }) => {
  await page.goto("/robots.txt");
  await page.evaluate(() => {
    sessionStorage.clear();
    sessionStorage.setItem(
      "booking_draft",
      JSON.stringify({
        lastTitle: "Performance Vertex Overhaul",
        packages: {
          "Performance Vertex Overhaul": {
            selectedPackage: { title: "Performance Vertex Overhaul", price: "$84.99", tag: "Popular" },
            checkoutCodes: { referral: { code: "friend" }, coupon: null, dismissedReferralCode: "" },
          },
        },
      }),
    );
  });
  await page.goto("/booking?package=overhaul&ref=otherref");
  await expect(page.evaluate(() => sessionStorage.getItem("referral_session"))).resolves.toBeNull();
  await expect(page).not.toHaveURL(/ref=otherref/);

  await flow.review("/booking?package=essentials");
  await expect(page.getByRole("button", { name: /Remove referral code/i })).toHaveCount(0);
  await expect(page.evaluate(() => sessionStorage.getItem("referral_session"))).resolves.toBeNull();
});

test("unavailable referral lookup keeps code for retry and invalid lookup clears it", async ({ page, flow }) => {
  const futureExpiry = new Date(Date.now() + 20 * 60 * 1000).toISOString();
  const baseCheckout = {
    packageTitle: "Performance Vertex Overhaul", packagePrice: "$84.99",
    email: "visitor@example.invalid", discord: "fixture_visitor", specs: "pc", mainGame: "CS2",
    localTimeZone: "Asia/Kolkata", startTimeUTC: `${flow.state.slots[0].date}T04:30:00.000Z`,
    displayDate: flow.state.slots[0].date, displayTime: "10:00 AM",
    slotHoldId: "fixture-hold-hyd", slotHoldToken: "fixture-token-hyd", slotHoldExpiresAt: futureExpiry,
  };
  let refMode = "valid";
  await page.route("**/api/ref/validateReferral*", (route) => {
    const code = new URL(route.request().url()).searchParams.get("code") || "";
    if (refMode === "unavailable") return route.fulfill({ status: 503, json: { ok: false, reason: "unavailable" } });
    if (refMode === "valid" && code.toLowerCase() === "friend") {
      return route.fulfill({
        json: { ok: true, active: true, eligible: true, referral: { code: "friend", currentDiscountPercent: 10 } },
      });
    }
    return route.fulfill({ json: { ok: false, reason: "not_found" } });
  });
  await page.route("**/api/payment/quote", (route) => {
    const body = route.request().postDataJSON() || {};
    const netAmount = body.referralCode === "friend" ? 76.49 : 84.99;
    return route.fulfill({
      json: {
        ok: true, quoteFingerprint: "fp-hyd",
        providers: { dodo: { enabled: true, mode: "test" }, razorpay: { enabled: false }, paypal: { enabled: false } },
        quote: {
          grossAmount: 84.99, netAmount, isFree: false,
          couponDiscountAmount: 0, referralDiscountAmount: body.referralCode === "friend" ? 8.5 : 0,
        },
      },
    });
  });

  await page.goto("/robots.txt");
  await page.evaluate((state) => {
    sessionStorage.clear();
    sessionStorage.setItem("checkout_booking_state", JSON.stringify({ ...state, referralCode: "friend" }));
    sessionStorage.setItem("referral_session", "friend");
    sessionStorage.setItem("my_slot_hold", JSON.stringify({
      holdId: state.slotHoldId, holdToken: state.slotHoldToken, expiresAt: state.slotHoldExpiresAt,
      startTimeUTC: state.startTimeUTC, packageTitle: state.packageTitle, phase: "holding",
    }));
  }, baseCheckout);
  await page.goto("/payment");
  await expect(page.locator("#payment-referral-code")).toHaveValue("friend");
  await expectConfirmedTotal(page, "$76.49");

  refMode = "unavailable";
  await page.locator("#payment-referral-code").locator("..").getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByText("Code validation is temporarily unavailable. Try again or continue without this code."),
  ).toBeVisible();
  await expect(page.locator("#payment-referral-code")).toHaveValue("friend");
  await expect(page.evaluate(() => sessionStorage.getItem("referral_session"))).resolves.toBe("friend");

  refMode = "invalid";
  await page.locator("#payment-referral-code").locator("..").getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Invalid or inactive referral code.")).toBeVisible();
  await expect(page.evaluate(() => sessionStorage.getItem("referral_session"))).resolves.toBeNull();
});
