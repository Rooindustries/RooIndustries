const { test, expect, checkoutTotal, expectConfirmedTotal } = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata" });

const providers = {
  dodo: { enabled: true, mode: "test" },
  razorpay: { enabled: true, mode: "test" },
  paypal: { enabled: false, mode: "disabled" },
};

const stubRazorpay = (page) =>
  page.route("https://checkout.razorpay.com/v1/checkout.js", (route) => route.fulfill({
    contentType: "application/javascript",
    body: "window.Razorpay = function () { return { open() {}, on() {} }; };",
  }));

test("while one payment method is starting checkout, another method and code edits stay locked", async ({
  page, flow,
}) => {
  await stubRazorpay(page);
  await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers } }));
  await page.route("**/api/payment/quote", (route) => {
    const couponCode = route.request().postDataJSON()?.couponCode || "";
    const discount = couponCode === "save10" ? 8.5 : 0;
    return route.fulfill({
      json: {
        ok: true, quoteFingerprint: `fixture-quote-${couponCode || "none"}`, providers,
        quote: { grossAmount: 84.99, netAmount: Number((84.99 - discount).toFixed(2)), isFree: false },
      },
    });
  });
  await page.route("**/api/ref/validateCoupon?code=save10*", (route) => route.fulfill({
    json: { ok: true, coupon: { code: "save10", discountType: "percent", discountPercent: 10, canCombineWithReferral: true } },
  }));
  let releaseStart;
  const startGate = new Promise((resolve) => { releaseStart = resolve; });
  const starts = [];
  await page.route("**/api/payment/start", async (route) => {
    const body = route.request().postDataJSON();
    starts.push({ provider: body?.provider || "unknown", quoteFingerprint: body?.quoteFingerprint || "" });
    await startGate;
    await route.fallback();
  });

  await flow.review();
  await flow.payment();
  const coupon = page.locator("#payment-coupon-code");
  const couponApply = coupon.locator("..").getByRole("button", { name: /^(Apply|Checking\.\.\.)$/ });
  const referral = page.locator("#payment-referral-code");
  await coupon.fill("save10");
  await couponApply.click();
  const removeCoupon = page.getByRole("button", { name: "Remove coupon", exact: true });
  await expect(removeCoupon).toBeVisible();

  const razorpay = page.getByRole("button", { name: "Pay with Razorpay", exact: true });
  await expect(razorpay).toBeEnabled();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);

  await expect(coupon).toBeDisabled();
  await expect(removeCoupon).toBeDisabled();
  await expect(referral).toBeDisabled();
  await expect(razorpay).toBeDisabled();
  await razorpay.click({ force: true });
  await page.waitForTimeout(300);
  expect(starts).toEqual([{ provider: "dodo", quoteFingerprint: "fixture-quote-save10" }]);

  releaseStart();
  await expect(page).toHaveURL(/checkout-handoff$/);
  expect(starts).toEqual([{ provider: "dodo", quoteFingerprint: "fixture-quote-save10" }]);
});

test("a failed checkout start re-enables code edits and payment methods for retry", async ({ page, flow }) => {
  await stubRazorpay(page);
  await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers } }));
  await page.route("**/api/payment/quote", (route) => route.fulfill({
    json: {
      ok: true, quoteFingerprint: `fixture-quote-${route.request().postDataJSON()?.couponCode || "none"}`, providers,
      quote: { grossAmount: 84.99, netAmount: 84.99, isFree: false },
    },
  }));
  await page.route("**/api/ref/validateCoupon?code=save20*", (route) => route.fulfill({
    json: { ok: true, coupon: { code: "save20", discountType: "percent", discountPercent: 20, canCombineWithReferral: true } },
  }));
  let releaseFirst;
  const starts = [];
  await page.route("**/api/payment/start", async (route) => {
    const body = route.request().postDataJSON();
    starts.push({ provider: body?.provider || "unknown", quoteFingerprint: body?.quoteFingerprint || "" });
    if (starts.length === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return route.fulfill({ status: 409, json: { ok: false, code: "quote_fingerprint_mismatch", error: "The price changed." } });
    }
    return route.fallback();
  });

  await flow.review();
  await flow.payment();
  const coupon = page.locator("#payment-coupon-code");
  const couponApply = coupon.locator("..").getByRole("button", { name: "Apply", exact: true });
  const razorpay = page.getByRole("button", { name: "Pay with Razorpay", exact: true });
  await expect(razorpay).toBeEnabled();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  await expect(razorpay).toBeDisabled();

  releaseFirst();
  await expect(page.getByText("The price changed. Review the updated total and click again.", { exact: true })).toBeVisible();
  await expect(razorpay).toBeEnabled();
  await expect(coupon).toBeEnabled();

  await coupon.fill("save20");
  await couponApply.click();
  await expect(page.getByRole("button", { name: "Remove coupon", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(/checkout-handoff$/);
  expect(starts).toEqual([
    { provider: "dodo", quoteFingerprint: "fixture-quote-none" },
    { provider: "dodo", quoteFingerprint: "fixture-quote-save20" },
  ]);
});

test("after a conflict saves a claimed session, Change payment method releases and lets a coupon apply", async ({
  page, flow,
}) => {
  await stubRazorpay(page);
  await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers } }));
  await page.route("**/api/ref/validateCoupon?code=save20*", (route) => route.fulfill({
    json: { ok: true, coupon: { code: "save20", discountType: "percent", discountPercent: 20, canCombineWithReferral: true } },
  }));
  await page.route("**/api/payment/quote", (route) => {
    const hasSave20 = route.request().postDataJSON()?.couponCode === "save20";
    return route.fulfill({
      json: {
        ok: true, quoteFingerprint: hasSave20 ? "fixture-quote-save20" : "fixture-quote-none", providers,
        quote: {
          grossAmount: 84.99, netAmount: hasSave20 ? 67.99 : 84.99, isFree: false,
          couponDiscountAmount: hasSave20 ? 17 : 0, couponDiscountPercent: hasSave20 ? 20 : 0,
        },
      },
    });
  });
  const expiry = new Date(Date.now() + 20 * 60_000).toISOString();
  let holdId = "";
  let claimed = true;
  let cancelAuth = "";
  const submitted = [];
  await page.route("**/api/payment/start", (route) => {
    const body = route.request().postDataJSON();
    holdId = body.bookingPayload.slotHoldId;
    submitted.push({ token: body.bookingPayload.slotHoldToken, fp: body.quoteFingerprint });
    if (claimed) {
      return route.fulfill({
        status: 409,
        json: {
          ok: false, code: "payment_quote_already_claimed",
          error: "This reservation is already bound to a different quote.",
          claimedSession: {
            provider: "dodo", status: "started", paymentAccessToken: "dodo-claimed-pat",
            providerPayload: { orderId: "cks_claimed", checkoutUrl: "/__test/checkout-handoff", taxInclusive: false },
            quote: { grossAmount: 84.99, netAmount: 84.99, isFree: false, couponDiscountAmount: 0, couponDiscountPercent: 0 },
            quoteFingerprint: "fixture-quote-none", sessionExpiresAt: expiry,
            refreshedHold: { slotHoldId: holdId, slotHoldToken: "claimed-start-hold-token", slotHoldExpiresAt: expiry, phase: "payment_pending" },
            referralCode: "", couponCode: "",
          },
        },
      });
    }
    return route.fulfill({
      status: body.bookingPayload.slotHoldToken === "released-hold-token" ? 200 : 403,
      json: {
        ok: true, status: "started", checkoutCreated: true, paymentAccessToken: "dodo-after-release",
        sessionExpiresAt: expiry, quoteFingerprint: body.quoteFingerprint,
        providerPayload: { orderId: "cks_after_release", checkoutUrl: "/__test/checkout-handoff", taxInclusive: false },
        refreshedHold: { slotHoldId: holdId, slotHoldToken: "after-release-hold-token", slotHoldExpiresAt: expiry, phase: "payment_pending" },
      },
    });
  });
  await page.route("**/api/payment/cancel", (route) => {
    cancelAuth = route.request().headers().authorization || "";
    claimed = false;
    return route.fulfill({
      json: {
        ok: true, status: "abandoned", cancelled: true, terminalOutcomeComplete: true,
        refreshedHold: { slotHoldId: holdId, slotHoldToken: "released-hold-token", slotHoldExpiresAt: expiry, phase: "holding" },
      },
    });
  });

  await flow.review();
  await flow.payment();
  const coupon = page.locator("#payment-coupon-code");
  await coupon.fill("save20");
  await coupon.locator("..").getByRole("button", { name: "Apply", exact: true }).click();
  await expectConfirmedTotal(page, "$67.99");

  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  const changeMethod = page.getByRole("button", { name: "Change payment method", exact: true });
  await expect(changeMethod).toBeVisible();
  await expect(checkoutTotal(page)).toHaveText("$84.99 USD");

  await changeMethod.click();
  await expect(page.getByText("Payment method released. Choose a payment method below.")).toBeVisible();
  expect(cancelAuth).toBe("Bearer dodo-claimed-pat");

  await coupon.fill("save20");
  await coupon.locator("..").getByRole("button", { name: "Apply", exact: true }).click();
  await expectConfirmedTotal(page, "$67.99");
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(/checkout-handoff$/);
  expect(submitted.at(-1)).toEqual({ token: "released-hold-token", fp: "fixture-quote-save20" });
});

test("Dodo Resume checkout picks up ready checkout URL and restores refreshedHold on 200 abandoned", async ({
  page, flow,
}) => {
  await stubRazorpay(page);
  await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers } }));
  await page.route("**/api/payment/quote", (route) => route.fulfill({
    json: {
      ok: true, quoteFingerprint: "fixture-quote", providers,
      quote: { grossAmount: 84.99, netAmount: 84.99, isFree: false },
    },
  }));
  const expiry = new Date(Date.now() + 20 * 60_000).toISOString();
  let holdId = "";
  let startCount = 0;
  let resumedStartToken = "";
  await page.route("**/api/payment/start", (route) => {
    const body = route.request().postDataJSON();
    startCount += 1;
    if (startCount === 1) {
      holdId = body.bookingPayload.slotHoldId;
      return route.fulfill({
        status: 409,
        json: {
          ok: false, code: "payment_quote_already_claimed",
          error: "This reservation is already bound to a different quote.",
          claimedSession: {
            provider: "dodo", status: "started", paymentAccessToken: "dodo-two-tab-pat",
            providerPayload: { orderId: "cs_dodo_tab_1", checkoutUrl: "/__test/checkout-handoff" },
            quote: { grossAmount: 84.99, netAmount: 84.99, isFree: false },
            quoteFingerprint: "fixture-quote", sessionExpiresAt: expiry,
            refreshedHold: { slotHoldId: holdId, slotHoldToken: "dodo-tab-old-hold", slotHoldExpiresAt: expiry, phase: "payment_pending" },
            referralCode: "", couponCode: "",
          },
        },
      });
    }
    resumedStartToken = String(body?.bookingPayload?.slotHoldToken || "");
    return route.fulfill({
      json: {
        ok: true, status: "started", provider: "dodo", paymentAccessToken: "dodo-two-tab-fresh-pat",
        providerPayload: { orderId: "cs_dodo_tab_2", checkoutUrl: "/__test/checkout-handoff" },
        quote: { grossAmount: 84.99, netAmount: 84.99, isFree: false },
        quoteFingerprint: "fixture-quote", sessionExpiresAt: expiry,
        refreshedHold: { slotHoldId: holdId, slotHoldToken: "dodo-tab-fresh-hold", slotHoldExpiresAt: expiry, phase: "payment_pending" },
      },
    });
  });
  await page.route("**/api/payment/status", (route) => route.fulfill({
    json: {
      ok: true, status: "abandoned", provider: "dodo", terminalOutcomeComplete: true,
      refreshedHold: { slotHoldId: holdId, slotHoldToken: "dodo-tab-replacement-hold", slotHoldExpiresAt: expiry, phase: "holding" },
    },
  }));

  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  const resumeBtn = page.getByRole("button", { name: "Resume checkout", exact: true });
  await expect(resumeBtn).toBeVisible();

  await resumeBtn.click();
  await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
  expect(resumedStartToken).toBe("dodo-tab-replacement-hold");
});
