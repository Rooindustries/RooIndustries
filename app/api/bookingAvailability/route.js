import bookingAvailabilityHandler from "../../../src/server/booking/availability";
import { runBookingRoute } from "../../../src/server/booking/commerceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (request, methodOverride) =>
  runBookingRoute({ request, handler: bookingAvailabilityHandler, methodOverride, route: "booking/availability" });

export const GET = (request) => handle(request, "GET");
