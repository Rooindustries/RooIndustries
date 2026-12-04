import crypto from 'node:crypto';

const dodoSecret = Buffer.from('fixture-dodo-webhook-secret-1');
const base64Digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export const paypalWebhookId = 'fixture-paypal-webhook-id';

const configuredEnv = {
  PAYPAL_ENV: 'sandbox',
  PAYPAL_CLIENT_ID: 'fixture-paypal-client',
  PAYPAL_CLIENT_SECRET: 'fixture-paypal-client-secret',
  PAYPAL_WEBHOOK_ID: paypalWebhookId,
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'fixture-razorpay-key-secret',
  RAZORPAY_WEBHOOK_SECRET: 'fixture-razorpay-webhook-secret-0123456789',
  DODO_PAYMENTS_ENVIRONMENT: 'test_mode',
  DODO_PAYMENTS_API_KEY: 'fixture-dodo-api-key',
  DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${dodoSecret.toString('base64')}`,
};

const malformedDodoKey = 'whsec_fixture-dodo-key-not-base64';
const nonCanonicalDodoKey = `whsec_${dodoSecret.toString('base64').replace(/[^=](?==+$)/, (digit) => base64Digits[base64Digits.indexOf(digit) + 1])}`;
const dodoKeys = { misconfigured: malformedDodoKey, 'misconfigured-empty': 'whsec_', 'noncanonical-key': nonCanonicalDodoKey };

export const paymentWebhookEnv = mode => ({
  ENABLE_PREVIEW_PAYMENTS: '1',
  ...(mode === 'configured' ? configuredEnv : {}),
  ...(dodoKeys[mode] ? { ...configuredEnv, DODO_PAYMENTS_WEBHOOK_KEY: dodoKeys[mode] } : {}),
});

export const secretValues = [
  configuredEnv.PAYPAL_CLIENT_SECRET,
  configuredEnv.PAYPAL_WEBHOOK_ID,
  configuredEnv.RAZORPAY_KEY_SECRET,
  configuredEnv.RAZORPAY_WEBHOOK_SECRET,
  configuredEnv.DODO_PAYMENTS_API_KEY,
  configuredEnv.DODO_PAYMENTS_WEBHOOK_KEY,
  dodoSecret.toString(),
  malformedDodoKey,
  nonCanonicalDodoKey,
];

export const providerHoldDir = distDir => `${distDir}-provider-holds`;

export const signRazorpay = body =>
  crypto.createHmac('sha256', configuredEnv.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');

export const signDodo = (id, body, timestamp = Math.floor(Date.now() / 1000)) => ({
  'webhook-id': id,
  'webhook-timestamp': String(timestamp),
  'webhook-signature': `v1,${crypto.createHmac('sha256', dodoSecret).update(`${id}.${timestamp}.${body}`).digest('base64')}`,
});
