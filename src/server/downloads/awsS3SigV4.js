import { createHash, createHmac } from "node:crypto";
import envValue from "../supabase/envValue.cjs";
import { encodeRfc3986, unavailableDownloadError } from "./downloadRedirect.js";

const { readOutsideEnvValue } = envValue;

export const isS3Bucket = (value) =>
  typeof value === "string" &&
  /^[a-z0-9](?:[a-z0-9.-]{1,61}[a-z0-9])$/.test(value) &&
  !/\.\.|\.-|-\.|^\d+\.\d+\.\d+\.\d+$/.test(value);

export const isAwsRegion = (value) =>
  typeof value === "string" && /^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(value);

export const encodeObjectKey = (key) => key.split("/").map(encodeRfc3986).join("/");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const hmac = (key, value) => createHmac("sha256", key).update(value).digest();

export const signS3Request = ({
  origin, region, accessKeyId, secretAccessKey, sessionToken,
  method, key = "", query = {}, headers = {}, body, now = new Date(),
}) => {
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const uri = `/${encodeObjectKey(key)}`;
  const search = Object.entries(query)
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const payloadHash = sha256(body ?? "");
  const signed = {
    host: new URL(origin).host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": timestamp,
  };
  if (sessionToken) signed["x-amz-security-token"] = sessionToken;
  for (const [name, value] of Object.entries(headers)) {
    signed[name.toLowerCase()] = value.trim();
  }
  const names = Object.keys(signed).sort();
  const signedHeaders = names.join(";");
  const canonicalHeaders = names.map((name) => `${name}:${signed[name].replace(/[ \t]+/g, " ")}\n`).join("");
  const request = [method, uri, search, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", timestamp, scope, sha256(request)].join("\n");
  const signingKey = [date, region, "s3", "aws4_request"].reduce(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(signingKey, toSign).toString("hex");
  signed.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: origin + uri + (search ? `?${search}` : ""), headers: signed };
};

const getS3Settings = (download, env) => {
  const bucket = download.storageBucket || readOutsideEnvValue(env, "DOWNLOAD_S3_BUCKET");
  const region = download.storageRegion || readOutsideEnvValue(env, "DOWNLOAD_S3_REGION");
  const accessKeyId = readOutsideEnvValue(env, "DOWNLOAD_S3_ACCESS_KEY_ID");
  const secretAccessKey = readOutsideEnvValue(env, "DOWNLOAD_S3_SECRET_ACCESS_KEY");
  const sessionToken = readOutsideEnvValue(env, "DOWNLOAD_S3_SESSION_TOKEN");
  if (!isS3Bucket(bucket)) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_BUCKET_INVALID");
  if (!isAwsRegion(region)) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_REGION_INVALID");
  if (!accessKeyId || !secretAccessKey || /\s/.test(accessKeyId + secretAccessKey + sessionToken)) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_CREDENTIALS_INVALID");
  }
  return { bucket, region, accessKeyId, secretAccessKey, sessionToken };
};

export const createS3Client = (download, {
  env = process.env, fetchImpl = fetch, s3Endpoint, timeoutMs = 5000,
} = {}) => {
  const settings = getS3Settings(download, env);
  const { bucket, region } = settings;
  const fixture = s3Endpoint || (env.NODE_ENV === "test" && readOutsideEnvValue(env, "DOWNLOAD_S3_ENDPOINT"));
  const pathStyle = !fixture && bucket.includes(".");
  const origin = fixture || (pathStyle
    ? `https://s3.${region}.amazonaws.com`
    : `https://${bucket}.s3.${region}.amazonaws.com`);
  if (fixture && !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(fixture)) {
    throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_ENDPOINT_INVALID");
  }

  const request = async ({
    method, key = download.blobPath, query, headers, body, allowMissing = false, signal: callerSignal,
  }) => {
    if (callerSignal?.aborted) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_S3_ABORTED");
    const requestKey = pathStyle ? (key ? `${bucket}/${key}` : bucket) : key;
    const signed = signS3Request({ ...settings, origin, method, key: requestKey, query, headers, body });
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
    let response;
    let xml;
    try {
      response = await fetchImpl(signed.url, {
        method,
        body,
        headers: signed.headers,
        cache: "no-store",
        redirect: "error",
        signal,
      });
      if (method !== "HEAD") xml = await response.text();
    } catch (error) {
      if (callerSignal?.aborted) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_S3_ABORTED");
      const timedOut = timeout.aborted || error?.name === "TimeoutError";
      throw unavailableDownloadError(timedOut
        ? "DOWNLOAD_CLOUDFRONT_S3_TIMEOUT"
        : "DOWNLOAD_CLOUDFRONT_S3_NETWORK_ERROR");
    }
    if (allowMissing && response.status === 404) return null;
    if (response.status !== (method === "DELETE" ? 204 : 200)) {
      throw unavailableDownloadError(`DOWNLOAD_CLOUDFRONT_S3_HTTP_${response.status}`);
    }
    return { headers: response.headers, xml };
  };
  return { bucket, region, request };
};

const xmlFields = (xml, root) => {
  const content = xml.trim().replace(/^<\?xml [^?]*\?>\s*/, "");
  const match = new RegExp(`^<${root}(?:\\s+xmlns="[^"]+")?>([\\s\\S]*)</${root}>$`).exec(content);
  if (!match) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_S3_XML_INVALID");
  const fields = new Map();
  const tag = /\s*<([A-Za-z0-9]+)>([^<]*)<\/\1>\s*/y;
  while (tag.lastIndex < match[1].length) {
    const field = tag.exec(match[1]);
    if (!field || fields.has(field[1])) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_S3_XML_INVALID");
    fields.set(field[1], field[2].trim().replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
  }
  return fields;
};

export const hasPublicAccessBlock = (xml) => {
  const fields = xmlFields(xml, "PublicAccessBlockConfiguration");
  return ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"]
    .every((flag) => fields.get(flag)?.toLowerCase() === "true");
};

export const multipartUploadId = (xml) => {
  const id = xmlFields(xml, "InitiateMultipartUploadResult").get("UploadId");
  if (!id) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_S3_UPLOAD_ID_MISSING");
  return id;
};

export const completedUploadEtag = (xml) => {
  const etag = xmlFields(xml, "CompleteMultipartUploadResult").get("ETag");
  if (!etag) throw unavailableDownloadError("DOWNLOAD_CLOUDFRONT_S3_ETAG_MISSING");
  return etag;
};
