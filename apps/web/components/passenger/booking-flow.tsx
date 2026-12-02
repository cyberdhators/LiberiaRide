"use client";
import { CategoryIcon } from "@/components/category-icon";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Banknote, CalendarClock, ChevronDown, Clock, Hand, History, LocateFixed, Plus, Search, Smartphone, Tag, UserRound, Users, X, Zap } from "lucide-react";
import { bidWindow, newIdempotencyKey, normalizePhone, parseMajor } from "@liberia-ride/shared";
import { formatDistance, formatDuration } from "@liberia-ride/geospatial";
import { createClient } from "@/lib/supabase/client";
import { userMessage } from "@/lib/errors";
import { cn, money } from "@/lib/utils";
import { getCurrentFix } from "@/hooks/use-geolocation";
import { reverseLabel } from "@/lib/geo-client";
import { Map, type MapApi, type MapMarker } from "@/components/map";
import { Alert, Badge, Button, Input, Spinner } from "@/components/ui";
import { LocationSearch, savedIcon } from "./location-search";

export interface Category { code: string; name: string; description: string | null; seats: number }
export interface SavedPlace {
  id: string; kind: "saved" | "recent"; label: string; address_text: string; qls_code: string | null;
  lat: number; lng: number; last_used_at: string;
}
export interface Place { lat: number; lng: number; address: string; qlsRef: string | null; source: string }

type PaymentMethod = "cash" | "orange_money" | "mtn_momo";
type Currency = "USD" | "LRD";
type FieldId = "pickup" | "dropoff" | `stop-${number}`;

interface Estimate {
  category: string; estimateId?: string; currency?: string; totalMinor?: string; subtotalMinor?: string;
  discountMinor?: string; distanceM?: number; durationS?: number; routeSource?: string; expiresAt?: string; error?: string;
  surgeMultiplier?: number;
}

const PAYMENT_LABEL: Record<PaymentMethod, string> = { cash: "Cash", orange_money: "Orange Money", mtn_momo: "MTN MoMo" };

export function BookingFlow({ categories, savedPlaces, defaultPayment, defaultCurrency, maxStops, bidding }: {
  categories: Category[]; savedPlaces: SavedPlace[]; defaultPayment: PaymentMethod; defaultCurrency: Currency;
  maxStops: number; bidding: Record<string, { min: number; max: number }>;
}) {
  const router = useRouter();
  const [pickup, setPickup] = useState<Place | null>(null);
  const [dropoff, setDropoff] = useState<Place | null>(null);
  const [stops, setStops] = useState<(Place | null)[]>([]);
  const [searching, setSearching] = useState<FieldId | null>(null);
  const [mapPicking, setMapPicking] = useState<FieldId | null>(null);
  const [locating, setLocating] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [nearby, setNearby] = useState<number | null>(null);

  const [currency, setCurrency] = useState<Currency>(defaultCurrency);
  // Unpaid cancellation fees are added to the next fare in the same currency — say so before confirming.
  const [fees, setFees] = useState<Record<string, number>>({});
  useEffect(() => {
    void createClient().rpc("my_outstanding_fees").then(({ data }) => setFees((data ?? {}) as Record<string, number>));
  }, []);
  const [payment, setPayment] = useState<PaymentMethod>(defaultPayment);
  const [coupon, setCoupon] = useState("");
  const [estimates, setEstimates] = useState<Estimate[] | null>(null);
  const [routePolyline, setRoutePolyline] = useState<string | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateNotice, setEstimateNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>(categories[0]?.code ?? "car");
  const [offer, setOffer] = useState("");
  const [booking, setBooking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showOffer, setShowOffer] = useState(false);
  const [showCoupon, setShowCoupon] = useState(false);
  // "Later": a scheduled ride (price locked now). "For someone else": rider name + phone.
  const [when, setWhen] = useState<"now" | "later">("now");
  const [laterAt, setLaterAt] = useState("");
  const [forOther, setForOther] = useState(false);
  const [rider, setRider] = useState({ name: "", phone: "" });
  const [rewardCodes, setRewardCodes] = useState<string[]>([]);
  const [upcoming, setUpcoming] = useState<{ id: string; scheduled_for: string; dropoff_address: string }[]>([]);
  useEffect(() => {
    void createClient().rpc("my_scheduled_rides").then(({ data }) => setUpcoming((data ?? []) as typeof upcoming));
    void createClient().rpc("my_referral").then(({ data }) =>
      setRewardCodes(((data as { coupons?: { code: string; used: boolean }[] } | null)?.coupons ?? []).filter((c) => !c.used).map((c) => c.code)));
  }, []);
  // One key per booking intent: retries of the same tap reuse it, so no duplicates.
  const idemKey = useRef<string | null>(null);
  const mapApi = useRef<MapApi | null>(null);

  // The map keeps markers clear of the bottom sheet, whatever its current height.
  const sheetRef = useRef<HTMLElement>(null);
  const [sheetH, setSheetH] = useState(260);
  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSheetH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const mapPadding = useMemo(() => ({ top: 70, bottom: sheetH + 24, left: 56, right: 56 }), [sheetH]);

  /**
   * Coordinates -> place. Our landmark aliases first (server); otherwise the street/landmark names the
   * map is already showing, so passengers and drivers see "Camp Johnson Road, near Temple of Justice"
   * instead of raw coordinates. Neither costs a QLS credit.
   */
  const describe = useCallback(async (lat: number, lng: number, apply: (p: Place) => void, fallback?: string) => {
    const base = await reverseLabel(lat, lng);
    if (base.source !== "pin") return apply(base);
    apply(fallback ? { ...base, address: fallback } : base);
    const name = await mapApi.current?.labelAt(lat, lng);
    if (name) apply({ ...base, address: name, source: "map_label" });
  }, []);

  const locateMe = useCallback(async (): Promise<string | null> => {
    setLocating(true);
    setGpsError(null);
    try {
      const fix = await getCurrentFix({ allowLastKnown: true });
      setSearching(null);
      // Show the pickup straight away; the place name follows when the lookup answers.
      setPickup({ lat: fix.lat, lng: fix.lng, address: "Your current location", qlsRef: null, source: "pin" });
      setLocating(false);
      await describe(fix.lat, fix.lng, (p) => setPickup((cur) =>
        // Ignore a late label if the passenger has already moved the pickup elsewhere.
        cur && (cur.lat !== p.lat || cur.lng !== p.lng) ? cur : p), "Your current location");
      return null;
    } catch (e) {
      setGpsError((e as Error).message);
      return (e as Error).message;
    } finally {
      setLocating(false);
    }
  }, [describe]);

  // Try GPS once on arrival for a map-first start.
  useEffect(() => { void locateMe(); }, [locateMe]);

  useEffect(() => {
    if (!pickup) return;
    void createClient().rpc("nearby_driver_count", { p_lat: pickup.lat, p_lng: pickup.lng, p_category_code: null })
      .then(({ data }) => setNearby(typeof data === "number" ? data : null));
  }, [pickup]);

  const setField = (field: FieldId, place: Place) => {
    if (field === "pickup") setPickup(place);
    else if (field === "dropoff") setDropoff(place);
    else {
      const i = Number(field.split("-")[1]);
      setStops((s) => s.map((x, j) => (j === i ? place : x)));
    }
  };

  // Any change to the route invalidates prices and the booking intent.
  const tripKey = JSON.stringify([pickup && [pickup.lat, pickup.lng], dropoff && [dropoff.lat, dropoff.lng], stops.map((s) => s && [s.lat, s.lng])]);
  useEffect(() => {
    setEstimates(null);
    setRoutePolyline(null);
    idemKey.current = null;
  }, [tripKey]);

  const readyToPrice = pickup && dropoff && stops.every(Boolean);

  // Prices appear by themselves once pickup and destination are set (no extra tap).
  useEffect(() => {
    if (!readyToPrice) return;
    const t = setTimeout(() => void priceTrip(), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripKey, Boolean(readyToPrice)]);

  // Switching currency on the prices step re-quotes in place.
  const pricedCurrency = useRef(currency);
  useEffect(() => {
    if (estimates && pricedCurrency.current !== currency) void priceTrip();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currency]);

  async function priceTrip() {
    if (!pickup || !dropoff) return;
    setEstimating(true);
    setError(null);
    setEstimateNotice(null);
    try {
      const res = await fetch("/api/fares/estimate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pickup: { lat: pickup.lat, lng: pickup.lng, address: pickup.address, qlsRef: pickup.qlsRef },
          dropoff: { lat: dropoff.lat, lng: dropoff.lng, address: dropoff.address, qlsRef: dropoff.qlsRef },
          stops: (stops.filter(Boolean) as Place[]).map((s) => ({ lat: s.lat, lng: s.lng, address: s.address, qlsRef: s.qlsRef })),
          categories: categories.map((c) => c.code),
          currency,
          coupon: coupon.trim() || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error?.message ?? "Could not get prices.");
      pricedCurrency.current = currency;
      idemKey.current = null;
      setEstimates(body.estimates);
      setRoutePolyline(body.route?.polyline ?? null);
      setEstimateNotice(body.notice ?? null);
      const firstOk = (body.estimates as Estimate[]).find((e) => !e.error);
      if (firstOk && (body.estimates as Estimate[]).find((e) => e.category === selected)?.error) setSelected(firstOk.category);
      if ((body.estimates as Estimate[]).every((e) => e.error)) setError((body.estimates as Estimate[])[0]?.error ?? "No ride options available.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setEstimating(false);
    }
  }

  const chosen = estimates?.find((e) => e.category === selected && !e.error);
  const feeDue = fees[chosen?.currency ?? currency] ?? 0;
  const bidRange = bidding[`${selected}:${currency}`];
  const bidBounds = chosen?.totalMinor && bidRange ? bidWindow(BigInt(chosen.totalMinor), bidRange.min, bidRange.max) : null;

  async function confirm() {
    if (!chosen?.estimateId) return;
    setError(null);
    let offerMinor: string | null = null;
    if (offer.trim() && bidBounds) {
      try {
        const m = parseMajor(offer, currency).minor;
        if (m < bidBounds.min || m > bidBounds.max) {
          setError(`Your offer must be between ${money(bidBounds.min, currency)} and ${money(bidBounds.max, currency)}.`);
          return;
        }
        offerMinor = m.toString();
      } catch {
        setError("Enter your offer as a number, e.g. 6.50.");
        return;
      }
    }
    let scheduledFor: string | null = null;
    if (when === "later") {
      const t = laterAt ? new Date(laterAt) : null;
      if (!t || Number.isNaN(t.getTime())) { setError("Choose the pickup date and time."); return; }
      scheduledFor = t.toISOString();
    }
    let riderPhone: string | null = null;
    if (forOther) {
      riderPhone = normalizePhone(rider.phone);
      if (rider.name.trim().length < 2) { setError("Enter the name of the person riding."); return; }
      if (!riderPhone) { setError("Enter the rider's phone number, e.g. 077 012 3456."); return; }
    }
    const twoStep = Boolean(scheduledFor || forOther);
    idemKey.current ??= newIdempotencyKey();
    setBooking(true);
    const supabase = createClient();
    const { data, error: rpcError } = await supabase.rpc("create_booking", {
      p_estimate_id: chosen.estimateId,
      p_payment_method: payment,
      p_idempotency_key: idemKey.current,
      p_confirm: !twoStep,
      p_passenger_offer_minor: offerMinor,
      p_note: null,
    });
    if (!rpcError && twoStep) {
      // Rider and/or time are set before a driver is searched for, then the booking is released.
      const id = (data as { id: string }).id;
      const steps: PromiseLike<{ error: { message?: string; code?: string } | null }>[] = [];
      if (forOther) steps.push(supabase.rpc("set_booking_rider", { p_booking_id: id, p_name: rider.name.trim(), p_phone: riderPhone }));
      for (const step of steps) {
        const { error } = await step;
        if (error) { setBooking(false); setError(userMessage(error)); return; }
      }
      const { error: finalError } = scheduledFor
        ? await supabase.rpc("schedule_booking", { p_booking_id: id, p_at: scheduledFor })
        : await supabase.rpc("confirm_booking", { p_booking_id: id });
      if (finalError) {
        setBooking(false);
        setError(userMessage(finalError));
        await supabase.rpc("passenger_cancel_booking", { p_booking_id: id, p_reason: "booking_not_completed" });
        idemKey.current = null;
        void priceTrip();
        return;
      }
    }
    if (rpcError) {
      setBooking(false);
      if (/expired/i.test(rpcError.message)) {
        setError("Prices were refreshed because the quote expired. Please confirm again.");
        idemKey.current = null;
        void priceTrip();
        return;
      }
      setError(userMessage(rpcError, "Could not book this ride."));
      return;
    }
    // Remember recent places (best effort).
    void supabase.rpc("save_location", { p_kind: "recent", p_label: dropoff!.address.slice(0, 60), p_address: dropoff!.address, p_lat: dropoff!.lat, p_lng: dropoff!.lng, p_qls_code: dropoff!.qlsRef });
    router.push(`/passenger/trip/${(data as { id: string }).id}`);
  }

  const markers: MapMarker[] = useMemo(() => {
    const m: MapMarker[] = [];
    if (pickup) m.push({ id: "pickup", kind: "pickup", lat: pickup.lat, lng: pickup.lng, label: "Pickup" });
    stops.forEach((s, i) => s && m.push({ id: `stop-${i}`, kind: "stop", lat: s.lat, lng: s.lng, label: `Stop ${i + 1}` }));
    if (dropoff) m.push({ id: "dropoff", kind: "dropoff", lat: dropoff.lat, lng: dropoff.lng, label: "Destination" });
    return m;
  }, [pickup, dropoff, stops]);

  // One-tap destinations: saved places first, then recent ones.
  const quick = useMemo(() => {
    const seen = new Set<string>();
    return [...savedPlaces.filter((p) => p.kind === "saved"), ...savedPlaces.filter((p) => p.kind === "recent")]
      .filter((p) => { const k = p.address_text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 3);
  }, [savedPlaces]);

  const fieldTitle = (f: FieldId) => (f === "pickup" ? "Pickup" : f === "dropoff" ? "Where to?" : `Stop ${Number(f.split("-")[1]) + 1}`);

  return (
    <div className="relative h-[calc(100dvh-64px)] overflow-hidden">
      <div className="absolute inset-0">
        <Map
          markers={markers}
          routePolyline={routePolyline}
          draggable={["pickup"]}
          padding={mapPadding}
          onReady={(api) => { mapApi.current = api; }}
          onMarkerDragEnd={(_id, p) => void describe(p.lat, p.lng, setPickup)}
          onMapClick={(p) => {
            if (!mapPicking) return;
            const field = mapPicking;
            setMapPicking(null);
            void describe(p.lat, p.lng, (place) => setField(field, place));
          }}
        />
      </div>

      {mapPicking && (
        <div className="absolute inset-x-3 top-3 z-20">
          <Alert tone="info" className="flex items-center justify-between shadow">
            <span>Tap the map to set <strong>{fieldTitle(mapPicking).toLowerCase()}</strong>.</span>
            <button className="underline" onClick={() => setMapPicking(null)}>Cancel</button>
          </Alert>
        </div>
      )}

      {pickup && !mapPicking && (
        <button onClick={() => void locateMe()} aria-label="Use my current location as pickup" style={{ bottom: sheetH + 12 }}
          className="surface absolute right-3 z-10 grid h-11 w-11 place-items-center rounded-full shadow-lg">
          {locating ? <Spinner className="h-5 w-5" /> : <LocateFixed className="h-5 w-5 text-brand-600" />}
        </button>
      )}

      {/* Bottom sheet */}
      <section ref={sheetRef} className="surface absolute inset-x-0 bottom-0 z-10 max-h-[62%] overflow-y-auto rounded-t-3xl p-4 pt-3 shadow-[var(--shadow-sheet)]" aria-label="Plan your ride">
        <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-[var(--line)]" aria-hidden />

        {!estimates ? (
          <>
            <h1 className="mb-3 text-2xl font-bold tracking-tight">Where to?</h1>
            {/* Route card: pickup, stops and destination joined by a line. */}
            <div className="surface-muted relative rounded-2xl p-1">
              <span className="absolute bottom-7 left-[22px] top-7 w-0.5 bg-[var(--line)]" aria-hidden />
              <LocationButton dot="pickup" value={pickup?.address}
                placeholder={locating ? "Finding your location…" : "Pickup location"} onClick={() => setSearching("pickup")} />
              {stops.map((s, i) => (
                <div key={i} className="flex items-center">
                  <div className="min-w-0 flex-1">
                    <LocationButton dot="stop" value={s?.address} placeholder={`Stop ${i + 1}`} onClick={() => setSearching(`stop-${i}`)} />
                  </div>
                  <button className="text-muted grid h-11 w-11 place-items-center rounded-xl" aria-label={`Remove stop ${i + 1}`}
                    onClick={() => setStops((x) => x.filter((_, j) => j !== i))}>
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ))}
              <LocationButton dot="dropoff" value={dropoff?.address} placeholder="Where to?" onClick={() => setSearching("dropoff")} emphasis />
            </div>

            <div className="mt-2 flex items-center justify-between px-1 text-sm">
              {stops.length < maxStops ? (
                <button className="flex items-center gap-1 font-medium text-[var(--ink-muted)]" onClick={() => setStops((s) => [...s, null])}>
                  <Plus className="h-4 w-4" /> Add stop
                </button>
              ) : <span />}
              {nearby !== null && pickup && (
                <span className={cn("flex items-center gap-1.5 text-xs font-medium", nearby === 0 ? "text-warn-500" : "text-ok-500")}>
                  <span className="h-2 w-2 rounded-full bg-current" aria-hidden />
                  {nearby === 0 ? "No drivers nearby" : `${nearby} driver${nearby === 1 ? "" : "s"} nearby`}
                </span>
              )}
            </div>

            {!dropoff && quick.length > 0 && (
              <ul className="mt-2 divide-y divide-[var(--line)]" aria-label="Recent and saved places">
                {quick.map((p) => (
                  <li key={p.id}>
                    <button className="flex w-full items-center gap-3 py-3 text-left"
                      onClick={() => setDropoff({ lat: p.lat, lng: p.lng, address: p.address_text, qlsRef: p.qls_code, source: "saved" })}>
                      <span className="surface-muted grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ink-muted)]">
                        {p.kind === "saved" ? savedIcon(p.label) : <History className="h-4 w-4" />}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{p.kind === "saved" ? p.label : p.address_text}</span>
                        {p.kind === "saved" && <span className="text-muted block truncate text-xs">{p.address_text}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {gpsError && !pickup && <Alert tone="warn" className="mt-3">{gpsError} Search or choose on the map.</Alert>}
            {upcoming.length > 0 && (
              <a href="/passenger/trips" className="mt-3 flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-sm">
                <CalendarClock className="h-4 w-4 text-brand-600" aria-hidden />
                <span className="flex-1 truncate">Upcoming: {new Date(upcoming[0]!.scheduled_for).toLocaleString("en-LR", { weekday: "short", hour: "2-digit", minute: "2-digit" })} → {upcoming[0]!.dropoff_address}</span>
                {upcoming.length > 1 && <span className="text-muted text-xs">+{upcoming.length - 1}</span>}
              </a>
            )}

            {error && <Alert tone="danger" className="mt-3">{error}</Alert>}
            {readyToPrice && (
              <Button size="lg" className="mt-4 w-full" loading={estimating} onClick={priceTrip}>
                {estimating ? "Getting prices…" : "See prices"}
              </Button>
            )}
          </>
        ) : (
          <>
            <div className="mb-2 flex items-center gap-2">
              <button onClick={() => setEstimates(null)} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg hover:bg-[var(--surface-muted)]" aria-label="Back">
                <ArrowLeft className="h-5 w-5" />
              </button>
              <div className="min-w-0 flex-1 text-sm">
                <p className="truncate font-medium">{dropoff?.address}</p>
                {chosen?.distanceM !== undefined && (
                  <p className="text-muted text-xs">
                    {formatDistance(chosen.distanceM)} · ~{formatDuration(chosen.durationS ?? 0)}
                    {chosen.routeSource === "geodesic_fallback" && " · approximate"} · upfront price
                  </p>
                )}
              </div>
              <div className="surface-muted grid shrink-0 grid-cols-2 rounded-lg p-0.5 text-xs font-semibold" role="radiogroup" aria-label="Currency">
                {(["USD", "LRD"] as const).map((c) => (
                  <button key={c} role="radio" aria-checked={currency === c} onClick={() => setCurrency(c)} disabled={estimating}
                    className={cn("rounded-md px-2.5 py-1.5", currency === c ? "surface shadow-sm" : "text-muted")}>{c}</button>
                ))}
              </div>
            </div>
            {estimateNotice && <Alert tone="info" className="mb-2">{estimateNotice}</Alert>}
            {(chosen?.surgeMultiplier ?? 1) > 1 && (
              <Alert tone="warn" className="mb-2" title={`Busy hours: prices ×${chosen!.surgeMultiplier!.toFixed(2)}`}>
                Included in the price shown.
              </Alert>
            )}

            <ul className={cn("space-y-1", estimating && "opacity-60")} role="radiogroup" aria-label="Ride option">
              {categories.map((c) => {
                const est = estimates.find((e) => e.category === c.code);
                const disabled = !est || Boolean(est.error);
                return (
                  <li key={c.code}>
                    <button role="radio" aria-checked={selected === c.code} disabled={disabled} onClick={() => setSelected(c.code)}
                      className={cn("flex w-full items-center gap-3 rounded-2xl border-2 px-3 py-2 text-left transition",
                        selected === c.code ? "border-[var(--ink)]" : "border-transparent", disabled && "opacity-50")}>
                      <span className={cn("grid h-12 w-12 shrink-0 place-items-center rounded-xl", selected === c.code ? "bg-brand-50" : "surface-muted")}>
                        <CategoryIcon code={c.code} className="h-7 w-7 text-brand-600" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 text-[17px] font-bold">{c.name}
                          <span className="text-muted flex items-center gap-0.5 text-xs font-medium"><Users className="h-3 w-3" />{c.seats}</span></span>
                        {selected === c.code && c.description && <span className="text-muted block truncate text-xs">{c.description}</span>}
                      </span>
                      <span className="text-right">
                        {est?.error ? <span className="text-muted text-xs">{est.error}</span> : (
                          <>
                            <span className="block text-[17px] font-bold tabular-nums">{money(est?.totalMinor, est?.currency ?? currency)}</span>
                            {est?.discountMinor && est.discountMinor !== "0" && (
                              <span className="text-muted block text-xs line-through">{money(est.subtotalMinor, est.currency ?? currency)}</span>
                            )}
                          </>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>

            <div className="mt-3 flex flex-wrap gap-2 text-sm">
              <div className="surface-muted flex shrink-0 rounded-full p-0.5" role="radiogroup" aria-label="When">
                {(["now", "later"] as const).map((w) => (
                  <button key={w} role="radio" aria-checked={when === w} onClick={() => { setWhen(w); if (w === "later") { setOffer(""); setShowOffer(false); } }}
                    className={cn("flex items-center gap-1 rounded-full px-3 py-1.5 font-semibold", when === w ? "surface shadow-sm" : "text-muted")}>
                    {w === "now" ? <Zap className="h-3.5 w-3.5" /> : <Clock className="h-3.5 w-3.5" />}{w === "now" ? "Now" : "Schedule"}
                  </button>
                ))}
              </div>
              <Chip on={showCoupon || Boolean(coupon)} onClick={() => setShowCoupon((v) => !v)}>
                <Tag className="h-3.5 w-3.5" /> {coupon ? coupon : "Promo"}
              </Chip>
              {bidBounds && when === "now" && (
                <Chip on={showOffer} onClick={() => setShowOffer((v) => !v)}><Hand className="h-3.5 w-3.5" /> Offer</Chip>
              )}
              <label className={cn("relative flex shrink-0 cursor-pointer items-center gap-1 rounded-full border px-3 py-1.5 font-semibold",
                forOther ? "border-[var(--ink)]" : "border-line text-muted")}>
                <input type="checkbox" className="absolute inset-0 cursor-pointer opacity-0" aria-label="Booking for someone else" checked={forOther} onChange={(e) => setForOther(e.target.checked)} />
                <UserRound className="h-3.5 w-3.5" aria-hidden /> For someone
              </label>
            </div>
            {!showCoupon && !coupon && rewardCodes[0] && (
              <button className="mt-1 flex items-center gap-1 text-sm font-medium text-ok-500" onClick={() => { setCoupon(rewardCodes[0]!); setShowCoupon(true); }}>
                <Tag className="h-3.5 w-3.5" /> Use your reward {rewardCodes[0]}
              </button>
            )}
            {showCoupon && (
              <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); setShowCoupon(false); void priceTrip(); }}>
                <Input value={coupon} onChange={(e) => setCoupon(e.target.value.toUpperCase())} placeholder="Promo code" aria-label="Promo code" maxLength={32} autoFocus />
                <Button type="submit" variant="secondary" loading={estimating}>Apply</Button>
              </form>
            )}
            {bidBounds && showOffer && when === "now" && (
              <div className="mt-2">
                <label htmlFor="offer" className="text-sm font-medium">Your price ({money(bidBounds.min, currency)} – {money(bidBounds.max, currency)})</label>
                <Input id="offer" inputMode="decimal" className="mt-1" placeholder={chosen?.totalMinor ? (Number(chosen.totalMinor) / 100).toFixed(2) : ""}
                  value={offer} onChange={(e) => setOffer(e.target.value)} />
              </div>
            )}
            {when === "later" && (
              <div className="mt-2">
                <label htmlFor="later-at" className="text-sm font-medium">Pickup time</label>
                <Input id="later-at" type="datetime-local" className="mt-1" value={laterAt} onChange={(e) => setLaterAt(e.target.value)}
                  min={localInput(Date.now() + 30 * 60_000)} max={localInput(Date.now() + 7 * 86_400_000)} />
                <p className="text-muted mt-1 text-xs">30 minutes to 7 days ahead. The price is locked now.</p>
              </div>
            )}
            {forOther && (
              <div className="mt-2 grid grid-cols-2 gap-2">
                <Input aria-label="Rider's name" placeholder="Rider's name" value={rider.name} onChange={(e) => setRider({ ...rider, name: e.target.value })} />
                <Input aria-label="Rider's phone" placeholder="Phone, e.g. 077…" inputMode="tel" value={rider.phone} onChange={(e) => setRider({ ...rider, phone: e.target.value })} />
                <p className="text-muted col-span-2 text-xs">The driver will call them. Send them the ride PIN after booking.</p>
              </div>
            )}

            {feeDue > 0 && (
              <Alert tone="warn" className="mt-3">An unpaid cancellation fee of {money(feeDue, chosen?.currency ?? currency)} from an earlier ride will be added to this trip.</Alert>
            )}
            {error && <Alert tone="danger" className="mt-3">{error}</Alert>}
            {/* Stays visible while the options scroll. */}
            <div className="surface sticky -bottom-4 -mx-4 mt-3 px-4 pb-4 pt-2">
              <label className="relative mb-2 flex w-fit items-center gap-2 py-1 pr-1 text-sm font-semibold">
                {payment === "cash" ? <Banknote className="h-5 w-5 text-ok-500" aria-hidden /> : <Smartphone className="h-5 w-5 text-brand-600" aria-hidden />}
                {PAYMENT_LABEL[payment]}
                <ChevronDown className="text-muted h-4 w-4" aria-hidden />
                <select aria-label="Payment method" value={payment} onChange={(e) => setPayment(e.target.value as PaymentMethod)}
                  className="absolute inset-0 cursor-pointer opacity-0">
                  {(Object.keys(PAYMENT_LABEL) as PaymentMethod[]).map((p) => <option key={p} value={p}>{PAYMENT_LABEL[p]}</option>)}
                </select>
                {payment !== "cash" && <span className="text-muted text-xs font-normal">· charged after the trip</span>}
              </label>
              <Button size="lg" className="w-full" disabled={!chosen} loading={booking} onClick={confirm}>
                {offer.trim() && bidBounds ? "Send offer to drivers" : when === "later" ? "Schedule ride" : `Confirm ${categories.find((c) => c.code === selected)?.name ?? ""}`}
                {chosen?.totalMinor && !offer.trim() && <span className="opacity-80">· {money(Number(chosen.totalMinor) + feeDue, chosen.currency ?? currency)}</span>}
              </Button>
            </div>
          </>
        )}
      </section>

      {searching && (
        <LocationSearch
          title={fieldTitle(searching)}
          savedPlaces={savedPlaces}
          near={pickup ?? dropoff}
          onUseGps={searching === "pickup" ? locateMe : undefined}
          onChooseOnMap={() => { setMapPicking(searching); setSearching(null); }}
          onClose={() => setSearching(null)}
          onPick={(p) => { setField(searching, p); setSearching(null); }}
        />
      )}
      {locating && !pickup && (
        <div className="absolute left-1/2 top-1/3 z-10 -translate-x-1/2"><Spinner className="h-8 w-8" /></div>
      )}
    </div>
  );
}

function LocationButton({ dot, value, placeholder, onClick, emphasis }: {
  dot: "pickup" | "stop" | "dropoff"; value?: string; placeholder: string; onClick: () => void; emphasis?: boolean;
}) {
  const big = emphasis && !value;
  return (
    <button onClick={onClick} aria-label={value ?? placeholder}
      className={cn("relative flex h-12 w-full items-center gap-3 rounded-xl px-3 text-left", big && "surface shadow-sm")}>
      <span className={cn("z-[1] h-2.5 w-2.5 shrink-0 ring-4 ring-[var(--surface-muted)]",
        dot === "pickup" ? "rounded-full bg-ok-500" : dot === "stop" ? "bg-warn-500" : "bg-[var(--ink)]", big && "ring-[var(--surface)]")} aria-hidden />
      <span className={cn("min-w-0 flex-1 truncate text-[15px]", !value && "text-muted", big && "text-[17px] font-semibold text-[var(--ink)]")}>
        {value ?? placeholder}
      </span>
      {big && <Search className="text-muted h-5 w-5 shrink-0" aria-hidden />}
    </button>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      className={cn("flex shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 font-semibold", on ? "border-[var(--ink)]" : "border-line text-muted")}>
      {children}
    </button>
  );
}

/** `datetime-local` value (device time) for a timestamp. */
function localInput(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}
