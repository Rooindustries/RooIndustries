import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRequire, registerHooks } from "node:module";
import {
  extractGrantStatements,
  hasBoundedMigrationPrefix,
  hasBrowserGrantRecipient,
} from "../scripts/lib/migration-sql-contracts.mjs";

const require = createRequire(import.meta.url);
const {
  assertRemoteBlobMetadata,
  inspectZipArchive,
} = require("../scripts/download-blob-integrity.cjs");
const { singleFileZip } = require("./fixtures/download-zip.cjs");

test("migration SQL contracts enforce timeout prefix and detect browser grants", () => {
  assert.equal(
    hasBoundedMigrationPrefix("set lock_timeout = '5s';\nset statement_timeout = '120s';\nselect 1;"),
    true,
  );
  assert.equal(
    hasBoundedMigrationPrefix("select 1;\nset lock_timeout = '5s';\nset statement_timeout = '120s';\n"),
    false,
  );
  const grants = extractGrantStatements(
    "GRANT EXECUTE ON FUNCTION public.private_rpc() TO service_role, PUBLIC;\n" +
      "GRANT SELECT ON public.profiles TO service_role;",
  );
  assert.equal(grants.length, 2);
  assert.equal(hasBrowserGrantRecipient(grants[0]), true);
  assert.equal(hasBrowserGrantRecipient(grants[1]), false);
  assert.equal(
    hasBrowserGrantRecipient("GRANT EXECUTE ON FUNCTION public.private_rpc() TO anon WITH GRANT OPTION;"),
    true,
  );
  assert.equal(
    hasBrowserGrantRecipient(
      "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;",
    ),
    true,
  );
});

test("download ZIP integrity accepts valid archives and rejects truncated or corrupted files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-zip-integrity-"));
  try {
    const validZip = singleFileZip(Buffer.from("payload-bytes"));
    const validPath = path.join(dir, "valid.zip");
    await fs.writeFile(validPath, validZip);
    const inspected = await inspectZipArchive(validPath);
    assert.deepEqual(inspected, {
      sizeBytes: validZip.length,
      entryCount: 1,
      zip64: false,
    });

    const truncatedPath = path.join(dir, "truncated.zip");
    await fs.writeFile(truncatedPath, validZip.subarray(0, validZip.length - 4));
    await assert.rejects(() => inspectZipArchive(truncatedPath), {
      code: "DOWNLOAD_ZIP_TRUNCATED",
    });

    const corrupt = Buffer.from(validZip);
    const cdOffset = validZip.readUInt32LE(validZip.length - 6);
    corrupt.writeUInt32LE(0xdeadbeef, cdOffset);
    const corruptPath = path.join(dir, "corrupt.zip");
    await fs.writeFile(corruptPath, corrupt);
    await assert.rejects(() => inspectZipArchive(corruptPath), {
      code: "DOWNLOAD_ZIP_INVALID",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("remote blob metadata check rejects mismatched pathname, size, etag, and content type", () => {
  const base = {
    pathname: "downloads/utilities.zip",
    uploadResult: { pathname: "downloads/utilities.zip", etag: "etag-1" },
    remoteMetadata: {
      pathname: "downloads/utilities.zip",
      size: 1024,
      etag: "etag-1",
      contentType: "application/zip; charset=binary",
    },
    localArtifact: { sizeBytes: 1024 },
    contentType: "application/zip",
  };
  assert.equal(assertRemoteBlobMetadata(base), true);
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, pathname: "other.zip" } }),
    { code: "DOWNLOAD_BLOB_PATH_MISMATCH" },
  );
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, size: 999 } }),
    { code: "DOWNLOAD_BLOB_SIZE_MISMATCH" },
  );
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, etag: "etag-2" } }),
    { code: "DOWNLOAD_BLOB_ETAG_MISMATCH" },
  );
  assert.throws(
    () => assertRemoteBlobMetadata({ ...base, remoteMetadata: { ...base.remoteMetadata, contentType: "text/plain" } }),
    { code: "DOWNLOAD_BLOB_CONTENT_TYPE_MISMATCH" },
  );
});

test("serializeJsonLd escapes hostile script-closing and line-separator payloads", async () => {
  const { transformSync } = require("next/dist/build/swc");
  const source = await fs.readFile(path.resolve("src/next/JsonLd.jsx"), "utf8");
  const { code } = transformSync(source, {
    filename: "JsonLd.jsx",
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      transform: { react: { runtime: "automatic" } },
      target: "es2022",
    },
    module: { type: "commonjs" },
  });
  const mod = { exports: {} };
  new Function("exports", "require", "module", code)(mod.exports, require, mod);
  const payload = {
    name: "</script><script>alert(1)</script>&\u2028\u2029",
    nested: { html: "<!-- <img src=x onerror=alert(1)> -->" },
  };
  const serialized = mod.exports.serializeJsonLd(payload);
  assert.doesNotMatch(serialized, /<\/script/i);
  assert.doesNotMatch(serialized, /[<>]/);
  assert.doesNotMatch(serialized, /[\u2028\u2029]/);
  assert.equal(serialized.includes("\\u003c/script\\u003e"), true);
  assert.equal(serialized.includes("\\u0026"), true);
  assert.deepEqual(JSON.parse(serialized), payload);
});

test("recovery isolates a record over the size limit and still handles the rest", async (t) => {
  Object.assign(process.env, {
    SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SERVICE_ROLE_KEY: "fixture", CRON_SECRET: "fixture-cron",
    DODO_PAYMENTS_ENVIRONMENT: "test_mode", DODO_PAYMENTS_API_KEY: "fixture", DODO_PAYMENTS_PRODUCT_ID: "pdt_fixture",
    DODO_PAYMENTS_WEBHOOK_KEY: "whsec_Zml4dHVyZS1vbmx5", DODO_PAYMENTS_RETURN_URL: "http://127.0.0.1:9/return", FROM_EMAIL: "fixture@example.test",
    OWNER_EMAIL: "owner@example.test", RESEND_API_KEY: "re_fixture", PAYPAL_CLIENT_ID: "fixture", PAYPAL_CLIENT_SECRET: "fixture",
    PAYPAL_ENV: "sandbox",
  });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      try { return nextResolve(specifier, context); } catch (error) {
        if (!specifier.startsWith(".")) throw error;
        try { return nextResolve(`${specifier}.js`, context); } catch { return nextResolve(`${specifier}.ts`, context); }
      }
    },
  });
  t.after(() => hooks.deregister());
  const store = new Map();
  const requested = [];
  const emailed = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const id = String(url?.url || url).split("/").pop();
    requested.push(id);
    if (id === "emails") {
      const [to] = [JSON.parse(init.body).to].flat();
      emailed.push(to);
      if (to === "grows@example.test") store.get("booking.batch.0").pad = "x".repeat(260_000);
    }
    return Response.json({
      id, payment_id: null, access_token: "fixture", status: "COMPLETED",
      purchase_units: [{ payments: { captures: [{ id: `capture_${id}`, status: "COMPLETED" }] } }],
    }, { status: id === "cks_over" ? 404 : 200 });
  });
  const errors = t.mock.method(console, "error", () => {});
  const { createCommerceStore } = await import("../src/server/commerce/store.js");
  const { SupabaseDocumentClient } = await import("../src/server/supabase/documentClient.js");
  const { catchUpPayPalRefunds, reconcilePaymentSessions } = await import("../src/server/api/payment/flow.js");
  const { reconcileBookingEmailDispatches } = await import("../src/server/api/ref/bookingEmails.js");

  const add = (_id, fields, bytes = 0) => {
    const doc = { _id, _rev: "1", ...fields, pad: "" };
    doc.pad = "x".repeat(Math.max(0, bytes - Buffer.byteLength(JSON.stringify(doc))));
    store.set(_id, doc);
  };
  const parked = {
    _type: "paymentRecord", provider: "dodo", status: "needs_recovery", providerRecoveryTerminal: true,
    providerRecoveryTerminalReason: "dodo_amount_mismatch", reconciliationRecoveryTerminal: false, recoveryOwnerReviewRequired: false,
  };
  const payment = { _type: "paymentRecord", provider: "paypal", status: "email_partial", bookingId: "booking.inactive.0", emailDispatch: { suppressed: true } };
  add("parked.over", { ...parked, providerOrderId: "cks_over" }, 255_999);
  add("parked.ok", { ...parked, providerOrderId: "cks_ok" });
  for (const bytes of [255_998, 255_999, 256_000]) add(`payment.${bytes}`, payment, bytes);
  add("payment.ok", payment);
  const inactive = { _type: "booking", status: "cancelled", emailDispatchLastError: "booking_inactive" };
  for (let index = 0; index < 95; index += 1) add(`booking.inactive.${index}`, inactive, index === 1 ? 260_000 : 3000);
  const due = { _type: "booking", status: "captured", emailDispatchStatus: "retry", email: "due@example.test" };
  add("booking.over", due, 255_999);
  add("booking.grows", due, 255_998);
  add("booking.ok", due);
  add("booking.extra", due);
  let ledgerIds = [...store.keys()].filter((id) => id.startsWith("booking.") && id !== "booking.extra");
  ledgerIds.splice(95, 0, "booking.missing.1", "booking.missing.2");

  const cleared = [];
  const rpc = async (name, args) => {
    const docs = [...store.values()];
    const data = {
      roo_start_reconcile_cleanup_run: () => ({ run_id: "run" }),
      roo_fetch_recovery_payment_documents: () => docs.filter((doc) => doc.status === "email_partial"),
      roo_clear_reconcile_cleanup_block: () => (cleared.push(args.p_payment_record_id), { ok: true }),
      roo_list_email_dispatch_recovery_bookings: () => ledgerIds,
      roo_claim_booking_email_dispatch: () => ({ claimed: true }),
      roo_fetch_shadow_documents_targeted: () => docs.filter((doc) =>
        (!args.p_document_types || args.p_document_types.includes(doc._type)) &&
        (!args.p_ids || args.p_ids.includes(doc._id)) &&
        args.p_filters.every(({ path: key, op, value }) => !["eq", "in"].includes(op) || [value].flat().includes(doc[key]))),
      roo_apply_commerce_document_mutations: () => ({
        results: args.p_mutations.map(({ document }) => (store.set(document._id, document), document)),
      }),
    }[name]?.();
    return { data: data ?? [], error: null };
  };
  const client = createCommerceStore({ client: new SupabaseDocumentClient({ commerceOnly: true, shadowClient: { rpc } }) });
  const reported = (label) => errors.mock.calls.map(({ arguments: args }) => args)
    .filter(([message]) => message.startsWith(label)).map(([, error]) => error.documentId);

  const { httpStatus, body } = await reconcilePaymentSessions({ client, req: { headers: { authorization: "Bearer fixture-cron" } } });
  assert.deepEqual(reported("Parked Dodo payment is too large"), ["parked.over"]);
  assert.equal(store.get("parked.ok").providerRecoveryTerminal, false);
  assert.deepEqual(cleared, ["payment.255998", "payment.ok"]);
  assert.deepEqual(reported("Payment record reconciliation failed"), ["payment.255999", "payment.256000"]);
  assert.deepEqual([httpStatus, body.summary.failed, body.summary.reconcileRunCompleted], [503, 3, false]);

  for (const bytes of [255_998, 255_999, 256_000]) store.delete(`payment.${bytes}`);
  const parkedOnly = await reconcilePaymentSessions({ client, req: { headers: { authorization: "Bearer fixture-cron" } } });
  assert.deepEqual([parkedOnly.httpStatus, parkedOnly.body.summary.failed, parkedOnly.body.summary.reconcileRunCompleted], [503, 1, false]);
  assert.equal(requested.includes("cks_over"), false);

  const now = 300_000 * 74 * 80_000;
  const at = new Date(now).toISOString();
  const captured = { _type: "paymentRecord", provider: "paypal", status: "booked", createdAt: at, updatedAt: at };
  add("paypal.over", { ...captured, providerOrderId: "order_over" }, 255_999);
  for (let index = 0; index < 5; index += 1) add(`paypal.${index}`, { ...captured, providerOrderId: `order_${index}` });
  assert.deepEqual(await catchUpPayPalRefunds({ client, now }), { checked: 5, applied: 0, failed: 1 });
  assert.deepEqual(reported("PayPal refund catch-up failed"), ["paypal.over"]);
  assert.deepEqual(requested.filter((id) => id.startsWith("order_")), [0, 1, 2, 3, 4].map((index) => `order_${index}`));

  const emails = await reconcileBookingEmailDispatches({ client });
  assert.deepEqual(reported("Booking email recovery could not read"),
    ["booking.missing.1", "booking.missing.2", "booking.over", "booking.grows"]);
  assert.deepEqual(emails, { scanned: 2, sent: 1, pending: 4 });
  assert.equal(store.get("booking.ok").emailDispatchStatus, "sent");
  assert.deepEqual(reported("Additional booking email recovery read failed"), [undefined]);
  assert.equal(store.get("booking.extra").emailDispatchStatus, "retry");

  ledgerIds = Array.from({ length: 21 }, (_, index) => `booking.batch.${index}`);
  for (const [index, id] of ledgerIds.entries()) add(id, { ...due, email: index ? `batch${index}@example.test` : "grows@example.test" });
  emailed.length = 0;
  assert.deepEqual(await reconcileBookingEmailDispatches({ client }), { scanned: 20, sent: 19, pending: 1 });
  assert.equal(emailed.filter((to) => to !== "owner@example.test").length, 20);
});

test("only a clean merchant review reply can keep a payment readable", async () => {
  const { canReadReviewedPayment, isCleanMerchantReview } = await import("../src/server/api/payment/paymentRecoveryState.js");
  const review = "requires_merchant_action";
  const payment = { disputes: [], refunds: [], refund_status: null };
  assert.equal(isCleanMerchantReview({}, { settledState: review, payment }), true);
  for (const refund_status of [undefined, null, ""]) {
    assert.equal(isCleanMerchantReview({}, { settledState: review, payment: { ...payment, refund_status } }), true);
  }
  for (const record of [
    { dodoDisputeActive: true }, { dodoDisputes: [{}] }, { refundState: "pending" }, { status: "refunded" },
    { providerPaymentState: "refunded", providerReversalVerified: true }, { providerPaymentState: "disputed" },
  ]) {
    assert.equal(isCleanMerchantReview(record, { settledState: review, payment }), false, JSON.stringify(record));
  }
  for (const change of [{ disputes: [{}] }, { refunds: [{}] }, ...["full", "partial", "none", " ", false, 0].map((refund_status) => ({ refund_status }))]) {
    assert.equal(isCleanMerchantReview({}, { settledState: review, payment: { ...payment, ...change } }), false);
  }
  for (const inspection of [null, { payment }, { settledState: "processing", payment }, { providerPaymentState: review }]) {
    assert.equal(isCleanMerchantReview({}, inspection), false);
  }
  assert.equal(canReadReviewedPayment({ status: "needs_recovery", providerPaymentState: review }), false);
  assert.equal(canReadReviewedPayment({ merchantReviewReadUntil: new Date(Date.now() - 1).toISOString() }), false);
  assert.equal(canReadReviewedPayment({ merchantReviewReadUntil: new Date(Date.now() + 60_000).toISOString() }), true);
});

test("only a buyer starting a Razorpay or PayPal checkout is held to 14 seconds in total", async (t) => {
  const env = {
    VERCEL_ENV: "development", PAYPAL_ENV: "sandbox", PAYPAL_CURRENCY: "USD", RAZORPAY_CURRENCY: "USD",
    PAYPAL_CLIENT_ID: "fixture", PAYPAL_CLIENT_SECRET: "fixture", RAZORPAY_KEY_ID: "rzp_test_fixture", RAZORPAY_KEY_SECRET: "fixture",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  let replies;
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    signal.throwIfAborted();
    const [delay, body] = replies.shift() || [];
    if (!body) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    return new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason));
        setTimeout(() => {
          if (signal.aborted) return;
          stream.enqueue(new TextEncoder().encode(JSON.stringify(body)));
          stream.close();
        }, delay);
      },
    }));
  });
  const clients = await import("../src/server/api/payment/providerClients.js");
  const flow = await fs.readFile(new URL("../src/server/api/payment/flow.js", import.meta.url), "utf8");
  assert.deepEqual(flow.match(/(?<!const )createProviderOrderForRecord\b.*?\)/g), [
    "createProviderOrderForRecord(record, { allowProviderCreate: true })", "createProviderOrderForRecord(record)",
  ]);
  const [source] = flow.match(/const createProviderOrderForRecord = [\s\S]*?\n};\n/);
  const dodoCalls = [];
  const scope = {
    ...clients, createDodoCheckout: (input) => dodoCalls.push(input), resolvePaymentProviders: () => ({}), defaultProviderCurrency: () => "USD",
    resolvePaymentCurrency: () => "USD", sanitizeBookingPayload: (payload) => payload, normalizeObject: (value) => value,
    lower: (value) => String(value).toLowerCase(), trim: (value) => String(value || "").trim(), createFlowError: (message) => new Error(message),
  };
  const createOrder = new Function(...Object.keys(scope), `${source}return createProviderOrderForRecord;`)(...Object.values(scope));
  const record = (provider) => ({ provider, _id: "record", bookingPayload: {}, pricingSnapshot: { netAmount: 10 }, providerIdempotencyKey: "receipt" });
  const start = (provider) => createOrder(record(provider), { allowProviderCreate: true });
  const recover = (provider) => createOrder(record(provider));
  const amount = { currency_code: "USD", value: "10.00" };
  const token = { access_token: "token" };
  const created = { id: "created", purchase_units: [{ amount }] };
  const paid = { id: "paid", status: "COMPLETED", purchase_units: [{ payments: { captures: [{ id: "capture", status: "COMPLETED", amount }] } }] };
  const run = async (call, answers) => {
    replies = answers;
    let result;
    let elapsed = 0;
    call().then((value) => { result = value.orderId || value.ok; }, () => { result = "failed"; });
    for (; result === undefined && elapsed <= 30000; elapsed += 100) {
      await new Promise(setImmediate);
      if (result === undefined) t.mock.timers.tick(100);
    }
    return [result, elapsed - 100];
  };
  assert.deepEqual(await run(() => start("razorpay"), []), ["failed", 14000]);
  assert.deepEqual(await run(() => start("paypal"), [[6000, token], [6000, { id: "no-units" }]]), ["failed", 14000]);
  assert.deepEqual(await run(() => start("paypal"), [[7200, token], [7200, created]]), ["failed", 14000]);
  assert.deepEqual(await run(() => start("paypal"), [[6000, token], [6000, created]]), ["created", 12000]);
  assert.deepEqual(await run(() => recover("paypal"), [[7200, token], [7200, created]]), ["created", 14400]);
  const verify = () => clients.verifyPayPalOrder({ orderId: "paid", expectedAmount: 10 });
  assert.deepEqual(await run(verify, [[7200, token], [7200, paid]]), [true, 14400]);
  await start("dodo");
  await recover("dodo");
  assert.deepEqual(dodoCalls, [false, true].map((lookupOnly) => ({ record: record("dodo"), lookupOnly })));
});
