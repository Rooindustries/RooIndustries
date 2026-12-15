import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const recordId = 'paymentRecord.fixture';
const bookingId = 'booking.fixture';

export async function registerCoreScenarios(ctx) {
  const {
    run, seed, tokenFor, requestFlow, paypalReq, razorReq, dodoReq,
    sql, record, row, commerce, fixture, origin, snapshot, removeRevision,
    deferred, startInput, originalNow, assertRefund, getPaypalOrder,
    getDodoPayment, getDodoRefund, getProviderRequests, setProviderHook,
    setVerification,
  } = ctx;

  await run('finalization-lease-takeover-paypal', async () => {
    const r = await seed('paypal', 'started', {
      record: { bookingId: '', finalizationLeaseId: '', finalizationLeaseExpiresAt: '' },
    });
    const aGate = deferred();
    const bGate = deferred();
    const aStarted = deferred();
    const bStarted = deferred();
    const gates = [
      [aStarted, aGate],
      [bStarted, bGate],
    ];
    let requests = 0;
    setProviderHook(async (request, req, res) => {
      if (request.path !== '/v2/checkout/orders/order-fixture') return false;
      const pair = gates[requests++];
      if (!pair) return false;
      pair[0].resolve();
      await pair[1].promise;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{}');
      return true;
    });
    const event = paypalReq('PAYMENT.CAPTURE.COMPLETED', {
      id: 'capture-fixture',
      supplementary_data: { related_ids: { order_id: 'order-fixture' } },
    });
    const a = requestFlow('paypal', { req: event });
    let b;
    try {
      await Promise.race([
        aStarted.promise,
        a.then((res) => { throw new Error(`a finished early: ${JSON.stringify(res)}`); }),
      ]);
      const leasedA = await record();
      assert.ok(leasedA.finalizationLeaseId);
      Date.now = () => originalNow() + 91000;
      b = requestFlow('finalize', {
        paymentAccessToken: tokenFor(r),
        body: { paypalOrderId: 'order-fixture', paypalPaymentId: 'capture-fixture' },
      });
      await Promise.race([
        bStarted.promise,
        b.then((res) => { throw new Error(`b finished early: ${JSON.stringify(res)}`); }),
      ]);
      const leasedB = await record();
      assert.notEqual(leasedB.finalizationLeaseId, leasedA.finalizationLeaseId);
      const before = await snapshot();
      aGate.resolve();
      await a;
      assert.deepEqual(await snapshot(), before);
      bGate.resolve();
      await b;
      return { leaseA: leasedA.finalizationLeaseId, leaseB: leasedB.finalizationLeaseId };
    } finally {
      aGate.resolve();
      bGate.resolve();
      await Promise.allSettled([a, b].filter(Boolean));
    }
  });

  await run('start-other-provider-guard', async () => {
    const input = await startInput();
    setProviderHook(async (request, req, res) => {
      if (request.method !== 'POST' || request.path !== '/v2/checkout/orders') return false;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'order-fixture', status: 'CREATED' }));
      return true;
    });
    assert.equal((await requestFlow('start', { body: input })).status, 200);
    const before = await snapshot({ receipts: true });
    assert.equal((await requestFlow('start', { body: { ...input, provider: 'razorpay' } })).status, 409);
    assert.deepEqual(await snapshot({ receipts: true }), before);
    return { guarded: true };
  });

  await run('unlink-projected-provider', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const email = 'fixture@example.invalid';
    await sql`insert into auth.users(id,email,email_confirmed_at) values(${userId}::uuid,${email},now())`;
    await sql`
      insert into public.profiles(user_id,primary_email,display_name,status,legacy_sanity_id)
      values(${userId}::uuid,${email},'Fixture','active','referral.fixture')`;
    await sql`
      insert into accounts.creator_profiles(user_id,referral_code,legacy_sanity_id,active)
      values(${userId}::uuid,'fixture','referral.fixture',true)`;
    await sql`insert into accounts.account_roles(user_id,role) values(${userId}::uuid,'creator')`;
    await sql`
      insert into accounts.identity_links(user_id,provider,provider_subject,domain)
      values(${userId}::uuid,'email',${email},'referral'),(${userId}::uuid,'google','projected-google-fixture','referral')`;
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(
      JSON.stringify({
        iss: `${fixture.origin}/auth/v1`,
        sub: userId,
        role: 'authenticated',
        aud: 'authenticated',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
        session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', 'fixture-auth-signing').update(`${head}.${claims}`).digest('base64url');
    const token = `${head}.${claims}.${sig}`;
    const authUser = {
      id: userId,
      email,
      aud: 'authenticated',
      role: 'authenticated',
      identities: [{ id: 'email-fixture', identity_id: 'email-fixture', user_id: userId, provider: 'email', identity_data: { email } }],
      app_metadata: { provider: 'email' },
      user_metadata: {},
    };
    let authUnlinks = 0;
    fixture.setAuthHandler(async (request) => {
      if (request.path === '/auth/v1/user') return { body: authUser };
      if (request.method === 'DELETE') {
        authUnlinks += 1;
        return { body: {} };
      }
      throw new Error(`Unexpected Auth request ${request.method} ${request.path}`);
    });
    const ssr = await import('../../src/server/supabase/serverSession.js');
    const headers = new Map();
    await ssr.installLegacySupabaseSession({
      req: { headers: {} },
      res: { getHeader: (k) => headers.get(k), setHeader: (k, v) => headers.set(k, v) },
      session: { access_token: token, refresh_token: 'fixture-refresh' },
    });
    const authCookie = [].concat(headers.get('Set-Cookie') || []).map((v) => v.split(';')[0]).join('; ');
    const auth = await import('../../src/server/api/ref/auth.js');
    const domainCookie = auth.createReferralSessionCookie({
      referralId: 'referral.fixture',
      code: 'fixture',
      authBackend: 'supabase',
      principalId: userId,
      sessionVersion: 1,
    });
    const response = await fetch(`${origin}/identities`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: `${authCookie}; ${domainCookie.name}=${domainCookie.value}; roo_reauth_grant=fixture-proof`,
      },
      body: JSON.stringify({ flow: 'referral', provider: 'google' }),
    });
    assert.equal(response.status, 409);
    assert.equal(authUnlinks, 0);
    return { httpStatus: 409 };
  });

  await run('paypal-and-dodo-refund-detail-idempotency', async () => {
    await seed('paypal', 'booked', { record: { providerPaymentId: '' } });
    const ppReq = paypalReq('PAYMENT.CAPTURE.REFUNDED', {
      id: 'refund-fixture',
      status: 'COMPLETED',
      amount: { value: '9.99', currency_code: 'USD' },
      links: [{ rel: 'up', method: 'GET', href: 'https://api-m.paypal.com/v2/payments/captures/capture-fixture' }],
    });
    assert.equal((await requestFlow('paypal', { req: ppReq })).status, 200);
    await assertRefund();
    const beforePpReplay = await snapshot();
    assert.equal((await requestFlow('paypal', { req: ppReq })).status, 200);
    assert.deepEqual(await snapshot(), beforePpReplay);
    await ctx.reset();
    await seed('dodo');
    const dodoPayment = getDodoPayment();
    dodoPayment.refund_status = 'full';
    dodoPayment.refunds = [{ ...getDodoRefund(), amount: null, currency: null }];
    const dodoWReq = dodoReq();
    assert.equal((await requestFlow('dodo', { req: dodoWReq })).status, 200);
    await assertRefund();
    assert.ok(getProviderRequests().some((r) => r.path === '/refunds/refund-fixture'));
    const beforeDodoReplay = await snapshot();
    assert.equal((await requestFlow('dodo', { req: dodoWReq })).status, 200);
    assert.deepEqual(await snapshot(), beforeDodoReplay);
    return { refunded: true };
  });

  await run('terminal-finalize-different-proof', async () => {
    const r = await seed();
    const before = await snapshot({ receipts: true });
    const result = await requestFlow('finalize', {
      paymentAccessToken: tokenFor(r),
      body: { paypalOrderId: 'other-order' },
    });
    assert.equal(result.status, 409);
    assert.deepEqual(await snapshot({ receipts: true }), before);
    return { httpStatus: 409 };
  });

  await run('refund-order-payment-disagreement', async () => {
    await seed();
    const before = await snapshot();
    const req = paypalReq('PAYMENT.CAPTURE.REFUNDED', {
      id: 'refund-fixture',
      status: 'COMPLETED',
      supplementary_data: { related_ids: { order_id: 'order-fixture', capture_id: 'other-capture' } },
      amount: { value: '9.99', currency_code: 'USD' },
    });
    const result = await requestFlow('paypal', { req });
    assert.equal(result.status, 409);
    assert.deepEqual(await snapshot(), before);
    return { httpStatus: 409 };
  });

  await run('refund-requires-present-currency', async () => {
    await seed('razorpay', 'booked', { record: { providerPublicData: {} } });
    const before = await snapshot();
    const refund = { id: 'refund-fixture', payment_id: 'payment-fixture', amount: 999, currency: '', status: 'processed' };
    const result = await requestFlow('razorpay', { req: razorReq('refund.processed', { refund: { entity: refund } }) });
    assert.equal(result.status, 409);
    assert.deepEqual(await snapshot(), before);
    return { httpStatus: 409 };
  });

  for (const code of [500, 429, 'disconnect']) {
    await run(`paypal-webhook-verification-${code}`, async () => {
      setVerification(code === 'disconnect' ? 200 : code, code === 'disconnect');
      const before = await snapshot({ receipts: true });
      const result = await requestFlow('paypal', {
        req: paypalReq('PAYMENT.CAPTURE.COMPLETED', { id: 'capture-fixture' }),
      });
      assert.equal(result.status, 503);
      assert.deepEqual(await snapshot({ receipts: true }), before);
      return { httpStatus: 503, code };
    });
  }

  await run('late-provider-order-failure-after-booking', async () => {
    const input = await startInput();
    const gate = deferred();
    const started = deferred();
    let creates = 0;
    let paymentId = '';
    const paypalOrder = getPaypalOrder();
    paypalOrder.status = 'CREATED';
    paypalOrder.purchase_units[0].payments = { captures: [] };
    setProviderHook(async (request, req, res) => {
      if (request.path !== '/v2/checkout/orders' || request.method !== 'POST') return false;
      creates += 1;
      if (creates === 1) {
        paymentId = request.body.purchase_units[0].custom_id;
        started.resolve();
        await gate.promise;
        req.socket.destroy();
        return true;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'order-fixture', status: 'CREATED' }));
      return true;
    });
    const a = requestFlow('start', { body: input });
    try {
      await Promise.race([
        started.promise,
        a.then((res) => { throw new Error(`Start finished early: ${JSON.stringify(res)}`); }),
      ]);
      assert.ok((await row(paymentId)).payload.orderCreationLeaseId);
      Date.now = () => originalNow() + 91000;
      assert.equal((await requestFlow('reconcile')).status, 200);
      const recovered = (await row(paymentId)).payload;
      assert.equal(recovered.providerOrderId, 'order-fixture');
      const exposed = await requestFlow('start', { body: input });
      assert.equal(exposed.status, 200);
      assert.equal(exposed.body.providerPayload.orderId, 'order-fixture');
      await commerce.patch(paymentId).ifRevisionId(recovered._rev).set({ emailDispatch: { allSent: true } }).commit();
      paypalOrder.status = 'COMPLETED';
      paypalOrder.purchase_units[0].payments = {
        captures: [{ id: 'capture-fixture', status: 'COMPLETED', amount: { value: '9.99', currency_code: 'USD' } }],
      };
      const capReq = paypalReq('PAYMENT.CAPTURE.COMPLETED', {
        id: 'capture-fixture',
        supplementary_data: { related_ids: { order_id: 'order-fixture' } },
      });
      assert.equal((await requestFlow('paypal', { req: capReq })).status, 200);
      assert.equal((await row(paymentId)).payload.status, 'booked');
      const before = await snapshot();
      gate.resolve();
      await a;
      assert.deepEqual(await snapshot(), before);
    } finally {
      gate.resolve();
      await Promise.allSettled([a]);
    }
    const [typed] = await sql`select status from commerce.payment_records where legacy_sanity_id=${paymentId}`;
    assert.equal(typed.status, 'booked');
    return { status: typed.status };
  });

  await run('current-owner-finalization-booking-handoff', async () => {
    const input = await startInput();
    const paypalOrder = getPaypalOrder();
    setProviderHook(async (request, req, res) => {
      if (request.path !== '/v2/checkout/orders' || request.method !== 'POST') return false;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'order-fixture', status: 'CREATED' }));
      return true;
    });
    paypalOrder.status = 'CREATED';
    paypalOrder.purchase_units[0].payments = { captures: [] };
    const started = await requestFlow('start', { body: input });
    assert.equal(started.status, 200, JSON.stringify(started));
    const id = (await commerce.fetch('*[_type == "paymentRecord"]'))[0]._id;
    paypalOrder.status = 'COMPLETED';
    paypalOrder.purchase_units[0].payments = {
      captures: [{ id: 'capture-fixture', status: 'COMPLETED', amount: { value: '9.99', currency_code: 'USD' } }],
    };
    const finalized = await requestFlow('finalize', {
      paymentAccessToken: started.body.paymentAccessToken,
      body: { paypalOrderId: 'order-fixture', paypalPaymentId: 'capture-fixture' },
    });
    assert.equal(finalized.status, 200, JSON.stringify(finalized));
    const saved = (await row(id)).payload;
    assert.equal(saved.status, 'email_partial');
    assert.equal(saved.verificationState, 'server_verified');
    assert.ok(finalized.body.analyticsReceipt);
    assert.equal(saved.emailDispatchRequired, true);
    assert.ok(saved.emailDispatchToken);
    assert.equal(saved.finalizationLeaseId, '');
    const [typed] = await sql`select status, email_dispatch_required from commerce.payment_records where legacy_sanity_id=${id}`;
    assert.equal(typed.status, 'email_partial');
    assert.equal(typed.email_dispatch_required, true);
    return { status: saved.status };
  });

  for (const revisionState of ['absent', 'null']) {
    await run(`missing-payment-authorizing-revision-${revisionState}`, async () => {
      await seed('paypal', 'started', { record: { bookingId: '' } });
      await removeRevision(recordId, revisionState);
      let raced = false;
      let reads = 0;
      let before;
      fixture.setRequestHook(async (phase, request) => {
        if (phase !== 'after' || raced || !request.response) return;
        const raw = JSON.stringify(request.response);
        if (!raw.includes(recordId) || !raw.includes('pricingSnapshot') || ++reads !== 2) return;
        raced = true;
        fixture.setRequestHook(null);
        await commerce
          .patch(recordId)
          .set({
            status: 'finalizing',
            finalizationLeaseId: 'newer-owner',
            finalizationLeaseExpiresAt: new Date(originalNow() + 120000).toISOString(),
          })
          .commit();
        before = await snapshot({ receipts: true });
      });
      const result = await requestFlow('finalize', {
        paymentAccessToken: tokenFor({ _id: recordId, provider: 'paypal', pricingFingerprint: 'fixture-pricing' }),
        body: { paypalOrderId: 'order-fixture' },
      });
      assert.equal(raced, true);
      assert.deepEqual(await snapshot({ receipts: true }), before);
      assert.equal(getProviderRequests().filter((x) => x.path.includes('/checkout/orders/')).length, 0);
      assert.ok(result.status >= 400 || result.status === 202);
      return { status: result.status, revisionState };
    });
  }

  await run('missing-start-release-and-dispute-authorizing-revisions', async () => {
    const input = await startInput();
    await removeRevision('slotHold.fixture', 'absent');
    let racedStart = false;
    let beforeStart;
    fixture.setRequestHook(async (phase, request) => {
      if (phase !== 'after' || racedStart || !JSON.stringify(request.response).includes('fixture-hold-owner')) return;
      racedStart = true;
      fixture.setRequestHook(null);
      await commerce.patch('slotHold.fixture').set({ holdNonce: 'newer-hold-owner' }).commit();
      beforeStart = await snapshot();
    });
    const startRes = await requestFlow('start', { body: input });
    assert.equal(racedStart, true);
    assert.ok(startRes.status >= 400);
    assert.deepEqual(await snapshot(), beforeStart);
    assert.equal(getProviderRequests().filter((r) => r.path === '/v2/checkout/orders').length, 0);

    await ctx.reset();
    const r = await seed('paypal', 'started', {
      record: { bookingId: '', holdSnapshot: { slotHoldId: 'slotHold.fixture', slotHoldExpiresAt: new Date(originalNow() - 1000).toISOString() } },
    });
    const paypalOrder = getPaypalOrder();
    paypalOrder.status = 'CREATED';
    paypalOrder.purchase_units[0].payments = { captures: [] };
    await commerce.create({
      _id: 'slotHold.fixture',
      _type: 'slotHold',
      backendOwner: 'supabase',
      cutoverGeneration: 0,
      startTimeUTC: '2099-01-01T10:00:00.000Z',
      packageTitle: 'Vertex Essentials',
      phase: 'holding',
      paymentRecordId: recordId,
      paymentProvider: 'paypal',
      holdNonce: 'old-release-owner',
      expiresAt: new Date(originalNow() + 20 * 60_000).toISOString(),
    });
    await commerce.patch('slotHold.fixture').set({ phase: 'payment_pending' }).commit();
    await removeRevision('slotHold.fixture', 'null');
    let racedRelease = false;
    let beforeRelease;
    fixture.setRequestHook(async (phase, request) => {
      if (phase !== 'after' || racedRelease || !JSON.stringify(request.response).includes('old-release-owner')) return;
      racedRelease = true;
      fixture.setRequestHook(null);
      await commerce
        .patch('slotHold.fixture')
        .set({ holdNonce: 'newer-release-owner', expiresAt: new Date(originalNow() + 22 * 60_000).toISOString() })
        .commit();
      beforeRelease = await snapshot();
    });
    Date.now = () => originalNow() + 21 * 60_000;
    await requestFlow('cancel', { paymentAccessToken: tokenFor(r) });
    assert.equal(racedRelease, true);
    assert.deepEqual(await snapshot(), beforeRelease);
    assert.notEqual((await row('slotHold.fixture')).payload.phase, 'released');

    await ctx.reset();
    await seed('dodo');
    await removeRevision(bookingId, 'absent');
    getDodoPayment().disputes = [
      {
        amount: '9.99',
        business_id: 'business-fixture',
        created_at: '2026-01-01T00:00:00.000Z',
        currency: 'USD',
        dispute_id: 'dispute-fixture',
        dispute_stage: 'dispute',
        dispute_status: 'dispute_opened',
        payment_id: 'payment-fixture',
      },
    ];
    let racedDispute = false;
    let beforeDispute;
    fixture.setRequestHook(async (phase, request) => {
      if (phase !== 'after' || racedDispute || !Array.isArray(request.response)) return;
      if (!request.response.some((d) => d._id === bookingId && d._rev == null)) return;
      racedDispute = true;
      fixture.setRequestHook(null);
      await commerce.patch(bookingId).set({ status: 'completed', commissionAmount: 7 }).commit();
      beforeDispute = await snapshot();
    });
    const disputeRes = await requestFlow('dodo', { req: dodoReq() });
    assert.equal(racedDispute, true);
    assert.deepEqual(await snapshot(), beforeDispute);
    assert.ok(disputeRes.status >= 400);
    return { guardedAll: true };
  });
}
