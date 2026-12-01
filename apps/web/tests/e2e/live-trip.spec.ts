// LIVE end-to-end trip with two real browsers (1 passenger, 1 driver) on the DEVELOPMENT project:
// book → driver online → accept → arrive → ride PIN → start → drive to destination → complete →
// cash confirmed → rating. GPS is mocked per browser and moved like a real drive.
// Temporary accounts; everything is removed afterwards.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const env = Object.fromEntries(
  readFileSync(join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
const tag = randomUUID().slice(0, 6);
const ids = { pax: "", drv: "" };
const PICKUP = { latitude: 6.3002, longitude: -10.7983, accuracy: 10 };   // Capitol Hill (passenger's GPS)

async function signIn(page: Page, email: string, next: string) {
  const { data: link } = await admin.auth.admin.generateLink({ type: "magiclink", email });
  await page.goto(`/auth/callback?token_hash=${link!.properties.hashed_token}&type=magiclink&next=${encodeURIComponent(next)}`);
}

/**
 * Move the driver's phone along a straight line at a realistic speed (~150 m per 4.5 s ≈ 120 km/h max),
 * pausing so the app uploads each fix. Faster jumps are rejected by the server as GPS spoofing.
 */
async function drive(ctx: BrowserContext, from: { lat: number; lng: number }, to: { lat: number; lng: number }) {
  const metres = Math.hypot((to.lat - from.lat) * 111_320, (to.lng - from.lng) * 111_320 * Math.cos((from.lat * Math.PI) / 180));
  const steps = Math.max(2, Math.ceil(metres / 150));
  for (let i = 1; i <= steps; i++) {
    const f = i / steps;
    await ctx.setGeolocation({ latitude: from.lat + (to.lat - from.lat) * f, longitude: from.lng + (to.lng - from.lng) * f, accuracy: 10 });
    await new Promise((r) => setTimeout(r, 4_500));
  }
}

test.setTimeout(420_000);
const SHOTS = process.env.SHOTS_DIR;   // optional: screenshots of both phones for a visual check
const snap = async (p: Page, name: string) => { if (SHOTS) { await p.waitForTimeout(1500); await p.screenshot({ path: `${SHOTS}/${name}.png` }); } };

test.afterAll(async () => {
  for (const uid of [ids.pax, ids.drv]) {
    if (!uid) continue;
    const { data: b } = await admin.from("bookings").select("id").or(`passenger_id.eq.${uid},driver_id.eq.${uid}`);
    const bids = (b ?? []).map((x) => x.id);
    if (bids.length) {
      for (const t of ["driver_earnings", "platform_commissions", "cash_reconciliation", "payments", "ratings"]) await admin.from(t).delete().in("booking_id", bids);
      await admin.from("bookings").delete().in("id", bids);
    }
  }
  if (ids.drv) {
    await admin.from("driver_documents").delete().eq("driver_id", ids.drv);
    await admin.from("drivers").update({ current_vehicle_id: null }).eq("id", ids.drv);
    await admin.from("vehicles").delete().eq("driver_id", ids.drv);
    await admin.from("driver_locations").delete().eq("driver_id", ids.drv);
    await admin.from("drivers").delete().eq("id", ids.drv);
  }
  for (const uid of [ids.pax, ids.drv]) if (uid) await admin.auth.admin.deleteUser(uid);
});

test("live trip: passenger books, driver completes, cash and rating", async ({ browser }) => {
  // --- accounts: one passenger, one fully approved driver with a car
  const p = await admin.auth.admin.createUser({ email: `live-p-${tag}@liberiaride.test`, email_confirm: true, user_metadata: { full_name: "Live Passenger" } });
  const d = await admin.auth.admin.createUser({ email: `live-d-${tag}@liberiaride.test`, email_confirm: true, user_metadata: { full_name: "Live Driver" } });
  if (p.error || d.error) throw p.error ?? d.error;
  ids.pax = p.data.user!.id; ids.drv = d.data.user!.id;
  const { data: car } = await admin.from("vehicle_categories").select("id").eq("code", "car").single();
  await admin.from("user_roles").insert({ user_id: ids.drv, role: "driver" });
  const { error: e1 } = await admin.from("drivers").insert({ id: ids.drv, status: "approved", licence_number: `LIVE-${tag}`, licence_expiry: "2030-01-01" });
  if (e1) throw e1;
  const { data: veh, error: e2 } = await admin.from("vehicles").insert({ driver_id: ids.drv, category_id: car!.id, make: "Toyota", model: "Corolla", color: "Silver", plate_number: `LV-${tag}`, status: "approved" }).select("id").single();
  if (e2) throw e2;
  await admin.from("drivers").update({ current_vehicle_id: veh!.id }).eq("id", ids.drv);
  await admin.from("driver_documents").insert(["driver_licence", "vehicle_registration"].map((t) => ({
    driver_id: ids.drv, doc_type: t, storage_path: `${ids.drv}/${t}.jpg`, mime_type: "image/jpeg", status: "approved", expires_at: "2030-01-01" })));
  const destPt = { lat: 6.291356, lng: -10.777315 };   // Sinkor (landmark list), ~2.5 km from the pickup

  // --- driver goes online ~1 km away
  const dCtx = await browser.newContext({ geolocation: { latitude: 6.3080, longitude: -10.7930, accuracy: 10 }, permissions: ["geolocation"], viewport: { width: 400, height: 860 } });
  const dp = await dCtx.newPage();
  await signIn(dp, `live-d-${tag}@liberiaride.test`, "/driver");
  await dp.getByRole("button", { name: "Go online" }).click();
  await expect(dp.getByText("Waiting for ride requests…")).toBeVisible({ timeout: 30_000 });

  // --- passenger books a Car to Sinkor
  const pCtx = await browser.newContext({ geolocation: PICKUP, permissions: ["geolocation"], viewport: { width: 400, height: 860 } });
  const pp = await pCtx.newPage();
  await signIn(pp, `live-p-${tag}@liberiaride.test`, "/passenger");
  await expect(pp.getByRole("button", { name: /Your current location|near |Near |Road|Street/ }).first()).toBeVisible({ timeout: 20_000 });
  await pp.getByRole("button", { name: "Where to?" }).click();
  await pp.getByLabel("Search location").pressSequentially("Sinkor", { delay: 50 });
  await pp.getByRole("heading", { name: "Suggestions" }).locator("..").getByRole("button", { name: /^Sinkor/ }).first().click();
  await pp.getByRole("button", { name: "See prices" }).click();
  const carOption = pp.getByRole("radio", { name: /Cab/ });
  await expect(carOption).toContainText("US$", { timeout: 30_000 });
  await carOption.click();
  await pp.getByRole("button", { name: /^Confirm Cab/ }).click();
  await expect(pp).toHaveURL(/\/passenger\/trip\//, { timeout: 20_000 });
  const bookingId = pp.url().split("/").pop()!;
  const { data: quoted } = await admin.from("bookings").select("estimated_fare_minor").eq("id", bookingId).single();

  // --- driver gets the request (sound/vibration are not observable here) and accepts
  await expect(dp.getByRole("button", { name: "Accept" })).toBeVisible({ timeout: 30_000 });
  await dp.getByRole("button", { name: "Accept" }).click();
  await expect(pp.getByRole("heading", { name: /Driver assigned|Driver on the way/ })).toBeVisible({ timeout: 30_000 });
  await expect(pp.getByText(`LV-${tag}`)).toBeVisible();

  // --- drive to the pickup and arrive
  await dp.getByRole("button", { name: "Start driving to pickup" }).click();
  await snap(pp, "live-1-passenger-driver-coming"); await snap(dp, "live-1-driver-to-pickup");
  await drive(dCtx, { lat: 6.3080, lng: -10.7930 }, { lat: PICKUP.latitude, lng: PICKUP.longitude });
  await dp.getByRole("button", { name: "I have arrived" }).click();
  await expect(dp.getByRole("alert").filter({ hasText: /\S/ })).toHaveCount(0);   // no error such as "you are … m from the pickup point" (the empty one is the route announcer)
  await expect(pp.getByRole("heading", { name: "Driver has arrived" })).toBeVisible({ timeout: 30_000 });

  // --- passenger tells the driver the PIN; a wrong PIN is refused first
  const pinEl = pp.getByLabel(/^Ride PIN \d/);
  await expect(pinEl).toBeVisible({ timeout: 15_000 });
  const pin = (await pinEl.textContent())!.trim();
  const wrong = pin === "0000" ? "1111" : "0000";
  await dp.getByLabel(/Ask for their 4-digit ride PIN/).fill(wrong);
  await dp.getByRole("button", { name: "Start trip" }).click();
  await expect(dp.getByText(/Wrong PIN\. 4 tries left/)).toBeVisible({ timeout: 15_000 });
  await dp.getByLabel(/Ask for their 4-digit ride PIN/).fill(pin);
  await dp.getByRole("button", { name: "Start trip" }).click();
  await expect(pp.getByRole("heading", { name: "On trip" })).toBeVisible({ timeout: 30_000 });
  await snap(pp, "live-2-passenger-on-trip"); await snap(dp, "live-2-driver-on-trip");

  // --- drive to the destination (GPS track uploaded), complete
  await drive(dCtx, { lat: PICKUP.latitude, lng: PICKUP.longitude }, destPt);
  await dp.getByRole("button", { name: "Complete trip" }).click();
  await expect(dp.getByText(/Trip complete/)).toBeVisible({ timeout: 30_000 });

  // --- upfront price held; driver confirms cash
  const { data: done } = await admin.from("bookings").select("status, final_fare_minor").eq("id", bookingId).single();
  expect(done!.status).toBe("COMPLETED");
  expect(done!.final_fare_minor).toBe(quoted!.estimated_fare_minor);
  await dp.getByLabel("Cash received").fill((done!.final_fare_minor / 100).toFixed(2));
  await dp.getByRole("button", { name: "Confirm" }).click();
  await expect(dp.getByText("Waiting for ride requests…")).toBeVisible({ timeout: 30_000 });

  // --- passenger sees the paid receipt and rates
  await expect(pp.getByText("Receipt")).toBeVisible({ timeout: 30_000 });
  await expect(pp.getByText(/cash · paid/)).toBeVisible({ timeout: 30_000 });
  await pp.getByRole("radio", { name: "5 stars" }).click();
  await pp.getByRole("button", { name: "Submit rating" }).click();
  await expect(pp.getByText("Thanks for your feedback!")).toBeVisible({ timeout: 15_000 });

  const [{ data: trip }, { data: earn }, { data: pay }, { data: rate }] = await Promise.all([
    admin.from("trips").select("distance_source, tracked_distance_m").eq("booking_id", bookingId).single(),
    admin.from("driver_earnings").select("gross_minor, commission_minor, net_minor").eq("booking_id", bookingId).single(),
    admin.from("payments").select("status").eq("booking_id", bookingId).eq("idempotency_key", `fare:${bookingId}`).single(),
    admin.from("ratings").select("score").eq("booking_id", bookingId).single(),
  ]);
  // QLS driver-distance: exactly the 3 checks (accepted, ~1 km away, arrived), each answered once.
  const { data: checks } = await admin.from("trip_distance_checks").select("stage, qls_km, postgis_m, error_code, route_distance_m, route_duration_s, route_polyline").eq("booking_id", bookingId).order("created_at");
  console.log("LIVE TRIP", JSON.stringify({ fare: done!.final_fare_minor, trip, earn, pay, rate, checks: (checks ?? []).map(({ route_polyline, ...c }) => ({ ...c, polyline_chars: route_polyline?.length ?? 0 })) }));
  // The driver accepted ~0.9 km away, so "approaching" is skipped (it would repeat "accepted").
  expect((checks ?? []).map((c) => c.stage).sort()).toEqual(["accepted", "arrived"]);
  for (const c of checks ?? []) expect(c.qls_km, `QLS answered ${c.stage} (${c.error_code ?? ""})`).not.toBeNull();
  const acc = (checks ?? []).find((c) => c.stage === "accepted")!;
  expect(acc.route_polyline, "road route for the blue line").toBeTruthy();
  expect(acc.route_duration_s).toBeGreaterThan(0);
  expect(trip!.distance_source).toBe("upfront");
  expect(trip!.tracked_distance_m).toBeGreaterThan(1000);   // the drive was recorded
  expect(pay!.status).toBe("succeeded");
  expect(rate!.score).toBe(5);
});
