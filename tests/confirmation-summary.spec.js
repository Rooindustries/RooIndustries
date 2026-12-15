const { test, expect } = require("./fixtures/booking-flow.cjs");
const cancelResponses = require("./fixtures/payment-cancel.json");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", actionTimeout: 10000, reducedMotion: "reduce", trace: "off", video: "off" });

const bookingId = "booking.summary-order";
const summary = { bookingId, packageTitle: "Performance Vertex Overhaul", startTimeUTC: "2026-03-08T07:30:00.000Z", localTimeZone: "America/New_York" };
const complete = (changes = {}) => ({ ok: true, status: "booked", bookingId, emailDispatchToken: "fixture-email-token", bookingSummary: summary, ...changes });

const assertSummary = async (page) => {
  await expect(page.getByText(bookingId, { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByText(summary.packageTitle, { exact: true })).toBeVisible();
  await expect(page.getByText(/America\/New_York.*UTC-04:00/)).toBeVisible();
  await expect(page.getByText(/March 8, 2026.*3:30 AM/)).toBeVisible();
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/ref/sendBookingEmails", (route) => route.fulfill({ json: { ok: true, emailDispatch: { allSent: true } } }));
});

for (const reschedule of [false, true]) {
  test(`${reschedule ? "reschedule" : "paid"} completion keeps the reference when storage is blocked`, async ({
    page, flow,
  }) => {
    await flow.review();
    await flow.payment();
    await page.route("**/api/payment/start", (route) => route.fulfill({
      json: complete({ provider: "dodo", ...(reschedule ? { requiresReschedule: true, bookingSummary: null } : {}) }),
    }));
    const breakStorage = () => {
      Storage.prototype.setItem = () => { throw new DOMException("Storage unavailable", "QuotaExceededError"); };
      Storage.prototype.getItem = () => { throw new DOMException("Storage unavailable", "SecurityError"); };
      Storage.prototype.removeItem = () => { throw new DOMException("Storage unavailable", "SecurityError"); };
    };
    await page.addInitScript(breakStorage);
    await page.evaluate(breakStorage);
    await page.getByRole("button", { name: "Pay your way", exact: true }).click();
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(page.getByRole("heading", { name: "Payment Successful", exact: true })).toBeVisible();
      await expect(page.getByText(bookingId, { exact: true })).toBeVisible();
      if (reschedule) {
        await expect(page.getByText("Your payment went through, but we couldn't confirm the time you selected. Reply to our email or contact us and we'll arrange another time.", { exact: true })).toBeVisible();
      } else {
        await expect(page.getByText("Check your confirmation email for the package and appointment details.", { exact: true })).toBeVisible();
      }
    }
  });
}

test("history cannot restore an appointment summary after starting a new checkout", async ({ page, flow }) => {
  await flow.review();
  await flow.payment();
  await page.route("**/api/payment/start", (route) => route.fulfill({ json: complete({ provider: "dodo" }) }));
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await assertSummary(page);
  await page.getByRole("link", { name: "Back to Home", exact: true }).click();
  await page.locator('a[href="/booking?package=overhaul"]').first().click();
  await expect(page.getByRole("button", { name: /^Earliest available:/ })).toBeVisible();
  await expect.poll(() => page.evaluate((id) => sessionStorage.getItem(`booking_confirmation_summary:${id}`), bookingId)).toBeNull();
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Payment Successful", exact: true })).toBeVisible();
  await expect(page.getByText(bookingId, { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByText(summary.packageTitle, { exact: true })).toHaveCount(0);
});

for (const status of ["booked", "refunded", "needs_recovery"]) {
  test(`payment cancellation with ${status} keeps the payment outcome`, async ({ page, flow }) => {
    const result = cancelResponses[status];
    await page.route("**/api/payment/cancel", (route) => route.fulfill({ status: result.status, json: result.body }));
    await flow.review();
    await flow.payment();
    await page.getByRole("button", { name: "Pay your way", exact: true }).click();
    await expect(page).toHaveURL(/checkout-handoff$/);
    await page.goto("/payment");
    await page.getByRole("button", { name: "Change payment method", exact: true }).click();
    if (status === "booked") {
      await expect(page).toHaveURL(/\/payment-success$/);
      await expect(page.getByText(result.body.bookingId, { exact: true })).toBeVisible();
    } else {
      await expect(page).toHaveURL(/\/payment$/);
      await expect(page.getByText(result.body.recoveryReason, { exact: true })).toBeVisible();
    }
  });
}

for (const kind of ["paid", "free"]) {
  test(`${kind} completion shows the authorized reference, appointment, and copy button`, async ({ page, flow }) => {
    const body = complete();
    await flow.review();
    await flow.payment();
    if (kind === "free") {
      await page.route("**/api/payment/quote", (route) => route.fulfill({ json: { ok: true, quoteFingerprint: "fixture-free", quote: { grossAmount: 84.99, netAmount: 0, isFree: true } } }));
      await page.reload();
      await page.route("**/api/payment/start", (route) => route.fulfill({ json: { ...body, provider: "free" } }));
      await page.getByRole("button", { name: "Confirm Free Booking", exact: true }).click();
    } else {
      await page.route("**/api/payment/start", (route) => route.fulfill({ json: { ok: true, status: "started", paymentAccessToken: "fixture-payment", providerPayload: { checkoutUrl: `${new URL(page.url()).origin}/__test/checkout-handoff`, dodoReturnTag: "fixture-dodo-tag" } } }));
      await page.getByRole("button", { name: "Pay your way", exact: true }).click();
      await expect(page).toHaveURL(/checkout-handoff/);
      await page.route("**/api/payment/finalize", (route) => route.fulfill({ json: body }));
      await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag");
    }
    await expect(page.getByRole("heading", { name: kind === "free" ? "Thank You!" : "Payment Successful", exact: true })).toBeVisible();
    await assertSummary(page);
    await page.reload();
    await assertSummary(page);
  });
}
