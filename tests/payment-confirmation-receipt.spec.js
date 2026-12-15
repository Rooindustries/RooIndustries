const { evaluateBrowserTask } = require("./fixtures/browser-task.cjs");
const { test, expect } = require("./fixtures/booking-flow.cjs");

test.use({
  javaScriptEnabled: true,
  timezoneId: "Asia/Kolkata",
  reducedMotion: "reduce",
  actionTimeout: 10000,
  navigationTimeout: 30000,
  trace: "off",
  video: "off",
});

const neutralHeading = "Looking for your booking?";
const neutralBody = "This page shows your confirmation right after checkout. If you've booked with us, your confirmation email has the details.";
const pages = [
  { route: "/payment-success", heading: "Payment Successful", kind: "paid" },
  { route: "/thank-you", heading: "Thank You!", kind: "free" },
];

test.beforeEach(async ({ page, flow }) => {
  await page.addInitScript(() => {
    const metrics = window.__confirmationMetrics = {
      headings: [],
      fallbackSeen: false,
      panelChanges: [],
      panelChecks: 0,
    };
    let lastLayout = null;
    const recordHeading = () => {
      const heading = [...document.querySelectorAll("h1")]
        .filter((node) => getComputedStyle(node).visibility !== "hidden")
        .map((node) => node.textContent.trim())
        .join(" | ");
      if (heading && heading !== metrics.headings.at(-1)) metrics.headings.push(heading);
    };
    const sample = () => {
      const dialog = document.querySelector('[role="dialog"].ri-booking');
      const heading = dialog?.querySelector("h1");
      const panel = heading?.closest("section");
      if (panel?.isConnected && panel.offsetHeight && getComputedStyle(panel).visibility !== "hidden") {
        metrics.panelChecks += 1;
        const layout = `${panel.offsetWidth}x${panel.offsetHeight}@${panel.offsetTop}`;
        if (lastLayout && lastLayout !== layout) metrics.panelChanges.push({ from: lastLayout, to: layout });
        lastLayout = layout;
      }
      recordHeading();
      requestAnimationFrame(sample);
    };
    new MutationObserver(() => {
      if (["/payment-success", "/thank-you"].includes(location.pathname) &&
        document.querySelector('[role="dialog"]')?.textContent.includes("Loading...")) {
        metrics.fallbackSeen = true;
      }
      recordHeading();
    }).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    window.__resetConfirmationMetrics = () => {
      Object.assign(metrics, { headings: [], fallbackSeen: false, panelChanges: [], panelChecks: 0 });
      lastLayout = null;
    };
    requestAnimationFrame(sample);
  });
  await page.route("**/api/ref/sendBookingEmails", (route) => {
    flow.state.calls.push({ path: "/api/ref/sendBookingEmails", body: route.request().postDataJSON() });
    return route.fulfill({ json: { ok: true, emailDispatch: { allSent: true } } });
  });
});

function watchErrors(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || /hydrat|server html|getServerSnapshot|#418/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  return errors;
}

const focusIsInBookingDialog = (page) =>
  page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"].ri-booking')));

test.describe("confirmation receipts", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  for (const { route, heading, kind } of pages) {
    test(`direct visit to ${route} shows neutral recovery links`, async ({ page, flow }) => {
      const errors = watchErrors(page);
      const response = await page.goto(route, { waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { level: 1, name: neutralHeading, exact: true })).toBeVisible();
      await expect(page.getByText(neutralBody, { exact: true })).toBeVisible();
      expect((await response.text()).includes(neutralHeading)).toBe(true);
      expect(flow.state.calls.filter((call) => call.path === "/api/ref/sendBookingEmails")).toEqual([]);
      await page.getByRole("link", { name: "Book a session", exact: true }).click();
      await expect(page).toHaveURL(/\/booking$/);
      await page.goBack();
      await page.getByRole("link", { name: "Contact us", exact: true }).click();
      await expect(page).toHaveURL(/\/contact$/);
      expect(errors).toEqual([]);
    });

    test(`${kind} booking arrival at ${route} keeps its receipt on reload`, async ({ page, flow }) => {
      const errors = watchErrors(page);
      let finalizeRoute;
      const bookingConfirmation = { bookingId: `fixture-${kind}-receipt`, emailDispatchToken: `fixture-${kind}-email-token` };
      const completed = {
        ok: true, status: "email_partial", ...bookingConfirmation,
        emailDispatch: { allSent: false, client: { sent: false }, owner: { sent: false } },
      };
      const quote = { grossAmount: 84.99, netAmount: 0, isFree: true };
      const providers = { dodo: { enabled: true, mode: "test" }, paypal: { enabled: false }, razorpay: { enabled: false } };
      if (kind === "free") {
        await page.route("**/api/payment/quote", (route) => route.fulfill({ json: { ok: true, quoteFingerprint: "fixture-free-quote", providers, quote } }));
        await page.route("**/api/payment/start", (route) => route.fulfill({ json: { ...completed, quote } }));
      } else {
        await page.route("**/api/payment/finalize", (route) => { finalizeRoute = route; });
      }
      await flow.review();
      await flow.payment();
      if (kind === "paid") {
        await page.getByRole("button", { name: "Pay your way", exact: true }).click();
        await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
        await page.goto("/payment?dodo_return=1&dodo_session=fixture-dodo-tag", { waitUntil: "domcontentloaded" });
        await expect.poll(() => Boolean(finalizeRoute)).toBe(true);
      }
      await evaluateBrowserTask(page, () => document.fonts.ready);
      await page.evaluate(() => window.__resetConfirmationMetrics());
      if (kind === "paid") await finalizeRoute.fulfill({ json: completed });
      if (kind === "free") await page.getByRole("button", { name: "Confirm Free Booking", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${route}$`), { timeout: 5000 });
      await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
      expect(await focusIsInBookingDialog(page)).toBe(true);
      await expect.poll(() => page.evaluate(() => window.history.state.usr.bookingConfirmation))
        .toEqual({ bookingId: bookingConfirmation.bookingId });
      await expect.poll(() => flow.state.calls.filter((call) => call.path === "/api/ref/sendBookingEmails").length).toBe(1);
      await expect.poll(() => page.evaluate(() => window.__confirmationMetrics.panelChecks)).toBeGreaterThanOrEqual(2);
      const arrivalMetrics = await page.evaluate(() => window.__confirmationMetrics);
      expect(arrivalMetrics.fallbackSeen).toBe(false);
      expect(arrivalMetrics.panelChanges).toEqual([]);
      expect(arrivalMetrics.headings.some((entry) => entry.includes(neutralHeading))).toBe(false);
      expect(arrivalMetrics.headings.some((entry) => entry.includes(heading))).toBe(true);

      await page.evaluate(() => sessionStorage.removeItem("booking_confirmation_state"));
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.__confirmationMetrics.panelChecks)).toBeGreaterThanOrEqual(2);
      const reloadMetrics = await page.evaluate(() => window.__confirmationMetrics);
      expect(reloadMetrics.fallbackSeen).toBe(false);
      expect(reloadMetrics.panelChanges).toEqual([]);
      expect(reloadMetrics.headings.some((entry) => entry.includes(neutralHeading))).toBe(false);
      expect(reloadMetrics.headings.some((entry) => entry.includes(heading))).toBe(true);
      expect(flow.state.calls.filter((call) => call.path === "/api/ref/sendBookingEmails")).toHaveLength(1);
      expect(errors).toEqual([]);
    });
  }

  test("/payment-success ignores malformed receipts and reads history when storage throws", async ({ page, flow }) => {
    const errors = watchErrors(page);
    await page.addInitScript(() => {
      sessionStorage.setItem("booking_confirmation_state", "{");
    });
    await page.goto("/payment-success", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1, name: neutralHeading, exact: true })).toBeVisible();
    expect(flow.state.calls.filter((call) => call.path === "/api/ref/sendBookingEmails")).toEqual([]);

    await page.addInitScript(() => {
      history.replaceState({
        ...history.state,
        usr: { bookingConfirmation: { bookingId: "fixture-history-booking" }, modal: true, backgroundLocation: { pathname: "/" } },
      }, "");
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === "booking_confirmation_state") throw new Error("Storage unavailable");
        return getItem.call(this, key);
      };
    });
    await page.goto("/payment-success", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1, name: "Payment Successful", exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
});
