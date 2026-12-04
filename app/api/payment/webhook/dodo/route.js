import webhookDodo from "../../../../../src/server/api/payment/webhookDodo.js";
import { runPaymentWebhook } from "../../../../../src/server/api/payment/webhookDelivery.js";


export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (request) =>
  runPaymentWebhook({ request, provider: "dodo", handler: webhookDodo });
