const { test: base, expect } = require("./fixtures/booking-flow.cjs");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const test = base.extend({
  native: [async ({}, use) => {
    const child = fork(require.resolve("./fixtures/booking-hold.mjs"), ["--worker"], { execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const pending = new Map();
    let nextId = 0;
    const ready = new Promise((resolve, reject) => {
      child.on("message", message => {
        if (message.ready) return resolve();
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        message.error ? request.reject(new Error(message.error)) : request.resolve(message.value);
      });
      child.on("exit", code => {
        const error = new Error(`Booking fixture exited (${code})`);
        reject(error);
        for (const request of pending.values()) request.reject(error);
        pending.clear();
      });
    });
    const call = (method, ...args) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.send({ id, method, args });
    });
    try {
      await ready;
      await use({
        post: (...args) => call("post", ...args),
        nextSlotDate: () => call("nextSlotDate"),
        getHold: id => call("getHold", id),
        verifyHold: hold => call("verifyHold", hold),
        evidence: () => call("evidence"),
        get: route => call("get", route),
        setPaymentStatus: (status, options) => call("setPaymentStatus", status, options),
        holdRunsOut: (id, expiredForMs) => call("holdRunsOut", id, expiredForMs),
        restoreClock: () => call("restoreClock"),
        advanceClock: ms => call("advanceClock", ms),
        reconcile: () => call("reconcile"),
        paymentSucceeded: id => call("paymentSucceeded", id),
        paymentRecord: id => call("paymentRecord", id),
        patchPaymentRecord: (id, set) => call("patchPaymentRecord", id, set),
        seedParkedRecords: (id, variants) => call("seedParkedRecords", id, variants),
        setPaymentGeneration: (id, generation) => call("setPaymentGeneration", id, generation),
        createBooking: startTimeUTC => call("createBooking", startTimeUTC),
        webhookRejections: () => call("webhookRejections"),
      });
    } finally {
      if (child.exitCode === null) {
        const exited = once(child, "exit");
        await call("stop");
        await exited;
      }
    }
  }, { scope: "worker" }],
});

test.use({ javaScriptEnabled: true, timezoneId: "Asia/Kolkata", reducedMotion: "reduce", actionTimeout: 10000, navigationTimeout: 20000, trace: "off" });
const nativeBinaries = [process.env.PG_BIN && path.join(process.env.PG_BIN, "postgres"), process.env.POSTGREST_BIN];
test.skip(!nativeBinaries.every(file => file && fs.existsSync(file)), "Needs PG_BIN and POSTGREST_BIN for the native PostgreSQL 17 fixture.");
const readHold = page => page.evaluate(() => JSON.parse(sessionStorage.getItem("my_slot_hold")));
const specifications = "Ryzen 7700 / RTX 4070 · 東京 🦊";
const routeToNative = async (context, native, date) => {
  const fulfillJson = (route, response, body) =>
    route.fulfill({ status: response.status, contentType: "application/json", body: JSON.stringify(body) });
  const nativeRoutes = /\/api\/(holdSlot|releaseHold|payment\/quote|payment\/start|payment\/finalize|payment\/status|payment\/cancel)(?:\?|$)/;
  await context.route(nativeRoutes, async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const response = await native.post(pathname, request.postDataJSON(), request.headers().authorization);
    return fulfillJson(route, response, response.body);
  });
  await context.route(/\/api\/bookingAvailability(?:\?|$)/, async route => {
    const response = await native.get("/api/bookingAvailability");
    const dateSlots = [{ date, times: ["10:00", "11:00"] }];
    const settings = {
      ...response.body.settings,
      dateSlots,
      xocDateSlots: dateSlots,
      vertexEssentialsDateSlots: dateSlots,
      packageDateSlots: [],
    };
    return fulfillJson(route, response, { ...response.body, settings });
  });
  await context.route("https://test.checkout.dodopayments.com/session/**", route => route.fulfill({
    contentType: "text/html", body: "<h1>Fixture provider checkout</h1>",
  }));
};
const expectOnlyElevenOffered = async page => {
  const earliest = page.getByRole("button", { name: /^Earliest available:/ });
  await expect(earliest).toHaveText(/at 11:00 AM$/);
  await earliest.click();
  await expect(page.getByRole("button", { name: "11:00 AM", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "10:00 AM", exact: true })).toBeDisabled();
};
const expectTenOffered = async page => {
  const earliest = page.getByRole("button", { name: /^Earliest available:/ });
  await expect(earliest).toHaveText(/at 10:00 AM$/);
  await earliest.click();
  await expect(page.getByRole("button", { name: "10:00 AM", exact: true })).toBeEnabled();
};
const startDodoCheckout = async (page, flow, native) => {
  await flow.reserve();
  await flow.details();
  await page.getByRole("button", { name: "Review before payment", exact: true }).click();
  await flow.payment();
  await page.getByRole("button", { name: "Pay your way", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture provider checkout", exact: true })).toBeVisible();
  const holdCall = (await native.evidence()).http.findLast(entry => entry.path === "/api/holdSlot");
  return native.getHold(holdCall.response.holdId);
};
const returnFromCheckout = async (page, native) => {
  const started = (await native.evidence()).http.findLast(entry => entry.path === "/api/payment/start").response;
  await page.goto(`/payment?dodo_return=1&dodo_session=${encodeURIComponent(started.providerPayload.dodoReturnTag)}`);
  return `Bearer ${started.paymentAccessToken}`;
};
const expectClosedUnpaid = async (native, held) => {
  const record = await native.paymentRecord(held._id);
  expect(record).toMatchObject({ status: "abandoned", providerPaymentState: "cancelled" });
  expect(record.resourceReleasePending).not.toBe(true);
  expect(record.lateCaptureWatchUntil).toBeTruthy();
  expect((await native.getHold(held._id))?.phase).not.toBe("payment_pending");
};
const expectClosedForCustomer = async (page, context, native, held) => {
  const authorization = await returnFromCheckout(page, native);
  await expect(page.getByText(/^Payment was not completed and the slot was released\./)).toBeVisible();
  expect((await native.evidence()).http.findLast(entry => entry.path === "/api/payment/finalize")).toMatchObject({ status: 200 });
  await expectClosedUnpaid(native, held);
  expect(await native.post("/api/payment/status", {}, authorization)).toMatchObject({ status: 200,
    body: { status: "abandoned", terminalOutcomeComplete: true } });
  expect((await native.post("/api/payment/cancel", {}, authorization)).status).toBe(200);
  const other = await context.newPage();
  await other.goto("/booking");
  await expectTenOffered(other);
  await other.close();
};

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`${viewport.width}px`, () => {
    test.use({ viewport });
    const title = "a slot whose payment is still going through when its hold runs out stays taken for everyone else";
    test(title, async ({ page, context, flow, native }, testInfo) => {
      const date = await native.nextSlotDate();
      await routeToNative(context, native, date);
      await native.setPaymentStatus("processing");
      try {
        const held = await startDodoCheckout(page, flow, native);
        expect(held.phase).toBe("payment_pending");
        await native.holdRunsOut(held._id);
        expect((await native.reconcile()).status).toBe(200);
        expect((await native.getHold(held._id)).phase).toBe("payment_pending");

        const other = await context.newPage();
        await other.goto("/booking");
        await expectOnlyElevenOffered(other);
        await other.goto("/packages");
        await other.getByRole("link", { name: "Book Now" }).first().click();
        await expect(other).toHaveURL(/\/booking\?package=overhaul$/);
        await expectOnlyElevenOffered(other);
        await other.goBack();
        await expect(other).toHaveURL(/\/packages$/);
        await other.goForward();
        await expect(other).toHaveURL(/\/booking\?package=overhaul$/);
        await expectOnlyElevenOffered(other);

        await native.setPaymentStatus("succeeded");
        expect((await native.paymentSucceeded(held._id)).status).toBe(200);
        const consumed = await native.getHold(held._id);
        expect(consumed.phase).toBe("consumed");
        expect(consumed.bookingId).toBeTruthy();
        await other.reload();
        await expectOnlyElevenOffered(other);
        const screenshot = await other.screenshot({ fullPage: true });
        await testInfo.attach("payment-window-other-visitor", { body: screenshot, contentType: "image/png" });
        await other.close();
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    for (const parked of [false, true]) {
      test(`a Dodo attempt that failed in another currency for more than its quote${parked ? " and was parked by an earlier check behind 50 checkouts in owner review" : ""} frees its slot once its hold runs out`, async ({ page, context, flow, native }) => {
        await routeToNative(context, native, await native.nextSlotDate());
        try {
          const held = await startDodoCheckout(page, flow, native);
          await native.setPaymentStatus("failed", { overcharge: 445, currency: "EUR" });
          await native.holdRunsOut(held._id);
          if (parked) {
            await native.patchPaymentRecord(held._id, { status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
              providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch", nextRecoveryAt: "",
              reconciliationRecoveryTerminal: false });
          }
          const kept = parked ? await native.seedParkedRecords(held._id, [
            ...Array.from({ length: 50 }, () => ({ recoveryOwnerReviewRequired: true, reconciliationRecoveryTerminal: false })),
            { reconciliationRecoveryTerminal: true },
            { recoveryReason: "captured_payment_release_requires_review" },
          ]) : [];
          expect((await native.reconcile()).status).toBe(200);
          for (const id of kept) {
            const review = await native.getHold(id);
            expect(review).toMatchObject({ status: "needs_recovery", providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch" });
            expect(review.events.map(event => event.reason)).not.toContain("dodo_capture_check_park_resumed");
          }
          const record = await native.paymentRecord(held._id);
          expect(["failed", "abandoned"]).toContain(record.status);
          expect(record).toMatchObject({ providerPaymentState: "failed" });
          expect(record.recoveryOwnerReviewRequired).not.toBe(true);
          expect((await native.getHold(held._id)).phase).not.toBe("payment_pending");
          const other = await context.newPage();
          await other.goto("/booking");
          await expectTenOffered(other);
          await other.close();
        } finally {
          await native.restoreClock();
          await native.setPaymentStatus(null);
        }
      });
    }

    for (const parked of [false, true]) {
      test(`a Dodo attempt still waiting for a payment method at more than its quote${parked ? " and parked by an earlier check" : ""} closes for the customer and frees its slot once its hold runs out`, async ({ page, context, flow, native }) => {
        await routeToNative(context, native, await native.nextSlotDate());
        try {
          const held = await startDodoCheckout(page, flow, native);
          await native.setPaymentStatus("requires_payment_method", { overcharge: 445 });
          await native.holdRunsOut(held._id);
          if (parked) {
            await native.patchPaymentRecord(held._id, { status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
              providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch", nextRecoveryAt: "",
              reconciliationRecoveryTerminal: null });
          }
          expect((await native.reconcile()).status).toBe(200);
          await expectClosedUnpaid(native, held);
          await native.advanceClock(61 * 60_000);
          expect((await native.reconcile()).status).toBe(200);
          await expectClosedForCustomer(page, context, native, held);
        } finally {
          await native.restoreClock();
          await native.setPaymentStatus(null);
        }
      });
    }

    test("a customer back from a Dodo checkout still waiting for a payment method after its hold ran out sees it closed and the slot freed", async ({ page, context, flow, native }) => {
      await routeToNative(context, native, await native.nextSlotDate());
      try {
        const held = await startDodoCheckout(page, flow, native);
        await native.setPaymentStatus("requires_payment_method", { overcharge: 445 });
        await native.holdRunsOut(held._id);
        await expectClosedForCustomer(page, context, native, held);
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    test("a payment parked by an earlier check keeps its slot while Dodo cannot be reached, then goes to owner review", async ({ page, context, flow, native }) => {
      await routeToNative(context, native, await native.nextSlotDate());
      try {
        const held = await startDodoCheckout(page, flow, native);
        await native.setPaymentStatus("succeeded", { overcharge: 445, lookupsBeforeOutage: 0 });
        await native.holdRunsOut(held._id, 25 * 60 * 60_000);
        await native.patchPaymentRecord(held._id, { status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
          providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch", nextRecoveryAt: "",
          providerPaymentState: "unknown", reconciliationRecoveryTerminal: null });
        for (let run = 0; run < 2; run += 1) {
          expect((await native.reconcile()).status).toBe(200);
          expect(await native.paymentRecord(held._id)).toMatchObject({ status: "needs_recovery",
            providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch" });
          expect((await native.getHold(held._id)).phase).toBe("payment_pending");
        }
        const waiting = await context.newPage();
        await waiting.goto("/booking");
        await expectOnlyElevenOffered(waiting);
        await waiting.close();
        await native.setPaymentStatus("succeeded", { overcharge: 445 });
        expect((await native.reconcile()).status).toBe(200);
        expect(await native.paymentRecord(held._id)).toMatchObject({ status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
          recoveryOwnerReviewRequired: true, providerRecoveryTerminal: true, providerPaymentState: "succeeded" });
        expect((await native.getHold(held._id)).phase).toBe("payment_pending");
        const other = await context.newPage();
        await other.goto("/booking");
        await expectOnlyElevenOffered(other);
        await other.close();
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    test("a payment parked by an earlier check that a later failover generation owns is left to that generation and keeps its slot", async ({ page, context, flow, native }) => {
      await routeToNative(context, native, await native.nextSlotDate());
      try {
        const held = await startDodoCheckout(page, flow, native);
        await native.setPaymentStatus("failed", { overcharge: 445 });
        await native.holdRunsOut(held._id);
        await native.patchPaymentRecord(held._id, { status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
          providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch", nextRecoveryAt: "",
          reconciliationRecoveryTerminal: null });
        await native.setPaymentGeneration(held._id, 1);
        const lookedUp = (await native.evidence()).providerRequests.length;
        expect((await native.reconcile()).status).toBe(200);
        const record = await native.paymentRecord(held._id);
        expect(record).toMatchObject({ status: "needs_recovery", cutoverGeneration: 1,
          providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch" });
        expect(record.events.map(event => event.reason)).not.toContain("dodo_capture_check_park_resumed");
        expect((await native.evidence()).providerRequests.slice(lookedUp)
          .filter(request => request.path.includes(record.providerOrderId))).toEqual([]);
        expect((await native.getHold(held._id)).phase).toBe("payment_pending");
        const other = await context.newPage();
        await other.goto("/booking");
        await expectOnlyElevenOffered(other);
        await other.close();
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    test("a payment parked by an earlier check that Dodo says went through keeps its slot when the next lookup fails", async ({ page, context, flow, native }) => {
      await routeToNative(context, native, await native.nextSlotDate());
      try {
        const held = await startDodoCheckout(page, flow, native);
        await native.setPaymentStatus("succeeded", { lookupsBeforeOutage: 2 });
        await native.holdRunsOut(held._id, 25 * 60 * 60_000);
        await native.patchPaymentRecord(held._id, { status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
          providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch", nextRecoveryAt: "",
          providerPaymentState: "unknown", reconciliationRecoveryTerminal: null });
        expect((await native.reconcile()).status).toBe(200);
        expect(await native.paymentRecord(held._id)).toMatchObject({ providerRecoveryTerminal: false, providerPaymentState: "succeeded" });
        expect((await native.getHold(held._id)).phase).toBe("payment_pending");
        const other = await context.newPage();
        await other.goto("/booking");
        await expectOnlyElevenOffered(other);
        await other.close();
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    test("a payment parked by an earlier check that Dodo says went through with unfinished refund details stays paid and books when the customer returns", async ({ page, context, flow, native }) => {
      await routeToNative(context, native, await native.nextSlotDate());
      try {
        const held = await startDodoCheckout(page, flow, native);
        await native.setPaymentStatus("succeeded", { refundStatus: "full" });
        await native.holdRunsOut(held._id);
        await native.patchPaymentRecord(held._id, { status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
          providerRecoveryTerminal: true, providerRecoveryTerminalReason: "dodo_amount_mismatch", nextRecoveryAt: "",
          providerPaymentState: "unknown", reconciliationRecoveryTerminal: null });
        expect((await native.reconcile()).status).toBe(200);
        expect(await native.paymentRecord(held._id)).toMatchObject({ providerRecoveryTerminal: false, providerPaymentState: "succeeded" });
        expect((await native.getHold(held._id)).phase).toBe("payment_pending");
        const waiting = await context.newPage();
        await waiting.goto("/booking");
        await expectOnlyElevenOffered(waiting);
        await waiting.close();
        await native.setPaymentStatus("succeeded");
        await returnFromCheckout(page, native);
        await expect(page.getByRole("heading", { level: 1, name: "Payment Successful", exact: true })).toBeVisible();
        const booked = await native.getHold(held._id);
        expect(booked.phase).toBe("consumed");
        expect(booked.bookingId).toBeTruthy();
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    test("a captured Dodo payment whose total does not match goes to owner review and keeps its slot", async ({ page, context, flow, native }) => {
      await routeToNative(context, native, await native.nextSlotDate());
      try {
        const held = await startDodoCheckout(page, flow, native);
        await native.setPaymentStatus("succeeded", { overcharge: 445 });
        await native.holdRunsOut(held._id);
        for (let run = 0; run < 2; run += 1) {
          expect((await native.reconcile()).status).toBe(200);
          expect(await native.paymentRecord(held._id)).toMatchObject({ status: "needs_recovery", recoveryReason: "dodo_amount_mismatch",
            recoveryOwnerReviewRequired: true, providerRecoveryTerminal: true, providerPaymentState: "succeeded" });
        }
        expect((await native.paymentRecord(held._id)).events.map(event => event.reason)).not.toContain("dodo_capture_check_park_resumed");
        expect((await native.getHold(held._id)).phase).toBe("payment_pending");
        const other = await context.newPage();
        await other.goto("/booking");
        await expectOnlyElevenOffered(other);
        await other.close();
      } finally {
        await native.restoreClock();
        await native.setPaymentStatus(null);
      }
    });

    for (const canResume of [true, false]) {
      test(`another tab starts payment; revalidation keeps credentials and ${canResume ? "resumes checkout" : "protects the draft without checkout data"}`, async ({ page, context, flow, native }, testInfo) => {
        flow.state.slots = [{ date: await native.nextSlotDate(), times: ["10:00", "11:00"] }];
        await context.route(/\/api\/(holdSlot|releaseHold|payment\/quote|payment\/start|payment\/cancel)(?:\?|$)/, async route => {
          const request = route.request();
          const response = await native.post(new URL(request.url()).pathname, request.postDataJSON(), request.headers().authorization);
          return route.fulfill({ status: response.status, contentType: "application/json", body: JSON.stringify(response.body) });
        });
        // The provider boundary stays inside the fixture; no checkout request is sent.
        await context.route("https://test.checkout.dodopayments.com/session/**", route => route.fulfill({
          contentType: "text/html", body: "<h1>Fixture provider checkout</h1>",
        }));
        await flow.reserve();
        await flow.details();
        await page.getByRole("textbox", { name: "PC specifications", exact: true }).fill(specifications);
        const original = await readHold(page);
        await page.getByRole("button", { name: "Review before payment", exact: true }).click();
        await flow.payment();
        const storage = await page.evaluate(() => Object.entries(sessionStorage));
        const other = await context.newPage();
        await other.goto("/__test/checkout-handoff");
        await other.evaluate(entries => entries.forEach(([key, value]) => sessionStorage.setItem(key, value)), storage);
        await other.goto("/payment");
        await expect(other.getByRole("button", { name: "Pay your way", exact: true })).toBeEnabled();
        await page.bringToFront();
        await page.goto("/booking");
        await page.getByRole("button", { name: "Edit details", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "PC specifications", exact: true })).toHaveValue(specifications);
        if (!canResume) await page.evaluate(() => sessionStorage.removeItem("checkout_booking_state"));
        await page.getByRole("button", { name: "Back", exact: true }).last().click();
        await other.bringToFront();
        await other.getByRole("button", { name: "Pay your way", exact: true }).click();
        await expect(other.getByRole("heading", { name: "Fixture provider checkout", exact: true })).toBeVisible();
        const stored = await native.getHold(original.holdId);
        expect(stored.phase).toBe("payment_pending");
        await page.bringToFront();
        expect((await readHold(page)).phase).toBe("active");
        await page.getByRole("button", { name: "10:00 AM", exact: true }).click();
        await page.getByRole("button", { name: "Next", exact: true }).last().click();
        await expect.poll(() => readHold(page)).toMatchObject({ holdId: original.holdId,
          holdToken: original.holdToken, startTimeUTC: original.startTimeUTC, phase: "payment_pending", paymentStartedElsewhere: true });
        expect(await page.evaluate(() => sessionStorage.getItem("booking_draft"))).toContain(specifications);
        await expect(page.getByRole("heading", { name: "Review your booking", exact: true })).toBeVisible();
        await expect(page.getByText(specifications, { exact: true })).toBeVisible();
        expect(await native.verifyHold({ token: original.holdToken, holdId: stored._id })).toBe(true);
        if (canResume) {
          const checkoutRequests = (await native.evidence()).providerRequests.filter(request => request.path === "/checkouts").length;
          await expect(page.getByRole("alert").filter({ hasText: "Your payment session is already in progress." })).toBeVisible();
          await page.getByRole("button", { name: "Return to payment", exact: true }).click();
          await expect(page.getByRole("heading", { name: "Complete Payment", exact: true })).toBeVisible();
          await page.getByRole("button", { name: "Pay your way", exact: true }).click();
          await expect(page.getByRole("heading", { name: "Fixture provider checkout", exact: true })).toBeVisible();
          expect((await native.evidence()).providerRequests.filter(request => request.path === "/checkouts")).toHaveLength(checkoutRequests);
        } else {
          await expect(page.getByRole("alert").filter({ hasText: "Payment already started in another tab." })).toBeVisible();
          await expect(page.getByRole("button", { name: "11:00 AM", exact: true })).toHaveCount(0);
          await expect(page.getByRole("button", { name: "Return to payment", exact: true })).toHaveCount(0);
          expect(await readHold(page)).toMatchObject({ holdId: original.holdId, holdToken: original.holdToken });
          await page.reload();
          await expect(page.getByText(specifications, { exact: true })).toBeVisible();
          await expect(page.getByRole("alert").filter({ hasText: "Payment already started in another tab." })).toBeVisible();
          expect(await readHold(page)).toMatchObject({ holdId: original.holdId, holdToken: original.holdToken, phase: "payment_pending", paymentStartedElsewhere: true });
          await page.goto("/");
          await page.getByRole("button", { name: "View reservation", exact: true }).click();
          await expect(page.getByRole("alert").filter({ hasText: "Payment already started in another tab." })).toBeVisible();
          await expect(page.getByText(specifications, { exact: true })).toBeVisible();
          await testInfo.attach("other-tab-check-again", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
          await page.getByRole("button", { name: "Check again", exact: true }).click();
          await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeEnabled();
          expect(await readHold(page)).toMatchObject({ holdId: original.holdId, holdToken: original.holdToken, phase: "payment_pending" });
          await other.bringToFront();
          await other.goto("/booking");
          await other.getByRole("button", { name: "Release payment", exact: true }).click();
          await expect(other.getByText(/Payment method released/)).toBeVisible();
          await other.getByRole("button", { name: "Back", exact: true }).last().click();
          await other.getByRole("button", { name: "Release Slot", exact: true }).click();
          await expect.poll(() => readHold(other)).toBeNull();
          await page.bringToFront();
          await page.getByRole("button", { name: "Check again", exact: true }).click();
          await expect(page.getByRole("textbox", { name: "PC specifications", exact: true })).toHaveValue(specifications);
          const recovered = await readHold(page);
          expect(recovered).toMatchObject({ holdId: original.holdId, startTimeUTC: original.startTimeUTC, phase: "active" });
          expect(recovered.paymentStartedElsewhere).toBeUndefined();
          expect(recovered.holdToken).not.toBe(original.holdToken);
          expect(await native.verifyHold({ token: recovered.holdToken, holdId: recovered.holdId })).toBe(true);
        }
        const evidence = await native.evidence();
        expect(evidence.blocked).toEqual([]);
        await testInfo.attach("native-reservation", { body: JSON.stringify(evidence, null, 2), contentType: "application/json" });
        await other.close();
      });
    }
  });
}

test("a paid Dodo checkout whose webhook has to be retried logs why on every attempt", async ({ page, context, flow, native }) => {
  await routeToNative(context, native, await native.nextSlotDate());
  await native.setPaymentStatus("processing");
  try {
    const held = await startDodoCheckout(page, flow, native);
    const { _id: recordId } = await native.paymentRecord(held._id);
    const deliver = async () => {
      const before = (await native.webhookRejections()).length;
      const response = await native.paymentSucceeded(held._id);
      return { status: response.status, lines: (await native.webhookRejections()).slice(before) };
    };
    const retried = (reason, status = 503) => ({ status, lines: [{ event: "payment_webhook_rejected", provider: "dodo", status, reason,
      event_id: `fixture_paid_${recordId}`, event_type: "payment.succeeded" }] });
    expect(await deliver()).toEqual(retried("dodo_payment_processing"));

    await native.setPaymentStatus("succeeded");
    const leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
    await native.patchPaymentRecord(held._id, { status: "finalizing", finalizationLeaseId: "fixture-other-finalizer", finalizationLeaseExpiresAt: leaseExpiresAt });
    expect(await deliver()).toEqual(retried("payment_finalization_in_progress"));

    await native.patchPaymentRecord(held._id, { status: "needs_recovery", finalizationLeaseId: "", finalizationLeaseExpiresAt: "", recoveryOwnerReviewRequired: true });
    expect(await deliver()).toEqual(retried("payment_owner_review_required"));

    await native.patchPaymentRecord(held._id, { status: "refunded", recoveryOwnerReviewRequired: false, refundRequiresBookingSync: true });
    expect(await deliver()).toEqual(retried("refund_requires_booking_sync"));

    await native.patchPaymentRecord(held._id, { status: "needs_recovery", refundRequiresBookingSync: false });
    await native.createBooking(held.startTimeUTC);
    expect(await deliver()).toEqual(retried("booking_commit_failed_409"));

    const gatewayError = { status: 502, body: { message: "Synthetic gateway error" } };
    const gatewayPage = { body: "Synthetic gateway page" };
    await native.setPaymentStatus("succeeded", { pendingRefund: true, refundLookup: gatewayError });
    expect(await deliver()).toEqual(retried("dodo_refund_lookup_failed_502"));
    await native.setPaymentStatus("succeeded", { pendingRefund: true, refundLookup: gatewayPage });
    expect(await deliver()).toEqual(retried("dodo_refund_lookup_response_invalid"));
    await native.setPaymentStatus("succeeded", { pendingRefund: true, openDispute: true, refundLookup: gatewayError });
    expect(await deliver()).toEqual(retried("dodo_refund_lookup_failed_502"));
    await native.setPaymentStatus("succeeded", { pendingRefund: true, openDispute: true, refundLookup: gatewayPage });
    expect(await deliver()).toEqual(retried("dodo_refund_lookup_response_invalid", 409));
  } finally {
    await native.setPaymentStatus(null);
  }
});
