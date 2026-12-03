import { createHash } from "node:crypto";
import { fetchPublicContentEntry, PUBLIC_CONTENT_CACHE_TAG } from "./publicContent.js";

const PUBLIC_BROWSER_CACHE = "public, max-age=0, must-revalidate, s-maxage=60";
const PUBLIC_VERCEL_CACHE = "public, max-age=86400, stale-while-revalidate=31536000";
const ERROR_CACHE = "no-store, max-age=0";
export const PUBLIC_CONTENT_HEADERS = {
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
  "X-Roo-Content-Backend": "supabase",
};

export const entityTag = (body) => `"${createHash("sha256").update(body).digest("base64url")}"`;

const matchesEntityTag = (header, tag) =>
  String(header || "")
    .split(",")
    .map((value) => value.trim().replace(/^W\//, ""))
    .some((value) => value === "*" || value === tag);

export const contentResponse = ({ data, revision, cacheable }, ifNoneMatch) => {
  const body = JSON.stringify({ ok: true, data, revision });
  if (!cacheable) {
    return new Response(body, { status: 200, headers: { ...PUBLIC_CONTENT_HEADERS, "Cache-Control": ERROR_CACHE } });
  }
  const tag = entityTag(body);
  const headers = {
    ...PUBLIC_CONTENT_HEADERS,
    "Cache-Control": PUBLIC_BROWSER_CACHE,
    "Vercel-CDN-Cache-Control": PUBLIC_VERCEL_CACHE,
    "Vercel-Cache-Tag": PUBLIC_CONTENT_CACHE_TAG,
    ETag: tag,
  };
  if (matchesEntityTag(ifNoneMatch, tag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
};

export const contentErrorResponse = (error) => {
  const requestedStatus = Number(error?.status || error?.statusCode || 0);
  const status = [400, 404].includes(requestedStatus) ? requestedStatus : 503;
  return Response.json(
    {
      ok: false,
      error:
        status === 404
          ? error.message
          : status === 400
            ? "Invalid content request."
            : "Public content is temporarily unavailable.",
    },
    { status, headers: { "Cache-Control": ERROR_CACHE } }
  );
};

export const answerContentRequest = async (request, resource) => {
  try {
    const entry = await fetchPublicContentEntry({ resource, searchParams: new URL(request.url).searchParams });
    return contentResponse(entry, request.headers.get("if-none-match"));
  } catch (error) {
    return contentErrorResponse(error);
  }
};
