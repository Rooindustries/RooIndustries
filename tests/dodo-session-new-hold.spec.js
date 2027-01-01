const { test, expect } = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata" });

const storedHold = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("my_slot_hold") || "null"));

const makeHoldToken = (nonce, holdId = "slotHold.pr10") =>
  `${Buffer.from(JSON.stringify({ v: 1, hid: holdId, n: nonce })).toString("base64url")}.sig`;

const makePaymentToken = (id, provider = "dodo") =>
  `${Buffer.from(JSON.stringify({ paymentRecordId: id, provider, purpose: "payment-session" })).toString("base64url")}.sig`;

const routeAbandonedDodo = async (page, startedToken = (booking) => `${booking.slotHoldToken}-started`) => {
  const starts = [];
  await page.route("**/api/payment/start", async (route) => {
    const { bookingPayload } = route.request().postDataJSON();
    starts.push(bookingPayload);
    await route.fulfill({
      json: {
        ok: true, status: "started", provider: "dodo",
        paymentAccessToken: `fixture-payment-${starts.length}`,
        providerPayload: { checkoutUrl: `${new URL(page.url()).origin}/__test/checkout-handoff`, dodoReturnTag: `fixture-tag-${starts.length}` },
        sessionExpiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
        refreshedHold: {
          slotHoldId: bookingPayload.slotHoldId,
          slotHoldToken: startedToken(bookingPayload),
          slotHoldExpiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
          phase: "payment_pending",
        },
      },
    });
  });
  await page.route("**/api/payment/status", (route) => route.fulfill({
    json: { ok: true, status: "abandoned", provider: "dodo", providerPaymentState: "cancelled", terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false },
  }));
  return starts;
};

const startDodoCheckout = async (page, flow, starts) => {
  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(/checkout-handoff$/);
  expect(starts).toHaveLength(1);
};

test("a new reservation after an abandoned checkout opens a fresh checkout and keeps the new hold", async ({
  page, flow,
}) => {
  const starts = await routeAbandonedDodo(page);
  await startDodoCheckout(page, flow, starts);

  await page.evaluate(() => {
    sessionStorage.removeItem("my_slot_hold");
    sessionStorage.removeItem("checkout_booking_state");
  });
  await page.route("**/api/holdSlot", (route) => route.fulfill({
    json: {
      ok: true, holdId: starts[0].slotHoldId, holdToken: "fixture-token-new-reservation",
      expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
      startTimeUTC: route.request().postDataJSON().startTimeUTC,
    },
  }));
  await flow.review();
  const newHold = await storedHold(page);
  expect(newHold.holdId).toBe(starts[0].slotHoldId);
  expect(newHold.holdToken).not.toBe(starts[0].slotHoldToken);
  await flow.payment();
  await page.getByRole("button", { name: "Resume checkout", exact: true }).click();

  await expect(page).toHaveURL(/checkout-handoff$/);
  expect(starts).toHaveLength(2);
  expect(starts[1]).toMatchObject({ slotHoldId: newHold.holdId, slotHoldToken: newHold.holdToken });
  expect(await storedHold(page)).toMatchObject({ holdId: newHold.holdId, holdToken: `${newHold.holdToken}-started` });
});

test("an abandoned checkout for the same reservation still releases it after reloading the payment page", async ({
  page, flow,
}) => {
  const starts = await routeAbandonedDodo(page);
  await startDodoCheckout(page, flow, starts);

  await page.goBack();
  await expect(page).toHaveURL(/\/payment$/);
  await page.reload();
  await page.getByRole("button", { name: "Resume checkout", exact: true }).click();

  await expect(page.getByText("Payment was not completed and the slot was released. Go back to booking to choose a time.", { exact: true })).toBeVisible();
  expect(starts).toHaveLength(1);
  expect(await storedHold(page)).toBeNull();
});

test("Dodo failure retains hold with retry countdown and releases slot with Choose a new time on final failure", async ({
  page, flow,
}) => {
  const n1 = makeHoldToken("n-retry-1", "slotHold.retry");
  const n2 = makeHoldToken("n-retry-2", "slotHold.retry");
  const expIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  let finalizeStep = "retain";

  await page.route("**/api/payment/finalize", (route) => {
    if (finalizeStep === "retain") {
      return route.fulfill({
        status: 200,
        json: {
          ok: true, status: "failed", terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false,
          paymentFailureCode: "insufficient_funds",
          paymentFailureMessage: "Your card has insufficient funds. Please try another card or payment method.",
          holdRetained: true, slotReleased: false, retriesRemaining: 2,
          refreshedHold: { slotHoldId: "slotHold.retry", slotHoldToken: n2, slotHoldExpiresAt: expIso, phase: "active" },
        },
      });
    }
    return route.fulfill({
      status: 200,
      json: {
        ok: true, status: "failed", terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false,
        paymentFailureCode: "card_declined",
        paymentFailureMessage: "Your card was declined by your bank. Please try another card or payment method.",
        holdRetained: false, slotReleased: true, retriesRemaining: 0,
      },
    });
  });

  await flow.review();
  await flow.payment();
  const seedRetrySession = async (tokenId, holdTok) => {
    const tok = makePaymentToken(tokenId);
    await page.evaluate(({ tok, tokenId, holdTok, expIso }) => {
      const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
      const nextB = { ...checkout, slotHoldId: "slotHold.retry", slotHoldToken: holdTok, slotHoldExpiresAt: expIso };
      const fp = JSON.stringify({
        packageTitle: nextB.packageTitle || "", originalOrderId: "", startTimeUTC: nextB.startTimeUTC || "",
        email: nextB.email || "", referralCode: "", couponCode: "",
      });
      sessionStorage.setItem("checkout_booking_state", JSON.stringify(nextB));
      sessionStorage.setItem("my_slot_hold", JSON.stringify({
        holdId: "slotHold.retry", holdToken: holdTok, expiresAt: expIso,
        startTimeUTC: nextB.startTimeUTC, packageTitle: nextB.packageTitle, phase: "payment_pending",
      }));
      sessionStorage.setItem("payment_session_state", JSON.stringify({
        provider: "dodo", fingerprint: fp, sessionHoldId: "slotHold.retry", sessionHoldNonce: holdTok,
        paymentAccessToken: tok, providerOrderReady: true,
        providerPayload: { orderId: `ord-${tokenId}`, checkoutUrl: `${location.origin}/__test/handoff` },
        result: { refreshedHold: { slotHoldId: "slotHold.retry", slotHoldToken: holdTok, slotHoldExpiresAt: expIso } },
      }));
      window.history.replaceState({ usr: { bookingData: nextB } }, "", "/payment");
    }, { tok, tokenId, holdTok, expIso });
  };

  await seedRetrySession("pr-retry-1", n1);
  await page.reload();
  await page.getByRole("button", { name: "Check payment status", exact: true }).click();

  const retainAlert = page.getByRole("alert").filter({ hasText: "Your card has insufficient funds." });
  await expect(retainAlert).toContainText("Your time slot is still reserved (2 retries left).");
  await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeEnabled();
  expect(await storedHold(page)).toMatchObject({ holdId: "slotHold.retry", holdToken: n2, phase: "active" });

  finalizeStep = "release";
  await seedRetrySession("pr-retry-4", n2);
  await page.reload();
  await page.getByRole("button", { name: "Check payment status", exact: true }).click();

  const releaseAlert = page.getByRole("alert").filter({ hasText: "Your card was declined by your bank." });
  await expect(releaseAlert).toContainText("Your reserved time slot was released.");
  expect(await storedHold(page)).toBeNull();
  await releaseAlert.getByRole("button", { name: "Choose a new time", exact: true }).click();
  await expect(page).toHaveURL(/\/booking/);
});

test("ready session Check payment status falls back from /finalize 401 to /status and resolves failure", async ({
  page, flow,
}) => {
  let finalizeCalls = 0;
  let statusCalls = 0;
  await page.route("**/api/payment/finalize", (route) => {
    finalizeCalls += 1;
    return route.fulfill({ status: 401, json: { ok: false, error: "Payment access token expired." } });
  });
  await page.route("**/api/payment/status", (route) => {
    statusCalls += 1;
    return route.fulfill({
      status: 200,
      json: {
        ok: true, status: "failed", terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false,
        paymentFailureCode: "expired_card",
        paymentFailureMessage: "Your card has expired. Please use a different card or payment method.",
        holdRetained: false, slotReleased: true, retriesRemaining: 0,
      },
    });
  });

  await flow.review();
  await flow.payment();
  const tok = makePaymentToken("pr-fin-401");
  await page.evaluate(({ tok }) => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const hold = JSON.parse(sessionStorage.getItem("my_slot_hold") || "{}");
    const fp = JSON.stringify({
      packageTitle: checkout.packageTitle || "", originalOrderId: "", startTimeUTC: checkout.startTimeUTC || "",
      email: checkout.email || "", referralCode: "", couponCode: "",
    });
    sessionStorage.setItem("payment_session_state", JSON.stringify({
      provider: "dodo", fingerprint: fp, sessionHoldId: hold.holdId, sessionHoldNonce: hold.holdToken,
      paymentAccessToken: tok, providerOrderReady: true,
      providerPayload: { orderId: "ord-fin-401", checkoutUrl: `${location.origin}/__test/handoff` },
      result: { refreshedHold: { slotHoldId: hold.holdId, slotHoldToken: hold.holdToken, slotHoldExpiresAt: hold.expiresAt } },
    }));
  }, { tok });

  await page.reload();
  await page.getByRole("button", { name: "Check payment status", exact: true }).click();
  await expect.poll(() => finalizeCalls).toBe(1);
  await expect.poll(() => statusCalls).toBe(1);
  await expect(page.getByRole("alert").filter({ hasText: "Your card has expired." })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("payment_session_state"))).toBeNull();
});

const gateRoute = async (page, path, json, status = 200) => {
  const gate = { calls: 0 };
  const open = new Promise((resolve) => { gate.release = resolve; });
  await page.route(`**${path}`, async (route) => {
    gate.calls += 1;
    if (gate.calls > 1) return route.fallback();
    await open;
    return json ? route.fulfill({ status, json }) : route.fallback();
  });
  return gate;
};
const closeDialog = (page) => page.locator("#booking-modal-close").click();
const receiptId = (page) => page.evaluate(() => history.state?.usr?.bookingConfirmation?.bookingId);
const reserveNewer = (page) => page.evaluate(() => {
  const newer = { holdId: "newer-hold", holdToken: "newer-token", startTimeUTC: "2099-01-05T04:30:00.000Z", expiresAt: "2099-01-05T04:45:00.000Z", phase: "active" };
  sessionStorage.setItem("my_slot_hold", JSON.stringify(newer));
  return newer;
});

const openPayment = async (page, { preparing = false } = {}) => {
  if (preparing) {
    await page.evaluate(() => {
      const session = JSON.parse(sessionStorage.getItem("payment_session_state"));
      sessionStorage.setItem("payment_session_state", JSON.stringify({ ...session, providerOrderReady: false }));
    });
  }
  await page.goto("/payment");
};
const closeWhileWaiting = async (page, reply) => {
  await expect.poll(() => reply.calls).toBe(1);
  await closeDialog(page);
  await expect(page).not.toHaveURL(/\/payment/);
};
const reopenPayment = async (page) => {
  await page.getByRole("link", { name: "Book Now" }).first().click();
  await page.getByRole("button", { name: "Return to payment", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
};
const answerLate = async (page, path, reply) => {
  const answered = page.waitForResponse(`**${path}`);
  reply.release();
  await (await answered).finished();
};
const stored = (page, key) => page.evaluate((name) => JSON.parse(sessionStorage.getItem(name) || "null"), key);
const expectSettled = async (page) => {
  await expect.poll(() => stored(page, "payment_session_state")).toBeNull();
  expect(await stored(page, "roo_terminal_reservations")).not.toBeNull();
};
const statusBody = (status, providerPaymentState, complete = true) => ({
  ok: true, status, provider: "dodo", providerPaymentState, bookingId: "", recoveryReason: "", refundState: "",
  terminalOutcomeComplete: complete, cleanupPending: false, manualReviewRequired: false, attemptStarted: true,
});
const openBooking = async (page) => {
  await page.getByRole("link", { name: "Book Now" }).first().click();
  await expect(page.getByRole("button", { name: /^Earliest available:/ })).toBeVisible();
  await expect(page).toHaveURL(/\/booking(\?|$)/);
};
const booked = { ...statusBody("booked", "succeeded"), bookingId: "booking-closed" };
const refunded = { ...booked, status: "refunded", providerPaymentState: "refunded", refundState: "full" };
const refundMessage = "This payment has been refunded.";
const refundedCancel = { ...refunded, ok: false, error: refundMessage, recoveryReason: refundMessage };
const refundedCleanup = { ...refunded, error: refundMessage, recoveryReason: refundMessage, refundRequiresBookingSync: true, terminalOutcomeComplete: false, cleanupPending: true };
const cancelBooked = { ...booked, cancelled: false, captured: true };
const finalizing = statusBody("finalizing", "succeeded", false);
const abandoned = { ...statusBody("abandoned", "cancelled"), cancelled: true };

for (const [action, path] of [["Resume checkout", "status"], ["Change payment method", "cancel"], ["Check payment status", "status"], ["the provider return", "finalize"]]) {
  test(`closing payment during ${action} still opens the captured payment receipt`, async ({ page, flow }) => {
    await startDodoCheckout(page, flow, await routeAbandonedDodo(page));
    if (path === "finalize") await page.route("**/api/payment/status", (route) => route.fulfill({ json: booked }));
    const reply = await gateRoute(page, `/api/payment/${path}`, path === "finalize" ? finalizing : path === "cancel" ? cancelBooked : booked);
    if (path === "finalize") await page.goto("/payment?dodo_return=1&dodo_session=fixture-tag-1");
    else {
      await openPayment(page, { preparing: action === "Check payment status" });
      await page.getByRole("button", { name: action, exact: true }).click();
    }
    await closeWhileWaiting(page, reply);
    reply.release();
    await expect(page).toHaveURL(/\/payment-success$/);
    expect(await receiptId(page)).toBe("booking-closed");
    expect(await storedHold(page)).toBeNull();
    await closeDialog(page);
    await openBooking(page);
  });
}

for (const [action, path, late, newer, { status = 200, button = "Check payment status", source = "" } = {}] of [
  ["Check payment status", "finalize", booked, refunded],
  ["Resume checkout", "status", booked, refunded],
  ["Change payment method", "cancel", cancelBooked, refunded],
  ["Check payment status", "finalize", refunded, booked],
  ["Resume checkout", "status", refunded, booked],
  ["Check payment status", "finalize", booked, refundedCancel, { status: 409, button: "Release payment", source: " 409 booking form" }],
  ["Check payment status", "finalize", booked, refundedCleanup, { status: 503, source: " cleanup pending" }],
]) {
  test(`a late ${late.status} reply to ${action} changes nothing after a newer ${newer.status}${source} reply`, async ({ page, flow }) => {
    await startDodoCheckout(page, flow, await routeAbandonedDodo(page, (booking) => makeHoldToken("started", booking.slotHoldId)));
    await page.route(button === "Release payment" ? "**/api/payment/cancel" : "**/api/payment/finalize", (route) => route.fulfill({ status, json: newer }));
    const reply = await gateRoute(page, `/api/payment/${path}`, late);
    await openPayment(page);
    await page.getByRole("button", { name: action, exact: true }).click();
    await closeWhileWaiting(page, reply);
    if (button === "Release payment") await page.getByRole("link", { name: "Book Now" }).first().click();
    else await reopenPayment(page);
    await page.getByRole("button", { name: button, exact: true }).click();
    if (status !== 200) {
      await expect(page.getByText(refundMessage).first()).toBeVisible();
      await closeDialog(page);
      await answerLate(page, `/api/payment/${path}`, reply);
      await page.getByRole("link", { name: "Book Now" }).first().click();
      await page.getByRole("button", { name: "Return to payment", exact: true }).click();
      await expect(page).toHaveURL(/\/payment$/);
      await expect.poll(async () => (await stored(page, "checkout_booking_state"))?.slotHoldId).toBeUndefined();
      return;
    }
    await expectSettled(page);
    if (newer === booked) await expect(page).toHaveURL(/\/payment-success$/);
    await closeDialog(page);
    await answerLate(page, `/api/payment/${path}`, reply);
    await openBooking(page);
    await expectSettled(page);
  });
}

for (const [action, path] of [["Resume checkout", "status"], ["Check payment status", "finalize"]]) {
  test(`a late refunded reply to ${action} still clears the payment after Release payment was refused`, async ({ page, flow }) => {
    await startDodoCheckout(page, flow, await routeAbandonedDodo(page, (booking) => makeHoldToken("started", booking.slotHoldId)));
    await page.route("**/api/payment/cancel", (route) => route.fulfill({ status: 409, json: refundedCancel }));
    const reply = await gateRoute(page, `/api/payment/${path}`, refunded);
    await page.goto("/booking");
    await page.getByRole("button", { name: "Release payment", exact: true }).click();
    await expect(page.getByText(refundMessage).first()).toBeVisible();
    await page.getByRole("button", { name: "Return to payment", exact: true }).click();
    await page.getByRole("button", { name: action, exact: true }).click();
    await closeWhileWaiting(page, reply);
    expect(await stored(page, "payment_session_state")).not.toBeNull();
    await answerLate(page, `/api/payment/${path}`, reply);
    await expectSettled(page);
    expect(await stored(page, "roo_released_payment_locks")).toEqual({ "fixture-payment-1": true });
    await expect(page).not.toHaveURL(/\/payment/);
  });
}

test("a late paid reply does not reopen a dismissed receipt but a new status check does", async ({ page, flow }) => {
  await startDodoCheckout(page, flow, await routeAbandonedDodo(page));
  await page.route("**/api/payment/status", (route) => route.fulfill({ json: booked }));
  const reply = await gateRoute(page, "/api/payment/status", booked);
  const check = page.getByRole("button", { name: "Check payment status", exact: true });
  await openPayment(page, { preparing: true });
  const saved = await page.evaluate(() => ({ ...sessionStorage }));
  await check.click();
  await closeWhileWaiting(page, reply);
  await reopenPayment(page);
  await check.click();
  await expect(page).toHaveURL(/\/payment-success$/);

  await closeDialog(page);
  await expect(page).not.toHaveURL(/\/payment-success/);
  await answerLate(page, "/api/payment/status", reply);
  await openBooking(page);
  await closeDialog(page);
  await page.evaluate((values) => {
    sessionStorage.clear();
    for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value.replaceAll("fixture-payment-1", "fixture-payment-2"));
  }, saved);
  await reopenPayment(page);
  await check.click();
  await expect(page).toHaveURL(/\/payment-success$/);
  expect(await receiptId(page)).toBe("booking-closed");
});

for (const [action, path, preparing] of [["Change payment method", "cancel"], ["Check payment status", "status", true], ["Check payment status", "finalize"]]) {
  test(`a late ${path} reply after closing payment does not put a slot back`, async ({ page, flow }) => {
    await startDodoCheckout(page, flow, await routeAbandonedDodo(page));
    const hold = await storedHold(page);
    const reply = await gateRoute(page, `/api/payment/${path}`, {
      ...abandoned,
      refreshedHold: { slotHoldId: hold.holdId, slotHoldToken: "returned-token", slotHoldExpiresAt: hold.expiresAt, phase: "holding" },
    });
    await openPayment(page, { preparing });
    await page.getByRole("button", { name: action, exact: true }).click();
    await closeWhileWaiting(page, reply);
    reply.release();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("payment_session_state"))).toBeNull();
    expect((await storedHold(page))?.holdToken).toBe(hold.holdToken);
  });
}

for (const captured of [false, true]) {
  test(`closing payment while finalizing ${captured ? "a captured payment keeps checking and unlocks it when it fails" : "an unpaid checkout stops checking"}`, async ({ page, flow }) => {
    await startDodoCheckout(page, flow, await routeAbandonedDodo(page));
    let checks = 0;
    await page.route("**/api/payment/status", (route) => {
      checks += 1;
      return route.fulfill({ json: statusBody("failed", "failed") });
    });
    await page.route("**/api/payment/finalize", (route) => route.fulfill({ json: booked }));
    const reply = await gateRoute(page, "/api/payment/finalize", captured ? finalizing : statusBody("started", "processing", false));
    await openPayment(page);
    const check = page.getByRole("button", { name: "Check payment status", exact: true });
    await check.click();
    await closeWhileWaiting(page, reply);
    reply.release();
    if (captured) {
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem("payment_session_state"))).toBeNull();
      expect(checks).toBe(1);
      await expect(page).not.toHaveURL(/\/payment/);
      return;
    }
    await reopenPayment(page);
    await check.click();
    await expect(page).toHaveURL(/\/payment-success$/);
    expect(checks).toBe(0);
  });
}

const openRazorpay = async (page, flow) => {
  const providers = { dodo: { enabled: false, mode: "disabled" }, razorpay: { enabled: true, mode: "test" }, paypal: { enabled: false, mode: "disabled" } };
  await page.route("https://checkout.razorpay.com/v1/checkout.js", (route) => route.fulfill({
    contentType: "application/javascript",
    body: "window.Razorpay = function (options) { window.approve = options.handler; return { open() {}, on() {} }; };",
  }));
  await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers } }));
  await page.route("**/api/payment/quote", (route) => route.fulfill({
    json: { ok: true, quoteFingerprint: "fixture-razorpay", providers, quote: { currency: "USD", grossAmount: 84.99, netAmount: 84.99, isFree: false } },
  }));
  await page.route("**/api/payment/start", (route) => {
    const { slotHoldId, slotHoldToken, slotHoldExpiresAt } = route.request().postDataJSON().bookingPayload;
    return route.fulfill({ json: {
      ok: true, status: "started", provider: "razorpay", paymentAccessToken: "fixture-payment",
      providerPayload: { orderId: "order", key: "rzp_test_fixture", currency: "USD", amount: 8499 },
      refreshedHold: { slotHoldId, slotHoldToken: `${slotHoldToken}-started`, slotHoldExpiresAt, phase: "payment_pending" },
    } });
  });
  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay with Razorpay", exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof window.approve)).toBe("function");
};
const approveRazorpay = (page) => page.evaluate(() => { window.approve({ razorpay_order_id: "order", razorpay_payment_id: "payment", razorpay_signature: "signature" }); });

test("a Razorpay payment approved after closing payment opens its receipt", async ({ page, flow }) => {
  await page.route("**/api/payment/finalize", (route) => route.fulfill({ status: 202, json: { ...statusBody("finalizing", "", false), provider: "razorpay" } }));
  await page.route("**/api/payment/status", (route) => route.fulfill({ json: { ...booked, provider: "razorpay" } }));
  await openRazorpay(page, flow);
  await closeDialog(page);
  await expect(page).not.toHaveURL(/\/payment/);
  await approveRazorpay(page);
  await expect(page).toHaveURL(/\/payment-success$/);
  expect(await receiptId(page)).toBe("booking-closed");
});

for (const [name, status, reply] of [
  ["a rejected", 503, {}],
  ["a manual review", 200, { manualReviewRequired: true }],
  ["a cleanup pending", 200, { cleanupPending: true }],
]) {
  test(`${name} finalize reply after closing an approved payment does not start checking`, async ({ page, flow }) => {
    let checks = 0;
    await page.route("**/api/payment/status", (route) => {
      checks += 1;
      return route.fulfill({ json: { ...finalizing, provider: "razorpay" } });
    });
    await page.route("**/api/payment/finalize", (route) => route.fulfill({ json: { ...booked, provider: "razorpay" } }));
    const gate = await gateRoute(page, "/api/payment/finalize", { ...statusBody("started", "", false), provider: "razorpay", ...reply }, status);
    await openRazorpay(page, flow);
    await approveRazorpay(page);
    await closeWhileWaiting(page, gate);
    await answerLate(page, "/api/payment/finalize", gate);
    await reopenPayment(page);
    await page.getByRole("button", { name: "Check payment status", exact: true }).click();
    await expect(page).toHaveURL(/\/payment-success$/);
    expect(checks).toBe(0);
  });
}

test("a captured Release payment reply opens its receipt and keeps a newer reservation", async ({ page, flow }) => {
  await startDodoCheckout(page, flow, await routeAbandonedDodo(page, (booking) => makeHoldToken("started", booking.slotHoldId)));
  const reply = await gateRoute(page, "/api/payment/cancel", { ...cancelBooked, bookingId: "booking-older" });
  await page.goto("/booking");
  await page.getByRole("button", { name: "Release payment", exact: true }).click();
  await expect.poll(() => reply.calls).toBe(1);
  const newer = await reserveNewer(page);
  reply.release();
  await expect(page).toHaveURL(/\/payment-success$/);
  expect(await receiptId(page)).toBe("booking-older");
  expect(await storedHold(page)).toEqual(newer);
});

for (const operation of ["release", "reserve"]) {
  test(`a late ${operation} reply from a closed form keeps the newer reservation`, async ({ page, flow }) => {
    await page.addInitScript(() => { AbortSignal.timeout = () => new AbortController().signal; });
    const path = operation === "release" ? "/api/releaseHold" : "/api/holdSlot";
    const next = page.getByRole("button", { name: "Next", exact: true }).last();
    await flow.booking();
    await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
    if (operation === "release") {
      await next.click();
      await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toBeVisible();
    }
    const reply = await gateRoute(page, path);
    await (operation === "release" ? page.getByRole("button", { name: "Release Slot", exact: true }) : next).click();
    await expect.poll(() => reply.calls).toBe(1);
    await closeDialog(page);
    await expect(page).not.toHaveURL(/\/booking/);
    await page.getByRole("link", { name: "Book Now" }).first().click();
    if (operation === "release") await page.getByRole("button", { name: "Back", exact: true }).last().click();
    else await page.getByRole("button", { name: /^Earliest available:/ }).click();
    await page.getByRole("button", { name: "11:00 AM", exact: true }).click();
    await next.click();
    await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toBeVisible();
    const newer = await storedHold(page);
    const answered = page.waitForResponse(`**${path}`);
    reply.release();
    await (await answered).finished();
    const serverHolds = () => [...flow.state.holds.values()].map(({ holdId, holdToken }) => ({ holdId, holdToken }));
    await expect.poll(serverHolds).toEqual([{ holdId: newer.holdId, holdToken: newer.holdToken }]);
    await flow.details();
    await page.getByRole("button", { name: "Review before payment", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Review your booking", exact: true })).toBeVisible();
    expect(await storedHold(page)).toEqual(newer);
  });
}

for (const [source, path, status, message] of [["reservation", "/api/holdSlot", 403], ["payment start", "/api/payment/start", 409, "Payment has started for this slot."]]) {
  test(`Release Slot answers ${status} in a reopened form after a late ${source} reply`, async ({ page, flow }) => {
    await page.addInitScript(() => { AbortSignal.timeout = () => new AbortController().signal; });
    await page.route("**/api/releaseHold", (route) => route.fulfill({ status, json: { ok: false, message } }));
    if (message) {
      await flow.review();
      await routeAbandonedDodo(page);
      await flow.payment();
    } else {
      await flow.reserve();
      await page.getByRole("button", { name: "Back", exact: true }).last().click();
      await expect(page.getByRole("textbox", { name: "Booking email", exact: true })).toHaveCount(0);
    }
    const old = await storedHold(page);
    const reply = await gateRoute(page, path);
    await page.getByRole("button", { name: message ? "Pay your way" : "Next", exact: true }).last().click();
    await expect.poll(() => reply.calls).toBe(1);
    await closeDialog(page);
    await expect(page).not.toHaveURL(/\/(booking|payment)/);
    await page.getByRole("link", { name: "Book Now" }).first().click();
    const release = page.getByRole("button", { name: "Release Slot", exact: true });
    await expect(release).toBeVisible();
    reply.release();
    await expect.poll(async () => (await storedHold(page)).holdToken).not.toBe(old.holdToken);
    await release.click();
    if (message) {
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      return;
    }
    await expect(page.getByRole("button", { name: "10:00 AM", exact: true })).toBeVisible();
    await expect(release).toHaveCount(0);
    expect(await storedHold(page)).toBeNull();
  });
}
