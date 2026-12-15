import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { registerEnvScenarios } from './lib/payment-sweep-env-scenarios.mjs';
import { registerBookingPaidScenarios } from './lib/payment-sweep-booking-paid-scenarios.mjs';
import { registerAttributionScenarios } from './lib/payment-sweep-attribution-scenarios.mjs';
import { registerCoreScenarios } from './lib/payment-sweep-core-scenarios.mjs';
import { seedFixtureSlot } from './lib/payment-sweep-ads-fixtures.mjs';

const host = process.env.ROO_TEST_HOST || '127.0.0.1';
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalDate = Date;
const fullChain = process.argv.includes('--full-chain');
const sourceText = (name) => fs.readFileSync(path.join(process.cwd(), name), 'utf8');
const restores = [];

for (const key of Object.keys(process.env)) {
  if (
    /^(SANITY|SUPABASE|PAYPAL|RAZORPAY|DODO|REACT_APP_|NEXT_PUBLIC_|ALLOW_LIVE_|RESEND|BOOKING_EMAIL|FROM_EMAIL|OWNER_EMAIL|DATA_|COMMERCE_|VERCEL_ENV|REF_SESSION|CRON_|RATE_LIMIT_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy|NODE_USE_ENV_PROXY)/.test(
      key
    )
  ) {
    delete process.env[key];
  }
}

Object.assign(process.env, {
  RESEND_API_KEY: 're_fixture',
  NODE_ENV: 'test',
  VERCEL_ENV: 'development',
  DATA_PRIMARY_BACKEND: 'supabase',
  COMMERCE_PRIMARY_BACKEND: 'supabase',
  COMMERCE_FAILOVER_GENERATION: '0',
  PAYPAL_ENV: 'sandbox',
  PAYPAL_CLIENT_ID: 'fixture-client',
  PAYPAL_CLIENT_SECRET: 'fixture-secret',
  PAYPAL_WEBHOOK_ID: 'fixture-webhook',
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'fixture-secret',
  RAZORPAY_WEBHOOK_SECRET: 'fixture-webhook-secret',
  PAYMENT_SESSION_SECRET: 'fixture-session-secret',
  REF_SESSION_SECRET: 'fixture-ref-session-secret',
  CRON_SECRET: 'fixture-cron',
  HOLD_TOKEN_SECRET: 'fixture-hold-secret\\n ',
  DODO_PAYMENTS_ENVIRONMENT: 'test_mode',
  DODO_PAYMENTS_API_KEY: 'fixture-dodo',
  DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${Buffer.from('fixture-dodo-secret').toString('base64')}`,
  DODO_PAYMENTS_PRODUCT_ID: 'pdt_fixture',
  DODO_PAYMENTS_RETURN_URL: 'https://example.invalid/checkout',
});

const local = (value) => {
  const url = new URL(value);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, host);
  assert.ok(url.port && !url.username && !url.password);
  return url;
};

globalThis.fetch = (input, init) => {
  local(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  return originalFetch(input, { ...init, redirect: 'error', signal: init?.signal || AbortSignal.timeout(30000) });
};

for (const [mod, protocol] of [[http, 'http:'], [https, 'https:']]) {
  const request = mod.request;
  const get = mod.get;
  mod.request = function (input, options, callback) {
    const s = typeof input === 'object' && !(input instanceof URL) ? input : typeof options === 'object' ? options : {};
    assert.ok(!s.socketPath && !s.createConnection);
    local(
      typeof input === 'string' || input instanceof URL
        ? String(input)
        : `${s.protocol || protocol}//${s.hostname || s.host || 'localhost'}:${s.port || 80}${s.path || '/'}`
    );
    return request.call(this, input, options, callback);
  };
  mod.get = function (...args) {
    const req = mod.request(...args);
    req.end();
    return req;
  };
  restores.push(() => {
    mod.request = request;
    mod.get = get;
  });
}
syncBuiltinESMExports();

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier === 'next/server') return nextResolve('next/server.js', context);
      if (!specifier.startsWith('.') || !context.parentURL?.startsWith('file:')) throw error;
      for (const suffix of ['.js', '.ts', '/index.js']) {
        const candidate = new URL(`${specifier}${suffix}`, context.parentURL);
        if (fs.existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
      throw error;
    }
  },
});

const only = process.argv.find((v) => v.startsWith('--scenario='))?.slice(11).split(',');
const onlyPrefix = process.argv.find((v) => v.startsWith('--scenario-prefix='))?.slice(18);
const recoveryMode = process.argv.includes('--recovery');
const supportedScenario = (name) => !recoveryMode || name.startsWith('recovery-');
const artifact = path.resolve(process.env.ROO_PAYMENT_PERSISTENCE_ARTIFACT || 'test-results/payment-persistence-sweep.json');
fs.mkdirSync(path.dirname(artifact), { recursive: true });
const evidence = { checkedAt: new Date().toISOString(), productionRequests: 0, scenarios: [] };

let fixture, server, origin, commerce, documents, flow, access, sql, providers;
let issueHoldToken, resolvePaymentQuote, buildQuoteFingerprint, issueUpgradeIntentToken;
let dodoPayment, dodoRefund, paypalOrder, paypalCapture, razorpayPayment, providerHook;
let providerRequests = [];
let blockedNetwork = 0;
let scenarioNumber = 0;
let verificationStatus = 200;
let verificationDisconnect = false;

const recordId = 'paymentRecord.fixture';
const bookingId = 'booking.fixture';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const row = async (id) =>
  (await sql`select payload,source_revision,tombstoned from migration.source_documents where legacy_sanity_id=${id}`)[0];
const record = async () => (await row(recordId))?.payload;

const removeRevision = async (id, state) => {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended('cms-reference-integrity', 0))`;
    await tx`update migration.source_documents set payload=case when ${state}='null' then jsonb_set(payload,'{_rev}','null'::jsonb) else payload-'_rev' end,source_revision=null where legacy_sanity_id=${id}`;
  });
};

const snapshotTables = [
  'payment_records',
  'bookings',
  'refunds',
  'payment_events',
  'payment_start_claims',
  'payment_proof_claims',
  'payment_upgrade_locks',
  'slot_holds',
  'slot_claims',
  'coupons',
  'coupon_redemptions',
  'referral_ledger',
];

const snapshot = async ({ receipts = false } = {}) => {
  const source = await sql`
    select legacy_sanity_id, payload, source_revision, tombstoned
    from migration.source_documents
    where (${receipts} or document_type <> 'paymentWebhookReceipt')
    order by legacy_sanity_id`;
  const tables = {};
  for (const name of snapshotTables) {
    tables[name] = await sql.unsafe(`select to_jsonb(t) as row from commerce.${name} t order by to_jsonb(t)::text`);
  }
  tables.commerce_outbox = await sql`
    select to_jsonb(t) as row from migration.commerce_mirror_outbox t
    where (${receipts}
      or exists(select 1 from jsonb_array_elements(t.documents) d where d->>'_type' <> 'paymentWebhookReceipt')
      or exists(select 1 from unnest(t.deleted_ids) d where d not like 'paymentWebhookReceipt.%'))
    order by id`;
  tables.document_outbox = await sql`select to_jsonb(t) as row from migration.document_mutation_mirror_outbox t order by sequence_no`;
  if (receipts) tables.webhook_receipts = await sql`select to_jsonb(t) as row from commerce.webhook_receipts t order by id`;
  return { source, tables };
};

const resetTables = [
  'commerce.coupon_redemptions',
  'commerce.slot_claims',
  'commerce.booking_slots',
  'commerce.recovery_cases',
  'commerce.slot_holds',
  'commerce.payment_records',
  'commerce.bookings',
  'commerce.webhook_receipts',
  'migration.commerce_mirror_outbox',
  'migration.commerce_commands',
];

const fixtureCustomer = {
  customer_id: 'customer-fixture',
  name: 'Fixture',
  email: 'customer@example.invalid',
};

const reset = async () => {
  globalThis.Date = originalDate;
  globalThis.__rooRateLimitBuckets?.clear();
  Date.now = originalNow;
  fixture.setRequestHook(null);
  providerHook = null;
  scenarioNumber++;
  providerRequests = [];
  verificationStatus = 200;
  verificationDisconnect = false;
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended('cms-reference-integrity', 0))`;
    for (const table of resetTables) await tx.unsafe(`delete from ${table}`);
    await tx`delete from migration.source_documents where document_type in ('paymentRecord','paymentWebhookReceipt','paymentProofClaim','paymentStartClaim','paymentUpgradeLock','booking','bookingSlot','bookingRecoveryCase','slotHold','couponReservation','couponRedemption')`;
  });
  paypalOrder = {
    id: 'order-fixture',
    status: 'COMPLETED',
    intent: 'CAPTURE',
    purchase_units: [{ amount: { value: '9.99', currency_code: 'USD' }, payments: { captures: [{ id: 'capture-fixture', status: 'COMPLETED', amount: { value: '9.99', currency_code: 'USD' } }] } }],
  };
  paypalCapture = {
    id: 'capture-fixture',
    status: 'REFUNDED',
    amount: { value: '9.99', currency_code: 'USD' },
    supplementary_data: { related_ids: { order_id: 'order-fixture' } },
  };
  razorpayPayment = {
    id: 'payment-fixture',
    order_id: 'order-fixture',
    status: 'captured',
    captured: true,
    amount: 999,
    currency: 'USD',
    amount_refunded: 0,
    refund_status: null,
  };
  dodoPayment = {
    billing: { country: 'US', city: 'Fixture', state: 'Fixture', street: 'Synthetic address', zipcode: '00000' },
    brand_id: 'brand-fixture',
    business_id: 'business-fixture',
    created_at: '2026-01-01T00:00:00.000Z',
    digital_products_delivered: false,
    is_update_payment_method: false,
    payment_provider: 'dodo',
    retry_attempt: 0,
    settlement_amount: 999,
    settlement_currency: 'USD',
    payment_id: 'payment-fixture',
    checkout_session_id: 'order-fixture',
    metadata: { paymentRecordId: recordId },
    status: 'succeeded',
    currency: 'USD',
    total_amount: 999,
    tax: 0,
    product_cart: [{ product_id: 'pdt_fixture', quantity: 1 }],
    disputes: [],
    refunds: [],
    refund_status: null,
    customer: fixtureCustomer,
  };
  dodoRefund = {
    business_id: 'business-fixture',
    created_at: '2026-01-01T00:00:00.000Z',
    customer: fixtureCustomer,
    metadata: {},
    refund_id: 'refund-fixture',
    payment_id: 'payment-fixture',
    amount: 999,
    currency: 'USD',
    status: 'succeeded',
    is_partial: false,
  };
};

const seed = async (provider = 'paypal', status = 'booked', changes = {}) => {
  await commerce.create({
    _id: bookingId,
    _type: 'booking',
    status: 'captured',
    netAmount: 9.99,
    commissionAmount: 1,
    packageTitle: 'Vertex Essentials',
    email: 'customer@example.invalid',
    paypalOrderId: provider === 'paypal' ? 'order-fixture' : '',
    razorpayOrderId: provider === 'razorpay' ? 'order-fixture' : '',
    razorpayPaymentId: provider === 'razorpay' ? 'payment-fixture' : '',
    backendOwner: 'supabase',
    cutoverGeneration: 0,
    ...changes.booking,
  });
  return commerce.create({
    _id: recordId,
    _type: 'paymentRecord',
    provider,
    backendOwner: 'supabase',
    cutoverGeneration: 0,
    status,
    providerOrderId: 'order-fixture',
    providerPaymentId: provider === 'paypal' ? 'capture-fixture' : 'payment-fixture',
    bookingId,
    sessionScope: 'fixture-session',
    providerIdempotencyKey: 'fixture-key',
    bookingPayload: { packageTitle: 'Vertex Essentials', email: 'customer@example.invalid', startTimeUTC: '2099-01-01T10:00:00.000Z' },
    pricingFingerprint: 'fixture-pricing',
    pricingSnapshot: { netAmount: 9.99 },
    providerPublicData: { currency: 'USD', productId: 'pdt_fixture', environment: 'test_mode', taxInclusive: false, totalAmount: 999 },
    sessionExpiresAt: '2099-01-01T10:00:00.000Z',
    emailDispatch: { allSent: true },
    ...changes.record,
  });
};

const tokenFor = (r) =>
  access.createPaymentAccessToken({
    paymentRecordId: r._id,
    provider: r.provider,
    pricingFingerprint: r.pricingFingerprint,
    backend: 'supabase',
    cutoverGeneration: 0,
    expirySeconds: 600,
  });

const paypalReq = (type, resource, id = `event-fixture-${scenarioNumber}`) => {
  const body = { id, event_type: type, resource };
  return {
    body,
    rawBody: JSON.stringify(body),
    headers: {
      'paypal-transmission-id': 'fixture-transmission',
      'paypal-transmission-time': new Date().toISOString(),
      'paypal-transmission-sig': 'fixture-signature',
      'paypal-cert-url': 'https://example.invalid/cert',
      'paypal-auth-algo': 'SHA256withRSA',
    },
  };
};

const razorReq = (type, payload) => {
  const body = { event: type, payload };
  const rawBody = JSON.stringify(body);
  return {
    body,
    rawBody,
    headers: { 'x-razorpay-signature': crypto.createHmac('sha256', 'fixture-webhook-secret').update(rawBody).digest('hex') },
  };
};

const dodoReq = (payment = dodoPayment, type = 'payment.succeeded') => {
  const body = { business_id: 'business-fixture', type, timestamp: '2026-01-01T00:00:00.000Z', data: payment };
  const rawBody = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const id = `dodo-fixture-${scenarioNumber}`;
  const signature = crypto.createHmac('sha256', Buffer.from('fixture-dodo-secret')).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  return {
    body,
    rawBody,
    headers: { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` },
  };
};

const requestFlow = async (action, input = {}) => {
  const response = await fetch(`${origin}/flow/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(30000),
  });
  return { status: response.status, body: await response.json() };
};

const assertRefund = async () => {
  const r = await record();
  const b = (await row(bookingId)).payload;
  const [ledger] =
    await sql`select count(*)::int as count,coalesce(sum(amount_subunits),0)::int as cents from commerce.refunds where payment_record_id=(select id from commerce.payment_records where legacy_sanity_id=${recordId}) and status='completed'`;
  assert.equal(r.status, 'refunded');
  assert.equal(r.refundProcessedAmountInSubunits, 999);
  assert.equal(b.status, 'refunded');
  assert.equal(b.refundStatus, 'full');
  assert.equal(ledger.count, 1);
  assert.equal(ledger.cents, 999);
  return { sourceStatus: r.status, ledger };
};

const run = async (name, fn) => {
  if (!supportedScenario(name) || (only && !only.includes(name))) return;
  if (onlyPrefix && !name.startsWith(onlyPrefix)) return;
  const emailSettings = { FROM_EMAIL: process.env.FROM_EMAIL, OWNER_EMAIL: process.env.OWNER_EMAIL };
  if (name.startsWith('recovery-')) {
    Object.assign(process.env, { FROM_EMAIL: 'noreply@example.invalid', OWNER_EMAIL: 'owner@example.invalid' });
  }
  const start = originalNow();
  try {
    await reset();
    const proof = await fn();
    evidence.scenarios.push({ name, passed: true, durationMs: originalNow() - start, proof });
  } catch (error) {
    evidence.scenarios.push({ name, passed: false, durationMs: originalNow() - start, error: error.message, stack: error.stack });
  } finally {
    for (const [key, value] of Object.entries(emailSettings)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    Date.now = originalNow;
    providerHook = null;
    fixture.setRequestHook(null);
  }
};

const routeHandlers = {
  '/cancel-route': '../src/server/api/payment/cancel.js',
  '/start-route': '../src/server/api/payment/start.js',
  '/finalize-route': '../src/server/api/payment/finalize.js',
  '/quote-route': '../src/server/api/payment/quote.js',
  '/register-route': '../src/server/api/ref/register.js',
};

try {
  server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString();
      const wrapRes = () => ({
        status(code) {
          this.statusCode = code;
          return this;
        },
        setHeader(name, value) {
          res.setHeader(name, value);
        },
        json(body) {
          res.writeHead(this.statusCode || 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
          return this;
        },
      });
      if (routeHandlers[req.url]) {
        const { default: handler } = await import(routeHandlers[req.url]);
        await handler({ method: 'POST', headers: req.headers, body: JSON.parse(raw) }, wrapRes());
        return;
      }
      if (req.url.startsWith('/validate-referral') || req.url.startsWith('/validate-coupon')) {
        const file = req.url.startsWith('/validate-referral') ? 'validateReferral.js' : 'validateCoupon.js';
        const { default: handler } = await import(`../src/server/api/ref/${file}`);
        const query = Object.fromEntries(new URL(req.url, origin).searchParams.entries());
        await handler({ method: 'GET', headers: req.headers, query }, wrapRes());
        return;
      }
      if (req.url.startsWith('/flow/')) {
        const input = raw ? JSON.parse(raw) : {};
        const args = { ...input, client: commerce };
        const action = req.url.slice(6);
        const actions = {
          paypal: () => flow.handlePayPalWebhook(args),
          razorpay: () => flow.handleRazorpayWebhook(args),
          dodo: () => flow.handleDodoWebhook(args),
          finalize: () => flow.finalizePaymentSession(args),
          cancel: () => flow.cancelPaymentSession(args),
          reconcile: () => flow.reconcilePaymentSessions({ client: commerce, req: { headers: { authorization: 'Bearer fixture-cron' } } }),
          start: () => flow.startPaymentSession(args),
          status: () => flow.getPaymentStatus(args),
        };
        const result = await actions[action]();
        res.writeHead(result.httpStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result.body));
        return;
      }
      if (req.url === '/booking' || req.url === '/reconcile-route') {
        const modPath = req.url === '/booking' ? '../src/server/api/ref/createBooking.js' : '../src/server/api/payment/reconcile.js';
        const { default: handler } = await import(modPath);
        const payload =
          req.url === '/booking'
            ? { method: 'POST', headers: req.headers, body: JSON.parse(raw).body }
            : { method: 'POST', headers: { authorization: req.headers.authorization || 'Bearer fixture-cron' } };
        await handler(payload, wrapRes());
        return;
      }
      if (req.url === '/identities') {
        const { POST } = await import('../app/api/auth/identities/route.js');
        const result = await POST(new Request(`${origin}/identities`, { method: req.method, headers: req.headers, body: raw }));
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.end(await result.text());
        return;
      }
      const request = {
        method: req.method,
        path: req.url,
        body: raw ? (String(req.headers['content-type'] || '').includes('application/json') ? JSON.parse(raw) : raw) : null,
      };
      providerRequests.push({ method: req.method, path: req.url });
      if (providerHook && (await providerHook(request, req, res)) === true) return;
      let body;
      let status = 200;
      if (req.url === '/v1/oauth2/token') body = { access_token: 'fixture-access', expires_in: 3600 };
      else if (req.url === '/v1/notifications/verify-webhook-signature') {
        if (verificationDisconnect) {
          req.socket.destroy();
          return;
        }
        status = verificationStatus;
        body = { verification_status: 'SUCCESS' };
      } else if (req.url === '/emails') body = { id: `email-${scenarioNumber}-${providerRequests.length}` };
      else if (req.url === '/v2/checkout/orders/order-fixture') body = paypalOrder;
      else if (req.url === '/v2/payments/captures/capture-fixture') body = paypalCapture;
      else if (req.url.startsWith('/v1/payments/payment-fixture/refunds')) body = { entity: 'collection', count: 0, items: [] };
      else if (req.url === '/v1/payments/payment-fixture') body = razorpayPayment;
      else if (req.url === '/v1/orders/order-fixture/payments') body = { items: [razorpayPayment] };
      else if (req.url === '/v1/orders/order-fixture') body = { id: 'order-fixture', status: 'paid', amount_paid: 999, currency: 'USD' };
      else if (req.url === '/payments/payment-fixture') body = dodoPayment;
      else if (req.url === '/refunds/refund-fixture') body = dodoRefund;
      else if (req.url === '/checkouts/order-fixture') body = { id: 'order-fixture', payment_id: 'payment-fixture' };
      else throw new Error(`Unexpected local provider path ${req.url}`);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    } catch (error) {
      if (!res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ fixtureError: error.message }));
      }
    }
  });
  server.listen(0, host);
  await once(server, 'listening');
  origin = `http://${host}:${server.address().port}`;

  const { createSweepPostgresFixture } = await import('./lib/sweep-postgres-fixture.mjs');
  fixture = await createSweepPostgresFixture({ fullMigrationChain: true });
  sql = fixture.sql;

  const providerOrigins = new Set([
    'https://api-m.sandbox.paypal.com',
    'https://api.razorpay.com',
    'https://test.dodopayments.com',
    'https://api.resend.com',
  ]);
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    let target;
    if ([fixture.origin, origin].includes(url.origin)) target = url.href;
    else if (providerOrigins.has(url.origin)) target = `${origin}${url.pathname}${url.search}`;
    else {
      blockedNetwork++;
      throw new Error(`Nonlocal destination blocked ${url.origin}`);
    }
    return originalFetch(target, { ...init, redirect: 'error', signal: init?.signal || AbortSignal.timeout(30000) });
  };

  Object.assign(process.env, {
    SUPABASE_URL: fixture.origin,
    SUPABASE_SERVICE_ROLE_KEY: fixture.token,
    NEXT_PUBLIC_SUPABASE_URL: fixture.origin,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: fixture.token,
  });

  ({ createSupabaseDocumentClient: documents } = await import('../src/server/supabase/documentClient.js'));
  commerce = documents({ shadowClient: fixture.client, commerceOnly: true, cutoverGeneration: 0 });
  documents = documents({ shadowClient: fixture.client });
  flow = await import('../src/server/api/payment/flow.js');
  access = await import('../src/server/api/payment/accessToken.js');
  providers = await import('../src/server/api/payment/providerClients.js');
  ({ issueHoldToken } = await import('../src/server/booking/holdToken.js'));
  ({ resolvePaymentQuote } = await import('../src/server/api/ref/pricing.js'));
  ({ buildQuoteFingerprint } = await import('../src/server/api/payment/paymentRecord.js'));
  ({ issueUpgradeIntentToken } = await import('../src/server/api/ref/upgradeIntentToken.js'));

  const startInput = async () => {
    const packageTitle = 'Fixture Payment';
    await seedFixtureSlot({ fixture });
    const expiresAt = new Date(originalNow() + 1800000).toISOString();
    const hold = {
      _id: 'slotHold.fixture',
      _type: 'slotHold',
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      startTimeUTC: '2099-01-01T10:00:00.000Z',
      packageTitle,
      phase: 'holding',
      holdNonce: 'fixture-hold-owner',
      expiresAt,
    };
    await commerce.create(hold);
    const bookingPayload = {
      packageTitle,
      email: 'customer@example.invalid',
      discord: 'fixture',
      specs: 'synthetic computer',
      mainGame: 'fixture game',
      localTimeZone: 'Asia/Kolkata',
      startTimeUTC: hold.startTimeUTC,
      slotHoldId: hold._id,
      slotHoldToken: issueHoldToken({ holdId: hold._id, startTimeUTC: hold.startTimeUTC, expiresAt, holdNonce: hold.holdNonce, backend: 'supabase', cutoverGeneration: 0 }),
    };
    const quote = await resolvePaymentQuote({ packageTitle, client: commerce });
    return { provider: 'paypal', bookingPayload, quoteFingerprint: buildQuoteFingerprint({ bookingPayload, quote }) };
  };

  const a1Start = async (provider = 'paypal', variant = 'normal', bookingFields = {}) => {
    const input = await startInput();
    input.provider = provider;
    input.bookingPayload.message = 'Original note';
    Object.assign(input.bookingPayload, bookingFields);
    if (variant === 'upgrade') {
      const original = {
        _id: 'booking.original',
        _type: 'booking',
        backendOwner: 'supabase',
        cutoverGeneration: 0,
        status: 'captured',
        packageTitle: 'Fixture Payment',
        packagePrice: '$9.99',
        grossAmount: 9.99,
        netAmount: 9.99,
        email: 'customer@example.invalid',
        discord: 'fixture',
        specs: 'synthetic computer',
        mainGame: 'fixture game',
        paymentProvider: 'paypal',
        paypalOrderId: 'order-original',
        paymentRecordId: 'paymentRecord.original',
        startTimeUTC: '2099-02-01T00:30:00.000Z',
        localTimeZone: 'Pacific/Honolulu',
      };
      await commerce.create(original);
      await commerce.create({
        _id: original.paymentRecordId,
        _type: 'paymentRecord',
        backendOwner: 'supabase',
        cutoverGeneration: 0,
        status: 'booked',
        provider: 'paypal',
        verificationState: 'server_verified',
        bookingId: original._id,
        providerOrderId: original.paypalOrderId,
        providerPaymentId: 'capture-original',
        pricingSnapshot: { currency: 'USD', netAmount: 9.99 },
        providerPublicData: { currency: 'USD', totalAmount: 999, taxAmount: 0, taxInclusive: false },
      });
      const target = { _id: 'package.fixture-upgrade', _type: 'package', title: 'Fixture Upgrade', price: '$19.98' };
      const existing = await documents.getDocument(target._id);
      if (existing) await documents.patch(target._id).set(target).commit();
      else await documents.create(target);
      input.bookingPayload = {
        originalOrderId: original._id,
        packageTitle: target.title,
        email: original.email,
        upgradeIntentToken: issueUpgradeIntentToken({ bookingId: original._id, email: original.email, targetPackageTitle: target.title, backend: 'supabase', cutoverGeneration: 0 }),
      };
    }
    if (variant === 'referral') {
      const code = bookingFields.referralCode || 'FIXTURE';
      const referral = {
        _id: 'referral.a1',
        _type: 'referral',
        slug: { _type: 'slug', current: code.toLowerCase() },
        registrationStatus: 'verified',
        currentDiscountPercent: 0,
        currentCommissionPercent: 10,
        totalSales: 0,
        totalEarnings: 0,
        backendOwner: 'supabase',
        cutoverGeneration: 0,
      };
      const existing = await documents.getDocument(referral._id);
      if (existing) await documents.patch(referral._id).ifRevisionId(existing._rev).set(referral).commit();
      else await documents.create(referral);
      input.bookingPayload.referralCode = code;
    }
    if (provider === 'free') {
      const code = `A1${scenarioNumber}`;
      await commerce.create({
        _id: `coupon.a1.${scenarioNumber}`,
        _type: 'coupon',
        code,
        isActive: true,
        discountType: 'percent',
        discountPercent: 100,
        canCombineWithReferral: true,
        timesUsed: 0,
        activeReservations: 0,
        maxUses: 0,
        backendOwner: 'supabase',
        cutoverGeneration: 0,
      });
      input.bookingPayload.couponCode = code;
    }
    const quote = await resolvePaymentQuote({ ...input.bookingPayload, client: commerce });
    input.quoteFingerprint = buildQuoteFingerprint({ bookingPayload: input.bookingPayload, quote });
    const amount = providers.toSubunits(quote.effectiveNetAmount, 'USD');
    const value = Number(quote.effectiveNetAmount).toFixed(2);
    providerHook = async (request, req, res) => {
      let body;
      if (provider === 'razorpay' && request.path.startsWith('/v1/orders?')) body = { items: [] };
      else if (request.method === 'POST' && request.path === (provider === 'paypal' ? '/v2/checkout/orders' : '/v1/orders')) {
        body = provider === 'paypal'
          ? { id: 'order-fixture', status: 'CREATED', purchase_units: [{ amount: { currency_code: 'USD', value } }] }
          : { id: 'order-fixture', currency: 'USD', amount, receipt: request.body.receipt, status: 'created' };
      } else if (provider === 'dodo' && request.method === 'GET' && request.path === '/products/pdt_fixture') {
        body = { product_id: 'pdt_fixture', is_recurring: false, price: { type: 'one_time_price', currency: 'USD', pay_what_you_want: true, tax_inclusive: false, purchasing_power_parity: false, discount: 0, price: 0 } };
      } else if (provider === 'dodo' && request.method === 'POST' && request.path === '/checkouts') {
        body = { session_id: 'order-fixture', checkout_url: 'https://test.checkout.dodopayments.com/session/fixture' };
      } else return false;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return true;
    };
    paypalOrder.status = 'CREATED';
    paypalOrder.purchase_units[0].amount = { value, currency_code: 'USD' };
    paypalOrder.purchase_units[0].payments = { captures: [] };
    const started = await requestFlow('start', { body: input });
    assert.equal(started.status, 200, JSON.stringify(started));
    const payment =
      provider === 'free'
        ? await commerce.fetch('*[_type == "paymentRecord" && bookingId == $id][0]', { id: started.body.bookingId })
        : await commerce.fetch('*[_type == "paymentRecord" && providerOrderId == $id][0]', { id: started.body.providerPayload.orderId });
    assert.ok(payment?._id);
    paypalOrder.status = 'COMPLETED';
    paypalOrder.purchase_units[0].payments = { captures: [{ id: 'capture-fixture', status: 'COMPLETED', amount: { value, currency_code: 'USD' } }] };
    razorpayPayment.amount = amount;
    dodoPayment.metadata = { paymentRecordId: payment._id };
    dodoPayment.total_amount = amount;
    const proof =
      provider === 'paypal'
        ? { paypalOrderId: 'order-fixture', paypalPaymentId: 'capture-fixture' }
        : provider === 'razorpay'
          ? { razorpayOrderId: 'order-fixture', razorpayPaymentId: 'payment-fixture', razorpaySignature: crypto.createHmac('sha256', 'fixture-secret').update('order-fixture|payment-fixture').digest('hex') }
          : {};
    return { input, quote, started, id: payment._id, proof };
  };

  const a1Hook = async (provider) =>
    requestFlow(provider, {
      req:
        provider === 'paypal'
          ? paypalReq('PAYMENT.CAPTURE.COMPLETED', { id: 'capture-fixture', supplementary_data: { related_ids: { order_id: 'order-fixture' } } })
          : provider === 'razorpay'
            ? razorReq('payment.captured', { payment: { entity: razorpayPayment } })
            : dodoReq(),
    });

  await run('recovery-reschedule-and-late-capture', async () => {
    const checkout = await a1Start();
    await commerce.patch(checkout.id).set({ status: 'abandoned', verificationState: 'server_verified', recoveryAttemptCount: 11, recoveryFailureCount: 11, reconciliationRecoveryTerminal: true, nextRecoveryAt: '9999-12-31T23:59:59.999Z' }).commit();
    assert.equal((await a1Hook('paypal')).status, 200);
    const saved = (await row(checkout.id)).payload;
    assert.equal(saved.requiresReschedule, true);
    assert.ok(saved.bookingId);
    return { bookingId: saved.bookingId };
  });

  for (const state of ['CREATED', 'APPROVED']) {
    await run(`recovery-paypal-expired-watch-${state}`, async () => {
      const until = new Date(originalNow() - 1000).toISOString();
      await seed('paypal', 'abandoned', { record: { bookingId: '', providerPaymentId: '', nextRecoveryAt: '', lateCaptureWatchUntil: until } });
      paypalOrder.status = state;
      paypalOrder.purchase_units[0].payments = { captures: [] };
      assert.equal((await requestFlow('reconcile')).status, 200);
      const saved = await record();
      if (state === 'CREATED') assert.equal(saved.providerRecoveryTerminal, true);
      else assert.equal(saved.reconciliationRecoveryTerminal, true);
      assert.equal((await requestFlow('reconcile')).body.summary.scanned, 0);
      return { state };
    });
  }

  for (const mode of ['malformed', 'invalid']) {
    await run(`recovery-webhook-verification-body-${mode}`, async () => {
      await seed();
      providerHook = async (request, req, res) => {
        if (request.path !== '/v1/notifications/verify-webhook-signature') return false;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(mode === 'malformed' ? '{' : JSON.stringify({ verification_status: 'FAILURE' }));
        return true;
      };
      const before = await snapshot({ receipts: true });
      const result = await requestFlow('paypal', { req: paypalReq('PAYMENT.CAPTURE.COMPLETED', { id: 'capture-fixture', supplementary_data: { related_ids: { order_id: 'order-fixture' } } }) });
      assert.equal(result.status, mode === 'invalid' ? 401 : 503);
      assert.deepEqual(await snapshot({ receipts: true }), before);
      return { mode };
    });
  }

  for (const kind of ['provider', 'release-stored']) {
    await run(`recovery-returned-${kind}-failure-bound`, async () => {
      const old = new Date(originalNow() - 3600000).toISOString();
      await seed('paypal', kind === 'release-stored' ? 'abandoned' : 'started', {
        record: {
          createdAt: kind === 'provider' ? new Date(originalNow() - 5 * 60000).toISOString() : old,
          updatedAt: old,
          lastAttemptAt: old,
          nextRecoveryAt: '',
          recoveryAttemptCount: 11,
          recoveryFailureCount: 11,
          emailDispatchRequired: false,
          ...(kind === 'release-stored' ? { bookingId: '', resourceReleasePending: true, resourceReleaseTargetStatus: 'abandoned', couponReservationId: 'couponReservation.fixture' } : {}),
        },
      });
      if (kind === 'provider') {
        providerHook = async (request, req, res) => {
          if (request.path !== '/v2/checkout/orders/order-fixture') return false;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end('{}');
          return true;
        };
      } else {
        await commerce.create({ _id: 'couponReservation.fixture', _type: 'couponRedemption', status: 'reserved', backendOwner: 'supabase', cutoverGeneration: 0 });
        await removeRevision('couponReservation.fixture', 'null');
      }
      const args = { client: commerce, req: { headers: { authorization: 'Bearer fixture-cron' } } };
      assert.equal((await flow.reconcilePaymentSessions(args)).httpStatus, 200);
      const saved = await record();
      assert.equal(saved.reconciliationRecoveryTerminal, true);
      assert.equal((await flow.reconcilePaymentSessions(args)).body.summary.scanned, 0);
      return { kind };
    });
  }

  await run('recovery-review-only-refunds-and-dodo-binding', async () => {
    for (let index = 0; index < 55; index += 1) {
      await commerce.create({
        _id: `paymentRecord.review-only-${index}`,
        _type: 'paymentRecord',
        provider: 'paypal',
        backendOwner: 'supabase',
        cutoverGeneration: 0,
        status: 'booked',
        providerOrderId: `order-review-only-${index}`,
        providerPaymentId: `capture-review-only-${index}`,
        refundState: 'partial',
        providerRefundStatus: 'partial',
        refundRequiresBookingSync: true,
        providerRefundDetailsMissing: true,
        providerRecoveryTerminal: true,
        reconciliationRecoveryTerminal: true,
        recoveryReason: 'provider_partial_refund_details_missing_owner_review',
        nextRecoveryAt: '',
      });
    }
    await seed('dodo', 'booked', {
      booking: { currency: 'USD' },
      record: {
        providerPublicData: { currency: 'USD', totalAmount: 999, environment: 'test_mode', productId: 'pdt_fixture', taxInclusive: true },
        refundCurrency: 'USD',
        refundState: 'partial',
        refundProcessedAmountInSubunits: 499,
        refundRequiresBookingSync: true,
      },
    });
    const res = await requestFlow('reconcile');
    assert.equal(res.status, 200);
    assert.equal(res.body.summary.refundsSynced, 1);
    await reset();
    const payRec = await seed('dodo', 'started', { record: { providerPaymentId: '', bookingId: '' } });
    dodoPayment.payment_id = 'other-payment';
    const mismatch = await requestFlow('finalize', { paymentAccessToken: tokenFor(payRec), body: {} });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, 'dodo_payment_binding_mismatch');
    return { verified: true };
  });

  await run('confirmation-summary-settled-cancel-and-policy', async () => {
    const responses = {};
    for (const status of ['booked', 'email_partial', 'refunded', 'failed', 'abandoned', 'needs_recovery', 'finalizing', 'verified_server']) {
      await reset();
      const input = await startInput();
      const settled = ['booked', 'email_partial'].includes(status);
      const pending = status === 'email_partial';
      await commerce.patch(input.bookingPayload.slotHoldId).set({
        phase: ['finalizing', 'verified_server'].includes(status) ? 'payment_pending' : settled || status === 'needs_recovery' ? 'consumed' : 'released',
      }).commit();
      const payment = await seed('dodo', status, {
        booking: {
          ...input.bookingPayload,
          paymentRecordId: recordId,
          status: settled ? 'captured' : status === 'refunded' ? 'refunded' : 'failed',
          localTimeZone: pending ? '' : input.bookingPayload.localTimeZone,
          emailDispatchClientSentAt: pending ? '' : '2026-01-01T00:00:00.000Z',
          emailDispatchOwnerSentAt: '2026-01-01T00:00:00.000Z',
        },
        record: {
          bookingPayload: input.bookingPayload,
          bookingId: ['abandoned', 'needs_recovery', 'finalizing', 'verified_server'].includes(status) ? '' : bookingId,
          refundState: status === 'refunded' ? 'full' : '',
          emailDispatch: { allSent: !pending, client: { sent: !pending }, owner: { sent: true } },
          emailDispatchToken: pending ? 'fixture-email-token' : '',
          cancelledHoldSnapshot: status === 'abandoned' ? { slotHoldId: input.bookingPayload.slotHoldId } : {},
        },
      });
      const before = await snapshot({ receipts: true });
      const response = await fetch(`${origin}/cancel-route`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenFor(payment)}` },
        body: '{}',
      });
      responses[status] = { status: response.status, body: await response.json() };
      assert.deepEqual(await snapshot({ receipts: true }), before);
    }
    assert.deepEqual(responses, JSON.parse(sourceText('tests/fixtures/payment-cancel.json')));
    return { matchedCancelFixture: true };
  });

  const ctx = {
    run, seed, reset, tokenFor, requestFlow, paypalReq, razorReq, dodoReq,
    sql, record, row, flow, commerce, documents, fixture, origin, a1Start, a1Hook,
    snapshot, removeRevision, deferred, startInput, originalNow, assertRefund,
    getPaypalOrder: () => paypalOrder,
    getDodoPayment: () => dodoPayment,
    getDodoRefund: () => dodoRefund,
    getProviderRequests: () => providerRequests,
    setProviderHook: (fn) => { providerHook = fn; },
    setVerification: (status, disconnect) => {
      verificationStatus = status;
      verificationDisconnect = disconnect;
    },
  };
  for (const register of [registerCoreScenarios, registerEnvScenarios, registerBookingPaidScenarios, registerAttributionScenarios]) {
    await register(ctx);
  }
  assert.ok(evidence.scenarios.length, 'Unknown named scenario');
  assert.equal(blockedNetwork, 0);
  evidence.ok = evidence.scenarios.every((s) => s.passed);
} catch (error) {
  evidence.ok = false;
  evidence.failure = { message: error.message, stack: error.stack };
} finally {
  globalThis.Date = originalDate;
  Date.now = originalNow;
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  if (fixture) {
    evidence.fullMigrationChain = fullChain;
    await fixture.stop();
  }
  globalThis.fetch = originalFetch;
  restores.forEach((r) => r());
  syncBuiltinESMExports();
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ok: evidence.ok, scenarios: evidence.scenarios.map(({ name, passed, error }) => ({ name, passed, error: error?.slice(0, 160) })), failure: evidence.failure, artifact })}\n`);
}
if (!evidence.ok) process.exitCode = 1;
