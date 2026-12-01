import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { qls } from "@/lib/qls";
import { fail, json, qlsBudgetExceeded, requireApiUser } from "@/lib/api";

const Body = z.object({
  bookingId: z.string().uuid(),
  stage: z.enum(["accepted", "approaching", "arrived"]),
});

/**
 * QLS calls while the driver comes to the pickup, at most three per ride:
 *   accepted    → directions driver → pickup (road route for the blue line, distance, time)
 *   approaching → driver-distance (~1 km away; skipped if the driver accepted from close by)
 *   arrived     → driver-distance
 * The database decides whether this stage is due and supplies both points from its own
 * records — the phone only says "check now". A stage is claimed before QLS is called, so it
 * is never paid for twice, even if the phone retries.
 */
export async function POST(request: Request) {
  const auth = await requireApiUser();
  if ("response" in auth) return auth.response;
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail(400, "Bad request.");
  const { bookingId, stage } = parsed.data;

  const providers = qls(auth.userId);
  if (!providers.configured) return json({ skipped: "not_configured" });
  if (await qlsBudgetExceeded(auth.userId)) return json({ skipped: "budget" });

  const supabase = await createClient();
  const { data: claim, error } = await supabase.rpc("claim_distance_check", { p_booking_id: bookingId, p_stage: stage });
  if (error) return fail(404, "Ride not found.");
  const c = claim as { claimed: boolean; reason?: string; target?: "pickup" | "dropoff"; driver?: { lat: number; lng: number }; stop?: { lat: number; lng: number } };
  if (!c.claimed) return json({ skipped: c.reason });

  const admin = createAdminClient();
  try {
    if (stage === "accepted") {
      // First check of the ride: the road route driver → pickup (QLS directions), so both apps can draw it.
      const route = await providers.routing.directions(c.driver!, c.stop!);
      if (!route) throw Object.assign(new Error("no route"), { code: "no_route" });
      await admin.rpc("record_approach_route", {
        p_booking_id: bookingId, p_polyline: route.polyline ?? null,
        p_distance_m: Math.round(route.distanceMeters), p_duration_s: Math.round(route.durationSeconds),
      });
      return json({ kilometers: route.distanceMeters / 1000, durationSeconds: route.durationSeconds });
    }
    const d = await providers.location.driverDistance(c.driver!, c.stop!, c.target!);
    await admin.rpc("record_distance_check", { p_booking_id: bookingId, p_stage: stage, p_km: d.kilometers, p_error: null });
    return json({ kilometers: d.kilometers });
  } catch (err) {
    const code = (err as { code?: string }).code ?? "error";
    await admin.rpc("record_distance_check", { p_booking_id: bookingId, p_stage: stage, p_km: null, p_error: code });
    return json({ skipped: "qls_error" });
  }
}
