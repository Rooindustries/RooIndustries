import { connection } from "next/server";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { fetchPublicContentEntry, PUBLIC_CONTENT_RESOURCES } from "@/src/server/content/publicContent";
import { contentErrorResponse, contentResponse, entityTag, PUBLIC_CONTENT_HEADERS } from "@/src/server/content/publicResponse";

export const runtime = "nodejs";
export const revalidate = 3600;
export const dynamicParams = false;

export const generateStaticParams = () =>
  PUBLIC_CONTENT_RESOURCES.filter((resource) => resource !== "package" && resource !== "upgrade-link").map((resource) => ({ resource }));

export async function GET(request, context) {
  const { resource } = await context.params;
  const entry = await fetchPublicContentEntry({ resource, searchParams: new URLSearchParams() }).catch((error) => ({ error }));
  if (entry.error || !entry.cacheable) {
    await connection();
    return entry.error ? contentErrorResponse(entry.error) : contentResponse(entry);
  }
  if (!workAsyncStorage.getStore().isStaticGeneration) return contentResponse(entry, request.headers.get("if-none-match"));
  const body = JSON.stringify({ ok: true, data: entry.data, revision: entry.revision });
  return new Response(body, { headers: { ...PUBLIC_CONTENT_HEADERS, "Cache-Control": `public, max-age=0, must-revalidate, s-maxage=${revalidate}`, ETag: entityTag(body) } });
}
