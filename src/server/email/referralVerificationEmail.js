import { formatLinkExpiry } from "./linkExpiry.js";

const escapeHtml = (value) =>
  String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const buildReferralVerificationEmailHtml = ({
  name = "there",
  verifyLink,
  expiresAt,
}) =>
  [
    `<p style="overflow-wrap:anywhere;word-break:break-word">Hi ${escapeHtml(name || "there")},</p>`,
    "<p>Confirm this email to finish creating your Roo Industries creator account.</p>",
    `<p><a href="${escapeHtml(verifyLink)}"><strong>Confirm creator account</strong></a></p>`,
    `<p>${formatLinkExpiry(expiresAt)} If you did not start this signup, you can ignore it.</p>`,
  ].join("");
