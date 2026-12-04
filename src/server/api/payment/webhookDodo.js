import { handleDodoWebhook } from "./flow.js";
import { answerPaymentWebhook } from "./webhookDelivery.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  return answerPaymentWebhook({ provider: "dodo", req, res, handle: () => handleDodoWebhook({ req }) });
}
