import { after } from "next/server";
import { runLegacyApiHandler } from "../../lib/nextApiAdapter";
import { logSafeError } from "../safeErrorLog.js";
import { recordCommerceResponseMetric } from "../supabase/commerceMetrics";

export const runBookingRoute = async ({ request, handler, methodOverride, route }) => {
  const startedAt = performance.now();
  const response = await runLegacyApiHandler({ request, handler, methodOverride });
  const metricResponse = response.clone();
  try {
    after(() => recordCommerceResponseMetric({
      route,
      durationMs: performance.now() - startedAt,
      statusCode: response.status,
      response: metricResponse,
    }));
  } catch (error) {
    logSafeError("Commerce metric scheduling failed", error);
  }
  return response;
};
