import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { createBookingHoldFixture } from "./fixtures/booking-hold.mjs";

let fixture, couponChild, couponCall;
before(async () => {
  couponChild = fork(new URL("./fixtures/booking-coupons.mjs", import.meta.url), [], {
    execArgv: [],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const pending = new Map();
  let nextId = 0;
  const ready = new Promise((resolve, reject) => {
    couponChild.on("message", (message) => {
      if (message.ready) return resolve();
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      message.error ? request.reject(new Error(message.error)) : request.resolve(message.value);
    });
    couponChild.on("exit", (code) => {
      const error = new Error(`Coupon fixture exited (${code})`);
      reject(error);
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    });
  });
  couponCall = (method, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      couponChild.send({ id, method, args });
    });
  await ready;
  fixture = await createBookingHoldFixture();
});

after(async () => {
  await fixture?.stop();
  if (couponChild?.exitCode === null) {
    const exited = once(couponChild, "exit");
    await couponCall("stop");
    await exited;
  }
});

const refresh = (payload, credentials = {}) =>
  fixture.post("/api/holdSlot", {
    startTimeUTC: payload.startTimeUTC,
    packageTitle: payload.packageTitle,
    previousHoldId: payload.slotHoldId,
    previousHoldToken: payload.slotHoldToken,
    ...credentials,
  });
const paymentMessage = "This slot already has a payment session in progress.";

const withDatabaseLimiter = async (run) => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousSecret = process.env.RATE_LIMIT_HASH_SECRET;
  process.env.NODE_ENV = "development";
  process.env.RATE_LIMIT_HASH_SECRET = "fixture-only-rate-limit";
  try {
    await run();
  } finally {
    process.env.NODE_ENV = previousNodeEnv;
    if (previousSecret === undefined) delete process.env.RATE_LIMIT_HASH_SECRET;
    else process.env.RATE_LIMIT_HASH_SECRET = previousSecret;
  }
};

const reserve = async () => {
  const payload = await fixture.hold();
  const response = fixture.evidence.http.findLast((entry) => entry.path === "/api/holdSlot").response;
  assert.ok(new Date(response.expiresAt).getTime() > Date.now());
  return { ...payload, slotHoldExpiresAt: response.expiresAt };
};

test("live payment hold identifies its owner without exposing credentials to foreign callers", async () => {
  const payload = await fixture.hold();
  assert.equal((await fixture.start(payload)).status, 200);
  const before = await fixture.snapshot(payload.startTimeUTC);
  const own = await refresh(payload);
  assert.equal(own.status, 409);
  assert.deepEqual(own.body, { ok: false, message: paymentMessage, code: "hold_payment_in_progress" });
  const foreign = await refresh(payload, { previousHoldToken: "invalid-token" });
  assert.equal(foreign.status, 409);
  assert.deepEqual(foreign.body, { ok: false, message: paymentMessage });
  assert.deepEqual(await fixture.snapshot(payload.startTimeUTC), before);
  assert.deepEqual(fixture.evidence.blocked, []);
});

test("unconfigured, sub-minute, and past slots are refused without creating holds", async () => {
  const date = fixture.nextSlotDate();
  for (const [startTimeUTC, message] of [
    [`${date}T04:31:00.000Z`, "This time is not available for the selected package."],
    [`${date}T04:30:30.000Z`, "startTimeUTC must be an exact configured minute."],
  ]) {
    const response = await fixture.post(
      "/api/holdSlot",
      { startTimeUTC, packageTitle: "Performance Vertex Overhaul" },
      "",
      { "x-forwarded-for": "192.0.2.51" }
    );
    assert.equal(response.status, 400);
    assert.equal(response.body.message, message);
  }
  const pastStart = new Date(Math.floor((Date.now() - 86_400_000) / 60_000) * 60_000).toISOString();
  try {
    await fixture.slotAt(pastStart);
    const past = await fixture.post(
      "/api/holdSlot",
      { startTimeUTC: pastStart, packageTitle: "Performance Vertex Overhaul" },
      "",
      { "x-forwarded-for": "192.0.2.58" }
    );
    assert.equal(past.status, 400);
    assert.equal(past.body.message, "This time has already started.");
  } finally {
    await fixture.restoreSettings();
  }
});

test("rate limiting, limiter outages, commerce pauses, and unreachable DB refuse holds cleanly", async (t) => {
  const startTimeUTC = `${fixture.nextSlotDate()}T04:30:00.000Z`;
  const body = { startTimeUTC, packageTitle: "Performance Vertex Overhaul" };
  await withDatabaseLimiter(async () => {
    const now = Date.now();
    const clock = t.mock.method(Date, "now", () => now);
    try {
      for (let index = 0; index < 20; index += 1) {
        const res = await fixture.post("/api/holdSlot", body, "", { "x-forwarded-for": "192.0.2.52" });
        assert.equal(res.status, index === 0 ? 200 : 409);
      }
      const limited = await fixture.post("/api/holdSlot", body, "", { "x-forwarded-for": "192.0.2.52" });
      assert.equal(limited.status, 429);

      const limiterSlot = `${fixture.nextSlotDate()}T04:30:00.000Z`;
      const beforeLimiter = await fixture.snapshot(limiterSlot);
      await fixture.setFault("limiter");
      let limiterOutage;
      try {
        limiterOutage = await fetch(`${fixture.baseURL}/api/holdSlot`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: fixture.baseURL, "x-forwarded-for": "192.0.2.60" },
          body: JSON.stringify({ startTimeUTC: limiterSlot, packageTitle: "Performance Vertex Overhaul" }),
        });
      } finally {
        await fixture.clearFault("limiter");
      }
      assert.equal(limiterOutage.status, 503);
      assert.equal(limiterOutage.headers.get("retry-after"), "30");
      assert.deepEqual(await limiterOutage.json(), { ok: false, error: "Request protection is temporarily unavailable." });
      assert.deepEqual(await fixture.snapshot(limiterSlot), beforeLimiter);

      const previousPause = process.env.COMMERCE_STARTS_PAUSED;
      process.env.COMMERCE_STARTS_PAUSED = "1";
      try {
        const paused = await fixture.post("/api/holdSlot", body, "", { "x-forwarded-for": "192.0.2.53" });
        assert.equal(paused.status, 503);
        assert.equal(paused.body.code, "commerce_starts_paused");
      } finally {
        if (previousPause === undefined) delete process.env.COMMERCE_STARTS_PAUSED;
        else process.env.COMMERCE_STARTS_PAUSED = previousPause;
      }
    } finally {
      clock.mock.restore();
    }
  });

  await fixture.setFault("unreachable");
  try {
    const unreachable = await fetch(`${fixture.baseURL}/api/holdSlot`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: fixture.baseURL, "x-forwarded-for": "192.0.2.61" },
      body: JSON.stringify(body),
    });
    assert.equal(unreachable.status, 503);
    assert.equal((await unreachable.json()).code, "commerce_control_unavailable");
  } finally {
    await fixture.clearFault("unreachable");
  }
});

test("legacy paid booking creates its payment record and Razorpay webhook recovers missing hold", async () => {
  const payload = await fixture.hold();
  const response = await fixture.post("/api/ref/createBooking", {
    ...payload,
    status: "captured",
    paymentProvider: "paypal",
    paypalOrderId: "fixture_legacy_order",
    payerEmail: payload.email,
    displayDate: "Monday, January 15, 2099",
    displayTime: "10:00 AM",
    deferEmailsUntilConfirmation: true,
  });
  assert.equal(response.status, 200, JSON.stringify(response));
  const records = await fixture.commerce.fetch(
    '*[_type == "paymentRecord" && provider == "paypal" && providerOrderId == $id]',
    { id: "fixture_legacy_order" }
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].bookingId, response.body.bookingId);

  const histPayload = await fixture.hold();
  fixture.setPaymentStatus("succeeded");
  try {
    const histStart = await fixture.start(histPayload);
    assert.equal(histStart.status, 200, JSON.stringify(histStart));
    const histRec = await fixture.commerce.fetch(
      '*[_type == "paymentRecord" && bookingPayload.slotHoldId == $id][0]',
      { id: histPayload.slotHoldId }
    );
    const refId = "referral.fixture.historical";
    await fixture.content.create({
      _id: refId,
      _type: "referral",
      creatorEmail: "creator@example.invalid",
      registrationStatus: "active",
      successfulReferrals: 4,
    });
    const reusedCode = "reused-code";
    const otherRef = "referral.fixture.other";
    await fixture.content.create({
      _id: otherRef,
      _type: "referral",
      slug: { _type: "slug", current: reusedCode },
      registrationStatus: "active",
    });
    const { fetchReferralEarnings } = await import("../src/server/api/ref/payoutUtils.js");
    const earned = async (referralId, referralCode) =>
      (await fetchReferralEarnings({ client: fixture.commerce, referralId, referralCode })).total;
    await fixture.commerce.create({
      _id: "coupon.fixture.historical",
      _type: "coupon",
      code: "HISTORICAL",
      isActive: true,
      discountType: "percent",
      discountPercent: 10,
      canCombineWithReferral: true,
      timesUsed: 0,
      activeReservations: 0,
      maxUses: 0,
      backendOwner: "supabase",
      cutoverGeneration: 0,
    });
    const completedAt = "2099-01-15T10:05:00.000Z";
    await fixture.commerce
      .patch(histRec._id)
      .set({
        historicalBookingReconstruction: true,
        emailDispatch: { allSent: true, client: { sent: true }, owner: { sent: true } },
        lastEmailDispatchAt: completedAt,
        pricingSnapshot: {
          ...histRec.pricingSnapshot,
          effectiveReferralId: refId,
          effectiveReferralCode: reusedCode,
          commissionPercent: 20,
          commissionAmount: 10.99,
        },
        bookingPayload: {
          ...histRec.bookingPayload,
          couponCode: "HISTORICAL",
          referralId: refId,
          referralCode: reusedCode,
        },
      })
      .commit();
    const emailsBefore = fixture.evidence.providerRequests.filter((r) => r.path === "/emails").length;
    const redBefore = await fixture.commerce.fetch('*[_type == "couponRedemption"]{_id}');
    const histFin = await fixture.post("/api/payment/finalize", {}, `Bearer ${histStart.body.paymentAccessToken}`);
    assert.equal(histFin.status, 200, JSON.stringify(histFin));
    assert.deepEqual(await fixture.commerce.fetch('*[_type == "couponRedemption"]{_id}'), redBefore);
    assert.equal(fixture.evidence.providerRequests.filter((r) => r.path === "/emails").length, emailsBefore);
    assert.equal((await fixture.content.getDocument(refId)).successfulReferrals, 4);
    assert.equal((await fixture.commerce.getDocument(histFin.body.bookingId)).emailDispatchClientSentAt, completedAt);
    assert.deepEqual([await earned(refId, "renamed-creator"), await earned(otherRef, reusedCode)], [10.99, 0]);
    await fixture.commerce.patch(histRec._id).set({ status: "needs_recovery" }).commit();
    const histRetry = await fixture.post("/api/payment/finalize", {}, `Bearer ${histStart.body.paymentAccessToken}`);
    assert.equal(histRetry.status, 200, JSON.stringify(histRetry));
    assert.equal(histRetry.body.bookingId, histFin.body.bookingId);

    const { applyBookingRefund } = await import("../src/server/api/ref/bookingRefunds.js");
    for (const flagged of [true, false]) {
      fixture.setPaymentStatus("succeeded");
      const latePayload = await fixture.hold();
      const lateStart = await fixture.start(latePayload);
      assert.equal(lateStart.status, 200, JSON.stringify(lateStart));
      const lateRec = await fixture.commerce.fetch(
        '*[_type == "paymentRecord" && bookingPayload.slotHoldId == $id][0]',
        { id: latePayload.slotHoldId }
      );
      const lateRef = `referral.fixture.late.${flagged}`;
      await fixture.content.create({
        _id: lateRef,
        _type: "referral",
        registrationStatus: "active",
        successfulReferrals: flagged ? 4 : 3,
      });
      await fixture.commerce
        .patch(lateRec._id)
        .set({
          capturedAfterAbandonment: true,
          ...(flagged ? { historicalBookingReconstruction: true, historicalAccountingPreserved: true } : {}),
          pricingSnapshot: {
            ...lateRec.pricingSnapshot,
            effectiveReferralId: lateRef,
            ...(flagged ? { effectiveReferralCode: reusedCode } : {}),
            commissionPercent: 20,
            commissionAmount: 10.99,
          },
        })
        .commit();
      const lateFin = await fixture.post("/api/payment/finalize", {}, `Bearer ${lateStart.body.paymentAccessToken}`);
      assert.equal(lateFin.status, 200, JSON.stringify(lateFin));
      const rebuilt = await fixture.commerce.getDocument(lateFin.body.bookingId);
      assert.equal(rebuilt.requiresReschedule, true);
      assert.equal(rebuilt.commissionAmount, 10.99);
      assert.deepEqual([await earned(lateRef, `late-${flagged}`), await earned(otherRef, reusedCode)], [10.99, 0]);
      assert.equal((await fixture.content.getDocument(lateRef)).successfulReferrals, 4);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await applyBookingRefund({
          client: fixture.commerce,
          paymentRecord: await fixture.commerce.getDocument(lateRec._id),
          refund: { full: true, type: "full", id: `refund_late_${flagged}` },
        });
        assert.equal((await fixture.content.getDocument(lateRef)).successfulReferrals, 3);
      }
      assert.equal(rebuilt.referral?._ref, lateRef);
      assert.equal((await fixture.commerce.getDocument(rebuilt._id)).commissionAmount, 0);
    }
  } finally {
    fixture.setPaymentStatus(null);
  }

  const expPayload = await reserve();
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    String(input) === "https://api.resend.com/emails"
      ? Promise.resolve(Response.json({ id: "email_expired_hold" }))
      : prevFetch(input, init);
  try {
    await fixture.holdRunsOut(expPayload.slotHoldId);
    const expBooking = await fixture.post("/api/ref/createBooking", {
      ...expPayload,
      packagePrice: "$54.95",
      status: "captured",
      paymentProvider: "paypal",
      paypalOrderId: `order_${expPayload.slotHoldId}`,
      payerEmail: expPayload.email,
      displayDate: "Monday, January 15, 2099",
      displayTime: "10:00 AM",
      deferEmailsUntilConfirmation: false,
    });
    assert.equal(expBooking.status, 200, JSON.stringify(expBooking));
    const [expDoc] = await fixture.commerce.fetch('*[_type == "booking" && startTimeUTC == $start]', {
      start: expPayload.startTimeUTC,
    });
    assert.equal(expDoc.slotReservationState, "reconciled_after_expired_hold");
  } finally {
    fixture.restoreClock();
    globalThis.fetch = prevFetch;
  }

  const rzpPayload = await reserve();
  const keys = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    RAZORPAY_KEY_ID: "rzp_test_fixture",
    RAZORPAY_KEY_SECRET: "fixture-secret",
    RAZORPAY_WEBHOOK_SECRET: "fixture-webhook-secret",
  });
  const originalFetch = globalThis.fetch;
  const payment = {
    id: "payment_webhook_fixture",
    order_id: "order_webhook_fixture",
    status: "captured",
    captured: true,
    amount: 5495,
    amount_refunded: 0,
    refund_status: null,
    currency: "USD",
  };
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.startsWith("https://api.razorpay.com/v1/orders?")) return Promise.resolve(Response.json({ items: [] }));
    if (url === "https://api.razorpay.com/v1/orders") {
      return Promise.resolve(
        Response.json({
          id: payment.order_id,
          amount: payment.amount,
          currency: payment.currency,
          receipt: JSON.parse(init.body).receipt,
          status: "created",
        })
      );
    }
    if (url === `https://api.razorpay.com/v1/payments/${payment.id}`) return Promise.resolve(Response.json(payment));
    return originalFetch(input, init);
  };
  try {
    const quote = await fixture.post("/api/payment/quote", { bookingPayload: rzpPayload });
    const started = await fixture.post("/api/payment/start", {
      provider: "razorpay",
      bookingPayload: rzpPayload,
      quoteFingerprint: quote.body.quoteFingerprint,
    });
    assert.equal(started.status, 200, JSON.stringify(started));
    await fixture.holdRunsOut(rzpPayload.slotHoldId);
    await fixture.commerce.delete(rzpPayload.slotHoldId);
    const event = { id: "event_webhook_fixture", event: "payment.captured", payload: { payment: { entity: payment } } };
    const signature = createHmac("sha256", "fixture-webhook-secret").update(JSON.stringify(event)).digest("hex");
    const webhook = await fixture.post("/api/payment/webhook/razorpay", event, "", { "x-razorpay-signature": signature });
    assert.equal(webhook.status, 200, JSON.stringify(webhook));
    const bookings = await fixture.commerce.fetch('*[_type == "booking" && startTimeUTC == $start]', {
      start: rzpPayload.startTimeUTC,
    });
    assert.equal(bookings.length, 1);
    assert.equal(bookings[0].slotReservationState, "reconciled_after_missing_hold");
  } finally {
    fixture.restoreClock();
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("booking rejects coupons targeted at another package or disallowed with referrals", async () => {
  await couponCall("create", {
    _id: "coupon.targeted",
    _type: "coupon",
    code: "TARGETED",
    discountType: "fixed",
    discountAmount: 10,
    eligiblePackages: [{ _ref: "package.fixture.2" }],
    canCombineWithReferral: true,
    isActive: true,
    timesUsed: 0,
  });
  const targeted = await couponCall("post", "/api/ref/createBooking", {
    ...(await couponCall("hold")),
    status: "captured",
    paymentProvider: "paypal",
    paypalOrderId: "targeted-order",
    couponCode: "TARGETED",
  });
  assert.equal(targeted.status, 400);
  assert.deepEqual(targeted.body, { error: "This coupon is not valid for the selected package." });

  await couponCall("create", {
    _id: "referral.noclub",
    _type: "referral",
    slug: { _type: "slug", current: "noclub" },
    registrationStatus: "active",
    currentCommissionPercent: 20,
    currentDiscountPercent: 10,
  });
  await couponCall("create", {
    _id: "coupon.noclub",
    _type: "coupon",
    code: "NOCLUB",
    discountType: "percent",
    discountPercent: 5,
    canCombineWithReferral: false,
    isActive: true,
    timesUsed: 0,
  });
  const combined = await couponCall("post", "/api/ref/createBooking", {
    ...(await couponCall("hold")),
    status: "captured",
    paymentProvider: "paypal",
    paypalOrderId: "noclub-order",
    couponCode: "NOCLUB",
    referralCode: "noclub",
  });
  assert.equal(combined.status, 400);
  assert.deepEqual(combined.body, { error: "This coupon can't be combined with a referral discount." });
});

test("slot switch succeeds when previous hold changes and releaseHold returns 409 on concurrent phase change", async () => {
  const original = await fixture.hold();
  const targetStart = `${fixture.nextSlotDate()}T05:30:00.000Z`;
  let switchedInjected = false;
  fixture.setRequestHook(async (phase, request) => {
    if (
      !switchedInjected &&
      phase === "before" &&
      String(request?.path || "").endsWith("/roo_apply_commerce_document_mutations") &&
      request.body?.p_mutations?.length === 2
    ) {
      switchedInjected = true;
      await fixture.setHoldPhase(original.slotHoldId, "payment_pending");
    }
  });
  let switched;
  try {
    switched = await fixture.post("/api/holdSlot", {
      startTimeUTC: targetStart,
      packageTitle: original.packageTitle,
      previousHoldId: original.slotHoldId,
      previousHoldToken: original.slotHoldToken,
    });
  } finally {
    fixture.setRequestHook(null);
  }
  assert.equal(switchedInjected, true);
  assert.equal(switched.status, 200, JSON.stringify(switched));
  assert.equal((await fixture.commerce.getDocument(original.slotHoldId)).phase, "payment_pending");

  const payload = await fixture.hold();
  let releaseInjected = false;
  fixture.setRequestHook(async (phase, request) => {
    if (
      !releaseInjected &&
      phase === "before" &&
      String(request?.path || "").endsWith("/roo_apply_commerce_document_mutations")
    ) {
      releaseInjected = true;
      await fixture.setHoldPhase(payload.slotHoldId, "payment_pending");
    }
  });
  let releaseRes;
  try {
    releaseRes = await fixture.post("/api/releaseHold", {
      holdId: payload.slotHoldId,
      holdToken: payload.slotHoldToken,
    });
  } finally {
    fixture.setRequestHook(null);
  }
  assert.equal(releaseInjected, true);
  assert.equal(releaseRes.status, 409, JSON.stringify(releaseRes));
  assert.equal((await fixture.commerce.getDocument(payload.slotHoldId)).phase, "payment_pending");
});

test("started owned hold cannot refresh and legacy Razorpay booking requires signature and transaction IDs", async () => {
  const { buildSlotHoldId } = await import("../src/server/booking/slotIdentity.js");
  const { issueHoldToken } = await import("../src/server/booking/holdToken.js");
  const startTimeUTC = new Date(Math.floor((Date.now() - 2 * 86_400_000) / 60_000) * 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 1_200_000).toISOString();
  const holdId = buildSlotHoldId(startTimeUTC);
  const holdNonce = "fixture-started";
  try {
    await fixture.slotAt(startTimeUTC);
    await fixture.commerce.create({
      _id: holdId,
      _type: "slotHold",
      startTimeUTC,
      packageTitle: "Performance Vertex Overhaul",
      expiresAt,
      holdNonce,
      phase: "active",
      backendOwner: "supabase",
      cutoverGeneration: 0,
    });
    const before = await fixture.snapshot(startTimeUTC);
    const token = issueHoldToken({ holdId, startTimeUTC, expiresAt, holdNonce, backend: "supabase", cutoverGeneration: 0 });
    const startedResp = await fixture.post(
      "/api/holdSlot",
      { startTimeUTC, packageTitle: "Performance Vertex Overhaul", previousHoldId: holdId, previousHoldToken: token },
      "",
      { "x-forwarded-for": "192.0.2.59" }
    );
    assert.equal(startedResp.status, 400);
    assert.equal(startedResp.body.message, "This time has already started.");
    assert.deepEqual(await fixture.snapshot(startTimeUTC), before);
  } finally {
    await fixture.restoreSettings();
  }

  const payload = await reserve();
  const legacyBase = {
    ...payload,
    status: "captured",
    paymentProvider: "razorpay",
    razorpayOrderId: "order_fixture",
    razorpayPaymentId: "payment_fixture",
    displayDate: "Monday, January 15, 2099",
    displayTime: "10:00 AM",
    deferEmailsUntilConfirmation: true,
  };
  const noSig = await fixture.post("/api/ref/createBooking", legacyBase);
  assert.equal(noSig.status, 400, JSON.stringify(noSig));
  assert.deepEqual(noSig.body, { error: "Missing payment verification fields." });
  assert.equal((await fixture.commerce.getDocument(payload.slotHoldId)).phase, "active");

  const noIds = await fixture.post("/api/ref/createBooking", {
    ...legacyBase,
    razorpayOrderId: "",
    razorpayPaymentId: "",
    razorpaySignature: "fixture_signature",
  });
  assert.equal(noIds.status, 400, JSON.stringify(noIds));
  const release = await fixture.post("/api/releaseHold", {
    holdId: payload.slotHoldId,
    holdToken: payload.slotHoldToken,
  });
  assert.equal(release.status, 200, JSON.stringify(release));
  assert.equal((await fixture.commerce.getDocument(payload.slotHoldId)).phase, "released");

  const forgedPayload = await reserve();
  const savedKey = process.env.RAZORPAY_KEY_ID;
  const savedSecret = process.env.RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_KEY_ID = "rzp_test_fixture";
  process.env.RAZORPAY_KEY_SECRET = "fixture-secret";
  try {
    const forged = await fixture.post("/api/ref/createBooking", {
      ...legacyBase,
      ...forgedPayload,
      razorpaySignature: "invalid",
    });
    assert.equal(forged.status, 400, JSON.stringify(forged));
    assert.deepEqual(forged.body, { error: "Payment verification failed." });
    assert.deepEqual(
      await fixture.commerce.fetch('*[_type == "booking" && startTimeUTC == $start]', {
        start: forgedPayload.startTimeUTC,
      }),
      []
    );
  } finally {
    if (savedKey === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = savedKey;
    if (savedSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = savedSecret;
  }

  const pair = [await reserve(), await reserve()];
  const sharedResponses = await Promise.all(
    pair.map((item) =>
      fixture.post("/api/ref/createBooking", {
        ...item,
        packagePrice: "$54.95",
        status: "captured",
        paymentProvider: "paypal",
        paypalOrderId: "order_shared_proof",
        payerEmail: item.email,
        displayDate: "Monday, January 15, 2099",
        displayTime: "10:00 AM",
        deferEmailsUntilConfirmation: true,
      })
    )
  );
  assert.deepEqual(sharedResponses.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(sharedResponses.find((r) => r.status === 409).body, {
    error: "Booking time changed for this request key.",
  });
});
