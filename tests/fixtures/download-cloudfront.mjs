import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { inheritTestProcessGuard, localOrigin } from "../../scripts/lib/test-target-safety.mjs";
import envValue from "../../src/server/supabase/envValue.cjs";
import zip from "./download-zip.cjs";

const bucket = "fixture-private-downloads";
const region = "eu-west-1";
const origin = "https://fixture.cloudfront.net";
const keyPairId = "KFIXTURE1234";
const pathname = "/downloads/utilities.zip";
const s3Url = `https://${bucket}.s3.${region}.amazonaws.com${pathname}`;

if (process.env.TOOLING_NETWORK_GUARD === "1" && process.env.DOWNLOAD_S3_BUCKET === bucket) {
  inheritTestProcessGuard(import.meta.url);
  const target = localOrigin(envValue.readOutsideEnvValue(process.env, "SUPABASE_URL"));
  const guardedFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (String(input?.url ?? input) !== s3Url) return guardedFetch(input, init);
    const request = new Request(input, init);
    if (request.method !== "HEAD") throw new Error("Expected a metadata request.");
    request.headers.delete("host");
    return guardedFetch(target + pathname, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
    });
  };
}

export function createDownloadFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const bytes = zip.singleFileZip();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const env = {
    DOWNLOAD_CATALOG_JSON: JSON.stringify([{
      slug: "utilities", storageBackend: "cloudfront", storageBucket: bucket,
      blobEtag: "fixture-etag", sizeBytes: bytes.length, sha256,
    }]),
    DOWNLOAD_TOKEN_SECRET: "fixture-download-access-secret",
    DOWNLOAD_CLOUDFRONT_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    DOWNLOAD_CLOUDFRONT_KEY_PAIR_ID: keyPairId,
    DOWNLOAD_CLOUDFRONT_ORIGIN: origin,
    DOWNLOAD_S3_BUCKET: bucket,
    DOWNLOAD_S3_REGION: region,
    DOWNLOAD_S3_ACCESS_KEY_ID: "fixture-s3-id",
    DOWNLOAD_S3_SECRET_ACCESS_KEY: "fixture-s3-secret",
  };
  const valid = (params) => {
    const expires = Number(params.get("Expires"));
    if (!Number.isSafeInteger(expires) || expires <= Date.now() / 1000 ||
        params.get("Key-Pair-Id") !== keyPairId || params.get("Hash-Algorithm") !== "SHA256") return false;
    const policy = JSON.stringify({
      Statement: [{ Resource: origin + pathname, Condition: { DateLessThan: { "AWS:EpochTime": expires } } }],
    });
    const signature = (params.get("Signature") || "").replaceAll("-", "+").replaceAll("_", "=").replaceAll("~", "/");
    return createVerify("RSA-SHA256").update(policy).verify(publicKey, signature, "base64");
  };
  const serve = (req, res, url) => {
    if (url.pathname !== pathname) return false;
    const reqOrigin = req.headers.origin;
    const corsHeaders =
      reqOrigin && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(reqOrigin)
        ? {
            "Access-Control-Allow-Origin": reqOrigin,
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range, If-Range",
            "Access-Control-Expose-Headers":
              "Content-Length, Content-Range, ETag, Accept-Ranges, Content-Disposition",
            Vary: "Origin",
          }
        : {};
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders).end();
      return true;
    }
    const head = req.method === "HEAD";
    if (head ? !req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ") :
      req.method !== "GET" || !valid(url.searchParams)) {
      res.writeHead(403, corsHeaders).end();
      return true;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    const start = Number(range?.[1] || 0);
    const end = Number(range?.[2] || bytes.length - 1);
    if (start > end || end >= bytes.length) {
      res.writeHead(416, corsHeaders).end();
      return true;
    }
    const body = bytes.subarray(start, end + 1);
    res.writeHead(range ? 206 : 200, {
      ...corsHeaders,
      "Accept-Ranges": "bytes",
      "Content-Length": body.length,
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="utilities.zip"',
      "x-amz-meta-sha256": sha256,
      ETag: '"fixture-etag"',
      ...(range && { "Content-Range": `bytes ${start}-${end}/${bytes.length}` }),
    });
    res.end(head ? undefined : body);
    return true;
  };
  return { env, serve };
}
