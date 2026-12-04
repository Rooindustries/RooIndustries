import { handlePayPalWebhook } from "./flow.js";
import {
  createPaymentBackendClient,
  resolveWebhookBackend,
} from "./backend.js";
import { answerPaymentWebhook } from "./webhookDelivery.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  return answerPaymentWebhook({
    provider: "paypal",
    req,
    res,
    handle: async () => {
      const backend = await resolveWebhookBackend({
        provider: "paypal",
        body: req.body,
      });
      return handlePayPalWebhook({
        req,
        backendOwner: backend,
        client: createPaymentBackendClient(backend),
      });
    },
  });
}
