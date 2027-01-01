import holdSlotHandler from "../../../src/server/booking/holdSlot";
import { runBookingRoute } from "../../../src/server/booking/commerceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (request, methodOverride) =>
  runBookingRoute({ request, handler: holdSlotHandler, methodOverride, route: "booking/hold" });

export const GET = (request) => handle(request, "GET");
export const POST = (request) => handle(request, "POST");
