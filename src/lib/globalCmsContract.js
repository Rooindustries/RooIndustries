const CMS_PAUSE_TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const CMS_PAUSE_FALSE_VALUES = new Set(["0", "false", "no", "off"]);
export const UPGRADE_LINK_SLUG_PATTERN = /^[A-Za-z0-9-]{1,80}$/;

export const resolveCmsWritePauseFlag = (value) => {
  const normalized = String(value || "").trim().toLowerCase();
  if (CMS_PAUSE_TRUE_VALUES.has(normalized)) return { configured: true, paused: true };
  if (CMS_PAUSE_FALSE_VALUES.has(normalized)) return { configured: true, paused: false };
  return { configured: false, paused: true };
};

export const GLOBAL_COMMERCE_CONTENT_TYPES = Object.freeze([
  "bookingSettings",
  "coupon",
  "package",
  "upgradeLink",
]);

const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const ASSET_ID_PATTERN = /^(?:image|file)-[A-Za-z0-9_.-]{1,240}$/;

const sortValue = (value) => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value)
    .sort()
    .reduce((result, key) => {
      result[key] = sortValue(value[key]);
      return result;
    }, {});
};

export const stableCmsJson = (value) => JSON.stringify(sortValue(value));

const publishedDocumentId = (value) => {
  const id = String(value || "").trim();
  if (!DOCUMENT_ID_PATTERN.test(id) || id.includes("..") || /^(drafts|versions)\./.test(id)) {
    throw new Error("The CMS document ID is invalid.");
  }
  return id;
};

export const collectGlobalCmsAssetIds = (document) => {
  publishedDocumentId(document?._id);
  const refs = new Set();
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    const reference = String(value._ref || "").trim();
    if (ASSET_ID_PATTERN.test(reference)) refs.add(reference);
    const items = Array.isArray(value) ? value : Object.values(value);
    for (const entry of items) visit(entry);
  };
  visit(document);
  return [...refs].sort();
};
