import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { dodoKeyHeader, paypalWebhookId, providerHoldDir } from './payment-webhooks.mjs';

const holds = providerHoldDir(process.env.NEXT_DIST_DIR);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = status => new Response('<html><body>Gateway error</body></html>', { status, headers: { 'content-type': 'text/html' } });

const consoleError = console.error;
console.error = (...args) => consoleError('[console.error]', ...args);

const holdUntilReleased = async id => {
  fs.mkdirSync(holds, { recursive: true });
  fs.writeFileSync(path.join(holds, `${id}.seen`), '');
  while (!fs.existsSync(path.join(holds, `${id}.release`))) await sleep(50);
};

const paypal = (url, init) => {
  if (url.pathname === '/v1/oauth2/token') return json(200, { access_token: 'fixture-paypal-token', expires_in: 3600 });
  if (url.pathname !== '/v1/notifications/verify-webhook-signature') return json(404, {});
  const { transmission_sig: signature, webhook_id: webhookId } = JSON.parse(String(init.body || '{}'));
  const failed = /^http-(\d{3})$/.exec(signature);
  if (failed) return json(Number(failed[1]), { name: 'FIXTURE_ERROR' });
  const page = /^html-(\d{3})$/.exec(signature);
  if (page) return html(Number(page[1]));
  return json(200, { verification_status: signature === 'valid' && webhookId === paypalWebhookId ? 'SUCCESS' : 'FAILURE' });
};

const razorpay = async url => {
  const id = decodeURIComponent(url.pathname.split('/').pop());
  if (id.startsWith('pay_hold_')) await holdUntilReleased(id);
  return json(503, { error: { code: 'SERVER_ERROR' } });
};

const dodo = url => {
  const id = decodeURIComponent(url.pathname.split('/').pop());
  if (id.startsWith('pay_mismatch_')) return json(200, { payment_id: 'pay_other', status: 'succeeded', metadata: {} });
  if (id.startsWith('pay_gateway_')) return html(502);
  if (id.startsWith('pay_garbled_')) return new Response('{"payment_id":', { status: 200, headers: { 'content-type': 'application/json' } });
  if (id.startsWith('pay_page_')) return html(200);
  if (id.startsWith('pay_empty_')) return new Response(null, { status: 204 });
  return json(503, { message: 'Fixture Dodo API unavailable.' });
};

const providers = {
  'api-m.sandbox.paypal.com': paypal,
  'api.razorpay.com': razorpay,
  'test.dodopayments.com': dodo,
};

const dodoKey = process.env.DODO_PAYMENTS_WEBHOOK_KEY;
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, request, ...rest) {
  if (event === 'request' && dodoKey) process.env.DODO_PAYMENTS_WEBHOOK_KEY = request.headers[dodoKeyHeader] ?? dodoKey;
  return emit.call(this, event, request, ...rest);
};

const inner = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  const provider = providers[url.hostname];
  return provider ? provider(url, init) : inner(input, init);
};
