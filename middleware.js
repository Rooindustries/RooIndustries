import { NextResponse } from "next/server";
import Negotiator from "negotiator";
import markdownContent from "./src/lib/markdownContent";
import routes from "./src/lib/routes";

const { MARKDOWN_PATHS, MARKDOWN_VARY } = markdownContent;
const { PREBUILT_ROUTES } = routes;
const ASSET_EXTENSION = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|webm|mp4|css|js|map|txt|xml|webmanifest)$/;

export function middleware(req) {
  const { pathname } = req.nextUrl;

  if (process.env.SALES_PREVIEW_READ_ONLY === "1" && process.env.VERCEL_ENV !== "production") {
    const readableApi = /^\/api\/content\/[a-z-]+$/.test(pathname) || pathname === "/api/bookingAvailability";
    const errorReport = pathname === "/api/client-report" && req.method === "POST";
    if (!errorReport && (pathname.startsWith("/auth/") || !["GET", "HEAD"].includes(req.method) || (pathname.startsWith("/api/") && !readableApi))) {
      return NextResponse.json({ ok: false, error: "This preview does not create bookings or accept payments." }, { status: 503 });
    }
  }

  if (
    !pathname.startsWith("/api/")
  ) {
    const sensitiveKeys = new Set([
      "data",
      "email",
      "holdtoken",
      "orderid",
      "payment",
      "paymentaccesstoken",
      "paymentflow",
      "paymenttoken",
      "token",
    ]);
    const url = req.nextUrl.clone();
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (sensitiveKeys.has(String(key).toLowerCase())) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    if (changed) {
      const response = NextResponse.redirect(url, 307);
      response.headers.set("Vercel-CDN-Cache-Control", "no-store");
      return response;
    }
  }

  if (pathname.toLowerCase() === "/biosguide" && pathname !== "/BIOSGuide") {
    const url = req.nextUrl.clone();
    url.pathname = "/BIOSGuide";
    return NextResponse.redirect(url, 308);
  }

  if (pathname === "/referrals/Register") {
    const url = req.nextUrl.clone();
    url.pathname = "/referrals/register";
    return NextResponse.redirect(url, 308);
  }

  const lowerPath = pathname.toLowerCase();
  if (lowerPath === "/pricing" || lowerPath === "/pricing/") {
    return NextResponse.redirect(new URL(`/packages${req.nextUrl.search}`, req.url), 308);
  }

  if (lowerPath === "/heroes") {
    return NextResponse.redirect("https://pub-99f86e1f979a41369198297a22e49cef.r2.dev/RespawnablesHeroes.apk", {
      status: 307,
      headers: { "X-Robots-Tag": "noindex" },
    });
  }

  const headers = new Headers(req.headers);
  headers.delete("x-roo-missing-format");
  headers.set("x-roo-request-path", pathname);
  headers.set("x-roo-request-search", req.nextUrl.search);
  const isDocument = ["GET", "HEAD"].includes(req.method) &&
    !pathname.startsWith("/api/") &&
    !req.headers.has("rsc") &&
    !req.headers.has("next-router-state-tree") &&
    !req.headers.has("next-action");
  const servePage = () => {
    if (!PREBUILT_ROUTES.includes(pathname) || !["GET", "HEAD"].includes(req.method) ||
      [...req.nextUrl.searchParams.keys()].every((key) => key === "_rsc")) {
      return NextResponse.next({ request: { headers } });
    }
    const url = req.nextUrl.clone();
    url.search = "";
    for (const value of req.nextUrl.searchParams.getAll("_rsc")) url.searchParams.append("_rsc", value);
    return NextResponse.rewrite(url, { request: { headers } });
  };
  if (!isDocument) return servePage();
  if (!headers.get("user-agent")) headers.set("user-agent", "Mozilla/5.0");

  const negotiator = new Negotiator({ headers: { accept: req.headers.get("accept") ?? undefined } });
  if (MARKDOWN_PATHS.includes(pathname)) {
    const type = negotiator.mediaType(["text/html; charset=utf-8", "text/markdown; charset=utf-8"]);
    if (!type) {
      return new NextResponse(req.method === "HEAD" ? null : "Available representations: text/html, text/markdown.\n", {
        status: 406,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Vary": MARKDOWN_VARY,
          "Cache-Control": "no-store",
          "CDN-Cache-Control": "no-store",
          "Vercel-CDN-Cache-Control": "no-store",
        },
      });
    }
    if (type === "text/markdown; charset=utf-8") {
      const url = req.nextUrl.clone();
      url.pathname = "/markdown";
      url.search = "";
      url.searchParams.set("path", pathname);
      const response = NextResponse.rewrite(url, { request: { headers } });
      response.headers.set("Vary", MARKDOWN_VARY);
      response.headers.set("Vercel-CDN-Cache-Control", "no-store");
      return response;
    }
  }

  if (negotiator.mediaType(["text/markdown; charset=utf-8", "text/html; charset=utf-8"]) === "text/markdown; charset=utf-8") {
    headers.set("x-roo-missing-format", "markdown");
  }
  const response = servePage();
  if (!ASSET_EXTENSION.test(pathname)) {
    response.headers.set("Vary", MARKDOWN_VARY);
  }
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|ingest/).*)",
  ],
};
