import { createRefReadClient } from "../api/ref/documentStore.js";
import packagePricing from "../../lib/packagePricing.js";
import { isBookingBlockingStatus } from "./bookingStatus.js";
import { isExactWholeMinute } from "./slotIdentity.js";
import { logSafeError } from "../safeErrorLog.js";

const { getPackageTitleAliases, isTopPackageTitle } = packagePricing;

export const BOOKING_SETTINGS_ID = "6d8a3646-0ed2-44b5-ad45-c5c9d578126a";
export const OWNER_TZ_NAME = "Asia/Kolkata";
export { isBookingBlockingStatus };

const SETTINGS_QUERY = `*[_id == $id && _type == "bookingSettings"][0]{
  dateSlots, xocDateSlots, vertexEssentialsDateSlots,
  packageDateSlots[]{ package->{_id,title}, dateSlots }
}`;

const formatParts = (utcDate, options) =>
  new Intl.DateTimeFormat("en-US", options).formatToParts(utcDate).reduce((acc, cur) => {
    acc[cur.type] = cur.value;
    return acc;
  }, {});

export const formatOwnerDateLabel = (utcDate, timeZone = OWNER_TZ_NAME) => {
  try {
    const p = formatParts(utcDate, { timeZone, weekday: "short", month: "short", day: "2-digit", year: "numeric" });
    return `${p.weekday || ""} ${p.month || ""} ${p.day || ""} ${p.year || ""}`.trim();
  } catch (err) {
    logSafeError("Owner date formatting failed", err);
    return "";
  }
};

export const formatOwnerTimeLabel = (utcDate, timeZone = OWNER_TZ_NAME) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(utcDate);
  } catch (err) {
    logSafeError("Owner time formatting failed", err);
    return "";
  }
};

const normalizeDateKey = (value) => {
  if (!value) return "";
  const raw = String(value).trim();
  const match = raw.split("T")[0].match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return "";
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
};

const parseTimeValue = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value >= 0 && value <= 23 ? value * 60 : null;
  const match = String(value || "").trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? hour * 60 + minute : null;
};

export const normalizePackageKey = (value) => String(value || "").toLowerCase().replace(/\s+/g, " ").trim();

const sanitizeSlots = (slots) =>
  Array.isArray(slots)
    ? slots
        .map((slot) => ({
          date: normalizeDateKey(slot?.date),
          times: Array.isArray(slot?.times) ? slot.times.map((t) => String(t || "").trim()).filter(Boolean) : [],
        }))
        .filter((slot) => slot.date && slot.times.length > 0)
    : [];

const sanitizePackageDateSlots = (entries) =>
  Array.isArray(entries)
    ? entries
        .map((entry) => ({
          package: entry?.package?._id && entry?.package?.title
            ? { _id: String(entry.package._id), title: String(entry.package.title) }
            : null,
          dateSlots: sanitizeSlots(entry?.dateSlots),
        }))
        .filter((entry) => entry.package && entry.dateSlots.length > 0)
    : [];

export const normalizeDateSlots = (slots) => {
  const map = {};
  for (const slot of sanitizeSlots(slots)) {
    const uniqueMinutes = [...new Set(slot.times.map(parseTimeValue).filter(Number.isFinite))].sort((a, b) => a - b);
    if (uniqueMinutes.length) map[slot.date] = uniqueMinutes;
  }
  return map;
};

export const normalizePackageDateSlots = (entries) => {
  const map = {};
  for (const entry of sanitizePackageDateSlots(entries)) {
    const titleKeys = getPackageTitleAliases(entry?.package?.title).map(normalizePackageKey);
    const slots = normalizeDateSlots(entry.dateSlots);
    if (!titleKeys.length || !Object.keys(slots).length) continue;
    for (const key of titleKeys) map[key] = slots;
  }
  return map;
};

const normalizeBookingSettings = (settings = {}) => {
  const sanitized = {
    dateSlots: sanitizeSlots(settings?.dateSlots),
    xocDateSlots: sanitizeSlots(settings?.xocDateSlots),
    vertexEssentialsDateSlots: sanitizeSlots(settings?.vertexEssentialsDateSlots),
    packageDateSlots: sanitizePackageDateSlots(settings?.packageDateSlots),
  };
  return {
    ...sanitized,
    dateSlotMap: normalizeDateSlots(sanitized.dateSlots),
    xocDateSlotMap: normalizeDateSlots(sanitized.xocDateSlots),
    vertexEssentialsDateSlotMap: normalizeDateSlots(sanitized.vertexEssentialsDateSlots),
    packageDateSlotMaps: normalizePackageDateSlots(sanitized.packageDateSlots),
  };
};

const resolvePackageSlotMap = (settings, packageTitle = "") => {
  const normalized =
    settings?.dateSlotMap && settings?.xocDateSlotMap &&
    settings?.vertexEssentialsDateSlotMap && settings?.packageDateSlotMaps
      ? settings
      : normalizeBookingSettings(settings);
  const packageMap = getPackageTitleAliases(packageTitle)
    .map(normalizePackageKey)
    .map((key) => (key ? normalized.packageDateSlotMaps?.[key] : null))
    .find(Boolean);
  const nonEmpty = (m) => Boolean(m && Object.keys(m).length > 0);
  const { dateSlotMap: base, xocDateSlotMap: xoc, vertexEssentialsDateSlotMap: ess } = normalized;
  const isXoc = isTopPackageTitle(packageTitle);
  const isEss = normalizePackageKey(packageTitle).includes("vertex essential");
  if (nonEmpty(packageMap)) return packageMap;
  if (isXoc && nonEmpty(xoc)) return xoc;
  if (isEss && nonEmpty(ess)) return ess;
  if (nonEmpty(base)) return base;
  if (nonEmpty(ess)) return ess;
  if (nonEmpty(xoc)) return xoc;
  return null;
};

export const getOwnerSlotDetails = (value, timeZone = OWNER_TZ_NAME) => {
  const utcDate = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(utcDate.getTime())) return { dateKey: "", hour: null, hostDate: "", hostTime: "" };
  const parts = formatParts(utcDate, {
    timeZone, month: "2-digit", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return {
    dateKey: `${parts.year || ""}-${parts.month || ""}-${parts.day || ""}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    hostDate: formatOwnerDateLabel(utcDate, timeZone),
    hostTime: formatOwnerTimeLabel(utcDate, timeZone),
  };
};

export const filterActiveBookings = (bookings) =>
  (Array.isArray(bookings) ? bookings : []).filter(
    (b) => !String(b?.originalOrderId || "").trim() && isBookingBlockingStatus(b?.status)
  );

export const isSlotAllowedForPackage = ({ settings, packageTitle = "", startTimeUTC }) => {
  const slotMap = resolvePackageSlotMap(settings, packageTitle);
  const ownerSlot = getOwnerSlotDetails(startTimeUTC);
  const allowedMinutes = slotMap?.[ownerSlot.dateKey] || [];
  const minuteOfDay = ownerSlot.hour * 60 + ownerSlot.minute;
  const exactWholeMinute = isExactWholeMinute(startTimeUTC);
  return {
    ...ownerSlot,
    slotMap,
    allowedMinute: exactWholeMinute,
    exactWholeMinute,
    minuteOfDay,
    allowed: Array.isArray(allowedMinutes) ? exactWholeMinute && allowedMinutes.includes(minuteOfDay) : false,
  };
};

export const hydrateBookingSettings = async ({ settingsDoc, client } = {}) => {
  if (!settingsDoc) throw new Error("Missing booking settings.");
  const rawPackageDateSlots = Array.isArray(settingsDoc.packageDateSlots) ? settingsDoc.packageDateSlots : [];
  const targetIds = [
    ...new Set(rawPackageDateSlots.map((e) => e?.package?._ref).filter((v) => typeof v === "string" && v.trim())),
  ];
  if (!targetIds.length) return normalizeBookingSettings(settingsDoc);
  const readClient = client || createRefReadClient();
  const packages = [];
  for (let i = 0; i < targetIds.length; i += 1000) {
    const chunk = targetIds.slice(i, i + 1000);
    const fetched = typeof readClient.getDocumentsByIds === "function"
      ? await readClient.getDocumentsByIds(chunk, { documentTypes: ["package"] })
      : await readClient.fetch(`*[_type == "package" && _id in $ids]{_id,title}`, { ids: chunk });
    if (Array.isArray(fetched)) packages.push(...fetched);
  }
  const byId = new Map(packages.map((pkg) => [pkg?._id, pkg]));
  return normalizeBookingSettings({
    ...settingsDoc,
    packageDateSlots: rawPackageDateSlots.map((entry) => {
      const ref = entry?.package?._ref;
      if (typeof ref !== "string") return entry;
      const target = byId.get(ref);
      return { ...entry, package: target?._id && target?.title ? { _id: target._id, title: target.title } : null };
    }),
  });
};

export const getBookingSettings = async ({ client } = {}) => {
  const settings = await (client || createRefReadClient()).fetch(SETTINGS_QUERY, { id: BOOKING_SETTINGS_ID });
  if (!settings) throw new Error("Missing booking settings.");
  return normalizeBookingSettings(settings);
};
