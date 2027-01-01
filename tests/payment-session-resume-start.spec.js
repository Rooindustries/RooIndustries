const { test, expect } = require("./fixtures/booking-flow.cjs");

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata" });

const makeHoldToken = (nonce, holdId = "slotHold.1") =>
  `${Buffer.from(JSON.stringify({ v: 1, hid: holdId, n: nonce })).toString("base64url")}.sig`;

const makePaymentToken = (id) =>
  `${Buffer.from(JSON.stringify({ paymentRecordId: id, provider: "dodo", purpose: "payment-session" })).toString("base64url")}.sig`;

test("ActiveUpgradeBlocker isolates blocking upgrade status across intent switches", async ({ page, flow }) => {
  let releaseStatus;
  let statusCalls = 0;
  await page.route("**/api/payment/start", (route) =>
    route.fulfill({
      status: 409,
      json: {
        ok: false, code: "upgrade_already_in_progress",
        error: "Another upgrade checkout is already in progress.",
        lockedSession: {
          paymentAccessToken: makePaymentToken("pr-block-1"),
          upgradeIntentId: "intent-block-1",
          packageTitle: "Performance Vertex Max",
          provider: "dodo",
          providerOrderReady: true,
          quote: { currency: "USD", grossAmount: 45, netAmount: 45, isFree: false },
        },
      },
    }),
  );
  await page.route("**/api/payment/status", async (route) => {
    statusCalls += 1;
    await new Promise((resolve) => { releaseStatus = resolve; });
    await route.fulfill({ json: { ok: true, status: "booked", bookingId: "booking-stale-upgrade" } });
  });

  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page.getByText(/Another upgrade checkout is already in progress/i)).toBeVisible();

  await page.getByRole("button", { name: "Check active upgrade", exact: true }).click();
  await expect.poll(() => statusCalls).toBe(1);

  const nextUpgrade = {
    originalOrderId: "booking-orig-2",
    upgradeIntentToken: makeHoldToken("intent-2", "upgrade"),
    packageTitle: "Performance Vertex Max",
    packagePrice: "$45.00",
    startTimeUTC: "2099-03-03T10:00:00.000Z",
    displayDate: "March 3, 2099",
    displayTime: "10:00 AM",
    localTimeZone: "UTC",
    email: "buyer@example.invalid",
  };
  await page.evaluate((u) => {
    sessionStorage.setItem("checkout_booking_state", JSON.stringify(u));
    window.history.pushState({ usr: { bookingData: u } }, "", "/payment");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, nextUpgrade);

  await expect(page.getByText(/Another upgrade checkout is already in progress/i)).toBeHidden();
  const staleStatusResponse = page.waitForResponse("**/api/payment/status");
  releaseStatus();
  expect((await staleStatusResponse).status()).toBe(200);
  await expect(page).toHaveURL(/\/payment$/);
  await expect(page.getByRole("button", { name: "Pay your way", exact: true })).toBeVisible();
});

test("Dodo status button routes providerOrderReady false through /api/payment/status and transitions to ready", async ({
  page, flow,
}) => {
  let statusCalls = 0;
  let finalizeCalls = 0;
  await page.route("**/api/payment/start", (route) =>
    route.fulfill({
      json: {
        ok: true, status: "started", paymentAccessToken: makePaymentToken("pr-prep-1"),
        providerOrderReady: false, providerPayload: { orderId: "ord-prep-1", dodoReturnTag: "tag-prep-1" },
        quote: { currency: "USD", grossAmount: 84.99, netAmount: 84.99, isFree: false },
        quoteFingerprint: "fixture-quote",
      },
    }),
  );
  await page.route("**/api/payment/finalize", (route) => {
    finalizeCalls += 1;
    return route.fulfill({ status: 500, json: { ok: false, error: "must not call finalize" } });
  });
  await page.route("**/api/payment/status", (route) => {
    statusCalls += 1;
    return route.fulfill({
      json: {
        ok: true, status: "started", provider: "dodo", providerOrderReady: true,
        quoteFingerprint: "fixture-quote", quoteFingerprintValid: statusCalls !== 2,
        quote: { currency: "USD", grossAmount: 84.99, netAmount: 84.99, isFree: false },
        providerPayload: {
          orderId: "ord-prep-1",
          checkoutUrl: `${new URL(route.request().url()).origin}/__test/checkout-handoff`,
          dodoReturnTag: "tag-prep-1",
        },
      },
    });
  });

  await flow.review();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page.getByText(/still preparing/i)).toBeVisible();

  await page.getByRole("button", { name: "Check payment status", exact: true }).click();
  await expect.poll(() => statusCalls).toBe(1);
  expect(finalizeCalls).toBe(0);
  await expect(page.getByText(/Your payment session is ready/i)).toBeVisible();

  await page.getByRole("button", { name: "Resume checkout", exact: true }).click();
  await expect.poll(() => statusCalls).toBe(2);
  await expect(page.getByText(/This payment session cannot be resumed/i)).toBeVisible();
  await expect(page).toHaveURL(/\/payment$/);
  expect(finalizeCalls).toBe(0);

  await page.getByRole("button", { name: "Resume checkout", exact: true }).click();
  await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
});

test("after cancel rotates N1 to N2, stale history N1 does not block starting payment for stored N2", async ({
  page, flow,
}) => {
  const n1 = makeHoldToken("nonce-n1", "slotHold.rot");
  const n2 = makeHoldToken("nonce-n2", "slotHold.rot");
  let startCount = 0;

  await flow.review();
  await flow.payment();

  await page.route("**/api/payment/cancel", (route) =>
    route.fulfill({
      json: {
        ok: true, cancelled: true, status: "abandoned", providerPaymentState: "cancelled", terminalOutcomeComplete: true,
        refreshedHold: {
          slotHoldId: "slotHold.rot", slotHoldToken: n2,
          slotHoldExpiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString(), phase: "holding",
        },
      },
    }),
  );
  await page.route("**/api/payment/start", (route) => {
    startCount += 1;
    return route.fulfill({
      json: {
        ok: true, status: "started", paymentAccessToken: makePaymentToken("pr-after-rot"),
        providerOrderReady: true,
        providerPayload: {
          orderId: "ord-after-rot",
          checkoutUrl: `${new URL(route.request().url()).origin}/__test/checkout-handoff`,
          dodoReturnTag: "tag-after-rot",
        },
        quote: { currency: "USD", grossAmount: 84.99, netAmount: 84.99, isFree: false },
        quoteFingerprint: "fixture-quote",
      },
    });
  });

  await page.evaluate(({ tok1 }) => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const nextB = { ...checkout, slotHoldId: "slotHold.rot", slotHoldToken: tok1 };
    const fp = JSON.stringify({
      packageTitle: nextB.packageTitle || "", originalOrderId: nextB.originalOrderId || "",
      startTimeUTC: nextB.startTimeUTC || "", email: nextB.email || "",
      referralCode: nextB.referralCode || "", couponCode: nextB.couponCode || "",
    });
    sessionStorage.setItem("checkout_booking_state", JSON.stringify(nextB));
    sessionStorage.setItem("my_slot_hold", JSON.stringify({
      holdId: "slotHold.rot", holdToken: tok1, expiresAt: nextB.slotHoldExpiresAt,
      startTimeUTC: nextB.startTimeUTC, packageTitle: nextB.packageTitle, phase: "payment_pending",
    }));
    sessionStorage.setItem("payment_session_state", JSON.stringify({
      provider: "dodo", fingerprint: fp,
      paymentAccessToken: "eyJwYXltZW50UmVjb3JkSWQiOiJwci1uMSIsInByb3ZpZGVyIjoiZG9kbyJ9.sig",
      providerPayload: { orderId: "ord-n1", checkoutUrl: `${location.origin}/__test/checkout-handoff`, dodoReturnTag: "tag-n1" },
      result: { refreshedHold: { slotHoldId: "slotHold.rot", slotHoldToken: tok1 } },
    }));
    window.history.replaceState({ usr: { bookingData: nextB } }, "", "/payment");
  }, { tok1: n1 });

  await page.reload();
  await page.getByRole("button", { name: "Change payment method", exact: true }).click();
  await expect(page.getByText(/Payment method released/i)).toBeVisible();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page).toHaveURL(/\/__test\/checkout-handoff$/);
  expect(startCount).toBe(1);
});

test("status and cancel clear payment session only on HTTP 200 with terminalOutcomeComplete true", async ({
  page, flow,
}) => {
  let statusResponse = {
    status: 202,
    json: {
      ok: true, status: "failed", providerPaymentState: "failed",
      terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false,
      recoveryReason: "Cleanup still running.",
    },
  };
  let cancelResponse = {
    status: 200,
    json: {
      ok: true, cancelled: true, status: "abandoned",
      cleanupPending: false, manualReviewRequired: false,
      recoveryReason: "Cancel lacks affirmative flag.",
    },
  };
  await page.route("**/api/payment/status", (route) => route.fulfill(statusResponse));
  await page.route("**/api/payment/cancel", (route) => route.fulfill(cancelResponse));

  await flow.review();
  await flow.payment();
  const token = makePaymentToken("pr-clear-gate");
  await page.evaluate((tok) => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const hold = JSON.parse(sessionStorage.getItem("my_slot_hold") || "{}");
    const fp = JSON.stringify({
      packageTitle: checkout.packageTitle || "", originalOrderId: checkout.originalOrderId || "",
      startTimeUTC: checkout.startTimeUTC || "", email: checkout.email || "",
      referralCode: checkout.referralCode || "", couponCode: checkout.couponCode || "",
    });
    sessionStorage.setItem("my_slot_hold", JSON.stringify({ ...hold, phase: "payment_pending" }));
    sessionStorage.setItem("payment_session_state", JSON.stringify({
      provider: "dodo", fingerprint: fp, paymentAccessToken: tok, providerOrderReady: false,
      providerPayload: { orderId: "ord-clr", checkoutUrl: `${location.origin}/__test/checkout-handoff`, dodoReturnTag: "tag-clr" },
      result: { refreshedHold: { slotHoldId: hold.holdId, slotHoldToken: hold.holdToken, slotHoldExpiresAt: hold.expiresAt } },
    }));
  }, token);

  await page.reload();
  await page.getByRole("button", { name: "Check payment status", exact: true }).click();
  await expect(page.getByText("Cleanup still running.")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("payment_session_state"))).not.toBeNull();

  statusResponse = {
    status: 200,
    json: {
      ok: true, status: "failed", providerPaymentState: "failed",
      cleanupPending: false, manualReviewRequired: false, recoveryReason: "Missing completion flag.",
    },
  };
  await page.getByRole("button", { name: "Check payment status", exact: true }).click();
  await expect(page.getByText("Missing completion flag.")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("payment_session_state"))).not.toBeNull();

  await page.getByRole("button", { name: "Change payment method", exact: true }).click();
  await expect(page.getByText("Cancel lacks affirmative flag.")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("payment_session_state"))).not.toBeNull();

  cancelResponse = {
    status: 200,
    json: {
      ok: true, cancelled: false, status: "failed", providerPaymentState: "failed",
      terminalOutcomeComplete: true, cleanupPending: false, manualReviewRequired: false,
    },
  };
  await page.getByRole("button", { name: "Change payment method", exact: true }).click();
  await expect(page.getByText(/Payment method released/i)).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("payment_session_state"))).toBeNull();
});

test("tagged Dodo return with an expired hold still reaches /payment-success", async ({ page, flow }) => {
  await flow.review();
  await flow.payment();
  await page.evaluate(() => {
    const checkout = JSON.parse(sessionStorage.getItem("checkout_booking_state") || "{}");
    const hold = JSON.parse(sessionStorage.getItem("my_slot_hold") || "{}");
    const fp = JSON.stringify({
      packageTitle: checkout.packageTitle || "", originalOrderId: checkout.originalOrderId || "",
      startTimeUTC: checkout.startTimeUTC || "", email: checkout.email || "",
      referralCode: checkout.referralCode || "", couponCode: checkout.couponCode || "",
    });
    const expired = "2000-01-01T00:00:00.000Z";
    sessionStorage.setItem("checkout_booking_state", JSON.stringify({ ...checkout, slotHoldExpiresAt: expired }));
    sessionStorage.setItem("my_slot_hold", JSON.stringify({ ...hold, expiresAt: expired, phase: "payment_pending" }));
    sessionStorage.setItem("payment_session_state", JSON.stringify({
      provider: "dodo", fingerprint: fp, paymentAccessToken: "tok-dodo-exp-return",
      providerPayload: { orderId: "ord-exp-ret", checkoutUrl: `${location.origin}/__test/checkout-handoff`, dodoReturnTag: "tag-exp-ret" },
      result: { refreshedHold: { slotHoldId: hold.holdId, slotHoldToken: hold.holdToken, slotHoldExpiresAt: expired } },
    }));
  });
  await page.route("**/api/payment/finalize", (route) =>
    route.fulfill({
      json: { ok: true, status: "booked", bookingId: "booking-dodo-exp-ret", emailDispatchToken: "disp-exp-ret" },
    })
  );
  await page.goto("/payment?dodo_return=1&dodo_session=tag-exp-ret");
  await expect(page).toHaveURL(/\/payment-success/);
});

for (const { name, capture, finalizeCalls, message } of [
  { name: "a rejected PayPal capture", capture: "reject", finalizeCalls: 0, message: /PayPal hasn't confirmed your payment, so your booking may not be saved/ },
  { name: "a declined PayPal capture", capture: "DECLINED", finalizeCalls: 1, message: /PayPal hasn't confirmed your payment, so your booking may not be saved/ },
  { name: "a completed PayPal capture that can't be saved", capture: "COMPLETED", finalizeCalls: 1, message: /Payment succeeded but something went wrong/ },
]) {
  test(`${name} tells the buyer whether they paid`, async ({ page, flow }) => {
    const providers = {
      dodo: { enabled: true, mode: "test" }, razorpay: { enabled: false, mode: "disabled" },
      paypal: { enabled: true, mode: "sandbox", clientId: "fixture-paypal-client" },
    };
    await page.route("**/api/payment/providers", (route) => route.fulfill({ json: { ok: true, providers } }));
    await page.route("**/api/payment/quote", (route) => route.fulfill({ json: {
      ok: true, quoteFingerprint: "fixture-quote", providers,
      quote: { currency: "USD", grossAmount: 84.99, netAmount: 84.99, isFree: false },
    } }));
    let finalized = 0;
    await page.route("**/api/payment/finalize", (route) => {
      finalized += 1;
      return route.fulfill({ status: 409, json: { ok: false, error: "Fixture save failed." } });
    });
    await page.route(/https:\/\/www\.(sandbox\.)?paypal\.com\/sdk\/js/, (route) => route.fulfill({
      contentType: "application/javascript",
      body: `window.paypal = { version: "5.0.0", Buttons: (options) => ({
        isEligible: () => true, close: async () => {}, updateProps: async () => {},
        render: async (container) => {
          const button = document.createElement("button");
          button.textContent = "Fixture PayPal";
          button.onclick = async () => {
            const orderID = await options.createOrder({}, {});
            await options.onApprove({ orderID }, { order: { capture: async () => {
              if (${JSON.stringify(capture)} === "reject") throw new Error("INSTRUMENT_DECLINED");
              return { id: orderID, purchase_units: [{ payments: { captures: [{ status: ${JSON.stringify(capture)} }] } }] };
            } } });
          };
          container.appendChild(button);
        },
      }) };`,
    }));

    await flow.review();
    await flow.payment();
    await page.getByRole("button", { name: "Fixture PayPal", exact: true }).click();
    await expect(page.getByText(message)).toBeVisible();
    await expect(page.getByText(/Payment succeeded/)).toHaveCount(capture === "COMPLETED" ? 1 : 0);
    expect(finalized).toBe(finalizeCalls);
  });
}
