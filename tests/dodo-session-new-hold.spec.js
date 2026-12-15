const { test, expect } = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata" });

const storedHold = (page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("my_slot_hold") || "null"));

const makeHoldToken = (nonce, holdId = "slotHold.pr10") =>
  `${Buffer.from(JSON.stringify({ v: 1, hid: holdId, n: nonce })).toString("base64url")}.sig`;

const makePaymentToken = (id, provider = "dodo") =>
  `${Buffer.from(JSON.stringify({ paymentRecordId: id, provider, purpose: "payment-session" })).toString("base64url")}.sig`;

const routeAbandonedDodo = async (page) => {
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
          slotHoldToken: `${bookingPayload.slotHoldToken}-started`,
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
