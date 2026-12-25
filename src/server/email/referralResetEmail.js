import { formatLinkExpiry } from "./linkExpiry.js";

const escapeHtml = (value) =>
  String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const buildResetEmailHtml = ({ name = "there", resetLink, expiresAt }) =>
  [
    `<p style="overflow-wrap:anywhere;word-break:break-word">Hi ${escapeHtml(name || "there")},</p>`,
    "<p>Use the button below to choose a new password.</p>",
    `<p><a href="${escapeHtml(resetLink)}"><strong>Reset password</strong></a></p>`,
    `<p>${formatLinkExpiry(expiresAt)} If you did not request it, you can ignore this email.</p>`,
  ].join("");
