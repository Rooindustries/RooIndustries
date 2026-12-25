import releaseHoldHandler from "../../../src/server/booking/releaseHold";
import { runBookingRoute } from "../../../src/server/booking/commerceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (request, methodOverride) =>
  runBookingRoute({ request, handler: releaseHoldHandler, methodOverride, route: "booking/release-hold" });

export const GET = (request) => handle(request, "GET");
export const POST = (request) => handle(request, "POST");
