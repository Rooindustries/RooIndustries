const {
  normalizeBackend, readEnvValue, readFirstEnvValue, readFirstOutsideEnvValue, readOutsideEnvValue,
} = require("../src/server/supabase/envValue.cjs");

if (!readEnvValue(process.env, "CI") && !readEnvValue(process.env, "VERCEL")) {
  require("dotenv").config({ path: ".env.local" });
}

const posixPath = require("node:path/posix");
const { isAwsRegion, isS3Bucket } = require("../src/server/downloads/awsS3SigV4.js");
const {
  cloudFrontKeyPairId, cloudFrontOrigin, cloudFrontPrivateKey,
} = require("../src/server/downloads/downloadCloudFront.js");
const { r2Origin, r2SigningSecret } = require("../src/server/downloads/downloadR2.js");
const {
  downloadCatalogEntries, isCloudFrontPath, isR2Path, normalizeCdnOrigin, normalizeDownloadSlug,
} = require("../src/server/downloads/downloadCatalog.js");
const { normalizeEtag } = require("../src/server/downloads/downloadRedirect.js");
const {
  resolveDodoProductIds, resolvePaymentProviders, resolvePaymentRuntimePolicy,
} = require("../src/server/api/payment/providerConfig.js");

const vercelEnv = readEnvValue(process.env, "VERCEL_ENV").toLowerCase();
const isCi = readEnvValue(process.env, "CI").toLowerCase() === "true";
const isVercelBuild = Boolean(readEnvValue(process.env, "VERCEL")) || vercelEnv.length > 0;
const isNextProductionBuild = readEnvValue(process.env, "NEXT_PHASE").toLowerCase() === "phase-production-build";
const forceStrict = ["VALIDATE_RUNTIME_ENV_STRICT", "REQUIRE_RUNTIME_SECRETS"]
  .some((key) => readEnvValue(process.env, key).toLowerCase() === "1");
const paymentRuntimePolicy = resolvePaymentRuntimePolicy();
const paymentProviders = resolvePaymentProviders();
const isProdBuild = paymentRuntimePolicy.runtime === "production";
const isPreviewBuild = paymentRuntimePolicy.runtime === "preview";
const isDevelopmentBuild = paymentRuntimePolicy.runtime === "development";
const previewPaymentsEnabled = paymentRuntimePolicy.previewPaymentsEnabled === true;
const livePaymentsEnabled = paymentRuntimePolicy.livePaymentsEnabled === true;
const isReleaseBuild = isProdBuild || isPreviewBuild;
const shouldFailClosed = (items) =>
  items.length > 0 && isReleaseBuild && (isCi || isVercelBuild || isNextProductionBuild || forceStrict);

const getFirstValue = (keys = []) => readFirstEnvValue(process.env, keys);
const getOutsideValue = (keys = []) => readFirstOutsideEnvValue(process.env, keys);
const hasAny = (keys = []) => Boolean(getFirstValue(keys));
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
const isEnabled = (key) => TRUE_VALUES.has(readEnvValue(process.env, key).toLowerCase());
const readExplicitBoolean = (key) => {
  const value = readEnvValue(process.env, key).toLowerCase();
  if (TRUE_VALUES.has(value)) return { configured: true, value: true };
  if (FALSE_VALUES.has(value)) return { configured: true, value: false };
  return { configured: false, value: true };
};

const VALID_DOWNLOAD_BACKENDS = ["blob", "cloudfront", "local", "r2", "supabase"];

const getUtilitiesDownloadBackend = (rawValue) => {
  try {
    const entries = downloadCatalogEntries(JSON.parse(String(rawValue || "")));
    const utilities = entries.find((entry) => normalizeDownloadSlug(entry?.slug) === "utilities");
    return String(utilities?.storageBackend || utilities?.backend || "").trim().toLowerCase();
  } catch {
    return "";
  }
};

const validateUtilitiesDownloadCatalog = (rawValue, effectiveBackend) => {
  const raw = String(rawValue || "").trim();
  if (!raw) {
    return "Remote-backed production downloads require DOWNLOAD_CATALOG_JSON with a pinned utilities entry.";
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "DOWNLOAD_CATALOG_JSON must contain valid JSON for remote-backed production downloads.";
  }
  const entries = parsed && typeof parsed === "object" ? downloadCatalogEntries(parsed) : null;
  if (!entries || entries.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
    return "DOWNLOAD_CATALOG_JSON must be an array or object of download entries.";
  }
  const utilitiesEntries = entries.filter((entry) => normalizeDownloadSlug(entry.slug) === "utilities");
  if (utilitiesEntries.length !== 1) {
    return "DOWNLOAD_CATALOG_JSON must contain exactly one utilities entry for remote-backed production downloads.";
  }
  const utilities = utilitiesEntries[0];
  const fileName = String(utilities.fileName || utilities.filename || "utilities.zip").trim();
  const rawBlobPath = String(utilities.blobPath || `downloads/${fileName}`)
    .trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const normalizedBlobPath = posixPath.normalize(rawBlobPath);
  const invalidMapping = !fileName || fileName !== posixPath.basename(fileName) ||
    !fileName.toLowerCase().endsWith(".zip") || /[\x00-\x1f\x7f]/.test(fileName) || !rawBlobPath ||
    normalizedBlobPath === "." || rawBlobPath.split("/").includes("..") ||
    normalizedBlobPath.split("/").includes("..") || posixPath.basename(normalizedBlobPath) !== fileName;
  if (invalidMapping) {
    return "The utilities DOWNLOAD_CATALOG_JSON entry has an invalid fileName or blobPath.";
  }
  const size = Number(utilities.sizeBytes ?? utilities.size);
  const sha256 = String(utilities.sha256 || "").trim().toLowerCase();
  const blobEtag = String(utilities.blobEtag ?? utilities.etag ?? "").trim();
  const storageBackend = String(utilities.storageBackend || utilities.backend || "").trim().toLowerCase();
  const storageBucket = String(utilities.storageBucket || "").trim();
  const missingPins = [];
  if (!Number.isSafeInteger(size) || size <= 0) missingPins.push("sizeBytes");
  if (!/^[a-f0-9]{64}$/.test(sha256)) missingPins.push("sha256");
  if (!blobEtag || blobEtag.length > 256 || /[\x00-\x1f\x7f]/.test(blobEtag)) missingPins.push("blobEtag");
  if (storageBackend && !VALID_DOWNLOAD_BACKENDS.includes(storageBackend)) {
    return "The utilities DOWNLOAD_CATALOG_JSON entry has an invalid storageBackend.";
  }
  if (storageBucket && !/^[A-Za-z0-9_!.*'() &$@=;:+,?-]{1,100}$/.test(storageBucket)) {
    return "The utilities DOWNLOAD_CATALOG_JSON entry has an invalid storageBucket.";
  }
  if (storageBackend === "supabase" && !storageBucket) missingPins.push("storageBucket");
  if (utilities.cdnOrigin !== undefined && !normalizeCdnOrigin(utilities.cdnOrigin)) {
    return "The utilities DOWNLOAD_CATALOG_JSON entry has an invalid cdnOrigin.";
  }
  if (utilities.storageRegion !== undefined && !isAwsRegion(utilities.storageRegion)) {
    return "The utilities DOWNLOAD_CATALOG_JSON entry has an invalid storageRegion.";
  }
  if (effectiveBackend === "cloudfront") {
    const bucket = utilities.storageBucket || (!storageBackend && getOutsideValue(["DOWNLOAD_S3_BUCKET"]));
    if (!isS3Bucket(bucket)) missingPins.push("storageBucket");
    if (!isCloudFrontPath(utilities.blobPath ?? rawBlobPath)) missingPins.push("blobPath");
    if (blobEtag && !normalizeEtag(blobEtag).trim()) missingPins.push("blobEtag");
    const invalid = [];
    const env = { ...process.env, NODE_ENV: "production" };
    if (!cloudFrontOrigin(utilities, env)) invalid.push("DOWNLOAD_CLOUDFRONT_ORIGIN or cdnOrigin");
    if (!cloudFrontKeyPairId(env)) invalid.push("DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID");
    if (!cloudFrontPrivateKey(env)) invalid.push("DOWNLOAD_CLOUDFRONT_PRIVATE_KEY");
    if (!isAwsRegion(utilities.storageRegion || getOutsideValue(["DOWNLOAD_S3_REGION"]))) {
      invalid.push("DOWNLOAD_S3_REGION or storageRegion");
    }
    for (const field of ["DOWNLOAD_S3_ACCESS_KEY_ID", "DOWNLOAD_S3_SECRET_ACCESS_KEY"]) {
      if (!/^\S+$/.test(getOutsideValue([field]))) invalid.push(field);
    }
    if (/\s/.test(getOutsideValue(["DOWNLOAD_S3_SESSION_TOKEN"]))) invalid.push("DOWNLOAD_S3_SESSION_TOKEN");
    if (invalid.length) return `CloudFront downloads require valid ${invalid.join(", ")}.`;
  }
  if (effectiveBackend === "r2") {
    if (!isR2Path(utilities.blobPath ?? rawBlobPath)) missingPins.push("blobPath");
    if (blobEtag && !normalizeEtag(blobEtag).trim()) missingPins.push("blobEtag");
    const invalid = [];
    const env = { ...process.env, NODE_ENV: "production" };
    if (!r2Origin(utilities, env)) invalid.push("DOWNLOAD_R2_ORIGIN or cdnOrigin");
    if (!r2SigningSecret(env)) invalid.push("DOWNLOAD_R2_SIGNING_SECRET");
    if (invalid.length) return `R2 downloads require valid ${invalid.join(", ")}.`;
  }
  return missingPins.length > 0
    ? `The utilities DOWNLOAD_CATALOG_JSON entry requires valid ${missingPins.join(", ")} integrity pins.`
    : "";
};

const OUTSIDE_REQUIRED_KEYS = new Set(["RAZORPAY_WEBHOOK_SECRET", "RESEND_API_KEY"]);
const REQUIRED_KEYS = [
  "REF_SESSION_SECRET", "PAYMENT_SESSION_SECRET", "HOLD_TOKEN_SECRET", "BOOKING_EMAIL_TOKEN_SECRET",
  "UPGRADE_INTENT_SECRET", "DOWNLOAD_TOKEN_SECRET", "REF_ADMIN_KEY", "CRON_SECRET",
  "RAZORPAY_WEBHOOK_SECRET", "RATE_LIMIT_HASH_SECRET", "RESEND_API_KEY", "FROM_EMAIL",
  "PAYMENT_LEGACY_COMPLETION_UNTIL", "PAYMENT_LEGACY_CHECKOUT_UNTIL",
  "PAYMENT_LEGACY_STATUS_GET_UNTIL", "LEGACY_UPGRADE_GET_UNTIL",
];

const razorpayKeyId = getOutsideValue(["RAZORPAY_KEY_ID"]);
const razorpayKeySecret = getOutsideValue(["RAZORPAY_KEY_SECRET"]);
const razorpayWebhookSecret = getOutsideValue(["RAZORPAY_WEBHOOK_SECRET"]);
const paypalClientId = getOutsideValue(["PAYPAL_CLIENT_ID", "REACT_APP_PAYPAL_CLIENT_ID", "NEXT_PUBLIC_PAYPAL_CLIENT_ID"]);
const paypalClientSecret = getOutsideValue(["PAYPAL_CLIENT_SECRET"]);
const explicitPayPalEnv = getOutsideValue(["PAYPAL_ENV", "NEXT_PUBLIC_PAYPAL_ENV"]).toLowerCase();

const providerConsistencyFailures = [];
const providerConsistencyWarnings = [];
const dodoKeys = [
  "DODO_PAYMENTS_API_KEY", "DODO_PAYMENTS_ENVIRONMENT",
  "DODO_PAYMENTS_WEBHOOK_KEY", "DODO_PAYMENTS_RETURN_URL",
];
if ([...dodoKeys, "DODO_PAYMENTS_PRODUCT_ID", "DODO_PAYMENTS_PRODUCT_IDS"].some((key) => getOutsideValue([key]))) {
  for (const key of dodoKeys) {
    if (!getOutsideValue([key])) providerConsistencyFailures.push(`${key} is required when Dodo Payments is configured.`);
  }
  if (!getOutsideValue(["DODO_PAYMENTS_PRODUCT_ID", "DODO_PAYMENTS_PRODUCT_IDS"])) {
    providerConsistencyFailures.push("DODO_PAYMENTS_PRODUCT_ID is required when no package product map is configured.");
  }
  const dodoEnvironment = getOutsideValue(["DODO_PAYMENTS_ENVIRONMENT"]);
  if (!["live_mode", "test_mode"].includes(dodoEnvironment)) {
    providerConsistencyFailures.push("DODO_PAYMENTS_ENVIRONMENT must be live_mode or test_mode.");
  } else if (getOutsideValue(["DODO_PAYMENTS_PRODUCT_IDS"]) && !resolveDodoProductIds()) {
    providerConsistencyFailures.push("DODO_PAYMENTS_PRODUCT_IDS must contain valid product IDs for all three packages.");
  } else if (!paymentProviders.dodo.enabled) {
    providerConsistencyFailures.push("Dodo Payments is disabled by the current payment runtime policy or incomplete configuration.");
  }
  try {
    const returnUrl = new URL(getOutsideValue(["DODO_PAYMENTS_RETURN_URL"]));
    if (!["https:", "http:"].includes(returnUrl.protocol) || returnUrl.username || returnUrl.password ||
        (dodoEnvironment === "live_mode" && returnUrl.protocol !== "https:")) throw new Error();
  } catch {
    providerConsistencyFailures.push("DODO_PAYMENTS_RETURN_URL must be a valid URL, using HTTPS for live payments.");
  }
}

const supabaseConsistencyFailures = [];
const downloadConsistencyFailures = [];
const cmsWritePause = readExplicitBoolean("CMS_WRITES_PAUSED");
if (!cmsWritePause.configured) {
  supabaseConsistencyFailures.push("CMS_WRITES_PAUSED must be an explicit boolean value.");
}

for (const [key, maximumFutureMs] of [
  ["PAYMENT_LEGACY_COMPLETION_UNTIL", 60 * 60 * 1000],
  ["PAYMENT_LEGACY_CHECKOUT_UNTIL", 60 * 60 * 1000],
  ["LEGACY_UPGRADE_GET_UNTIL", 60 * 60 * 1000],
  ["PAYMENT_LEGACY_STATUS_GET_UNTIL", 25 * 60 * 60 * 1000],
]) {
  const raw = readEnvValue(process.env, key);
  if (!raw) continue;
  const deadline = new Date(raw).getTime();
  if (!Number.isFinite(deadline)) providerConsistencyFailures.push(`${key} must be a valid ISO timestamp.`);
  else if (deadline - Date.now() > maximumFutureMs) {
    providerConsistencyFailures.push(`${key} exceeds its allowed compatibility window.`);
  }
}

if (!!razorpayKeyId !== !!razorpayKeySecret) {
  providerConsistencyFailures.push("Razorpay must be fully configured with both RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
}
if ((razorpayKeyId || razorpayKeySecret) && razorpayWebhookSecret.length < 32) {
  providerConsistencyFailures.push("Razorpay requires a nonempty webhook secret of at least 32 characters.");
}
if (!!paypalClientId !== !!paypalClientSecret) {
  providerConsistencyFailures.push(
    "PayPal must be fully configured with both PAYPAL_CLIENT_ID (or public fallback) and PAYPAL_CLIENT_SECRET."
  );
}
if (!razorpayKeyId && !razorpayKeySecret) {
  providerConsistencyWarnings.push("Razorpay keys are not configured. Razorpay payments will stay disabled.");
}
if (!paypalClientId && !paypalClientSecret) {
  providerConsistencyWarnings.push("PayPal credentials are not configured. PayPal payments will stay disabled.");
}

const warnLiveKeys = (prefix, flag) => {
  if (razorpayKeyId.startsWith("rzp_live_")) {
    providerConsistencyWarnings.push(`${prefix}: live Razorpay keys will stay disabled unless ${flag}=1.`);
  }
  if (explicitPayPalEnv === "live" || explicitPayPalEnv === "production") {
    providerConsistencyWarnings.push(`${prefix}: PayPal live mode will stay disabled unless ${flag}=1.`);
  }
};

if (isDevelopmentBuild) {
  if (livePaymentsEnabled) {
    providerConsistencyWarnings.push("Development runtime detected: live payment override is enabled. Use this only for emergency debugging.");
  } else {
    warnLiveKeys("Development runtime detected", "ALLOW_LIVE_PAYMENTS_IN_DEVELOPMENT");
  }
}
if (isPreviewBuild && (razorpayKeyId || razorpayKeySecret || paypalClientId || paypalClientSecret)) {
  if (livePaymentsEnabled) {
    providerConsistencyWarnings.push("Preview runtime detected: live payment override is enabled. Use this only for emergency debugging.");
  } else if (!previewPaymentsEnabled) {
    providerConsistencyWarnings.push(
      "Preview build detected: payment providers stay disabled by default. Set ENABLE_PREVIEW_PAYMENTS=1 only when you intentionally want sandbox/test checkout on preview."
    );
  }
  if (!livePaymentsEnabled) warnLiveKeys("Preview build detected", "ALLOW_LIVE_PAYMENTS_IN_PREVIEW");
}

for (const name of ["DATA_PRIMARY_BACKEND", "COMMERCE_PRIMARY_BACKEND"]) {
  const value = readOutsideEnvValue(process.env, name).toLowerCase();
  if (!["", "supabase", "sanity"].includes(value)) {
    console.error(`${name} must be empty, supabase or sanity.`);
    process.exit(1);
  }
}
const primaryBackend = normalizeBackend(getOutsideValue(["DATA_PRIMARY_BACKEND"]), "supabase");
const commercePrimaryBackend = normalizeBackend(getOutsideValue(["COMMERCE_PRIMARY_BACKEND"]), primaryBackend);
const commerceFailoverGeneration = getFirstValue(["COMMERCE_FAILOVER_GENERATION"]) || "0";
const socialAuthEnabled = isEnabled("SUPABASE_SOCIAL_AUTH_ENABLED");
const publicSocialAuthEnabled = isEnabled("NEXT_PUBLIC_SUPABASE_SOCIAL_AUTH_ENABLED");
const downloadStorageBackend = getOutsideValue(["DOWNLOAD_STORAGE_BACKEND"]).toLowerCase();
const downloadCatalogValue = readEnvValue(process.env, "DOWNLOAD_CATALOG_JSON");
const catalogDownloadBackend = getUtilitiesDownloadBackend(downloadCatalogValue);
const hasInvalidCatalogDownloadBackend = Boolean(catalogDownloadBackend) && !VALID_DOWNLOAD_BACKENDS.includes(catalogDownloadBackend);
const hasBlobCredentials = hasAny(["BLOB_READ_WRITE_TOKEN", "BLOB_STORE_ID", "VERCEL_OIDC_TOKEN"]);
const effectiveDownloadBackend =
  (VALID_DOWNLOAD_BACKENDS.includes(catalogDownloadBackend) ? catalogDownloadBackend : "") ||
  downloadStorageBackend ||
  (hasBlobCredentials ? "blob" : "local");
const remoteDownloadsEnabled = ["blob", "cloudfront", "r2", "supabase"].includes(effectiveDownloadBackend);

if (downloadStorageBackend && !VALID_DOWNLOAD_BACKENDS.includes(downloadStorageBackend)) {
  downloadConsistencyFailures.push("DOWNLOAD_STORAGE_BACKEND must be blob, cloudfront, local, r2, or supabase.");
}
const missing = REQUIRED_KEYS.filter((key) => !(OUTSIDE_REQUIRED_KEYS.has(key) ? getOutsideValue : getFirstValue)([key]));
if (isProdBuild && (remoteDownloadsEnabled || hasInvalidCatalogDownloadBackend)) {
  const catalogFailure = validateUtilitiesDownloadCatalog(downloadCatalogValue, effectiveDownloadBackend);
  if (catalogFailure) downloadConsistencyFailures.push(catalogFailure);
}

if (!/^[0-9]+$/.test(commerceFailoverGeneration)) {
  supabaseConsistencyFailures.push("COMMERCE_FAILOVER_GENERATION must be a non-negative integer.");
}

{
  const url = getOutsideValue(["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"]);
  const secret = getOutsideValue(["SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"]);
  const publishable = getOutsideValue([
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  ]);
  let validSupabaseUrl = false;
  try {
    const parsed = new URL(url);
    validSupabaseUrl = parsed.protocol === "https:" && parsed.pathname === "/" && !parsed.search && !parsed.hash &&
      ((isPreviewBuild && /^[a-z]{20}\.supabase\.co$/.test(parsed.hostname)) ||
        ["ntezmxzaibrrsgtujgxu.supabase.co", "authenticate.rooindustries.com"].includes(parsed.hostname.toLowerCase()));
  } catch {
    validSupabaseUrl = false;
  }
  if (!validSupabaseUrl) {
    supabaseConsistencyFailures.push("Supabase runtime features require the Roo Industries Supabase or custom Auth URL.");
  }
  if (secret.length < 32) {
    supabaseConsistencyFailures.push("Supabase runtime features require a nonempty server secret key.");
  }
  if (publishable.length < 20) {
    supabaseConsistencyFailures.push("Supabase runtime features require a public publishable key.");
  }
}

if (primaryBackend === "supabase" && !isEnabled("SUPABASE_CUTOVER_ENABLED")) {
  supabaseConsistencyFailures.push("Supabase primary mode requires SUPABASE_CUTOVER_ENABLED=1.");
}
if (commercePrimaryBackend === "supabase" && !isEnabled("COMMERCE_CUTOVER_ENABLED")) {
  supabaseConsistencyFailures.push("Supabase commerce primary mode requires COMMERCE_CUTOVER_ENABLED=1.");
}
if (isEnabled("SUPABASE_LICENSING_ENABLED") && getFirstValue(["APP_DEVICE_HASH_SECRET"]).length < 32) {
  supabaseConsistencyFailures.push("Supabase licensing requires APP_DEVICE_HASH_SECRET with at least 32 characters.");
}
if (isEnabled("SUPABASE_MIGRATION_ENDPOINT_ENABLED")) {
  supabaseConsistencyFailures.push("SUPABASE_MIGRATION_ENDPOINT_ENABLED must remain disabled in production.");
}
if (socialAuthEnabled !== publicSocialAuthEnabled) {
  supabaseConsistencyFailures.push("SUPABASE_SOCIAL_AUTH_ENABLED and NEXT_PUBLIC_SUPABASE_SOCIAL_AUTH_ENABLED must match.");
}
if (socialAuthEnabled && !isEnabled("SUPABASE_MANUAL_LINKING_ENABLED")) {
  supabaseConsistencyFailures.push("Supabase social Auth requires confirmed manual identity linking.");
}
if (socialAuthEnabled && (!isEnabled("SUPABASE_GOOGLE_OAUTH_ENABLED") || !isEnabled("SUPABASE_DISCORD_OAUTH_ENABLED"))) {
  supabaseConsistencyFailures.push("Supabase social Auth requires confirmed Google and Discord providers.");
}

if (missing.length === 0) {
  console.log("[env] Runtime secret validation passed.");
} else if (shouldFailClosed(missing)) {
  console.error(`[env] Release build blocked: missing required runtime secrets:\n- ${missing.join("\n- ")}`);
  process.exit(1);
} else {
  console.warn(`[env] Local/non-release build: missing runtime secrets:\n- ${missing.join("\n- ")}`);
}

for (const failures of [providerConsistencyFailures, supabaseConsistencyFailures, downloadConsistencyFailures]) {
  if (failures.length === 0) continue;
  const rendered = failures.join("\n- ");
  if (shouldFailClosed(failures)) {
    console.error(`[env] Release build blocked:\n- ${rendered}`);
    process.exit(1);
  }
  console.warn(`[env] Local/non-release build warning:\n- ${rendered}`);
}

if (providerConsistencyWarnings.length > 0) {
  console.warn(`[env] ${providerConsistencyWarnings.join("\n[env] ")}`);
}

console.log(`[env] CMS write control: configured=${cmsWritePause.configured}, paused=${cmsWritePause.value}`);
console.log(
  `[env] Payment runtime: runtime=${paymentRuntimePolicy.runtime}, ` +
    `previewPaymentsEnabled=${previewPaymentsEnabled}, livePaymentsEnabled=${livePaymentsEnabled}, ` +
    `razorpayEnabled=${paymentProviders.razorpay.enabled}, paypalEnabled=${paymentProviders.paypal.enabled}, ` +
    `paypalMode=${paymentProviders.paypal.mode}`
);
process.exit(0);
