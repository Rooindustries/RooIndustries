import assert from "node:assert/strict";
import { captureConsole, fixtureMail, withEnv } from "./payment-sweep-ads-fixtures.mjs";

const recordId = "paymentRecord.fixture";
const withMail = (fn) => () => withEnv(fixtureMail, fn);
const paidLines = (lines) =>
  lines.filter((line) => line.startsWith('{"event":"booking_paid"')).map((line) => JSON.parse(line));

export const registerBookingPaidScenarios = async (ctx) => {
  if (!process.argv.includes("--full-chain")) return;
  const { bookingEventId } = await import("../../src/server/api/payment/salesReceipt.ts");
  const { run, seed, requestFlow, sql, commerce, fixture, origin, a1Start, a1Hook } = ctx;

  const clearEvents = () => sql`delete from ops.booking_paid_events`;
  const events = () => sql`select * from ops.booking_paid_events order by created_at, event_id`;
  const reconcileRoute = async () => {
    const response = await fetch(`${origin}/reconcile-route`, { method: "POST" });
    return { status: response.status, body: await response.json() };
  };
  const finalize = async (checkout) => {
    const result = await requestFlow("finalize", {
      paymentAccessToken: checkout.started.body.paymentAccessToken,
      body: checkout.proof,
    });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.ok(result.body.analyticsReceipt, JSON.stringify(result.body));
    return result.body.analyticsReceipt;
  };

  const assertOneEvent = async (paymentRecordId, receipt) => {
    const rows = (await events()).filter((event) => event.payment_record_ref === paymentRecordId);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const [event] = rows;
    assert.equal(event.event_id, bookingEventId(paymentRecordId));
    assert.ok(Number(event.value) > 0);
    if (receipt) {
      assert.equal(receipt.eventId, event.event_id);
      assert.equal(Number(event.value), receipt.amount);
      assert.equal(event.currency, receipt.currency);
      assert.equal(event.provider, receipt.provider);
    }
    return event;
  };

  for (const provider of ["paypal", "razorpay", "dodo"]) {
    await run(`ads-booking-paid-${provider}-webhook-twice`, withMail(async () => {
      await clearEvents();
      const checkout = await a1Start(provider);
      assert.equal((await a1Hook(provider)).status, 200);
      assert.equal((await a1Hook(provider)).status, 200);
      const receipt = await finalize(checkout);
      const event = await assertOneEvent(checkout.id, receipt);
      assert.equal(event.status, "pending");
      const settled = await events();
      for (const rpc of ["roo_project_operational_shadow", "roo_refresh_operational_shadow"]) {
        assert.equal((await fixture.client.rpc(rpc)).error, null);
      }
      if (provider === "paypal") {
        const refund = await requestFlow("paypal", {
          req: ctx.paypalReq(
            "PAYMENT.CAPTURE.REFUNDED",
            {
              id: "refund-ads",
              status: "COMPLETED",
              amount: { value: "1.00", currency_code: receipt.currency },
              links: [{ rel: "up", href: "https://api-m.sandbox.paypal.com/v2/payments/captures/capture-fixture" }],
            },
            `event-ads-refund-${checkout.id}`
          ),
        });
        assert.equal(refund.status, 200, JSON.stringify(refund));
        const bookingId = (await ctx.row(checkout.id)).payload.bookingId;
        assert.equal((await ctx.row(bookingId)).payload.refundStatus, "partial");
      }
      assert.deepEqual(await events(), settled);
      return { provider, eventId: event.event_id };
    }));
  }

  await run("ads-receipt-rules-paid-creator-and-free", withMail(async () => {
    await clearEvents();
    const paid = await a1Start("paypal", "referral", { referralCode: "2468" });
    const unconfirmed = await requestFlow("status", { paymentAccessToken: paid.started.body.paymentAccessToken });
    assert.equal(unconfirmed.body.analyticsReceipt, null);
    assert.equal((await a1Hook("paypal")).status, 200);
    const receipt = await finalize(paid);
    assert.equal(receipt.referralCode, "2468");
    assert.equal(receipt.paymentType, "paid");
    await assertOneEvent(paid.id, receipt);

    await ctx.reset();
    await clearEvents();
    const free = await a1Start("free");
    assert.equal(free.started.body.analyticsReceipt.paymentType, "free");
    assert.equal((await events()).length, 0);
    return { receipt };
  }));

  await run("ads-booking-paid-report-and-upgrade", withMail(async () => {
    await clearEvents();
    const checkout = await a1Start("paypal", "upgrade");
    assert.equal((await a1Hook("paypal")).status, 200);
    await assertOneEvent(checkout.id, await finalize(checkout));
    const { result: cron, lines } = await captureConsole("log", reconcileRoute);
    assert.equal(cron.status, 200);
    assert.equal(cron.body.summary.bookingPaidEvents.reported, 2);
    assert.equal(paidLines(lines).length, 2);
    assert.ok(lines.every((line) => !line.includes("@")));
    assert.equal((await reconcileRoute()).body.summary.bookingPaidEvents.reported, 0);
    return { reported: 2 };
  }));

  await run("ads-booking-paid-claim-failure", withMail(async () => {
    await clearEvents();
    const checkout = await a1Start("paypal");
    assert.equal((await a1Hook("paypal")).status, 200);
    fixture.setRequestHook(async (phase, request) => {
      if (phase === "before" && request.path.startsWith("/rest/v1/rpc/roo_claim_booking_paid_events")) {
        throw new Error("Synthetic booking paid claim failure");
      }
    });
    let outcome;
    try {
      outcome = await captureConsole("error", reconcileRoute);
    } finally {
      fixture.setRequestHook(null);
    }
    assert.equal(outcome.result.status, 200);
    assert.equal(outcome.result.body.summary.bookingPaidEvents.pending, true);
    for (const key of ["contactMessages", "emailOnlyRecovery", "typedGapSnapshot", "reconciliationCheckpoint"]) {
      assert.ok(Object.hasOwn(outcome.result.body.summary, key));
    }
    assert.equal((await assertOneEvent(checkout.id)).status, "pending");
    assert.equal((await reconcileRoute()).body.summary.bookingPaidEvents.reported, 1);
    assert.equal((await assertOneEvent(checkout.id)).status, "reported");
    return { recovered: true };
  }));

  await run("ads-booking-paid-lost-ack-and-lease-expiry", withMail(async () => {
    await clearEvents();
    const checkout = await a1Start("paypal");
    assert.equal((await a1Hook("paypal")).status, 200);
    fixture.setRequestHook(async (phase, request) => {
      if (phase === "before" && request.path.startsWith("/rest/v1/rpc/roo_ack_booking_paid_events")) {
        throw new Error("Synthetic booking paid acknowledgement loss");
      }
    });
    try {
      const lost = await captureConsole("log", reconcileRoute);
      assert.equal(lost.result.status, 200);
      assert.equal(lost.result.body.summary.bookingPaidEvents.pending, true);
    } finally {
      fixture.setRequestHook(null);
    }
    const claimed = await assertOneEvent(checkout.id);
    assert.equal(claimed.status, "claimed");
    assert.equal((await reconcileRoute()).body.summary.bookingPaidEvents.reported, 0);
    await sql`update ops.booking_paid_events set claimed_until = now() - interval '1 second' where event_id = ${claimed.event_id}`;
    const retried = await reconcileRoute();
    assert.equal(retried.body.summary.bookingPaidEvents.reported, 1);
    assert.equal((await assertOneEvent(checkout.id)).status, "reported");
    return { eventId: claimed.event_id };
  }));

  await run("ads-unique-payment-record-guard", withMail(async () => {
    await clearEvents();
    const seeded = await seed("paypal", "booked");
    await commerce.patch(seeded.bookingId).set({ paymentRecordId: recordId, paymentProvider: "paypal" }).commit();
    const [payment] = await sql`select id from commerce.payment_records where legacy_sanity_id = ${recordId}`;
    await assert.rejects(
      sql`insert into commerce.bookings (id, legacy_sanity_id, status, package_title, payment_record_id)
        values (gen_random_uuid(), 'booking.ads-second', 'captured', 'Vertex Essentials', ${payment.id})`,
      (error) => error.code === "23505" && error.constraint_name === "bookings_payment_record_id_key"
    );
    return { uniqueEnforced: true };
  }));
};
