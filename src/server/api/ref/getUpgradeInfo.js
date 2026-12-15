import { createDataClient as createClient } from "../../data/documentClient.js";
import { resolveUpgradeContext } from "./pricing.js";
import { resolveBookingFromSubmittedOrderId as resolveOrder } from "./orderResolver.js";
import { toMoney } from "../payment/providerClients.js";
import { getClientAddress, requireRateLimit } from "./rateLimit.js";
import packageContent from "../../../lib/packageContent.js";
import packagePricing from "../../../lib/packagePricing.js";
import { issueUpgradeIntentToken } from "./upgradeIntentToken.js";
import { logSafeError } from "../../safeErrorLog.js";
import { assertCommerceStartAllowed } from "../../supabase/commerceControl.js";
import { UPGRADE_LINK_SLUG_PATTERN } from "../../../lib/globalCmsContract.js";

const { normalizePackageText } = packageContent;
const { TOP_PACKAGE_PUBLIC_TITLE, applyPackagePricing, getPackageTitleAliases } = packagePricing;
const client = createClient({}, { domain: "commerce" });

const normalizeSlug = (value) => (value ? String(Array.isArray(value) ? value[0] || "" : value).trim().toLowerCase() : "");
const normalizeEmail = (value) => String(value || "").trim().toLowerCase();

export const resolveBookingFromSubmittedOrderId = ({ id, client: targetClient }) =>
  resolveOrder({ id, client: targetClient, exactOnly: true });

export default async function handler(req, res) {
  const method = String(req?.method || "GET").toUpperCase();
  const legacyGetDeadline = new Date(
    process.env.LEGACY_UPGRADE_GET_UNTIL || process.env.PAYMENT_LEGACY_COMPLETION_UNTIL || ""
  ).getTime();
  const allowLegacyGet = process.env.NODE_ENV === "test" || (Number.isFinite(legacyGetDeadline) && legacyGetDeadline > Date.now());
  if (method !== "POST" && !(method === "GET" && allowLegacyGet)) {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const input = method === "POST" ? req.body || {} : req.query || {};
  if (!(await requireRateLimit(res, {
    key: `get-upgrade-info:${getClientAddress(req)}`,
    max: 20,
    message: "Too many upgrade lookup requests. Please try again later.",
  }))) return;

  const { id, slug, email } = input;
  if (!id) return res.status(400).json({ ok: false, error: "Missing Order ID (bookingId)." });
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return res.status(400).json({ ok: false, error: "Missing booking email." });

  try {
    const booking = await resolveBookingFromSubmittedOrderId({ id, client });
    if (!booking || booking._type !== "booking") {
      return res.status(404).json({ ok: false, error: "No booking found with that Order ID." });
    }
    const allowedEmails = [booking.email, booking.payerEmail].map(normalizeEmail).filter(Boolean);
    if (allowedEmails.length === 0 || !allowedEmails.includes(normalizedEmail)) {
      return res.status(404).json({ ok: false, error: "No booking found with that Order ID." });
    }
    if (!["captured", "completed"].includes(String(booking.status || "").toLowerCase())) {
      return res.status(400).json({
        ok: false, error: "This booking is not marked as paid yet. Only paid bookings can be upgraded.",
      });
    }

    let upgradeLink = null;
    let targetPackage = null;
    const normalizedSlug = normalizeSlug(slug);
    if (normalizedSlug && !UPGRADE_LINK_SLUG_PATTERN.test(normalizedSlug)) {
      return res.status(400).json({ ok: false, error: "A valid upgrade slug is required." });
    }

    if (normalizedSlug) {
      upgradeLink = await client.fetch(
        `*[_type == "upgradeLink" && lower(slug.current) == $slug][0]{_id, title, intro, targetPackage->{title, price}}`,
        { slug: normalizedSlug }
      );
      if (!upgradeLink || !upgradeLink.targetPackage) {
        return res.status(404).json({ ok: false, error: "Upgrade link not found. Please contact support." });
      }
      targetPackage = applyPackagePricing(upgradeLink.targetPackage);
    } else {
      const title = String(booking.packageTitle || "").toLowerCase();
      if (!title.includes("performance vertex overhaul") && !title.includes("pvo")) {
        return res.status(400).json({
          ok: false,
          error: "This Order ID is not a Performance Vertex Overhaul booking, so it can't be upgraded with this link.",
        });
      }
      targetPackage = await client.fetch(
        `*[_type == "package" && title in $titles][0]{title, price}`,
        { titles: getPackageTitleAliases(TOP_PACKAGE_PUBLIC_TITLE) }
      );
      if (!targetPackage) {
        return res.status(500).json({
          ok: false, error: "Performance Vertex Max package not found in CMS. Please contact support.",
        });
      }
      targetPackage = applyPackagePricing(targetPackage);
      upgradeLink = {
        title: "Upgrade to Performance Vertex Max",
        intro: "This page is only for existing Performance Vertex Overhaul customers who want to upgrade to Performance Vertex Max.",
      };
    }

    const upgradeContext = await resolveUpgradeContext({ originalOrderId: booking._id, packageTitle: targetPackage.title, client });
    const currency = upgradeContext.currency || "USD";
    const packagePayload = {
      title: upgradeContext.targetPackage.title,
      priceString: upgradeContext.targetPackage.price,
      price: toMoney(upgradeContext.targetPackage.price, currency),
    };
    const commerceControl = await assertCommerceStartAllowed();
    const upgradeIntentToken = issueUpgradeIntentToken({
      bookingId: booking._id, email: normalizedEmail, targetPackageTitle: upgradeContext.targetPackage.title,
      backend: commerceControl.primaryBackend, cutoverGeneration: commerceControl.generation,
    });

    return res.status(200).json({
      ok: true,
      booking: {
        _id: booking._id, packageTitle: booking.packageTitle, packagePrice: booking.packagePrice,
        displayDate: booking.displayDate, displayTime: booking.displayTime,
        localTimeZone: booking.localTimeZone, startTimeUTC: booking.startTimeUTC,
      },
      upgradeLink: upgradeLink ? {
        title: normalizePackageText(upgradeLink.title),
        intro: normalizePackageText(upgradeLink.intro || ""),
      } : null,
      targetPackage: packagePayload,
      xoc: packagePayload,
      currency,
      originalPaid: upgradeContext.totalPaid,
      upgradePrice: Math.max(0, toMoney(upgradeContext.upgradePrice, currency)),
      upgradeIntentToken,
    });
  } catch (err) {
    const status = Number(err?.status) || 500;
    const clientError = status >= 400 && status < 500;
    logSafeError("Upgrade lookup failed", err);
    return res.status(status).json({
      ok: false,
      error: clientError ? err?.message || "Unable to resolve upgrade pricing." : "Server error while computing upgrade price.",
      ...(clientError && err?.code ? { code: err.code } : {}),
      ...(clientError && err?.completedUpgrade ? { completedUpgrade: err.completedUpgrade } : {}),
    });
  }
}
