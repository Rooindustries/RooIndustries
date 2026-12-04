const { test, expect } = require("@playwright/test");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const mode = process.env.TOOLING_PAYMENT_WEBHOOKS;
test.skip(process.env.TOOLING_API_ROUTES !== "1" || !mode, "Run with npm run test:payment-webhook-log.");

const payerEmail = "payer@fixture.invalid";
const payerName = "Jane Fixture";
const amount = "49.00";
const sentSignatures = [];
let webhooks;
let apiFixture;
let restoreNetworkGuard;

test.beforeAll(async ({ baseURL }) => {
  const { installNetworkGuard } = await import("../scripts/lib/test-target-safety.mjs");
  webhooks = await import("./fixtures/payment-webhooks.mjs");
  apiFixture = await import("./fixtures/api-routes.mjs");
  restoreNetworkGuard = installNetworkGuard([baseURL, apiFixture.apiFixtureOrigin(baseURL)]);
});

test.afterAll(() => restoreNetworkGuard?.());

const distDir = (testInfo) => testInfo.config.metadata.toolingDistDir;
const readLog = (testInfo) => fs.readFileSync(`${distDir(testInfo)}-server.log`, "utf8");
const rejectionLines = (testInfo) => readLog(testInfo).split("\n")
  .filter((line) => line.startsWith('{"event":"payment_webhook_rejected"'))
  .map((line) => JSON.parse(line));
const linesFor = (testInfo, eventId) => rejectionLines(testInfo).filter((line) => line.event_id === eventId);

test.afterEach(async ({}, testInfo) => {
  const log = readLog(testInfo);
  for (const value of [...webhooks.secretValues, ...sentSignatures, payerEmail, payerName, amount]) {
    expect(log).not.toContain(value);
  }
  for (const line of rejectionLines(testInfo)) {
    expect(Object.keys(line).every((key) => ["event", "provider", "status", "reason", "event_id", "event_type"].includes(key))).toBe(true);
  }
});

const newId = () => `evt_${crypto.randomUUID().replaceAll("-", "")}`;

const deliver = async (baseURL, provider, { headers = {}, body = "", query = "" }) => {
  const response = await fetch(new URL(`/api/payment/webhook/${provider}${query}`, baseURL), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return { status: response.status, body: await response.json() };
};

const linesAfter = async (testInfo, send) => {
  const before = rejectionLines(testInfo).length;
  const response = await send();
  await expect.poll(() => rejectionLines(testInfo).length).toBeGreaterThan(before);
  return { response, lines: rejectionLines(testInfo).slice(before) };
};

const expectLogged = (testInfo, eventId, lines) =>
  expect.poll(() => linesFor(testInfo, eventId)).toEqual(
    lines.map((line) => ({ event: "payment_webhook_rejected", event_id: eventId, ...line }))
  );

const paypalHeaders = (id, signature) => ({
  "paypal-transmission-id": id,
  "paypal-transmission-time": new Date().toISOString(),
  "paypal-transmission-sig": signature,
  "paypal-cert-url": "https://api-m.sandbox.paypal.com/v1/notifications/certs/fixture",
  "paypal-auth-algo": "SHA256withRSA",
});
const paypalEvent = (id, type = "PAYMENT.CAPTURE.COMPLETED") => JSON.stringify({
  id: `WH-${id}`,
  event_type: type,
  resource: { id: `CAP-${id}`, amount: { value: amount, currency_code: "USD" }, payer: { email_address: payerEmail } },
});
const razorpayEvent = (id, paymentId = `pay_unavailable_${id}`) => JSON.stringify({
  id,
  event: "refund.processed",
  payload: { refund: { entity: { id: `rfnd_${id}`, payment_id: paymentId, amount: 4900, currency: "USD", status: "processed", notes: { email: payerEmail } } } },
});
const razorpayHeaders = (id, body) => {
  const signature = webhooks.signRazorpay(body);
  sentSignatures.push(signature);
  return { "x-razorpay-event-id": id, "x-razorpay-signature": signature };
};
const dodoEvent = (paymentId, type = "payment.succeeded") => JSON.stringify({
  business_id: "bus_fixture",
  type,
  timestamp: new Date().toISOString(),
  data: { payment_id: paymentId, total_amount: 4900, customer: { email: payerEmail } },
});
const dodoHeaders = (id, body, timestamp) => {
  const headers = webhooks.signDodo(id, body, timestamp);
  sentSignatures.push(headers["webhook-signature"].slice(3));
  return headers;
};

test.describe("configured providers", () => {
  test.skip(mode !== "configured", "Needs the configured provider fixture.");

  test("a delivery the request checks reject logs its provider, status and reason", async ({ baseURL }, testInfo) => {
    const cases = [
      ["paypal", { origin: "https://attacker.invalid" }, "", paypalEvent, 403, "cross_origin_rejected", "Cross-origin request rejected."],
      ["paypal", {}, "?topic=a&topic=b", paypalEvent, 400, "duplicate_query", "Duplicate query parameters are not allowed."],
      ["paypal", {}, "", () => "[]", 400, "json_not_object", "JSON body must be an object."],
      ["razorpay", { "content-type": "text/plain" }, "", razorpayEvent, 415, "unsupported_media_type", "Content-Type must be application/json."],
      ["razorpay", {}, "", (id) => JSON.stringify({ id, pad: "x".repeat(200 * 1024) }), 413, "payload_too_large"],
      ["razorpay", {}, "", (id) => JSON.stringify({ id, constructor: {} }), 400, "json_unsafe_property", "JSON body contains an unsafe property."],
      ["dodo", {}, "", () => '{"type":', 400, "malformed_json", "Malformed JSON body."],
      ["dodo", {}, "", () => '{"type":"payment.succeeded","type":"refund.succeeded"}', 400, "json_duplicate_key", "Duplicate JSON properties are not allowed."],
    ];
    for (const [provider, headers, query, body, status, reason, error] of cases) {
      const id = newId();
      const idHeader = { paypal: "paypal-transmission-id", razorpay: "x-razorpay-event-id", dodo: "webhook-id" }[provider];
      const response = await deliver(baseURL, provider, { headers: { [idHeader]: id, ...headers }, query, body: body(id) });
      expect(response.status, reason).toBe(status);
      if (error) expect(response.body.error).toBe(error);
      await expectLogged(testInfo, id, [{ provider, status, reason }]);
    }
  });

  test("a PayPal delivery that fails verification logs the verifier's reason", async ({ baseURL }, testInfo) => {
    const cases = [
      [(id) => ({ "paypal-transmission-id": id }), 401, "paypal_webhook_headers_missing"],
      [(id) => paypalHeaders(id, "forged"), 401, "paypal_webhook_signature_invalid"],
      [(id) => paypalHeaders(id, "http-500"), 503, "paypal_webhook_verify_failed_500"],
      [(id) => paypalHeaders(id, "http-400"), 401, "paypal_webhook_verify_failed_400"],
      [(id) => paypalHeaders(id, "html-502"), 503, "paypal_webhook_verify_failed_502", "paypal_webhook_verify_exception"],
      [(id) => paypalHeaders(id, "html-200"), 503, "paypal_webhook_verify_response_invalid", "paypal_webhook_verify_exception"],
    ];
    for (const [headers, status, reason, error = reason] of cases) {
      const id = newId();
      const response = await deliver(baseURL, "paypal", { headers: headers(id), body: paypalEvent(id) });
      expect(response).toEqual({ status, body: { ok: false, error } });
      await expectLogged(testInfo, `WH-${id}`, [{ provider: "paypal", status, reason, event_type: "PAYMENT.CAPTURE.COMPLETED" }]);
    }

    const empty = newId();
    expect(await deliver(baseURL, "paypal", { headers: paypalHeaders(empty, "valid") }))
      .toEqual({ status: 401, body: { ok: false, error: "paypal_webhook_not_configured" } });
    await expectLogged(testInfo, empty, [{ provider: "paypal", status: 401, reason: "paypal_webhook_body_missing" }]);
  });

  test("a Razorpay delivery tells a missing signature from a forged one, once per attempt", async ({ baseURL }, testInfo) => {
    const rejected = { status: 401, body: { ok: false, error: "Invalid Razorpay webhook signature." } };
    const unsigned = newId();
    expect(await deliver(baseURL, "razorpay", { headers: { "x-razorpay-event-id": unsigned }, body: razorpayEvent(unsigned) })).toEqual(rejected);
    await expectLogged(testInfo, unsigned, [
      { provider: "razorpay", status: 401, reason: "razorpay_webhook_signature_missing", event_type: "refund.processed" },
    ]);

    const forged = newId();
    const body = razorpayEvent(forged);
    const headers = razorpayHeaders(forged, `${body} `);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await deliver(baseURL, "razorpay", { headers, body })).toEqual(rejected);
    }
    const line = { provider: "razorpay", status: 401, reason: "razorpay_webhook_signature_invalid", event_type: "refund.processed" };
    await expectLogged(testInfo, forged, [line, line]);
  });

  test("a Razorpay retry answer logs each rejected attempt, the concurrent duplicate included", async ({ baseURL }, testInfo) => {
    const id = newId();
    const paymentId = `pay_hold_${id}`;
    const body = razorpayEvent(id, paymentId);
    const headers = razorpayHeaders(id, body);
    const holds = webhooks.providerHoldDir(distDir(testInfo));
    const first = deliver(baseURL, "razorpay", { headers, body });
    await expect.poll(() => fs.existsSync(path.join(holds, `${paymentId}.seen`))).toBe(true);
    const duplicate = await deliver(baseURL, "razorpay", { headers, body });
    fs.writeFileSync(path.join(holds, `${paymentId}.release`), "");
    const original = await first;

    expect(duplicate).toEqual({ status: 503, body: { ok: false, duplicate: true, processing: true, error: "Webhook processing is still in progress. Please retry." } });
    expect(original.status).toBe(503);
    expect(original.body.code).toBe("razorpay_payment_lookup_failed_503");
    await expectLogged(testInfo, id, [
      { provider: "razorpay", status: 503, reason: "webhook_receipt_processing", event_type: "refund.processed" },
      { provider: "razorpay", status: 503, reason: "razorpay_payment_lookup_failed_503", event_type: "refund.processed" },
    ]);
  });

  test("a Dodo delivery logs why verification or the payment lookup failed", async ({ baseURL }, testInfo) => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      [(id) => ({ "webhook-id": id }), "pay_fixture", 401, "dodo_webhook_headers_missing", "Dodo webhook verification failed."],
      [(id, body) => dodoHeaders(id, `${body} `), "pay_fixture", 401, "dodo_webhook_signature_invalid", "Dodo webhook verification failed."],
      [(id, body) => dodoHeaders(id, body, now - 3600), "pay_fixture", 401, "dodo_webhook_timestamp_too_old", "Dodo webhook verification failed."],
      [dodoHeaders, "", 400, "dodo_payment_id_missing", "Missing payment ID."],
      [dodoHeaders, "pay_unavailable_fixture", 503, "dodo_payment_lookup_failed_503", "Payment lookup is temporarily unavailable."],
      [dodoHeaders, "pay_gateway_fixture", 503, "dodo_payment_lookup_failed_502", "Payment lookup is temporarily unavailable."],
      [dodoHeaders, "pay_garbled_fixture", 503, "dodo_payment_lookup_response_invalid", "Payment lookup is temporarily unavailable."],
      [dodoHeaders, "pay_empty_fixture", 503, "dodo_payment_lookup_response_invalid", "Payment lookup is temporarily unavailable."],
      [dodoHeaders, "pay_page_fixture", 409, "dodo_payment_lookup_response_invalid"],
      [dodoHeaders, "pay_mismatch_fixture", 409, "dodo_payment_binding_mismatch"],
    ];
    for (const [headers, paymentId, status, reason, error] of cases) {
      const id = newId();
      const body = dodoEvent(paymentId);
      const response = await deliver(baseURL, "dodo", { headers: headers(id, body), body });
      expect(response.status, reason).toBe(status);
      expect(response.body.error).toBe(error);
      await expectLogged(testInfo, id, [{ provider: "dodo", status, reason, event_type: "payment.succeeded" }]);
    }
  });

  test("a verified event id delivered again with a different body logs the receipt binding mismatch", async ({ baseURL }, testInfo) => {
    const retry = { status: 503, body: { ok: false, duplicate: true, processing: true, error: "Webhook processing is still in progress. Please retry." } };
    const paypal = newId();
    const paypalFirst = paypalEvent(paypal, "CHECKOUT.ORDER.APPROVED");
    expect(await deliver(baseURL, "paypal", { headers: paypalHeaders(paypal, "valid"), body: paypalFirst }))
      .toEqual({ status: 200, body: { ok: true, ignored: true } });
    expect(await deliver(baseURL, "paypal", { headers: paypalHeaders(paypal, "valid"), body: `${paypalFirst} ` })).toEqual(retry);
    await expectLogged(testInfo, `WH-${paypal}`, [
      { provider: "paypal", status: 503, reason: "webhook_receipt_binding_mismatch", event_type: "CHECKOUT.ORDER.APPROVED" },
    ]);

    const razorpay = newId();
    const razorpayFirst = JSON.stringify({ id: razorpay, payload: {} });
    const razorpayAgain = JSON.stringify({ id: razorpay, payload: { retried: true } });
    expect(await deliver(baseURL, "razorpay", { headers: razorpayHeaders(razorpay, razorpayFirst), body: razorpayFirst }))
      .toEqual({ status: 200, body: { ok: true, ignored: true } });
    expect(await deliver(baseURL, "razorpay", { headers: razorpayHeaders(razorpay, razorpayAgain), body: razorpayAgain })).toEqual(retry);
    await expectLogged(testInfo, razorpay, [{ provider: "razorpay", status: 503, reason: "webhook_receipt_binding_mismatch" }]);
  });

  test("a forged delivery's id and type are logged only when they are shaped like provider identifiers", async ({ baseURL }, testInfo) => {
    const paypalTransmission = newId();
    const razorpayHeaderId = newId();
    const forged = [
      ["paypal", { "paypal-transmission-id": paypalTransmission }, { id: payerName, event_type: amount }, 401, "paypal_webhook_headers_missing", paypalTransmission],
      ["razorpay", {}, { id: 4900, event: payerName }, 401, "razorpay_webhook_signature_missing"],
      ["razorpay", { "x-razorpay-event-id": razorpayHeaderId }, { id: payerName }, 401, "razorpay_webhook_signature_missing", razorpayHeaderId],
      ["dodo", { "webhook-id": amount }, { type: payerName }, 401, "dodo_webhook_headers_missing"],
    ];
    for (const [provider, headers, body, status, reason, eventId] of forged) {
      const { response, lines } = await linesAfter(testInfo, () => deliver(baseURL, provider, { headers, body: JSON.stringify(body) }));
      expect(response.status, provider).toBe(status);
      expect(lines).toEqual([{ event: "payment_webhook_rejected", provider, status, reason, ...(eventId ? { event_id: eventId } : {}) }]);
    }
  });

  test("a delivery the server fails on while storing its receipt logs the failure", async ({ baseURL }, testInfo) => {
    await apiFixture.configureApiFixture(baseURL, { reset: true, failure: "hold_write" });
    try {
      const id = newId();
      const body = JSON.stringify({ id, payload: {} });
      const response = await fetch(new URL("/api/payment/webhook/razorpay", baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", ...razorpayHeaders(id, body) },
        body,
      });
      expect(response.status).toBe(500);
      await expectLogged(testInfo, id, [{ provider: "razorpay", status: 500, reason: "unhandled_exception" }]);
    } finally {
      await apiFixture.configureApiFixture(baseURL, { reset: true });
    }
  });

  test("an accepted delivery, a duplicate and an ignored event write no rejection line", async ({ baseURL }, testInfo) => {
    const razorpayId = newId();
    const razorpayBody = JSON.stringify({ id: razorpayId, payload: {} });
    const headers = razorpayHeaders(razorpayId, razorpayBody);
    expect(await deliver(baseURL, "razorpay", { headers, body: razorpayBody })).toEqual({ status: 200, body: { ok: true, ignored: true } });
    expect(await deliver(baseURL, "razorpay", { headers, body: razorpayBody })).toEqual({ status: 200, body: { ok: true, duplicate: true, processing: false } });

    const dodoId = newId();
    const dodoBody = dodoEvent("pay_fixture", "subscription.active");
    expect(await deliver(baseURL, "dodo", { headers: dodoHeaders(dodoId, dodoBody), body: dodoBody })).toEqual({ status: 200, body: { ok: true, ignored: true } });

    const paypalIgnored = newId();
    expect(await deliver(baseURL, "paypal", { headers: paypalHeaders(paypalIgnored, "valid"), body: paypalEvent(paypalIgnored, "CHECKOUT.ORDER.APPROVED") }))
      .toEqual({ status: 200, body: { ok: true, ignored: true } });

    const paypalCapture = newId();
    expect((await deliver(baseURL, "paypal", { headers: paypalHeaders(paypalCapture, "valid"), body: paypalEvent(paypalCapture) })).status).toBe(202);

    const marker = newId();
    await deliver(baseURL, "dodo", { headers: { "webhook-id": marker }, body: dodoEvent("pay_fixture") });
    await expectLogged(testInfo, marker, [{ provider: "dodo", status: 401, reason: "dodo_webhook_headers_missing", event_type: "payment.succeeded" }]);
    expect(readLog(testInfo)).not.toContain(razorpayId);
    expect(readLog(testInfo)).not.toContain(dodoId);
    expect(readLog(testInfo)).not.toContain(paypalIgnored);
    expect(readLog(testInfo)).not.toContain(paypalCapture);
  });
});

test.describe("the configured Dodo webhook key", () => {
  test.skip(mode !== "configured", "Needs the configured provider fixture.");

  const keyed = (key, headers) => ({ [webhooks.dodoKeyHeader]: webhooks.dodoKeys[key], ...headers });
  const rejected = { status: 401, body: { ok: false, error: "Dodo webhook verification failed." } };

  test("a key the provider library decodes accepts a signed delivery and logs a forged one's signature reason", async ({ baseURL }, testInfo) => {
    for (const key of ["canonical", "nonCanonical"]) {
      const signed = newId();
      const signedBody = dodoEvent("pay_fixture", "subscription.active");
      expect(await deliver(baseURL, "dodo", { headers: keyed(key, dodoHeaders(signed, signedBody)), body: signedBody }), key)
        .toEqual({ status: 200, body: { ok: true, ignored: true } });

      const forged = newId();
      const forgedBody = dodoEvent("pay_fixture");
      expect(await deliver(baseURL, "dodo", { headers: keyed(key, dodoHeaders(forged, `${forgedBody} `)), body: forgedBody }), key).toEqual(rejected);
      await expectLogged(testInfo, forged, [{ provider: "dodo", status: 401, reason: "dodo_webhook_signature_invalid", event_type: "payment.succeeded" }]);
      expect(readLog(testInfo)).not.toContain(signed);
    }
  });

  test("a key the provider library cannot decode logs a configuration reason", async ({ baseURL }, testInfo) => {
    for (const key of ["prefixOnly", "notBase64", "excessPadding", "tooShort"]) {
      const id = newId();
      const body = dodoEvent("pay_fixture");
      expect(await deliver(baseURL, "dodo", { headers: keyed(key, dodoHeaders(id, body)), body }), key).toEqual(rejected);
      await expectLogged(testInfo, id, [{ provider: "dodo", status: 401, reason: "dodo_webhook_key_invalid", event_type: "payment.succeeded" }]);
    }
  });
});

test.describe("unconfigured providers", () => {
  test.skip(mode !== "unconfigured", "Needs the unconfigured provider fixture.");

  test("a delivery to a provider with no webhook secret logs that it is not configured", async ({ baseURL }, testInfo) => {
    const paypal = newId();
    expect(await deliver(baseURL, "paypal", { headers: paypalHeaders(paypal, "valid"), body: paypalEvent(paypal) }))
      .toEqual({ status: 401, body: { ok: false, error: "paypal_webhook_not_configured" } });
    await expectLogged(testInfo, `WH-${paypal}`, [{ provider: "paypal", status: 401, reason: "paypal_webhook_not_configured", event_type: "PAYMENT.CAPTURE.COMPLETED" }]);

    const razorpay = newId();
    const razorpayBody = razorpayEvent(razorpay);
    expect(await deliver(baseURL, "razorpay", { headers: razorpayHeaders(razorpay, razorpayBody), body: razorpayBody }))
      .toEqual({ status: 401, body: { ok: false, error: "Invalid Razorpay webhook signature." } });
    await expectLogged(testInfo, razorpay, [{ provider: "razorpay", status: 401, reason: "razorpay_webhook_not_configured", event_type: "refund.processed" }]);

    const dodo = newId();
    const dodoBody = dodoEvent("pay_fixture");
    expect(await deliver(baseURL, "dodo", { headers: dodoHeaders(dodo, dodoBody), body: dodoBody }))
      .toEqual({ status: 409, body: { ok: false, error: "Dodo webhook is not configured." } });
    await expectLogged(testInfo, dodo, [{ provider: "dodo", status: 409, reason: "dodo_webhook_key_missing", event_type: "payment.succeeded" }]);
  });
});
