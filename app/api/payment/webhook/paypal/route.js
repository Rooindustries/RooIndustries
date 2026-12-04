import webhookPayPal from "../../../../../src/server/api/payment/webhookPayPal.js";
import { runPaymentWebhook } from "../../../../../src/server/api/payment/webhookDelivery.js";


export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (request) =>
  runPaymentWebhook({ request, provider: "paypal", handler: webhookPayPal });
