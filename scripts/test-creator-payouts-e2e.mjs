import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const host = process.env.ROO_TEST_HOST || '127.0.0.1';
const originalFetch = globalThis.fetch;

for (const key of Object.keys(process.env)) {
  if (
    /^(SANITY|SUPABASE|PAYPAL|RAZORPAY|DODO|REACT_APP_|NEXT_PUBLIC_|ALLOW_LIVE_|RESEND|BOOKING_EMAIL|FROM_EMAIL|OWNER_EMAIL|DATA_|COMMERCE_|VERCEL_ENV|REF_SESSION|CRON_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy)/.test(
      key
    ) ||
    /SENTRY.*DSN/i.test(key)
  ) {
    delete process.env[key];
  }
}

Object.assign(process.env, {
  NODE_ENV: 'test',
  VERCEL_ENV: 'development',
  DATA_PRIMARY_BACKEND: 'supabase',
  COMMERCE_PRIMARY_BACKEND: 'supabase',
  COMMERCE_FAILOVER_GENERATION: '0',
  PAYPAL_ENV: 'sandbox',
  PAYPAL_CLIENT_ID: 'fixture',
  PAYPAL_CLIENT_SECRET: 'fixture',
  PAYPAL_WEBHOOK_ID: 'fixture',
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'fixture',
  RAZORPAY_WEBHOOK_SECRET: 'fixture',
  PAYMENT_SESSION_SECRET: 'fixture',
  REF_SESSION_SECRET: 'fixture',
  CRON_SECRET: 'fixture',
  REF_ADMIN_KEY: 'fixture-admin',
  DODO_PAYMENTS_ENVIRONMENT: 'test_mode',
  DODO_PAYMENTS_API_KEY: 'fixture',
  DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${Buffer.from('fixture').toString('base64')}`,
  DODO_PAYMENTS_PRODUCT_ID: 'pdt_fixture',
  DODO_PAYMENTS_RETURN_URL: 'https://example.invalid/payment',
  RESEND_API_KEY: 're_fixture',
  FROM_EMAIL: 'noreply@example.invalid',
  OWNER_EMAIL: 'owner@example.invalid',
});

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier === 'next/server') return next('next/server.js', context);
      if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
        for (const suffix of ['.js', '.ts', '/index.js']) {
          const candidate = new URL(specifier + suffix, context.parentURL);
          if (fs.existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
        }
      }
      throw error;
    }
  },
});

const artifact = path.resolve(
  process.env.ROO_CREATOR_PAYOUT_ARTIFACT || 'test-results/creator-payouts.json'
);
fs.mkdirSync(path.dirname(artifact), { recursive: true });
const evidence = { productionRequests: 0, scenarios: [] };

let fixture, server, origin, commerce, documents, sql, earnings;
let current;
let sequence = 0;
let eventSequence = 0;
const states = [];
const refundsById = new Map();
const inFlight = new Set();
const providerOrigins = new Set([
  'https://api-m.sandbox.paypal.com',
  'https://api.razorpay.com',
  'https://test.dodopayments.com',
  'https://api.resend.com',
]);

globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  assert.equal(url.protocol, 'http:', `Nonlocal request blocked: ${url.origin}`);
  assert.equal(url.hostname, host);
  return originalFetch(input, { ...init, redirect: 'error' });
};

const read = (id) => commerce.getDocument(id);
const cents = (value) => Math.round(value * 100) / 100;

const post = async (route, body, headers = {}) => {
  const response = await fetch(`${origin}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

const webhook = async (type = 'payment.succeeded', id = `event-${++eventSequence}`) => {
  const provider = current.record.provider;
  if (current.refund) {
    refundsById.set(current.refund.id, structuredClone(current.refund));
    current.refunds = [...refundsById.values()].filter(
      (refund) => refund.payment_id === current.record.providerPaymentId
    );
  }
  let body;
  let headers;
  if (provider === 'dodo') {
    body = JSON.stringify({ business_id: 'fixture', type, timestamp: new Date().toISOString(), data: current.payment });
    const timestamp = String(Math.floor(Date.now() / 1000));
    headers = {
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${crypto.createHmac('sha256', 'fixture').update(`${id}.${timestamp}.${body}`).digest('base64')}`,
    };
  } else if (provider === 'paypal') {
    body = JSON.stringify({
      id,
      event_type: type,
      resource: current.refund || {
        id: current.record.providerPaymentId,
        supplementary_data: { related_ids: { order_id: current.record.providerOrderId } },
      },
    });
    headers = {
      'paypal-transmission-id': id,
      'paypal-transmission-time': new Date().toISOString(),
      'paypal-transmission-sig': 'fixture',
      'paypal-cert-url': 'https://example.invalid/cert',
      'paypal-auth-algo': 'SHA256withRSA',
    };
  } else {
    body = JSON.stringify({
      event: type,
      payload: current.refund ? { refund: { entity: current.refund } } : { payment: { entity: current.payment } },
    });
    headers = {
      'x-razorpay-signature': crypto.createHmac('sha256', 'fixture').update(body).digest('hex'),
      'x-razorpay-event-id': id,
    };
  }
  return post(`/api/payment/webhook/${provider}`, body, headers);
};

const summary = async (creator, expected) => {
  const args = { referralId: creator._id, referralCode: creator.slug.current };
  const native = await earnings.fetchReferralEarnings({ client: commerce, ...args });
  const fallback = await earnings.fetchReferralEarnings({ client: { fetch: commerce.fetch.bind(commerce) }, ...args });
  assert.equal(native.total, expected, JSON.stringify({ native, fallback, expected }));
  assert.deepEqual(fallback, native);
  return { native, fallback };
};

const seed = async (provider, { amount = 54.95, rate = 10, booking = true, count = 5 } = {}) => {
  const key = `payout-${++sequence}`;
  const creator = await documents.create({
    _id: `referral.${key}`,
    _type: 'referral',
    name: key,
    slug: { _type: 'slug', current: key },
    registrationStatus: 'verified',
    currentCommissionPercent: rate,
    currentDiscountPercent: 0,
    successfulReferrals: count,
    backendOwner: 'supabase',
    cutoverGeneration: 0,
  });
  const packageDoc = await documents.create({
    _id: `package.${key}`,
    _type: 'package',
    title: `Fixture ${key}`,
    price: `$${amount.toFixed(2)}`,
  });
  const { resolvePaymentQuote } = await import('../src/server/api/ref/pricing.js');
  const quote = await resolvePaymentQuote({ packageTitle: packageDoc.title, referralCode: key, couponCode: '', client: commerce });
  const pricingSnapshot = {
    ...quote,
    grossAmount: quote.effectiveGrossAmount,
    netAmount: quote.effectiveNetAmount,
    commissionPercent: quote.effectiveCommissionPercent,
    commissionAmount: quote.commissionAmount,
    currency: 'USD',
  };
  const startTimeUTC = new Date(Date.UTC(2099, 0, sequence, 10)).toISOString();
  const record = await commerce.create({
    _id: `paymentRecord.${key}`,
    _type: 'paymentRecord',
    provider,
    backendOwner: 'supabase',
    cutoverGeneration: 0,
    status: booking ? 'booked' : 'abandoned',
    providerOrderId: `order-${key}`,
    providerPaymentId: `payment-${key}`,
    bookingId: booking ? `booking.${key}` : '',
    pricingSnapshot,
    pricingFingerprint: key,
    sessionScope: key,
    providerIdempotencyKey: key,
    sessionExpiresAt: '2099-01-01T10:00:00.000Z',
    bookingPayload: {
      packageTitle: packageDoc.title,
      email: 'customer@example.invalid',
      discord: 'fixture',
      specs: 'fixture computer',
      mainGame: 'fixture',
      referralCode: key,
      couponCode: '',
      startTimeUTC,
      localTimeZone: 'Asia/Kolkata',
    },
    providerPublicData: {
      currency: 'USD',
      productId: 'pdt_fixture',
      environment: 'test_mode',
      totalAmount: Math.round(quote.effectiveNetAmount * 100),
      taxInclusive: false,
    },
    emailDispatch: { allSent: true },
  });
  if (booking) {
    await commerce.create({
      _id: record.bookingId,
      _type: 'booking',
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      status: 'captured',
      commissionCalculationVersion: 2,
      paymentProvider: provider,
      paymentRecordId: record._id,
      packageTitle: packageDoc.title,
      netAmount: quote.effectiveNetAmount,
      couponDiscountAmount: quote.couponDiscountAmount,
      grossAmount: amount,
      commissionAmount: quote.commissionAmount,
      commissionPercent: quote.effectiveCommissionPercent,
      referralCode: key,
      referral: { _type: 'reference', _ref: creator._id },
      referralAccountingApplied: true,
      email: 'customer@example.invalid',
      currency: 'USD',
      paypalOrderId: provider === 'paypal' ? record.providerOrderId : '',
      razorpayOrderId: provider === 'razorpay' ? record.providerOrderId : '',
      razorpayPaymentId: provider === 'razorpay' ? record.providerPaymentId : '',
      ...(provider === 'dodo'
        ? { dodoPaymentId: record.providerPaymentId, dodoCheckoutSessionId: record.providerOrderId, dodoTotalAmount: quote.effectiveNetAmount }
        : {}),
    });
  }
  const payment =
    provider === 'dodo'
      ? {
          payment_id: record.providerPaymentId,
          checkout_session_id: record.providerOrderId,
          metadata: { paymentRecordId: record._id },
          status: 'succeeded',
          currency: 'USD',
          total_amount: Math.round(quote.effectiveNetAmount * 100),
          tax: 0,
          product_cart: [{ product_id: 'pdt_fixture', quantity: 1 }],
          disputes: [],
          refunds: [],
          refund_status: null,
        }
      : {
          id: record.providerPaymentId,
          order_id: record.providerOrderId,
          amount: Math.round(quote.effectiveNetAmount * 100),
          currency: 'USD',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
          refund_status: null,
        };
  current = { key, creator, packageDoc, quote, record, payment };
  states.push(current);
  return current;
};

const dispute = (status) => ({
  dispute_id: `dispute-${current.key}`,
  payment_id: current.payment.payment_id,
  currency: 'USD',
  amount: (current.payment.total_amount / 100).toFixed(2),
  dispute_status: status,
  dispute_stage: 'dispute',
});

const countIs = async (expected) => {
  assert.equal((await documents.getDocument(current.creator._id)).successfulReferrals, expected);
};

const sendPartialRefund = (state, provider, amount, id) => {
  if (provider === 'dodo') {
    current.payment.refund_status = 'partial';
    if (!current.payment.refunds.some((r) => r.refund_id === id)) {
      current.payment.refunds.push({
        refund_id: id,
        payment_id: state.payment.payment_id,
        status: 'succeeded',
        currency: 'USD',
        amount: Math.round(amount * 100),
        is_partial: true,
      });
    }
    return webhook('refund.succeeded');
  }
  current.refund =
    provider === 'paypal'
      ? {
          id,
          status: 'COMPLETED',
          amount: { value: amount.toFixed(2), currency_code: 'USD' },
          links: [{ rel: 'up', href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${state.record.providerPaymentId}` }],
        }
      : { id, payment_id: state.record.providerPaymentId, amount: Math.round(amount * 100), currency: 'USD', status: 'processed' };
  return webhook(provider === 'paypal' ? 'PAYMENT.CAPTURE.REFUNDED' : 'refund.processed');
};

const run = async (name, fn) => {
  if (process.env.ROO_PAYOUT_CASE && !name.includes(process.env.ROO_PAYOUT_CASE)) return;
  const start = Date.now();
  try {
    const proof = await fn();
    const record = await read(current.record._id);
    const booking = record?.bookingId ? await read(record.bookingId) : null;
    if (booking) {
      const [typed] = await sql`select booking_payload, status from commerce.bookings where legacy_sanity_id=${booking._id}`;
      assert.deepEqual(typed.booking_payload, booking);
      assert.equal(typed.status, booking.status);
    }
    evidence.scenarios.push({ name, passed: true, proof });
  } catch (error) {
    await Promise.allSettled([...inFlight]);
    evidence.scenarios.push({ name, passed: false, error: error.stack });
    process.exitCode = 1;
  }
  fixture.setRequestHook(null);
  console.log(`${name}: ${evidence.scenarios.at(-1).passed ? 'passed' : 'FAILED'} (${Date.now() - start}ms)`);
  fs.writeFileSync(artifact, JSON.stringify(evidence, null, 2));
};

try {
  const { createSweepPostgresFixture } = await import('./lib/sweep-postgres-fixture.mjs');
  fixture = await createSweepPostgresFixture({ fullMigrationChain: true });
  sql = fixture.sql;
  Object.assign(process.env, {
    SUPABASE_URL: fixture.origin,
    SUPABASE_SERVICE_ROLE_KEY: fixture.token,
    NEXT_PUBLIC_SUPABASE_URL: fixture.origin,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: fixture.token,
  });

  server = http.createServer((req, res) => {
    const pending = (async () => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        if (req.url.startsWith('/api/')) {
          const request = new Request(`${origin}${req.url}`, { method: req.method, headers: req.headers, ...(body ? { body } : {}) });
          let response;
          if (req.url.startsWith('/api/ref/')) {
            const action = req.url.split('/').at(-1);
            const route = await import('../app/api/ref/[action]/route.js');
            response = await route[req.method](request, { params: Promise.resolve({ action }) });
          } else if (req.url.startsWith('/api/payment/webhook/')) {
            const provider = req.url.split('/').at(-1);
            const route = await import(`../app/api/payment/webhook/${provider}/route.js`);
            response = await route.POST(request);
          } else {
            const action = req.url.split('/').at(-1);
            const { default: handler } = await import(`../src/server/api/payment/${action}.js`);
            const { runLegacyApiHandler } = await import('../src/lib/nextApiAdapter.js');
            response = await runLegacyApiHandler({ request, handler, methodOverride: 'POST' });
          }
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(await response.text());
          return;
        }
        const parts = req.url.split('/');
        const id = parts.at(-1) === 'refunds' ? parts.at(-2) : parts.at(-1);
        const state = states.find((value) =>
          [
            value.record.providerOrderId,
            value.record.providerPaymentId,
            value.payment.payment_id,
            value.payment.checkout_session_id,
            value.payment.id,
            value.payment.order_id,
          ].includes(id)
        );
        let result;
        if (req.url === '/emails') result = { id: `email-${++eventSequence}` };
        else if (req.url === '/v1/oauth2/token') result = { access_token: 'fixture', expires_in: 3600 };
        else if (req.url === '/v1/notifications/verify-webhook-signature') result = { verification_status: 'SUCCESS' };
        else if (req.url.startsWith('/payments/') || (req.url.startsWith('/v1/payments/') && !req.url.endsWith('/refunds'))) result = state?.payment;
        else if (req.url.startsWith('/v1/payments/') && req.url.endsWith('/refunds')) result = { items: state?.refunds || [], count: (state?.refunds || []).length };
        else if (req.url.startsWith('/v2/checkout/orders/')) {
          result = {
            id: state?.record.providerOrderId,
            status: 'COMPLETED',
            purchase_units: [
              {
                amount: { value: state?.record.pricingSnapshot.netAmount.toFixed(2), currency_code: 'USD' },
                payments: {
                  captures: [{ id: state?.record.providerPaymentId, status: 'COMPLETED', amount: { value: state?.record.pricingSnapshot.netAmount.toFixed(2), currency_code: 'USD' } }],
                },
              },
            ],
          };
        } else if (req.url.startsWith('/v2/payments/refunds/')) result = refundsById.get(id);
        else if (req.url.startsWith('/checkouts/')) result = { session_id: state?.record.providerOrderId, payment_id: state?.record.providerPaymentId };
        else throw new Error(`Unexpected fixture path ${req.url}`);
        assert.ok(result, `Missing provider fixture: ${req.url}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      }
    })();
    inFlight.add(pending);
    pending.finally(() => inFlight.delete(pending));
  });
  server.listen(0, host);
  await once(server, 'listening');
  origin = `http://${host}:${server.address().port}`;

  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    const target = providerOrigins.has(url.origin) ? `${origin}${url.pathname}${url.search}` : url.href;
    assert.ok([origin, fixture.origin, fixture.postgrestUrl].includes(new URL(target).origin), `Nonlocal destination blocked: ${url.origin}`);
    return originalFetch(target, { ...init, redirect: 'error', signal: init?.signal || AbortSignal.timeout(120000) });
  };

  const { createSupabaseDocumentClient } = await import('../src/server/supabase/documentClient.js');
  commerce = createSupabaseDocumentClient({ shadowClient: fixture.client, commerceOnly: true, cutoverGeneration: 0 });
  documents = createSupabaseDocumentClient({ shadowClient: fixture.client });
  earnings = await import('../src/server/api/ref/payoutUtils.js');

  await run('paid-zero-commissions-freeze-zero', async () => {
    const state = await seed('dodo', { amount: 9.99, rate: 0.04, count: 0, booking: false });
    assert.equal(state.quote.commissionAmount, 0);
    assert.equal((await webhook()).status, 200);
    const booking = await read((await read(state.record._id)).bookingId);
    assert.equal(booking.commissionAmount, 0);
    return { earnings: await summary(state.creator, 0) };
  });

  for (const provider of ['paypal', 'razorpay', 'dodo']) {
    await run(`${provider}-partial-retry-and-second-refund`, async () => {
      const state = await seed(provider);
      assert.equal((await sendPartialRefund(state, provider, 20, `refund-${state.key}-a`)).status, 200);
      assert.equal((await sendPartialRefund(state, provider, 20, `refund-${state.key}-a`)).status, 200);
      assert.equal((await read(state.record.bookingId)).refundedAmount, 20);
      assert.equal((await sendPartialRefund(state, provider, 5, `refund-${state.key}-b`)).status, 200);
      const booking = await read(state.record.bookingId);
      const expected = cents(state.quote.commissionAmount * (1 - 25 / 54.95));
      assert.equal(booking.refundedAmount, 25);
      assert.equal(booking.commissionAmount, expected);
      return { earnings: await summary(state.creator, expected) };
    });
  }

  for (const provider of ['paypal', 'dodo']) {
    await run(`${provider}-recovery-frozen-and-replayed`, async () => {
      const state = await seed(provider, { booking: false, count: 0, rate: 10, amount: 54.95 });
      await documents.patch(state.creator._id).set({ currentCommissionPercent: 1 }).commit();
      const type = provider === 'paypal' ? 'PAYMENT.CAPTURE.COMPLETED' : 'payment.succeeded';
      assert.equal((await webhook(type)).status, 200);
      const booking = await read((await read(state.record._id)).bookingId);
      assert.equal(booking.requiresReschedule, true);
      assert.equal(booking.commissionPercent, 10);
      assert.equal((await webhook(type)).status, 200);
      await countIs(1);
      return { earnings: await summary(state.creator, state.quote.commissionAmount) };
    });
  }

  await run('paypal-failed-sync-cron-and-concurrent-refunds', async () => {
    const state = await seed('paypal');
    let blocked = false;
    fixture.setRequestHook(async (phase, request) => {
      if (phase === 'before' && request.body?.p_mutations?.some((m) => m.document?._id === state.record.bookingId && m.document.refundStatus === 'partial')) {
        blocked = true;
        throw new Error('Synthetic booking synchronization failure');
      }
    });
    await sendPartialRefund(state, 'paypal', 20, `refund-${state.key}-a`);
    assert.equal(blocked, true);
    assert.equal((await read(state.record._id)).refundRequiresBookingSync, true);
    fixture.setRequestHook(null);
    assert.equal((await post('/api/payment/reconcile', {}, { authorization: 'Bearer fixture' })).status, 200);
    assert.equal((await read(state.record.bookingId)).commissionAmount, 3.5);
    await Promise.all([
      sendPartialRefund(state, 'paypal', 5, `refund-${state.key}-b`),
      sendPartialRefund(state, 'paypal', 10, `refund-${state.key}-c`),
    ]);
    await sendPartialRefund(state, 'paypal', 5, `refund-${state.key}-b`);
    await sendPartialRefund(state, 'paypal', 10, `refund-${state.key}-c`);
    assert.equal((await post('/api/payment/reconcile', {}, { authorization: 'Bearer fixture' })).status, 200);
    const expected = cents(5.5 * (1 - 35 / 54.95));
    assert.equal((await read(state.record.bookingId)).commissionAmount, expected);
    return { earnings: await summary(state.creator, expected) };
  });

  await run('dodo-dispute-lost-restored-and-write-conflict', async () => {
    const state = await seed('dodo');
    let conflict = false;
    fixture.setRequestHook(async (phase, request) => {
      if (phase !== 'before' || conflict || !request.body?.p_mutations?.some((m) => m.document?._id === state.record.bookingId && m.document.dodoDisputeActive === true)) {
        return;
      }
      conflict = true;
      fixture.setRequestHook(null);
      await documents.patch(state.creator._id).inc({ successfulReferrals: 1 }).commit();
    });
    current.payment.disputes = [dispute('dispute_lost')];
    assert.ok((await webhook('dispute.lost')).status >= 400);
    assert.equal(conflict, true);
    assert.equal((await webhook('dispute.lost')).status, 200);
    await countIs(5);
    await summary(state.creator, 0);
    assert.equal((await webhook('dispute.lost')).status, 200);
    await countIs(5);
    await summary(state.creator, 0);
    current.payment.disputes = [dispute('dispute_won')];
    assert.equal((await webhook('dispute.won')).status, 200);
    await countIs(6);
    assert.equal((await webhook('dispute.won')).status, 200);
    await countIs(6);
    return { earnings: await summary(state.creator, 5.5) };
  });

  for (const kind of [
    'retry',
    'retry-no-date',
    'missing-key',
    'header',
    'distinct',
    'conflict',
    'cross-creator',
    'concurrent',
    'concurrent-distinct',
    'revision-conflict',
  ]) {
    await run(`payout-record-${kind}`, async () => {
      const state = await seed('dodo');
      const body = {
        referralId: state.creator._id,
        packageType: 'vertex',
        amount: 2,
        paidOn: '2026-10-23T10:00:00.000Z',
        note: 'Fixture transfer',
        payoutId: `transfer-${state.key}`,
      };
      if (kind === 'retry-no-date') delete body.paidOn;
      const submit = (value) => {
        if (kind !== 'header') return post('/api/ref/updatePayments', value, { 'x-admin-key': 'fixture-admin' });
        const { payoutId, ...payload } = value;
        return post('/api/ref/updatePayments', payload, { 'x-admin-key': 'fixture-admin', 'idempotency-key': payoutId });
      };
      if (kind === 'missing-key') {
        delete body.payoutId;
        assert.equal((await submit(body)).status, 400);
        return { rejected: true };
      }
      let conflicted = false;
      if (kind === 'revision-conflict') {
        fixture.setRequestHook(async (phase, request) => {
          if (phase !== 'before' || conflicted || !request.body?.p_mutations?.some((m) => m.document?._type === 'creatorPayout')) return;
          conflicted = true;
          await documents.patch(state.creator._id).set({ notes: 'Fixture concurrent write' }).commit();
        });
      }
      let results;
      if (['concurrent', 'concurrent-distinct'].includes(kind)) {
        results = await Promise.all([
          submit(body),
          submit({ ...body, payoutId: kind === 'concurrent-distinct' ? `${body.payoutId}-second` : body.payoutId }),
        ]);
      } else {
        results = [await submit(body)];
        if (kind === 'cross-creator') {
          const other = await seed('dodo');
          results.push(await submit({ ...body, referralId: other.creator._id }));
          current = state;
        } else {
          results.push(
            await submit({
              ...body,
              ...(kind === 'conflict' ? { amount: 3 } : {}),
              ...(kind === 'distinct' ? { payoutId: `${body.payoutId}-second` } : {}),
            })
          );
        }
      }
      assert.equal(results[0].status, 200, JSON.stringify(results));
      assert.equal(results[1].status, ['conflict', 'cross-creator'].includes(kind) ? 409 : 200, JSON.stringify(results));
      const creator = await documents.getDocument(state.creator._id);
      const expected = ['distinct', 'concurrent-distinct'].includes(kind) ? 2 : 1;
      assert.equal(creator.vertexPayments.length, expected);
      assert.equal(creator.paidTotal, 2 * expected);
      assert.equal(creator.owedTotal, 5.5 - 2 * expected);
      const receipts =
        await sql`select payload from migration.source_documents where document_type='creatorPayout' and not tombstoned and payload->>'referralId'=${state.creator._id}`;
      assert.equal(receipts.length, expected);
      const ledger =
        await sql`select amount_subunits, currency from commerce.referral_ledger where legacy_sanity_id=any(${receipts.map((r) => r.payload._id)})`;
      assert.equal(ledger.length, expected);
      assert.ok(ledger.every((entry) => String(entry.amount_subunits) === '200' && entry.currency === 'USD'));
      if (kind === 'revision-conflict') assert.equal(conflicted, true);
      return { expected, conflicted };
    });
  }

  for (const kind of ['identical', 'changed', 'missing']) {
    await run(`payout-final-conflict-${kind}`, async () => {
      const state = await seed('dodo');
      const body = {
        referralId: state.creator._id,
        packageType: 'vertex',
        amount: 2,
        paidOn: '2026-10-23T10:00:00.000Z',
        payoutId: `transfer-${state.key}`,
      };
      const submit = (value) => post('/api/ref/updatePayments', value, { 'x-admin-key': 'fixture-admin' });
      let races = 0;
      fixture.setRequestHook(async (phase, request) => {
        if (phase !== 'before' || !request.body?.p_mutations?.some((m) => m.document?._type === 'creatorPayout')) return;
        races += 1;
        if (races < 3 || kind === 'missing') {
          await documents.patch(state.creator._id).set({ notes: `Fixture concurrent revision ${races}` }).commit();
        } else {
          fixture.setRequestHook(null);
          const peer = await submit({ ...body, amount: kind === 'changed' ? 3 : 2 });
          assert.equal(peer.status, 200, JSON.stringify(peer));
        }
      });
      const response = await submit(body);
      assert.equal(races, 3);
      assert.equal(response.status, kind === 'identical' ? 200 : 409, JSON.stringify(response));
      const creator = await documents.getDocument(state.creator._id);
      const count = kind === 'missing' ? 0 : 1;
      const amount = kind === 'changed' ? 3 : kind === 'identical' ? 2 : 0;
      assert.equal(creator.vertexPayments?.length || 0, count);
      assert.equal(creator.paidTotal || 0, amount);
      return { races, count, amount };
    });
  }

  await run('R1-migration-preserves-settled-source-and-cron', async () => {
    const first = await seed('dodo', { amount: 12.51, rate: 0.04 });
    const second = await seed('dodo', { amount: 12.51, rate: 0.04 });
    await commerce.patch(first.record.bookingId).unset(['commissionAmount', 'commissionCalculationVersion']).commit();
    await commerce
      .patch(second.record.bookingId)
      .unset(['commissionAmount', 'commissionCalculationVersion'])
      .set({ referral: { _type: 'reference', _ref: first.creator._id }, referralCode: first.key })
      .commit();
    await documents
      .patch(first.creator._id)
      .set({
        vertexPayments: [{ _key: 'historical', _type: 'paymentLogVertex', amount: 0.01, paidOn: '2026-01-01T00:00:00.000Z' }],
      })
      .commit();
    const cron = async () => {
      const response = await fetch(`${origin}/api/ref/cronSyncAll`, { headers: { authorization: 'Bearer fixture' } });
      assert.equal(response.status, 200);
      return response.json();
    };
    await cron();
    const ids = [first.creator._id, first.record.bookingId, second.record.bookingId];
    const before =
      await sql`select legacy_sanity_id, source_revision, source_hash, payload from migration.source_documents where legacy_sanity_id=any(${ids}) order by legacy_sanity_id`;
    await cron();
    const after =
      await sql`select legacy_sanity_id, source_revision, source_hash, payload from migration.source_documents where legacy_sanity_id=any(${ids}) order by legacy_sanity_id`;
    assert.deepEqual(after, before);
    const paidCreator = await documents.getDocument(first.creator._id);
    assert.equal(paidCreator.earnedTotal, 0.01);
    assert.equal(paidCreator.owedTotal, 0);
    return { preserved: true };
  });

  const { checkPayoutCronScale } = await import('./lib/payout-cron-scale.mjs');
  for (const mode of ['volume', 'oversized', 'missing', 'read-failure']) {
    await run(`payout-cron-scale-${mode}`, () =>
      checkPayoutCronScale({ sql, seed, documents, fixture, origin, post, mode })
    );
  }

  await run('all-payouts-projection-rebuilds', async () => {
    const snapshot = async () => ({
      bookings: await sql`select legacy_sanity_id, booking_payload, status from commerce.bookings order by legacy_sanity_id`,
      creators: await sql`select legacy_sanity_id, payload from migration.source_documents where document_type='referral' and tombstoned=false order by legacy_sanity_id`,
      earnings: await sql`select legacy_sanity_id, public.roo_referral_earnings_summary(legacy_sanity_id, payload#>>'{slug,current}') as earnings from migration.source_documents where document_type='referral' and tombstoned=false order by legacy_sanity_id`,
      payoutLedger: await sql`select legacy_sanity_id, creator_user_id, entry_type, amount_subunits, currency, idempotency_key, payload, source_revision, source_hash from commerce.referral_ledger order by legacy_sanity_id`,
    });
    const before = await snapshot();
    for (const rpc of ['roo_project_operational_shadow', 'roo_refresh_operational_shadow']) {
      assert.equal((await fixture.client.rpc(rpc)).error, null);
      assert.deepEqual(await snapshot(), before);
    }
    return { matched: true };
  });
} catch (error) {
  evidence.fatal = error.stack;
  process.exitCode = 1;
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (fixture) await fixture.stop();
  if (!evidence.fatal && evidence.scenarios.length === 0) {
    evidence.fatal = 'No payout scenarios selected';
    process.exitCode = 1;
  }
  fs.writeFileSync(artifact, JSON.stringify(evidence, null, 2));
  console.log(artifact);
}
