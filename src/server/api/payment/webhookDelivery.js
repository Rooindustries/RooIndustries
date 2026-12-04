import { runLegacyApiHandler } from "../../../lib/nextApiAdapter.js";
import { logSafeWarnEvent } from "../../safeErrorLog.js";

const deliveryEvent = {
  paypal: (headers, body) => ({ eventIds: [body.id, headers["paypal-transmission-id"]], eventType: body.event_type }),
  razorpay: (headers, body) => ({ eventIds: [body.id, headers["x-razorpay-event-id"]], eventType: body.event }),
  dodo: (headers, body) => ({ eventIds: [headers["webhook-id"]], eventType: body.type }),
};

const PROVIDER_IDENTIFIER = /^(?=.*[A-Za-z])[A-Za-z0-9._:-]{1,100}$/;

const identifier = (value) =>
  typeof value === "string" && PROVIDER_IDENTIFIER.test(value) ? value : undefined;

const logWebhookRejection = ({ provider, httpStatus, reason, headers, body = {} }) => {
  if (httpStatus >= 200 && httpStatus < 300) return;
  const { eventIds, eventType } = deliveryEvent[provider](headers, body);
  logSafeWarnEvent("payment_webhook_rejected", {
    provider,
    status: httpStatus,
    reason,
    event_id: eventIds.map(identifier).find(Boolean),
    event_type: identifier(eventType),
  });
};

export const runPaymentWebhook = ({ request, provider, handler }) =>
  runLegacyApiHandler({
    request,
    handler,
    methodOverride: "POST",
    onRejected: ({ httpStatus, reason }) =>
      logWebhookRejection({ provider, httpStatus, reason, headers: Object.fromEntries(request.headers) }),
  });

export const answerPaymentWebhook = async ({ provider, req, res, handle }) => {
  let result;
  try {
    result = await handle();
  } catch (error) {
    logWebhookRejection({ provider, httpStatus: 500, reason: "unhandled_exception", headers: req.headers, body: req.body });
    throw error;
  }
  logWebhookRejection({
    provider,
    httpStatus: result.httpStatus,
    reason: result.reason || result.body?.code,
    headers: req.headers,
    body: req.body,
  });
  return res.status(result.httpStatus).json(result.body);
};
