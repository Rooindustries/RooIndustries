import { answerContentRequest } from "@/src/server/content/publicResponse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request) => answerContentRequest(request, "upgrade-link");
