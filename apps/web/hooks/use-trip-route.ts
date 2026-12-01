"use client";
import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";

export interface ApproachRoute { polyline: string | null; distance_m: number; duration_s: number }

const APPROACH = new Set(["DRIVER_ASSIGNED", "DRIVER_ARRIVING", "DRIVER_ARRIVED"]);

/**
 * The road route the driver takes to the pickup, recorded once when they accept (QLS directions).
 * Shared by the passenger and driver screens. Retries every 15 s until it exists (it is fetched
 * right after acceptance); nothing outside the approach.
 */
export function useApproachRoute(bookingId: string | null | undefined, status: string | null | undefined) {
  const [route, setRoute] = useState<ApproachRoute | null>(null);
  const active = Boolean(bookingId && status && APPROACH.has(status));
  useEffect(() => {
    if (!active || !bookingId) { setRoute(null); return; }
    let stop = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const { data } = await createClient().rpc("get_approach_route", { p_booking_id: bookingId });
      if (stop) return;
      if (data) setRoute(data as unknown as ApproachRoute);
      else timer = setTimeout(load, tries++ < 3 ? 3_000 : 15_000);   // it is usually ready within seconds
    };
    void load();
    return () => { stop = true; clearTimeout(timer); };
  }, [active, bookingId]);
  return active ? route : null;
}

type Pt = { lat: number; lng: number };

/**
 * What the blue line shows on a trip map:
 *  - driver on the way: the road route to the pickup (straight line until it is known);
 *  - on the trip: the route pickup → destination;
 *  - otherwise: the planned route.
 */
export function tripLine(status: string, driver: Pt | null, pickup: Pt, approach: ApproachRoute | null, tripPolyline: string | null) {
  if (APPROACH.has(status)) {
    if (approach?.polyline) return { routePolyline: approach.polyline, routePath: null };
    return { routePolyline: null, routePath: driver ? ([[driver.lng, driver.lat], [pickup.lng, pickup.lat]] as [number, number][]) : null };
  }
  return { routePolyline: tripPolyline, routePath: null };
}

/** Map padding that keeps the route visible above a bottom panel (measured, so it follows the panel's height). */
export function useSheetPadding<T extends HTMLElement>(top = 70) {
  const ref = useRef<T>(null);
  const [h, setH] = useState(260);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, padding: { top, bottom: h + 24, left: 48, right: 48 } };
}
