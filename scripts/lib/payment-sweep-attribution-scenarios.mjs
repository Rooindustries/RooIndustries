import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  fixtureMail,
  fixturePackage,
  fixtureStart,
  paypalOrders,
  postPayPalCaptureWebhook,
  recordProviderCalls,
  seedFixtureSlot,
  startPayPalCheckout,
  withEnv,
} from "./payment-sweep-ads-fixtures.mjs";

const journeyId = "5b0f1c9e-3a4d-4e5f-8a6b-7c8d9e0f1a2b";

const v2Input = {
  version: 2,
  journeyId: journeyId.toUpperCase(),
  phone: "919876543210",
  firstTouch: {
    capturedAt: "2026-11-01T09:00:00.000Z",
    landingPath: "/",
    referrerHost: "L.Facebook.com",
    source: "meta.ads",
    medium: "paid  social",
    campaign: "spring sale",
    content: "ad+1",
    term: "2026",
    fbclid: "IwAR.fixture_1",
    email: "customer@example.invalid",
  },
  lastTouch: {
    capturedAt: "2026-11-10T09:00:00Z",
    landingPath: "/download/private-token",
    creatorCode: "friend",
    source: "newsletter",
    campaign: "winter\u0000 deal",
    content: "buyer@example.invalid",
    gclid: "Cj0K.fixture-2",
    fbclid: "not a click id",
    term: "212-555-0199 212-555-0198",
    medium: "example.com?token=sample",
  },
};

const v2Expected = {
  version: 2,
  journeyId,
  firstTouch: {
    capturedAt: "2026-11-01T09:00:00.000Z",
    landingPath: "/",
    referrerHost: "l.facebook.com",
    source: "meta.ads",
    medium: "paid social",
    campaign: "spring sale",
    content: "ad+1",
    term: "2026",
    fbclid: "IwAR.fixture_1",
  },
  lastTouch: {
    capturedAt: "2026-11-10T09:00:00.000Z",
    landingPath: "/",
    creatorCode: "friend",
    source: "newsletter",
    campaign: "winter deal",
    gclid: "Cj0K.fixture-2",
  },
};

const v1Input = {
  version: 1,
  journeyId,
  capturedAt: "2026-09-11T10:00:00.000Z",
  landingPath: "/packages",
  creatorCode: "winton",
  source: "creator",
  campaign: "vertex-max",
};

const v1Touch = {
  capturedAt: "2026-09-11T10:00:00.000Z",
  landingPath: "/packages",
  creatorCode: "winton",
  source: "creator",
  campaign: "vertex-max",
};

const flood = (unit) => unit.repeat(100_000);
const floodedTouch = (capturedAt) => ({
  capturedAt,
  landingPath: `/packages${flood("p")}`,
  referrerHost: `${flood("h")}.com`,
  creatorCode: flood("c"),
  source: flood("s"),
  medium: flood("m"),
  campaign: flood("n"),
  content: flood("o"),
  term: flood("t"),
  fbclid: flood("f"),
  gclid: flood("g"),
});
const cutTouch = (capturedAt) => ({
  capturedAt,
  landingPath: "/",
  source: "s".repeat(100),
  medium: "m".repeat(100),
  campaign: "n".repeat(100),
  content: "o".repeat(100),
  term: "t".repeat(100),
});
const floodedInput = {
  version: 2,
  journeyId,
  firstTouch: floodedTouch("2026-11-01T09:00:00.000Z"),
  lastTouch: floodedTouch("2026-11-10T09:00:00.000Z"),
};
const floodedExpected = {
  version: 2,
  journeyId,
  firstTouch: cutTouch("2026-11-01T09:00:00.000Z"),
  lastTouch: cutTouch("2026-11-10T09:00:00.000Z"),
};

const THIRTY_DAYS_MS = 30 * 86_400_000;
const refCookie = (entry) => `roo_ref=${encodeURIComponent(JSON.stringify(entry))}`;

const jsonReq = async (origin, reqPath, { method = "POST", headers = {}, body } = {}) => {
  const response = await fetch(`${origin}${reqPath}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
};

const cleanCreatorsAndCoupons = async (ctx) => {
  await ctx.sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended('cms-reference-integrity', 0))`;
    await tx`delete from commerce.coupon_redemptions`;
    await tx`delete from commerce.coupons`;
    await tx`delete from commerce.referral_ledger`;
    await tx`delete from migration.source_documents where document_type in ('referral', 'coupon', 'couponRedemption', 'couponReservation', 'referralIdentityClaim')`;
  });
};

const createHoldForSlot = async (
  ctx,
  {
    id = "slotHold.fixture",
    startTimeUTC = fixtureStart,
    phase = "holding",
    expiresAt = new Date(Date.now() + 1_800_000).toISOString(),
    holdNonce = "fixture-hold-owner",
  } = {}
) => {
  const { issueHoldToken } = await import("../../src/server/booking/holdToken.js");
  await ctx.commerce.create({
    _id: id,
    _type: "slotHold",
    backendOwner: "supabase",
    cutoverGeneration: 0,
    startTimeUTC,
    packageTitle: fixturePackage,
    phase,
    holdNonce,
    expiresAt,
  });
  return {
    slotHoldId: id,
    slotHoldToken: issueHoldToken({
      holdId: id,
      startTimeUTC,
      expiresAt,
      holdNonce,
      backend: "supabase",
      cutoverGeneration: 0,
    }),
    slotHoldExpiresAt: expiresAt,
  };
};

const baseBookingPayload = (hold, extra = {}) => ({
  packageTitle: fixturePackage,
  email: "customer@example.invalid",
  discord: "fixture",
  specs: "synthetic computer",
  mainGame: "fixture game",
  localTimeZone: "Asia/Kolkata",
  startTimeUTC: fixtureStart,
  ...hold,
  ...extra,
});

const payWithAttribution = async (ctx, salesAttribution) => {
  const {
    result: [started, restarted, startMs],
    calls,
  } = await recordProviderCalls(async () => {
    const began = performance.now();
    const first = await startPayPalCheckout(ctx, { salesAttribution });
    const elapsed = Math.round(performance.now() - began);
    return [first, await first.restart(), elapsed];
  });
  assert.equal(started.status, 200, JSON.stringify(started));
  assert.equal(started.body.checkoutCreated, true, JSON.stringify(started.body));
  assert.equal(restarted.status, 200, JSON.stringify(restarted));
  assert.equal(restarted.body.checkoutCreated, false, JSON.stringify(restarted.body));
  const orders = paypalOrders(calls);
  assert.equal(orders.length, 1, JSON.stringify(started));
  const webhook = await postPayPalCaptureWebhook(ctx);
  assert.equal(webhook.status, 200, JSON.stringify(webhook));
  const finalized = await ctx.requestFlow("finalize", {
    paymentAccessToken: started.body.paymentAccessToken,
    body: { paypalOrderId: "order-fixture" },
  });
  assert.equal(finalized.status, 200, JSON.stringify(finalized));
  const paymentId = orders[0].purchase_units[0].custom_id;
  const payment = (await ctx.row(paymentId)).payload;
  assert.equal(payment.status, "booked", JSON.stringify(payment));
  const [booking] = await ctx.sql`
    select b.legacy_sanity_id, b.sales_attribution, b.booking_payload -> 'salesAttribution' as payload_attribution
    from commerce.bookings b
    join commerce.payment_records p on p.id = b.payment_record_id
    where p.legacy_sanity_id = ${paymentId} and b.legacy_sanity_id = ${payment.bookingId}`;
  assert.ok(booking, `No booking row is linked to ${paymentId}`);
  return { payment, booking, startMs, receipt: finalized.body.analyticsReceipt };
};

const assertStoredAttribution = async (ctx, input, expected) => {
  const { payment, booking, startMs, receipt } = await withEnv(fixtureMail, () =>
    payWithAttribution(ctx, input)
  );
  assert.deepEqual(payment.bookingPayload.salesAttribution, expected);
  assert.deepEqual(receipt?.attribution, expected, JSON.stringify(receipt));
  assert.deepEqual(booking.sales_attribution, expected);
  assert.deepEqual(booking.payload_attribution, expected);
  const [projected] = await ctx.sql`
    select count(*)::int as matches from commerce.bookings
    where sales_attribution @> ${ctx.sql.json({ journeyId: expected.journeyId })}`;
  assert.equal(projected.matches, 1);
  return { bookingId: booking.legacy_sanity_id, salesAttribution: booking.sales_attribution, startMs };
};

const assertReceiptAttribution = async (ctx, provider) => {
  const checkout = await ctx.a1Start(provider, "normal", { salesAttribution: v2Input });
  const webhook = await ctx.a1Hook(provider);
  assert.equal(webhook.status, 200, JSON.stringify(webhook));
  const finalized = await ctx.requestFlow("finalize", {
    paymentAccessToken: checkout.started.body.paymentAccessToken,
    body: checkout.proof,
  });
  assert.equal(finalized.status, 200, JSON.stringify(finalized));
  const payment = (await ctx.row(checkout.id)).payload;
  assert.equal(payment.status, "booked", JSON.stringify(payment));
  assert.deepEqual(payment.bookingPayload.salesAttribution, v2Expected);
  assert.deepEqual(finalized.body.analyticsReceipt?.attribution, v2Expected, JSON.stringify(finalized.body));
  return { provider, bookingId: payment.bookingId };
};

export async function registerAttributionScenarios(ctx) {
  if (!process.argv.includes("--full-chain")) return;

  await ctx.run("ads-attribution-persisted", () =>
    assertStoredAttribution(ctx, v2Input, v2Expected)
  );

  for (const provider of ["razorpay", "dodo"]) {
    await ctx.run(`ads-attribution-${provider}-receipt`, () =>
      withEnv(fixtureMail, () => assertReceiptAttribution(ctx, provider))
    );
  }

  await ctx.run("ads-attribution-v1-upgraded", () =>
    assertStoredAttribution(ctx, v1Input, {
      version: 2,
      journeyId,
      firstTouch: v1Touch,
      lastTouch: v1Touch,
    })
  );

  await ctx.run("ads-attribution-flooded-labels-bounded", async () => {
    const stored = await assertStoredAttribution(ctx, floodedInput, floodedExpected);
    assert.ok(stored.startMs < 1500, `start took ${stored.startMs} ms`);
    return { startMs: stored.startMs, bookingId: stored.bookingId };
  });

  await ctx.run("ads-ref-registration-reserved-and-pending-to-active", async () => {
    const { isAllowedRefSource } = await import("../../src/server/api/ref/validateRefAttribution.js");
    try {
      await cleanCreatorsAndCoupons(ctx);
      for (const reserved of ["gads-max", "chatgpt-ads"]) {
        const val = await jsonReq(ctx.origin, `/validate-referral?purpose=registration&code=${reserved}`, {
          method: "GET",
        });
        assert.equal(val.status, 200, JSON.stringify(val));
        assert.equal(val.body.ok, false);
        assert.equal(val.body.reason, "reserved");
        const reg = await withEnv(fixtureMail, () =>
          jsonReq(ctx.origin, "/register-route", {
            body: {
              discordUsername: "creator1",
              email: `${reserved}@example.invalid`,
              paypalEmail: `${reserved}@example.invalid`,
              password: "FixturePassword123!",
              slug: reserved,
            },
          })
        );
        assert.equal(reg.status, 409, JSON.stringify(reg));
        assert.equal(reg.body.reason, "reserved");
      }

      const okReg = await withEnv(fixtureMail, () =>
        jsonReq(ctx.origin, "/register-route", {
          body: {
            discordUsername: "creator123456",
            email: "c123456@example.invalid",
            paypalEmail: "c123456@example.invalid",
            password: "FixturePassword123!",
            slug: "123456",
          },
        })
      );
      assert.equal(okReg.status, 202, JSON.stringify(okReg));
      const pendingDoc = await ctx.documents.fetch(
        `*[_type == "referral" && lower(slug.current) == "123456"][0]`
      );
      assert.equal(pendingDoc?.registrationStatus, "pending_email");
      assert.equal(await isAllowedRefSource({ source: "123456", client: ctx.documents }), false);
      await ctx.documents.patch(pendingDoc._id).set({ registrationStatus: "active" }).commit();
      assert.equal(await isAllowedRefSource({ source: "123456", client: ctx.documents }), true);
      return { registeredId: pendingDoc._id };
    } finally {
      await cleanCreatorsAndCoupons(ctx);
    }
  });

  await ctx.run("ads-ref-reserved-quote-and-start-guards", async () => {
    try {
      await cleanCreatorsAndCoupons(ctx);
      await seedFixtureSlot(ctx);
      await ctx.documents.create({
        _id: "referral.valid-friend",
        _type: "referral",
        name: "Friend",
        slug: { current: "friend" },
        registrationStatus: "active",
        currentDiscountPercent: 10,
        currentCommissionPercent: 15,
      });
      await ctx.documents.create({
        _id: "referral.collide-gads-max",
        _type: "referral",
        name: "gads-max",
        slug: { current: "gads-max" },
        registrationStatus: "active",
        currentDiscountPercent: 25,
        currentCommissionPercent: 20,
      });

      const holdStart = await createHoldForSlot(ctx, { id: "slotHold.reserved-start" });
      const startPayload = baseBookingPayload(holdStart, {
        referralCode: "gads-max",
        referralId: "referral.collide-gads-max",
      });
      const q = await withEnv(
        { NODE_ENV: "development", RATE_LIMIT_HASH_SECRET: "fixture-rl-secret" },
        () =>
          jsonReq(ctx.origin, "/quote-route", {
            headers: { "x-forwarded-for": "198.51.100.10" },
            body: {
              packageTitle: startPayload.packageTitle,
              startTimeUTC: startPayload.startTimeUTC,
              email: startPayload.email,
              referralCode: startPayload.referralCode,
              referralId: startPayload.referralId,
            },
          })
      );
      assert.equal(q.status, 200, JSON.stringify(q));
      assert.equal(q.body.quote.referralDiscountPercent, 0);
      assert.equal(q.body.quote.commissionPercent, 0);
      assert.equal(q.body.quote.netAmount, 9.99);

      await ctx.commerce.create({
        _id: "coupon.collide-gads-max",
        _type: "coupon",
        code: "GADS-MAX",
        isActive: true,
        discountType: "percent",
        discountPercent: 15,
        canCombineWithReferral: true,
        timesUsed: 0,
        activeReservations: 0,
        maxUses: 0,
        backendOwner: "supabase",
        cutoverGeneration: 0,
      });
      const qBadCoupon = await withEnv(
        { NODE_ENV: "development", RATE_LIMIT_HASH_SECRET: "fixture-rl-secret" },
        () =>
          jsonReq(ctx.origin, "/quote-route", {
            headers: { "x-forwarded-for": "198.51.100.11" },
            body: { packageTitle: fixturePackage, couponCode: "gads-max" },
          })
      );
      assert.equal(qBadCoupon.status, 400, JSON.stringify(qBadCoupon));
      assert.equal(qBadCoupon.body.code, "coupon_invalid");

      const { result: startRes, calls: startCalls } = await recordProviderCalls(() =>
        jsonReq(ctx.origin, "/start-route", {
          body: {
            provider: "paypal",
            quoteFingerprint: q.body.quoteFingerprint,
            bookingPayload: startPayload,
          },
        })
      );
      assert.equal(startRes.status, 200, JSON.stringify(startRes));
      const startedId = paypalOrders(startCalls)[0].purchase_units[0].custom_id;
      const startedRec = (await ctx.row(startedId)).payload;
      assert.equal(startedRec.pricingSnapshot.effectiveReferralCode, "");
      assert.equal(startedRec.pricingSnapshot.commissionPercent, 0);
      return { startedId };
    } finally {
      await cleanCreatorsAndCoupons(ctx);
    }
  });

  await ctx.run("ads-ref-attribution-server-rules-and-timeout", async () => {
    const { resolveValidatedServerSalesAttribution } = await import(
      "../../src/server/api/ref/validateRefAttribution.js"
    );
    const realNow = Date.now;
    try {
      await cleanCreatorsAndCoupons(ctx);
      await seedFixtureSlot(ctx);
      const t0 = realNow();
      Date.now = () => t0;

      const tCaptured = t0 - (THIRTY_DAYS_MS - 1);
      const expEntry = { source: "gads-max", capturedAt: new Date(tCaptured).toISOString() };
      const holdExp = await createHoldForSlot(ctx, {
        id: "slotHold.exp-boundary",
        startTimeUTC: fixtureStart,
        expiresAt: new Date(t0 + 1_800_000).toISOString(),
      });
      const qExp = await jsonReq(ctx.origin, "/quote-route", {
        body: { packageTitle: fixturePackage, startTimeUTC: fixtureStart, email: "customer@example.invalid" },
      });
      const { result: startExp, calls: expCalls } = await recordProviderCalls(() =>
        jsonReq(ctx.origin, "/start-route", {
          headers: { cookie: refCookie(expEntry) },
          body: {
            provider: "paypal",
            quoteFingerprint: qExp.body.quoteFingerprint,
            bookingPayload: baseBookingPayload(holdExp),
          },
        })
      );
      assert.equal(startExp.status, 200, JSON.stringify(startExp));
      const expPayId = paypalOrders(expCalls)[0].purchase_units[0].custom_id;
      assert.deepEqual((await ctx.row(expPayId)).payload.bookingPayload.salesAttribution, {
        ref: expEntry,
      });

      Date.now = () => t0 + 1;
      const finExp = await withEnv(fixtureMail, () =>
        jsonReq(ctx.origin, "/finalize-route", {
          headers: { authorization: `Bearer ${startExp.body.paymentAccessToken}` },
          body: { paypalOrderId: "order-fixture" },
        })
      );
      assert.equal(finExp.status, 200, JSON.stringify(finExp));
      const [expBookingRow] = await ctx.sql`
        select sales_attribution is null as is_sql_null, (booking_payload ? 'salesAttribution') as has_key
        from commerce.bookings where legacy_sanity_id = ${finExp.body.bookingId}`;
      assert.equal(expBookingRow.is_sql_null, true);
      assert.equal(expBookingRow.has_key, false);
      assert.equal(finExp.body.analyticsReceipt?.attribution, null);

      Date.now = realNow;
      const tieCookieWins = await resolveValidatedServerSalesAttribution({
        salesAttribution: { ref: { source: "chatgpt-ads", capturedAt: new Date(t0 - 60_000).toISOString() } },
        cookieHeader: refCookie({ source: "gads-max", capturedAt: new Date(t0 - 60_000).toISOString() }),
        now: t0,
      });
      assert.equal(tieCookieWins.ref.source, "gads-max");

      const rejected = await resolveValidatedServerSalesAttribution({
        salesAttribution: { ...v2Expected, ref: { source: "friend", capturedAt: new Date().toISOString() } },
        lookupCreator: () => Promise.reject(new Error("db down")),
      });
      assert.equal(rejected.ref, undefined);
      assert.equal(rejected.journeyId, journeyId);

      const holdDirect = await createHoldForSlot(ctx, {
        id: "slotHold.direct-cookie",
        startTimeUTC: "2099-01-05T10:00:00.000Z",
        phase: "active",
      });
      await ctx.documents
        .patch("6d8a3646-0ed2-44b5-ad45-c5c9d578126a")
        .set({
          dateSlots: [
            { date: "2099-01-01", times: ["15:30"] },
            { date: "2099-01-05", times: ["15:30"] },
          ],
        })
        .commit();
      const directEntry = { source: "gads-max", capturedAt: new Date().toISOString() };
      const directRes = await withEnv(fixtureMail, () =>
        jsonReq(ctx.origin, "/booking", {
          headers: { cookie: refCookie(directEntry) },
          body: {
            body: {
              status: "captured",
              email: "customer@example.invalid",
              discord: "fixture",
              specs: "pc",
              mainGame: "cs2",
              packageTitle: fixturePackage,
              packagePrice: "$9.99",
              localTimeZone: "Asia/Kolkata",
              startTimeUTC: "2099-01-05T10:00:00.000Z",
              ...holdDirect,
              paymentProvider: "razorpay",
              razorpayOrderId: "order-fixture",
              razorpayPaymentId: "payment-fixture",
              razorpaySignature: crypto
                .createHmac("sha256", "fixture-secret")
                .update("order-fixture|payment-fixture")
                .digest("hex"),
            },
          },
        })
      );
      assert.equal(directRes.status, 200, JSON.stringify(directRes));
      const [directRow] = await ctx.sql`
        select sales_attribution from commerce.bookings where legacy_sanity_id = ${directRes.body.bookingId}`;
      assert.deepEqual(directRow.sales_attribution, { ref: directEntry });
      return { expBookingId: finExp.body.bookingId, directBookingId: directRes.body.bookingId };
    } finally {
      Date.now = realNow;
      await cleanCreatorsAndCoupons(ctx);
    }
  });
}
