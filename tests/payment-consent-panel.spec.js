const { test, expect, checkoutTotal } = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata" });

const makePaymentToken = (id) =>
  `${Buffer.from(JSON.stringify({ paymentRecordId: id, provider: "dodo", purpose: "payment-session" })).toString("base64url")}.sig`;

test("tightened quote ceiling persists across reload and requires explicit accept before launching", async ({
  page, flow,
}) => {
  let quoteNet = 80;
  let startCount = 0;

  await flow.review();
  await flow.payment();

  await page.route("**/api/payment/quote", (route) =>
    route.fulfill({
      json: {
        ok: true,
        currency: "USD",
        quoteFingerprint: `fp-${quoteNet}`,
        providers: { dodo: { enabled: true, mode: "test", currency: "USD" }, razorpay: { enabled: false, mode: "disabled", currency: "USD" }, paypal: { enabled: false, mode: "disabled", currency: "USD" } },
        quote: { currency: "USD", grossAmount: 100, netAmount: quoteNet, isFree: false, couponDiscountAmount: 100 - quoteNet, referralDiscountAmount: 0 },
      },
    }),
  );
  await page.route("**/api/payment/start", (route) => {
    startCount += 1;
    return route.fulfill({
      json: {
        ok: true,
        status: "started",
        paymentAccessToken: makePaymentToken("pr-cons-1"),
        providerOrderReady: true,
        providerPayload: { orderId: "ord-cons-1", checkoutUrl: `${new URL(route.request().url()).origin}/__test/checkout-handoff`, dodoReturnTag: "tag-cons-1" },
        quote: { currency: "USD", grossAmount: 100, netAmount: quoteNet, isFree: false },
        quoteFingerprint: `fp-${quoteNet}`,
      },
    });
  });

  await page.evaluate(() => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const nextB = { ...checkout, packagePrice: "$100.00", expectedClientTotal: 100, expectedClientCurrency: "USD", acceptedQuoteTotal: 100, acceptedQuoteCurrency: "USD" };
    sessionStorage.setItem("checkout_booking_state", JSON.stringify(nextB));
    window.history.replaceState({ usr: { bookingData: nextB } }, "", "/payment");
  });

  await page.reload();
  await expect(checkoutTotal(page)).toHaveText("$80.00 USD");
  const tightened = await page.evaluate(() => JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}"));
  expect(tightened.acceptedQuoteTotal).toBe(80);
  expect(tightened.expectedClientTotal).toBe(100);

  quoteNet = 95;
  await page.reload();
  const acceptBtn = page.getByRole("button", { name: "Accept updated price", exact: true });
  await expect(acceptBtn).toBeVisible();
  await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeDisabled();
  expect(startCount).toBe(0);

  await acceptBtn.click();
  await expect(acceptBtn).toBeHidden();
  await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
  expect(startCount).toBe(1);
});

test("equal-amount cross-currency change holds across quote and reload", async ({ page, flow }) => {
  let startCount = 0;
  const kwdProviders = {
    dodo: { enabled: true, mode: "test", currency: "KWD" },
    razorpay: { enabled: false, mode: "disabled", currency: "USD" },
    paypal: { enabled: false, mode: "disabled", currency: "USD" },
  };

  await flow.review();
  await flow.payment();

  await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers: kwdProviders } }));
  await page.route("**/api/payment/quote", (route) =>
    route.fulfill({
      json: {
        ok: true,
        currency: "KWD",
        quoteFingerprint: "fp-80-kwd",
        providers: kwdProviders,
        quote: { currency: "KWD", grossAmount: 80, netAmount: 80, isFree: false },
      },
    }),
  );
  await page.route("**/api/payment/start", (route) => {
    startCount += 1;
    return route.fulfill({ status: 500, json: { ok: false } });
  });

  await page.evaluate(() => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const nextB = { ...checkout, packagePrice: "$80.00", expectedClientTotal: 80, expectedClientCurrency: "USD", acceptedQuoteTotal: 80, acceptedQuoteCurrency: "USD" };
    sessionStorage.setItem("checkout_booking_state", JSON.stringify(nextB));
    window.history.replaceState({ usr: { bookingData: nextB } }, "", "/payment");
  });

  await page.reload();
  const acceptBtn = page.getByRole("button", { name: "Accept updated price", exact: true });
  await expect(acceptBtn).toBeVisible();
  await expect(page.getByRole("region", { name: "Updated checkout price" })).toContainText("80.000 KWD");
  await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeDisabled();
  expect(startCount).toBe(0);

  await page.reload();
  await expect(acceptBtn).toBeVisible();
  expect(startCount).toBe(0);
});

test("late quote after Manual Remove neither restores code nor resets removal authorization", async ({
  page, flow,
}) => {
  let holdPriorQuote = false;
  let releasePriorQuote;
  const priorQuoteGate = new Promise((resolve) => { releasePriorQuote = resolve; });
  let markPriorQuoteEntered;
  const priorQuoteEntered = new Promise((resolve) => { markPriorQuoteEntered = resolve; });

  await flow.review();
  await flow.payment();

  await page.route("**/api/payment/quote", async (route) => {
    const body = route.request().postDataJSON() || {};
    if (body.referralCode === "friend" && body.couponCode === "save20") {
      if (holdPriorQuote) {
        markPriorQuoteEntered();
        await priorQuoteGate;
      }
      return route.fulfill({
        json: {
          ok: true,
          currency: "USD",
          quoteFingerprint: "fp-stacked-72",
          providers: { dodo: { enabled: true, mode: "test", currency: "USD" }, razorpay: { enabled: false, mode: "disabled", currency: "USD" }, paypal: { enabled: false, mode: "disabled", currency: "USD" } },
          quote: {
            currency: "USD", grossAmount: 100, netAmount: 72, isFree: false,
            referralDiscountAmount: 10, referralDiscountPercent: 10,
            couponDiscountAmount: 18, couponDiscountType: "percent", couponDiscountPercent: 20,
          },
        },
      });
    }
    return route.fulfill({
      json: {
        ok: true,
        currency: "USD",
        quoteFingerprint: "fp-after-remove-82",
        providers: { dodo: { enabled: true, mode: "test", currency: "USD" }, razorpay: { enabled: false, mode: "disabled", currency: "USD" }, paypal: { enabled: false, mode: "disabled", currency: "USD" } },
        quote: { currency: "USD", grossAmount: 100, netAmount: 82, isFree: false, referralDiscountAmount: 0, couponDiscountAmount: 18 },
      },
    });
  });

  await page.evaluate(() => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const nextB = {
      ...checkout,
      packagePrice: "$100.00", referralCode: "friend", couponCode: "save20",
      expectedClientTotal: 72, expectedClientCurrency: "USD", acceptedQuoteTotal: 72, acceptedQuoteCurrency: "USD",
    };
    sessionStorage.setItem("checkout_booking_state", JSON.stringify(nextB));
    window.history.replaceState({ usr: { bookingData: nextB } }, "", "/payment");
  });

  await page.reload();
  await expect(checkoutTotal(page)).toHaveText("$72.00 USD");

  holdPriorQuote = true;
  await page.reload();
  await priorQuoteEntered;
  await page.getByRole("button", { name: "Remove referral code", exact: true }).click();
  releasePriorQuote();

  await expect(page.getByRole("button", { name: "Accept updated price", exact: true })).toBeVisible();
  const afterFirstRemove = await page.evaluate(() => JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}"));
  expect(afterFirstRemove.referralCode || "").toBe("");
  expect(afterFirstRemove.acceptedQuoteTotal).toBe(80);
});
