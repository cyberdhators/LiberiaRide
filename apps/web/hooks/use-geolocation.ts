"use client";
import { useCallback, useEffect, useRef, useState } from "react";

export interface Fix {
  lat: number;
  lng: number;
  accuracy: number;
  heading: number | null;
  speed: number | null;
  timestamp: number;
}

export type GeoPermission = "unknown" | "prompt" | "granted" | "denied" | "unsupported";

const GOOD_ENOUGH_M = 100;          // stop waiting as soon as a fix is this accurate
const USABLE_M = 3_000;             // coarser than this is not worth using as a pickup
const LAST_FIX_KEY = "lr:last-fix";
const LAST_FIX_MAX_AGE_MS = 5 * 60_000;

let inFlight: Promise<Fix> | null = null;

function rememberFix(f: Fix) {
  try { localStorage.setItem(LAST_FIX_KEY, JSON.stringify(f)); } catch { /* private mode / blocked storage */ }
}

/** The last fix this phone got, if it is recent enough to stand in when GPS is slow. */
export function lastKnownFix(maxAgeMs = LAST_FIX_MAX_AGE_MS): Fix | null {
  try {
    const f = JSON.parse(localStorage.getItem(LAST_FIX_KEY) ?? "null") as Fix | null;
    return f && Date.now() - f.timestamp <= maxAgeMs ? f : null;
  } catch {
    return null;
  }
}

/**
 * One-shot current position (passenger "use my location", driver arrival checks).
 *
 * Asks for a precise (GPS) and a quick (Wi-Fi / cell) position AT THE SAME TIME and:
 *  - returns as soon as any fix is within 100 m;
 *  - otherwise, after `softMs`, returns the best fix so far (usually the quick one);
 *  - otherwise keeps waiting up to `hardMs`, then (only if `allowLastKnown`) falls back to
 *    this phone's fix from the last 5 minutes, and only then fails.
 * Permission denied fails at once. Concurrent calls share one request.
 * Never use `allowLastKnown` for positions sent to the server as "where I am now" (driver GPS).
 */
export function getCurrentFix(
  { softMs = 6_000, hardMs = 25_000, allowLastKnown = false }: { softMs?: number; hardMs?: number; allowLastKnown?: boolean } = {},
): Promise<Fix> {
  if (inFlight) return inFlight;
  inFlight = new Promise<Fix>((resolve, reject) => {
    if (!("geolocation" in navigator)) return reject(new Error("Location is not supported on this device."));
    if (!window.isSecureContext) {
      return reject(new Error("Your phone only shares location with secure (https) sites. Search for your pickup or choose it on the map."));
    }
    const geo = navigator.geolocation;
    let best: Fix | null = null;
    let lastError: GeolocationPositionError | null = null;
    let done = false;
    const watches: number[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (f: Fix | null, err?: Error) => {
      if (done) return;
      done = true;
      watches.forEach((w) => geo.clearWatch(w));
      timers.forEach(clearTimeout);
      if (f) { rememberFix(f); resolve(f); } else reject(err);
    };
    const onFix = (p: GeolocationPosition) => {
      const f = toFix(p);
      if (f.accuracy > USABLE_M) return;
      if (!best || f.accuracy < best.accuracy) best = f;
      if (f.accuracy <= GOOD_ENOUGH_M) finish(f);
    };
    const onError = (e: GeolocationPositionError) => {
      lastError = e;
      if (e.code === e.PERMISSION_DENIED) finish(null, new Error(geoErrorMessage(e)));
    };

    // watchPosition keeps trying after a timeout, unlike getCurrentPosition.
    watches.push(geo.watchPosition(onFix, onError, { enableHighAccuracy: true, maximumAge: 10_000, timeout: hardMs }));
    watches.push(geo.watchPosition(onFix, onError, { enableHighAccuracy: false, maximumAge: 60_000, timeout: hardMs }));
    timers.push(setTimeout(() => { if (best) finish(best); }, softMs));
    timers.push(setTimeout(() => {
      const fallback = best ?? (allowLastKnown ? lastKnownFix() : null);
      finish(fallback, new Error(lastError ? geoErrorMessage(lastError) : "Getting your location timed out. Please try again."));
    }, hardMs));
  }).finally(() => { inFlight = null; });
  return inFlight;
}

function toFix(p: GeolocationPosition): Fix {
  return {
    lat: p.coords.latitude,
    lng: p.coords.longitude,
    accuracy: p.coords.accuracy,
    heading: Number.isFinite(p.coords.heading ?? NaN) ? p.coords.heading : null,
    speed: Number.isFinite(p.coords.speed ?? NaN) ? p.coords.speed : null,
    timestamp: p.timestamp,
  };
}

export function geoErrorMessage(e: GeolocationPositionError): string {
  if (e.code === e.PERMISSION_DENIED) return "Location permission was denied. Allow location for this site in your browser settings.";
  if (e.code === e.POSITION_UNAVAILABLE) return "Your position is unavailable. Move to an open area and try again.";
  return "Getting your location timed out. Please try again.";
}

/**
 * Continuous watch for the driver console. The browser stops delivering fixes when the
 * tab is hidden or the phone sleeps — callers must surface that (see DriverConsole).
 */
export function useGeoWatch(enabled: boolean) {
  const [fix, setFix] = useState<Fix | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState<GeoPermission>("unknown");
  const watchId = useRef<number | null>(null);

  useEffect(() => {
    if (!("geolocation" in navigator)) {
      setPermission("unsupported");
      return;
    }
    let status: PermissionStatus | null = null;
    navigator.permissions?.query({ name: "geolocation" as PermissionName }).then((s) => {
      status = s;
      setPermission(s.state as GeoPermission);
      s.onchange = () => setPermission(s.state as GeoPermission);
    }).catch(() => undefined);
    return () => {
      if (status) status.onchange = null;
    };
  }, []);

  const stop = useCallback(() => {
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    watchId.current = null;
  }, []);

  // Some phones silently stop a watch after the screen locks or the app is switched away.
  // Restart it when the page is visible again, and when it has gone quiet for 30 s.
  const [restart, setRestart] = useState(0);
  const lastFixAt = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const onVis = () => { if (document.visibilityState === "visible") setRestart((n) => n + 1); };
    document.addEventListener("visibilitychange", onVis);
    const t = setInterval(() => {
      if (document.visibilityState === "visible" && Date.now() - lastFixAt.current > 30_000) setRestart((n) => n + 1);
    }, 15_000);
    return () => { document.removeEventListener("visibilitychange", onVis); clearInterval(t); };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !("geolocation" in navigator)) {
      stop();
      return;
    }
    lastFixAt.current = Date.now();   // give a fresh watch 30 s before it counts as stalled
    watchId.current = navigator.geolocation.watchPosition(
      (p) => {
        const f = toFix(p);
        lastFixAt.current = Date.now();
        rememberFix(f);
        setFix(f);
        setError(null);
        setPermission("granted");
      },
      (e) => {
        setError(geoErrorMessage(e));
        if (e.code === e.PERMISSION_DENIED) setPermission("denied");
      },
      { enableHighAccuracy: true, maximumAge: 2_000, timeout: 20_000 },
    );
    return stop;
  }, [enabled, stop, restart]);

  return { fix, error, permission };
}

/** Tab visibility + network status: both silently stop GPS delivery on the web. */
export function useDeviceStatus() {
  const [visible, setVisible] = useState(true);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState === "visible");
    const onNet = () => setOnline(navigator.onLine);
    onVis();
    onNet();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("online", onNet);
    window.addEventListener("offline", onNet);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("online", onNet);
      window.removeEventListener("offline", onNet);
    };
  }, []);
  return { visible, online };
}
