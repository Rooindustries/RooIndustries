import { logSafeError } from "@/src/server/safeErrorLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request) {
  if (new URL(request.url).searchParams.has("handled")) {
    logSafeError("Fixture payment handled", new Error("Fixture private payment message"));
    return Response.json({ error: "Unexpected server error." }, { status: 500 });
  }
  throw new Error("Fixture payment uncaught");
}
