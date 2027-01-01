import crypto from "crypto";
import providerConfig from "./providerConfig.js";
import { logSafeError } from "../../safeErrorLog.js";
import envValue from "../../supabase/envValue.cjs";

const { allowProviderModeInRuntime, resolvePayPalMode, resolvePaymentRuntimePolicy, resolveRazorpayMode } = providerConfig;
const { outsideSetting: env, firstOutsideSetting: firstEnv } = envValue;

const SUBUNIT_FACTORS = {
  BIF: 1, CLP: 1, DJF: 1, GNF: 1, ISK: 1, JPY: 1, KMF: 1, KRW: 1, PYG: 1, RWF: 1, UGX: 1, UYI: 1, VND: 1, VUV: 1, XAF: 1, XOF: 1, XPF: 1,
  BHD: 1000, IQD: 1000, JOD: 1000, KWD: 1000, LYD: 1000, OMR: 1000, TND: 1000,
};
const PAYPAL_ORIGINS = [
  "https://api-m.paypal.com", "https://api-m.sandbox.paypal.com", "https://api.paypal.com", "https://api.sandbox.paypal.com",
];

const trim = (value) => String(value || "").trim();
const upper = (value) => trim(value).toUpperCase();
const lower = (value) => trim(value).toLowerCase();
const timedFetch = (url, options = {}) => fetch(url, {
  ...options, signal: AbortSignal.any([AbortSignal.timeout(8000), options.signal].filter(Boolean)),
});
const createError = (message, status, code) => Object.assign(new Error(message), { status, code });

const verifyHmacSha256Hex = ({ payload, signature, secret }) => {
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  const providedBuffer = Buffer.from(String(signature));
  const expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
};

const getPayPalBaseUrl = (runtimePolicy = resolvePaymentRuntimePolicy()) =>
  resolvePayPalMode(runtimePolicy) === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";

export const getPayPalCredentials = () => ({
  clientId: firstEnv("PAYPAL_CLIENT_ID", "REACT_APP_PAYPAL_CLIENT_ID", "NEXT_PUBLIC_PAYPAL_CLIENT_ID"),
  clientSecret: env("PAYPAL_CLIENT_SECRET"),
});

export const getRazorpayCurrency = () => env("RAZORPAY_CURRENCY").toUpperCase() || "USD";
export const getPayPalCurrency = () => firstEnv("PAYPAL_CURRENCY", "RAZORPAY_CURRENCY").toUpperCase() || "USD";

export const toSubunits = (amount, currency = "USD") => Math.round(amount * (SUBUNIT_FACTORS[upper(currency)] ?? 100));
export const currencyDecimals = (currency = "USD") => Math.round(Math.log10(toSubunits(1, currency)));

export const toMoney = (value, currency = "USD") => {
  const normalized = typeof value === "string" ? value.trim().replace(/,/g, "").replace(/[$€£₹]/g, "").trim() : value;
  if (typeof normalized === "string" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) return 0;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? +parsed.toFixed(currencyDecimals(currency)) : 0;
};

const formatMoneyValue = (amount, currency = "USD") => toMoney(amount, currency).toFixed(currencyDecimals(currency));

export const assertRazorpayAmountIncrement = (amount, currency = getRazorpayCurrency()) => {
  if (toSubunits(1, currency) === 1000 && toSubunits(amount, currency) % 10 !== 0) {
    throw createError("Razorpay requires 3-decimal currency amounts in multiples of 0.010.", 400, "razorpay_amount_increment_invalid");
  }
};

export const parseMoneySubunits = (value, currency = "USD") => {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const precision = Math.log10(toSubunits(1, currency));
  const fraction = text.split(".")[1] || "";
  if (/[1-9]/.test(fraction.slice(precision))) return null;
  const amount = toSubunits(Number(text), currency);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
};

export const resolveRazorpayCredentials = () => {
  const runtimePolicy = resolvePaymentRuntimePolicy();
  const keyId = env("RAZORPAY_KEY_ID");
  const keySecret = env("RAZORPAY_KEY_SECRET");
  const mode = resolveRazorpayMode(keyId);
  return {
    enabled: !!keyId && !!keySecret && allowProviderModeInRuntime(mode, runtimePolicy),
    keyId, keySecret, mode, runtime: runtimePolicy.runtime,
  };
};

const getRazorpayAuthorization = (credentials) =>
  `Basic ${Buffer.from(`${credentials.keyId}:${credentials.keySecret}`).toString("base64")}`;

const razorpayFetch = (path, credentials, options = {}) =>
  timedFetch(`https://api.razorpay.com${path}`, {
    ...options,
    headers: { Authorization: getRazorpayAuthorization(credentials), ...options.headers },
  });

const normalizeRazorpayOrder = ({ order = {}, credentials, receipt }) => ({
  orderId: trim(order.id),
  amount: Number(order.amount || 0),
  currency: upper(order.currency),
  key: credentials.keyId,
  receipt: trim(order.receipt || receipt),
});

export const inspectRazorpayOrderByReceipt = async ({
  receipt, amount, currency = getRazorpayCurrency(), credentials = resolveRazorpayCredentials(), signal,
}) => {
  if (!credentials.enabled || !receipt) {
    return { state: "unavailable", reason: !receipt ? "razorpay_receipt_missing" : "razorpay_credentials_missing" };
  }
  let response;
  try {
    response = await razorpayFetch(`/v1/orders?receipt=${encodeURIComponent(receipt)}&count=10`, credentials, { signal });
  } catch {
    return { state: "unavailable", reason: "razorpay_receipt_lookup_exception" };
  }
  if (!response.ok) return { state: "unavailable", reason: `razorpay_receipt_lookup_failed_${response.status}` };
  const payload = await response.json().catch(() => null);
  if (!payload) return { state: "unavailable", reason: "razorpay_receipt_lookup_exception" };
  const expectedAmount = toSubunits(amount, currency);
  const targetCurrency = upper(currency);
  const order = (Array.isArray(payload?.items) ? payload.items : []).find(
    (entry) => trim(entry?.receipt) === trim(receipt) && Number(entry?.amount || 0) === expectedAmount && upper(entry?.currency) === targetCurrency
  );
  return order
    ? { state: "found", order: normalizeRazorpayOrder({ order, credentials, receipt }) }
    : { state: "not_found", reason: "" };
};

export const verifyRazorpaySignature = ({ orderId, paymentId, signature, secret }) =>
  Boolean(orderId && paymentId && signature && secret) &&
  verifyHmacSha256Hex({ payload: `${orderId}|${paymentId}`, signature, secret });

export const createRazorpayOrder = async ({
  amount, currency = getRazorpayCurrency(), notes = {}, receipt = `booking_${Date.now()}`, lookupOnly = false, signal,
}) => {
  const expectedCurrency = upper(currency);
  assertRazorpayAmountIncrement(amount, expectedCurrency);
  const expectedAmount = toSubunits(amount, expectedCurrency);
  const credentials = resolveRazorpayCredentials();
  if (!credentials.enabled) {
    const missing = !credentials.keyId || !credentials.keySecret;
    throw createError(
      missing ? "Razorpay keys are missing on the server" : "Razorpay is not available in this environment.",
      missing ? 500 : 400,
      missing ? "razorpay_credentials_missing" : "razorpay_unavailable_in_runtime"
    );
  }

  const stableReceipt = trim(receipt);
  const lookupOrder = () => inspectRazorpayOrderByReceipt({ receipt: stableReceipt, amount, currency, credentials, signal });
  const lookup = await lookupOrder();
  if (lookup.state === "found" && lookup.order?.orderId) return lookup.order;
  if (lookupOnly) {
    throw createError(
      lookup.state === "unavailable"
        ? "Razorpay receipt lookup is temporarily unavailable."
        : "The ambiguous Razorpay order is not visible yet.",
      503,
      lookup.reason || (lookup.state === "not_found" ? "razorpay_ambiguous_order_not_found" : "razorpay_receipt_lookup_unavailable")
    );
  }

  let upstream;
  try {
    upstream = await razorpayFetch("/v1/orders", credentials, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: toSubunits(amount, currency), currency, receipt: stableReceipt, notes }),
    });
  } catch (error) {
    const recovered = await lookupOrder();
    if (recovered.state === "found" && recovered.order?.orderId) return recovered.order;
    throw error;
  }

  const order = await upstream.json().catch(() => ({}));
  if (!upstream.ok || !order?.id) {
    const recovered = await lookupOrder();
    if (recovered.state === "found" && recovered.order?.orderId) return recovered.order;
    const message = order?.error?.description || order?.error?.reason || order?.error?.code || `Razorpay order create failed (${upstream.status})`;
    throw createError(message, 500, "razorpay_order_create_failed");
  }

  const normalized = normalizeRazorpayOrder({ order, credentials, receipt: stableReceipt });
  if (!normalized.currency || normalized.currency !== expectedCurrency || !Number.isSafeInteger(normalized.amount) || normalized.amount !== expectedAmount) {
    throw createError("Razorpay returned an order with mismatched currency or amount.", 502, "razorpay_order_mismatch");
  }
  return normalized;
};

export const inspectRazorpayOrder = async ({ orderId }) => {
  const credentials = resolveRazorpayCredentials();
  if (!credentials.enabled || !orderId) {
    return { state: "unavailable", reason: !orderId ? "razorpay_order_id_missing" : "razorpay_credentials_missing" };
  }
  try {
    const response = await razorpayFetch(`/v1/orders/${encodeURIComponent(orderId)}/payments`, credentials);
    if (!response.ok) return { state: "unavailable", reason: `razorpay_lookup_failed_${response.status}` };
    const payload = await response.json();
    const payments = Array.isArray(payload?.items) ? payload.items : [];
    const captured = payments.find((entry) => ["captured", "refunded"].includes(lower(entry?.status)));
    if (captured?.id) {
      if (trim(captured.order_id) !== trim(orderId) || captured.captured !== true) {
        return { state: "unavailable", reason: "razorpay_payment_binding_mismatch" };
      }
      return {
        state: captured.status === "refunded" || Number(captured.amount_refunded) > 0 ? "refunded" : "captured",
        refundStatus: String(captured.refund_status || ""),
        amountRefundedInSubunits: Number(captured.amount_refunded || 0),
        providerOrderId: String(orderId),
        providerPaymentId: String(captured.id),
        payerEmail: trim(captured.email),
      };
    }
    const pending = payments.some((entry) => ["authorized", "created"].includes(lower(entry?.status)));
    return { state: pending ? "pending" : "unpaid", reason: "" };
  } catch {
    return { state: "unavailable", reason: "razorpay_lookup_exception" };
  }
};

export const inspectRazorpayPayment = async ({ paymentId }) => {
  const credentials = resolveRazorpayCredentials();
  if (!credentials.enabled || !paymentId) {
    return { state: "unavailable", reason: !paymentId ? "razorpay_payment_id_missing" : "razorpay_credentials_missing" };
  }
  try {
    const response = await razorpayFetch(`/v1/payments/${encodeURIComponent(paymentId)}`, credentials);
    if (!response.ok) return { state: "unavailable", reason: `razorpay_payment_lookup_failed_${response.status}` };
    const payment = await response.json();
    if (trim(payment?.id) !== trim(paymentId)) return { state: "unavailable", reason: "razorpay_payment_id_mismatch" };
    const orderId = trim(payment?.order_id);
    if (!orderId) return { state: "unavailable", reason: "razorpay_payment_order_id_missing" };
    return {
      state: "found",
      providerOrderId: orderId,
      providerPaymentId: trim(payment.id),
      status: lower(payment?.status),
      amountInSubunits: Number(payment?.amount || 0),
      currency: upper(payment?.currency),
      payerEmail: trim(payment?.email),
    };
  } catch {
    return { state: "unavailable", reason: "razorpay_payment_lookup_exception" };
  }
};

export const verifyRazorpayPayment = async ({
  orderId, paymentId, expectedAmount, expectedCurrency = getRazorpayCurrency(),
}) => {
  const credentials = resolveRazorpayCredentials();
  if (!credentials.enabled) {
    return { ok: false, reason: !credentials.keyId || !credentials.keySecret ? "razorpay_credentials_missing" : "razorpay_unavailable_in_runtime" };
  }
  try {
    const response = await razorpayFetch(`/v1/payments/${encodeURIComponent(paymentId)}`, credentials);
    if (!response.ok) {
      return { ok: false, reason: response.status === 401 || response.status === 403 ? "razorpay_credentials_invalid" : `razorpay_lookup_failed_${response.status}` };
    }
    const payment = await response.json();
    const status = lower(payment?.status);
    const paidAmount = payment?.amount;
    const expectedSubunits = parseMoneySubunits(expectedAmount, expectedCurrency);
    if (trim(payment?.id) !== trim(paymentId)) return { ok: false, reason: "razorpay_payment_id_mismatch" };
    if (String(payment?.order_id || "") !== String(orderId || "")) return { ok: false, reason: "razorpay_order_mismatch" };
    if (upper(payment?.currency) !== expectedCurrency) return { ok: false, captured: status === "captured", reason: "razorpay_currency_mismatch" };
    if (!["captured", "refunded"].includes(status) || payment.captured !== true) return { ok: false, reason: `razorpay_status_${status || "unknown"}` };
    if (!expectedSubunits || !Number.isSafeInteger(paidAmount) || paidAmount !== expectedSubunits) {
      return { ok: false, captured: true, reason: "razorpay_amount_mismatch" };
    }

    const amountRefundedInSubunits = payment.amount_refunded ?? 0;
    const refundStatus = lower(payment.refund_status);
    if (
      !Number.isSafeInteger(amountRefundedInSubunits) || amountRefundedInSubunits < 0 || amountRefundedInSubunits > paidAmount ||
      (refundStatus === "full" && amountRefundedInSubunits !== paidAmount) ||
      (refundStatus === "partial" && (amountRefundedInSubunits <= 0 || amountRefundedInSubunits >= paidAmount)) ||
      (status === "refunded" && amountRefundedInSubunits !== paidAmount)
    ) {
      return { ok: false, captured: true, reason: "razorpay_refund_state_mismatch" };
    }
    if (amountRefundedInSubunits === paidAmount) {
      return {
        ok: false, refunded: true, captured: true, reason: "razorpay_status_refunded",
        refundStatus: "full", amountRefundedInSubunits, totalAmount: paidAmount,
        currency: expectedCurrency, providerOrderId: orderId, providerPaymentId: paymentId,
      };
    }
    if (payment.amount_captured != null && (!Number.isSafeInteger(payment.amount_captured) || payment.amount_captured !== paidAmount)) {
      return { ok: false, captured: true, reason: "razorpay_amount_mismatch" };
    }

    const refunds = new Map();
    if (amountRefundedInSubunits > 0) {
      let total = 0;
      for (let page = 0; page < 5; page += 1) {
        const pageRes = await razorpayFetch(`/v1/payments/${encodeURIComponent(paymentId)}/refunds?count=100&skip=${page * 100}`, credentials);
        if (!pageRes.ok) return { ok: false, captured: true, reason: `razorpay_refund_lookup_failed_${pageRes.status}` };
        const payload = await pageRes.json();
        if (!Array.isArray(payload.items)) return { ok: false, captured: true, reason: "razorpay_refund_details_pending" };
        for (const refund of payload.items) {
          if (refund.status !== "processed") continue;
          if (!refund.id || refund.payment_id !== paymentId || refund.currency !== expectedCurrency ||
              !Number.isSafeInteger(refund.amount) || refund.amount <= 0 || refund.amount > paidAmount) {
            return { ok: false, captured: true, reason: "razorpay_refund_state_mismatch" };
          }
          const prior = refunds.get(refund.id);
          if (prior && prior.amountInSubunits !== refund.amount) return { ok: false, captured: true, reason: "razorpay_refund_state_mismatch" };
          if (!prior) total += refund.amount;
          refunds.set(refund.id, { id: refund.id, status: refund.status, amountInSubunits: refund.amount, currency: refund.currency });
        }
        if (total === amountRefundedInSubunits || payload.items.length < 100) break;
      }
      if ([...refunds.values()].reduce((sum, refund) => sum + refund.amountInSubunits, 0) !== amountRefundedInSubunits) {
        return { ok: false, captured: true, reason: "razorpay_refund_details_pending" };
      }
    }
    return {
      ok: true, refundStatus: amountRefundedInSubunits > 0 ? "partial" : refundStatus,
      amountRefundedInSubunits, refunds: [...refunds.values()],
    };
  } catch (error) {
    logSafeError("Razorpay payment verification failed", error);
    return { ok: false, reason: "razorpay_lookup_exception" };
  }
};

export const getRazorpayWebhookSignatureFailure = ({ rawBody, signature, secret = env("RAZORPAY_WEBHOOK_SECRET") }) => {
  if (!secret) return "razorpay_webhook_not_configured";
  if (!signature) return "razorpay_webhook_signature_missing";
  if (!rawBody) return "razorpay_webhook_body_missing";
  return verifyHmacSha256Hex({ payload: rawBody, signature, secret }) ? "" : "razorpay_webhook_signature_invalid";
};

export const verifyRazorpayWebhookSignature = (input) => !getRazorpayWebhookSignatureFailure(input);

export const getPayPalToken = async (signal) => {
  const runtimePolicy = resolvePaymentRuntimePolicy();
  const { clientId, clientSecret } = getPayPalCredentials();
  if (!allowProviderModeInRuntime(resolvePayPalMode(runtimePolicy), runtimePolicy)) {
    return { ok: false, reason: "paypal_unavailable_in_runtime", token: "" };
  }
  if (!clientId || !clientSecret) return { ok: false, reason: "paypal_credentials_missing", token: "" };
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  try {
    const response = await timedFetch(`${getPayPalBaseUrl(runtimePolicy)}/v1/oauth2/token`, {
      method: "POST",
      signal,
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const invalid = response.status === 401 || response.status === 403 || lower(data?.error) === "invalid_client";
      return { ok: false, reason: invalid ? "paypal_credentials_invalid" : `paypal_token_failed_${response.status}`, token: "" };
    }
    const token = trim(data?.access_token);
    return token ? { ok: true, reason: "", token } : { ok: false, reason: "paypal_token_missing", token: "" };
  } catch (error) {
    logSafeError("PayPal token fetch failed", error);
    return { ok: false, reason: "paypal_token_exception", token: "" };
  }
};

const paypalFetch = (path, token, options = {}) =>
  timedFetch(`${getPayPalBaseUrl()}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
  });

export const createPayPalOrder = async ({
  amount, currency = getPayPalCurrency(), description = "", customId = "", requestId = "", signal,
}) => {
  const expectedCurrency = upper(currency);
  const expectedAmount = toSubunits(amount, expectedCurrency);
  const tokenResult = await getPayPalToken(signal);
  if (!tokenResult.ok) {
    throw createError(tokenResult.reason || "PayPal token unavailable", 500, tokenResult.reason || "paypal_token_unavailable");
  }
  const response = await paypalFetch("/v2/checkout/orders", tokenResult.token, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(requestId ? { "PayPal-Request-Id": trim(requestId) } : {}),
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{
        description,
        ...(customId ? { custom_id: customId } : {}),
        amount: { currency_code: expectedCurrency, value: formatMoneyValue(amount, expectedCurrency) },
      }],
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.id) {
    throw createError(data?.message || data?.name || `PayPal order create failed (${response.status})`, 500, "paypal_order_create_failed");
  }

  let units = Array.isArray(data.purchase_units) && data.purchase_units.length > 0 ? data.purchase_units : null;
  if (!units) {
    const lookup = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(String(data.id))}`, tokenResult.token, { signal });
    const details = lookup.ok ? await lookup.json().catch(() => ({})) : {};
    if (trim(details?.id) === trim(data.id)) units = Array.isArray(details.purchase_units) ? details.purchase_units : null;
  }
  const unit = Array.isArray(units) && units.length === 1 ? units[0] : null;
  const retCur = upper(unit?.amount?.currency_code);
  const retAmt = parseMoneySubunits(unit?.amount?.value, expectedCurrency);
  if (!unit || retCur !== expectedCurrency || !retAmt || retAmt !== expectedAmount) {
    throw createError("PayPal returned an order with missing or mismatched amount or currency.", 502, "paypal_order_mismatch");
  }
  return { orderId: String(data.id), currency: expectedCurrency, amount: expectedAmount };
};

const payPalCaptureFacts = (capture, orderId) => ({
  state: "found",
  providerPaymentId: trim(capture.id),
  providerOrderId: trim(orderId),
  status: upper(capture.status),
  amountInSubunits: parseMoneySubunits(capture.amount?.value, capture.amount?.currency_code),
  currency: upper(capture.amount?.currency_code),
});

const inspectPayPalDetails = (details = {}) => {
  const status = upper(details?.status);
  if (!Array.isArray(details.purchase_units) || details.purchase_units.length !== 1) {
    return { state: "unavailable", reason: "paypal_purchase_units_mismatch", details };
  }
  const captures = details.purchase_units[0]?.payments?.captures;
  if (Array.isArray(captures) && captures.length > 1) return { state: "unavailable", reason: "paypal_captures_mismatch", details };
  const capture = captures?.[0] || {};
  const captureStatus = upper(capture?.status);
  if (status === "COMPLETED" && capture?.id && ["COMPLETED", "REFUNDED", "PARTIALLY_REFUNDED"].includes(captureStatus)) {
    return {
      state: captureStatus === "COMPLETED" ? "captured" : "refunded",
      refundStatus: captureStatus === "REFUNDED" ? "full" : captureStatus === "PARTIALLY_REFUNDED" ? "partial" : "",
      providerOrderId: trim(details?.id),
      providerPaymentId: trim(capture.id),
      payerEmail: trim(details?.payer?.email_address),
      payerId: trim(details?.payer?.payer_id),
      capture: payPalCaptureFacts(capture, details.id),
      details,
    };
  }
  if (status === "COMPLETED" && capture?.id) {
    return {
      state: "pending",
      reason: `paypal_capture_status_${captureStatus ? captureStatus.toLowerCase() : "unknown"}`,
      providerOrderId: trim(details?.id),
      providerPaymentId: trim(capture.id),
      details,
    };
  }
  if (status === "COMPLETED") return { state: "unavailable", reason: "paypal_capture_missing", details };
  if (["CREATED", "APPROVED", "PAYER_ACTION_REQUIRED", "SAVED"].includes(status)) {
    return { state: status === "CREATED" ? "unpaid" : "pending", details };
  }
  return { state: "unavailable", reason: `paypal_status_${status || "unknown"}`, details };
};

export const inspectPayPalOrder = async ({ orderId }) => {
  const tokenResult = await getPayPalToken();
  if (!tokenResult.ok || !orderId) {
    return { state: "unavailable", reason: !orderId ? "paypal_order_id_missing" : tokenResult.reason || "paypal_token_missing" };
  }
  try {
    const response = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(orderId)}`, tokenResult.token);
    if (!response.ok) return { state: "unavailable", reason: `paypal_lookup_failed_${response.status}` };
    const details = await response.json();
    if (trim(details?.id) !== trim(orderId)) return { state: "unavailable", reason: "paypal_order_mismatch" };
    return inspectPayPalDetails(details);
  } catch {
    return { state: "unavailable", reason: "paypal_lookup_exception" };
  }
};

export const verifyPayPalOrder = async ({
  orderId, expectedPaymentId = "", expectedAmount, expectedCurrency = getPayPalCurrency(),
}) => {
  const tokenResult = await getPayPalToken();
  if (!tokenResult.ok) return { ok: false, reason: tokenResult.reason || "paypal_token_missing" };
  try {
    const response = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(orderId)}`, tokenResult.token);
    if (!response.ok) {
      return { ok: false, reason: response.status === 401 || response.status === 403 ? "paypal_lookup_auth_failed" : `paypal_lookup_failed_${response.status}` };
    }
    const details = await response.json();
    if (trim(details?.id) !== trim(orderId)) return { ok: false, reason: "paypal_order_mismatch" };
    const status = upper(details?.status);
    if (status !== "COMPLETED") return { ok: false, reason: `paypal_status_${status || "unknown"}` };
    const inspection = inspectPayPalDetails(details);
    if (inspection.state === "unavailable") return { ok: false, reason: inspection.reason };
    const capture = details?.purchase_units?.[0]?.payments?.captures?.[0] || {};
    const captureStatus = upper(capture?.status);
    if (!capture?.id) return { ok: false, reason: "paypal_capture_missing" };
    if (expectedPaymentId && trim(capture.id) !== trim(expectedPaymentId)) return { ok: false, reason: "paypal_payment_id_mismatch" };
    if (!["COMPLETED", "REFUNDED", "PARTIALLY_REFUNDED"].includes(captureStatus)) {
      return { ok: false, captured: true, reason: `paypal_capture_status_${captureStatus ? captureStatus.toLowerCase() : "unknown"}` };
    }
    const paidCurrency = upper(capture?.amount?.currency_code);
    const paidAmount = parseMoneySubunits(capture?.amount?.value, paidCurrency);
    const expectedSubunits = parseMoneySubunits(expectedAmount, expectedCurrency);
    if (!paidAmount || !expectedSubunits || paidAmount !== expectedSubunits) return { ok: false, captured: true, reason: "paypal_amount_mismatch" };
    if (paidCurrency !== upper(expectedCurrency || "USD")) return { ok: false, captured: true, reason: "paypal_currency_mismatch" };

    const fullRefundResult = (amountRefundedInSubunits) => ({
      ok: false, refunded: true, captured: true, reason: "paypal_capture_status_refunded",
      refundStatus: "full", amountRefundedInSubunits, totalAmount: paidAmount,
      currency: paidCurrency, providerOrderId: orderId, providerPaymentId: trim(capture.id),
    });
    if (captureStatus === "REFUNDED") return fullRefundResult(paidAmount);

    const refunds = new Map();
    let reportedRefundTotal = 0;
    for (const refund of details.purchase_units[0]?.payments?.refunds || []) {
      if (refund.status !== "COMPLETED") continue;
      const amountInSubunits = parseMoneySubunits(refund.amount?.value, paidCurrency);
      if (!refund.id || refund.amount?.currency_code !== paidCurrency || !amountInSubunits || amountInSubunits > paidAmount) {
        return { ok: false, captured: true, reason: "paypal_refund_state_mismatch" };
      }
      const reportedTotal = refund.seller_payable_breakdown?.total_refunded_amount;
      if (reportedTotal != null) {
        const total = parseMoneySubunits(reportedTotal.value, paidCurrency);
        if (!total || reportedTotal.currency_code !== paidCurrency || total < amountInSubunits || total > paidAmount) {
          return { ok: false, captured: true, reason: "paypal_refund_state_mismatch" };
        }
        reportedRefundTotal = Math.max(reportedRefundTotal, total);
      }
      const prior = refunds.get(refund.id);
      if (prior && prior.amountInSubunits !== amountInSubunits) return { ok: false, captured: true, reason: "paypal_refund_state_mismatch" };
      refunds.set(refund.id, { id: refund.id, status: refund.status, amount: refund.amount.value, amountInSubunits, currency: paidCurrency });
    }
    const identifiedRefundTotal = [...refunds.values()].reduce((sum, refund) => sum + refund.amountInSubunits, 0);
    const amountRefundedInSubunits = Math.max(identifiedRefundTotal, reportedRefundTotal);
    if (amountRefundedInSubunits === paidAmount) return fullRefundResult(amountRefundedInSubunits);
    if (amountRefundedInSubunits > paidAmount || (captureStatus === "PARTIALLY_REFUNDED" && amountRefundedInSubunits >= paidAmount)) {
      return { ok: false, captured: true, reason: "paypal_refund_state_mismatch" };
    }
    return {
      ok: true,
      refundStatus: captureStatus === "PARTIALLY_REFUNDED" || amountRefundedInSubunits > 0 ? "partial" : "",
      amountRefundedInSubunits,
      refunds: [...refunds.values()],
      refundDetailsMissing: amountRefundedInSubunits > identifiedRefundTotal,
      payerEmail: trim(details?.payer?.email_address),
      payerId: trim(details?.payer?.payer_id),
      providerPaymentId: trim(capture?.id),
    };
  } catch (error) {
    logSafeError("PayPal order verification failed", error);
    return { ok: false, reason: "paypal_lookup_exception" };
  }
};

export const getPayPalRefundCaptureId = (resource = {}) => {
  const relatedId = trim(resource.supplementary_data?.related_ids?.capture_id || resource.capture_id);
  for (const link of Array.isArray(resource.links) ? resource.links : []) {
    if (link?.rel !== "up") continue;
    try {
      const url = new URL(link.href);
      if (!PAYPAL_ORIGINS.includes(url.origin)) continue;
      const match = url.pathname.match(/^\/v2\/payments\/captures\/([A-Za-z0-9_-]+)$/);
      if (match) return relatedId && relatedId !== match[1] ? "" : match[1];
    } catch {
      continue;
    }
  }
  return relatedId;
};

export const inspectPayPalCapture = async ({ paymentId }) => {
  if (!paymentId) return { state: "unavailable", reason: "paypal_payment_id_missing" };
  const tokenResult = await getPayPalToken();
  if (!tokenResult.ok) return { state: "unavailable", reason: tokenResult.reason };
  try {
    const response = await paypalFetch(`/v2/payments/captures/${encodeURIComponent(paymentId)}`, tokenResult.token);
    if (!response.ok) {
      const failure = [401, 403].includes(response.status) ? await response.json().catch(() => ({})) : {};
      const noMatch = response.status === 404 || failure.name === "NOT_AUTHORIZED" || failure.details?.[0]?.issue === "PERMISSION_DENIED";
      return { state: noMatch ? "missing" : "unavailable", reason: `paypal_capture_lookup_failed_${response.status}` };
    }
    const capture = await response.json();
    if (trim(capture.id) !== trim(paymentId)) return { state: "unavailable", reason: "paypal_payment_id_mismatch" };
    return payPalCaptureFacts(capture, capture.supplementary_data?.related_ids?.order_id);
  } catch {
    return { state: "unavailable", reason: "paypal_capture_lookup_exception" };
  }
};

export const inspectPayPalDispute = async ({ disputeId }) => {
  if (!disputeId) return { state: "unavailable", reason: "paypal_dispute_id_missing" };
  const tokenResult = await getPayPalToken();
  if (!tokenResult.ok) return { state: "unavailable", reason: tokenResult.reason };
  try {
    const response = await paypalFetch(`/v1/customer/disputes/${encodeURIComponent(disputeId)}`, tokenResult.token);
    if (!response.ok) return { state: "unavailable", reason: `paypal_dispute_lookup_failed_${response.status}` };
    const dispute = await response.json();
    if (trim(dispute.dispute_id) !== disputeId) return { state: "unavailable", reason: "paypal_dispute_id_mismatch" };
    return {
      state: "found",
      status: upper(dispute.status),
      outcome: upper(dispute.dispute_outcome?.outcome_code),
      captureIds: (Array.isArray(dispute.disputed_transactions) ? dispute.disputed_transactions : [])
        .map((transaction) => trim(transaction?.seller_transaction_id))
        .filter(Boolean),
      amount: String(dispute.dispute_amount?.value ?? ""),
      currency: upper(dispute.dispute_amount?.currency_code),
      createdAt: String(dispute.create_time || ""),
      updatedAt: String(dispute.update_time || ""),
    };
  } catch {
    return { state: "unavailable", reason: "paypal_dispute_lookup_exception" };
  }
};

export const verifyPayPalWebhookSignature = async ({ rawBody, headers = {}, webhookId = env("PAYPAL_WEBHOOK_ID") }) => {
  if (!webhookId) return { ok: false, reason: "paypal_webhook_not_configured" };
  if (!rawBody) return { ok: false, error: "paypal_webhook_not_configured", reason: "paypal_webhook_body_missing" };
  const header = (lowerKey, titleKey) => trim(headers[lowerKey] || headers[titleKey]);
  const transmissionId = header("paypal-transmission-id", "Paypal-Transmission-Id");
  const transmissionTime = header("paypal-transmission-time", "Paypal-Transmission-Time");
  const transmissionSig = header("paypal-transmission-sig", "Paypal-Transmission-Sig");
  const certUrl = header("paypal-cert-url", "Paypal-Cert-Url");
  const authAlgo = header("paypal-auth-algo", "Paypal-Auth-Algo");
  if (!transmissionId || !transmissionTime || !transmissionSig || !certUrl || !authAlgo) {
    return { ok: false, reason: "paypal_webhook_headers_missing" };
  }
  const tokenResult = await getPayPalToken();
  if (!tokenResult.ok) return { ok: false, retryable: true, reason: tokenResult.reason || "paypal_token_missing" };
  let webhookEvent;
  try {
    webhookEvent = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "paypal_webhook_body_invalid" };
  }
  let response;
  try {
    response = await paypalFetch("/v1/notifications/verify-webhook-signature", tokenResult.token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_id: webhookId,
        webhook_event: webhookEvent,
      }),
    });
  } catch {
    return { ok: false, retryable: true, reason: "paypal_webhook_verify_exception" };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    return {
      ok: false, retryable: true, error: "paypal_webhook_verify_exception",
      reason: response.ok ? "paypal_webhook_verify_response_invalid" : `paypal_webhook_verify_failed_${response.status}`,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      retryable: [401, 403, 429].includes(response.status) || response.status >= 500,
      reason: `paypal_webhook_verify_failed_${response.status}`,
    };
  }
  const verificationStatus = upper(data?.verification_status);
  if (verificationStatus === "FAILURE") return { ok: false, reason: "paypal_webhook_signature_invalid" };
  if (verificationStatus !== "SUCCESS") return { ok: false, retryable: true, reason: "paypal_webhook_verify_response_invalid" };
  return { ok: true };
};
