import { withSentryConfig } from "@sentry/nextjs/config";
import { readdirSync, lstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isProductionDeployment } from "./src/lib/monitoring/deployment.mjs";
import { makeBuildReproducible } from "./scripts/lib/reproducible-build.mjs";
import outsideValue from "./src/lib/outsideValue.cjs";

const { cleanOutsideValue } = outsideValue;

export function validateDistDir(value, { isolated = false } = {}) {
  if (typeof value !== "string" || !/^\.next(?:-[a-zA-Z0-9_-]+)?$/.test(value) ||
      (isolated && !value.startsWith(".next-e2e-"))) throw new Error("[test-target] Invalid isolated build directory.");
  if (lstatSync(resolve(value), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("[test-target] Build directory cannot be a symlink.");
  return value;
}

export function getSupabaseAssetOrigin(env = process.env) {
  const configured = cleanOutsideValue(env.NEXT_PUBLIC_SUPABASE_ASSET_URL);
  return new URL(configured || "https://ntezmxzaibrrsgtujgxu.supabase.co").origin;
}

export function getPostHogProxyRewrites(env = process.env) {
  const ingest = new URL(cleanOutsideValue(env.NEXT_PUBLIC_POSTHOG_HOST) || "https://us.i.posthog.com");
  const assets = new URL(ingest.origin);
  assets.hostname = ingest.hostname.replace(/^([a-z]+)\.i\.posthog\.com$/, "$1-assets.i.posthog.com");
  return [
    { source: "/ingest/static/:path*", destination: `${assets.origin}/static/:path*` },
    { source: "/ingest/array/:path*", destination: `${assets.origin}/array/:path*` },
    { source: "/ingest/:path*", destination: `${ingest.origin}/:path*` },
  ];
}

/** @type {import('next').NextConfig} */
const isProduction = process.env.NODE_ENV === "production";
const DEFAULT_SUPABASE_ASSET_ORIGIN =
  "https://ntezmxzaibrrsgtujgxu.supabase.co";
const DEFAULT_PRIVATE_DOWNLOAD_ORIGIN =
  "https://roo-private-downloads.rooindustries.workers.dev";
const configuredSupabaseAuthUrl =
  cleanOutsideValue(process.env.NEXT_PUBLIC_SUPABASE_URL) ||
  cleanOutsideValue(process.env.SUPABASE_URL) ||
  DEFAULT_SUPABASE_ASSET_ORIGIN;
const supabaseAuthOrigin = new URL(configuredSupabaseAuthUrl).origin;
const supabaseAssetOrigin = getSupabaseAssetOrigin();
const allowedDownloadOrigin = (value) => {
  const raw = cleanOutsideValue(value);
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) return "";
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (
      /^[a-z0-9-]+\.rooindustries\.workers\.dev$/.test(host) ||
      /^(?:[a-z0-9-]+\.)+(?:rooindustries\.com|cloudfront\.net)$/.test(host)
    ) {
      return parsed.origin;
    }
  } catch {
    return "";
  }
  return "";
};
const catalogDownloadOrigins = (rawCatalog) => {
  const raw = String(rawCatalog || "").trim();
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? Object.values(parsed)
      : [];
  return entries
    .map((entry) => allowedDownloadOrigin(entry?.cdnOrigin))
    .filter(Boolean);
};
const downloadDeliveryOrigins = [
  ...new Set(
    [
      DEFAULT_PRIVATE_DOWNLOAD_ORIGIN,
      allowedDownloadOrigin(process.env.DOWNLOAD_R2_ORIGIN),
      allowedDownloadOrigin(process.env.DOWNLOAD_CLOUDFRONT_ORIGIN),
      ...catalogDownloadOrigins(process.env.DOWNLOAD_CATALOG_JSON),
    ].filter(Boolean),
  ),
].join(" ");
const immutableAssetHeaders = [
  {
    key: "Cache-Control",
    value: "public, max-age=31536000, immutable",
  },
];
const devAssetHeaders = [
  {
    key: "Cache-Control",
    value: "no-store, must-revalidate",
  },
];
const assetCacheHeaders = isProduction ? immutableAssetHeaders : devAssetHeaders;
const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  [
    `script-src 'self' 'unsafe-inline'${isProduction ? "" : " 'unsafe-eval'"}`,
    "https://scripts.seorce.com https://widget.intercom.io https://js.intercomcdn.com",
    "https://www.googletagmanager.com https://www.paypal.com https://www.paypalobjects.com",
    "https://checkout.razorpay.com https://cdn.razorpay.com https://connect.facebook.net",
  ].join(" "),
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data: https://js.intercomcdn.com",
  [
    `img-src 'self' data: blob: ${supabaseAssetOrigin}`,
    "https://razorpay.com https://*.razorpay.com https://www.paypalobjects.com https://*.paypal.com",
    "https://static.intercomassets.com https://*.intercomcdn.com https://static-cdn.jtvnw.net",
    "https://d15f34w2p8l1cc.cloudfront.net https://overfast-api.tekrop.fr https://www.facebook.com",
  ].join(" "),
  `media-src 'self' blob: ${supabaseAssetOrigin} https://js.intercomcdn.com`,
  [
    `connect-src 'self' ${supabaseAuthOrigin} ${downloadDeliveryOrigins}`,
    "https://scripts.seorce.com https://fixes.seorce.com https://www.google-analytics.com",
    "https://www.paypal.com https://api.razorpay.com https://checkout.razorpay.com",
    "https://checkout-static-next.razorpay.com https://lumberjack.razorpay.com",
    "https://api-iam.intercom.io https://api-iam.eu.intercom.io wss://nexus-websocket-a.intercom.io",
    "https://www.facebook.com https://connect.facebook.net",
  ].join(" "),
  "frame-src https://www.paypal.com https://checkout.razorpay.com https://api.razorpay.com",
  "worker-src 'self' blob:",
  ...(isProduction ? ["upgrade-insecure-requests"] : []),
].join("; ");
const overlayContentSecurityPolicy = contentSecurityPolicy
  .replace("frame-ancestors 'none'", "frame-ancestors 'self'")
  .replace("frame-src https://", "frame-src 'self' https://");
const overlayFrameHeaders = [
  {
    key: "Content-Security-Policy",
    value: overlayContentSecurityPolicy,
  },
  {
    key: "X-Frame-Options",
    value: "SAMEORIGIN",
  },
];
const globalSecurityHeaders = [
  {
    key: "Content-Security-Policy",
    value: contentSecurityPolicy,
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "no-referrer",
  },
  ...(isProduction
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=31536000; includeSubDomains",
        },
      ]
    : []),
];

const nextConfig = {
  env: {
    NEXT_PUBLIC_ROO_SENTRY_ENABLED: isProductionDeployment() ? "1" : "0",
  },
  poweredByHeader: false,
  skipTrailingSlashRedirect: true,
  distDir: validateDistDir(process.env.NEXT_DIST_DIR || ".next"),
  outputFileTracingRoot: process.cwd(),
  outputFileTracingIncludes: {
    "/*": ["./public/ref-capture.js"],
    "/api/downloads/file": ["./downloads/**/*"],
  },
  htmlLimitedBots: /.*/,
  experimental: {
    devtoolSegmentExplorer: false,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  webpack(config, { isServer, dev }) {
    if (!dev) makeBuildReproducible(config);
    if (!isServer && !dev) {
      config.optimization.splitChunks.cacheGroups.default = false;
      config.optimization.splitChunks.cacheGroups.rooMotion = {
        test: /[\\/]node_modules[\\/](?:framer-motion|motion-dom|motion-utils)[\\/]/,
        name: "roo-motion",
        chunks: "all",
        priority: 30,
        enforce: true,
      };
    }
    return config;
  },
  async redirects() {
    return [
      { source: '/:path((?!ingest/|pricing/$)[^/]+(?:/[^/]+)*)/', destination: '/:path', permanent: true },
      { source: '/tourney/:page(bracket|roster)', destination: '/tourney', permanent: true },
      {
        source: '/heroes',
        destination: 'https://pub-99f86e1f979a41369198297a22e49cef.r2.dev/RespawnablesHeroes.apk',
        permanent: false,
      },
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'rooindustries.com' }],
        destination: 'https://www.rooindustries.com/:path*',
        permanent: true,
      },
      { source: '/index.html', destination: '/', permanent: true },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: getPostHogProxyRewrites(),
      afterFiles: [
        {
          source: '/BIOSGuide',
          destination: '/BIOSGuide/index.html',
        },
      ],
      fallback: [
        {
          source: '/:path*',
          has: [{ type: 'header', key: 'x-roo-missing-format', value: 'markdown' }],
          destination: '/markdown-not-found',
        },
      ],
    };
  },
  async headers() {
    const publicRoot = join(process.cwd(), "public");
    const assets = readdirSync(publicRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(publicRoot, join(entry.parentPath ?? entry.path, entry.name)).split(sep).join("/"))
      .filter((asset) => /\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|webm|mp4)$/.test(asset) || asset.startsWith("static/"));
    return [
      {
        source: '/:path*',
        headers: globalSecurityHeaders,
      },
      {
        source: '/heroes',
        headers: [{ key: 'X-Robots-Tag', value: 'noindex' }],
      },
      ...assets.map((asset) => ({
        source: `/${asset.replace(/[.*+?^${}()|[\]\\:]/g, "\\$&")}`,
        headers: assetCacheHeaders,
      })),
    ];
  },
  images: {
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [
    ],
  },
};

process.env.SENTRY_CLI_NO_TELEMETRY = "1";
const productionDeployment = process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production";
const uploadSourceMaps = productionDeployment && Boolean(process.env.SENTRY_AUTH_TOKEN);
if (productionDeployment && !uploadSourceMaps && process.env.ROO_SENTRY_MISSING_TOKEN_WARNED !== "1") {
  process.env.ROO_SENTRY_MISSING_TOKEN_WARNED = "1";
  console.warn("Sentry source-map upload skipped: SENTRY_AUTH_TOKEN is missing for the Vercel production build.");
}

export default withSentryConfig(nextConfig, {
  org: "rooindustries",
  project: "rooindustries-website",
  authToken: uploadSourceMaps ? process.env.SENTRY_AUTH_TOKEN : undefined,
  widenClientFileUpload: true,
  silent: true,
  telemetry: false,
  errorHandler() {
    console.warn("Sentry source-map upload failed. Check the build token and Sentry availability.");
  },
  sourcemaps: {
    disable: !uploadSourceMaps,
    deleteSourcemapsAfterUpload: true,
  },
  release: {
    name: process.env.SENTRY_RELEASE || process.env.VERCEL_GIT_COMMIT_SHA || "",
    create: false, finalize: false, setCommits: false, deploy: false,
  },
  bundleSizeOptimizations: { excludeDebugStatements: true },
  webpack: { autoInstrumentMiddleware: false, excludeServerRoutes: [/^\/api(?:\/|$)/] },
});
