import { createHmac } from 'node:crypto';

export const paypalEnv = {
  PAYPAL_ENV: 'sandbox',
  PAYPAL_CLIENT_ID: 'fixture-paypal-client',
  PAYPAL_CLIENT_SECRET: 'fixture-paypal-secret',
  PAYPAL_WEBHOOK_ID: 'fixture-paypal-webhook',
};
export const paypalOrigin = 'https://api-m.sandbox.paypal.com';

const signature = (transmissionId, event) =>
  createHmac('sha256', 'fixture-paypal-signing').update(`${transmissionId}|${JSON.stringify(event)}`).digest('base64');

export const signPayPal = (transmissionId, event) => ({
  'paypal-transmission-id': transmissionId,
  'paypal-transmission-time': new Date().toISOString(),
  'paypal-transmission-sig': signature(transmissionId, event),
  'paypal-cert-url': `${paypalOrigin}/v1/notifications/certs/fixture`,
  'paypal-auth-algo': 'SHA256withRSA',
});

export const createPayPalApi = () => {
  const orders = new Map();
  const disputes = new Map();
  const captureAnswers = new Map();
  const holds = new Map();
  let outage = false;
  const missing = { status: 404, body: { name: 'RESOURCE_NOT_FOUND', details: [{ issue: 'INVALID_RESOURCE_ID' }] } };
  const captureOf = order => order.purchase_units[0].payments?.captures?.[0];
  const holdOf = path => {
    if (!holds.has(path)) {
      let seen;
      let release;
      holds.set(path, { seen: new Promise(resolve => { seen = resolve; }), markSeen: () => seen(),
        released: new Promise(resolve => { release = resolve; }), release: () => release() });
    }
    return holds.get(path);
  };
  const handle = request => {
    const answer = answerFor(request);
    const hold = answer && holds.get(request.path);
    if (!hold || hold.taken) return answer;
    hold.taken = true;
    const snapshot = structuredClone(answer);
    hold.markSeen();
    return hold.released.then(() => snapshot);
  };
  const answerFor = request => {
    if (request.path === '/v1/oauth2/token') return { body: { access_token: 'fixture-paypal-token', expires_in: 3600 } };
    if (request.path === '/v1/notifications/verify-webhook-signature') {
      const { webhook_id: webhookId, transmission_id: transmissionId, transmission_sig: sent, webhook_event: event } = request.body;
      const valid = webhookId === paypalEnv.PAYPAL_WEBHOOK_ID && sent === signature(transmissionId, event);
      return { body: { verification_status: valid ? 'SUCCESS' : 'FAILURE' } };
    }
    if (request.method === 'POST' && request.path === '/v2/checkout/orders') {
      const id = `ORDER${orders.size + 1}`;
      const order = { id, status: 'CREATED', intent: 'CAPTURE',
        purchase_units: [{ amount: request.body.purchase_units[0].amount, custom_id: request.body.purchase_units[0].custom_id }] };
      orders.set(id, order);
      return { status: 201, body: order };
    }
    const [, kind, id] = request.path.match(/^\/v[12]\/(checkout\/orders|payments\/captures|customer\/disputes)\/([A-Za-z0-9-]+)$/) || [];
    if (request.method !== 'GET' || !kind) return null;
    if (outage) return { status: 503, body: { name: 'SERVICE_UNAVAILABLE' } };
    if (kind === 'customer/disputes') return disputes.has(id) ? { body: disputes.get(id) } : missing;
    if (kind === 'payments/captures' && captureAnswers.has(id)) return captureAnswers.get(id);
    const order = kind === 'checkout/orders' ? orders.get(id) : [...orders.values()].find(entry => captureOf(entry)?.id === id);
    if (!order) return missing;
    return { body: kind === 'checkout/orders' ? order
      : { ...captureOf(order), supplementary_data: { related_ids: { order_id: order.id } } } };
  };
  return {
    handle,
    capture(orderId) {
      const order = orders.get(orderId);
      const capture = { id: `CAPTURE${orderId.slice(5)}`, status: 'COMPLETED', amount: order.purchase_units[0].amount };
      order.status = 'COMPLETED';
      order.purchase_units[0].payments = { captures: [capture] };
      return { ...capture, supplementary_data: { related_ids: { order_id: orderId } } };
    },
    refund(orderId, refund) {
      const order = orders.get(orderId);
      const payments = order.purchase_units[0].payments;
      payments.refunds = [...(payments.refunds || []), refund];
      const refunded = payments.refunds.reduce((sum, entry) => sum + Math.round(Number(entry.amount.value) * 100), 0);
      payments.captures[0].status = refunded >= Math.round(Number(payments.captures[0].amount.value) * 100) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    },
    order: orderId => orders.get(orderId),
    setDispute(dispute) { disputes.set(dispute.dispute_id, dispute); },
    setOutage(value) { outage = value; },
    answerCapture(id, answer) { answer ? captureAnswers.set(id, answer) : captureAnswers.delete(id); },
    hold: path => { holdOf(path); },
    held: path => holdOf(path).seen,
    release(path) { holdOf(path).release(); holds.delete(path); },
  };
};
