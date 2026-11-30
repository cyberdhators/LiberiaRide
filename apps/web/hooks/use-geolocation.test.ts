import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentFix, lastKnownFix } from "./use-geolocation";

type Watch = { ok: PositionCallback; err: PositionErrorCallback; high: boolean };
let watches: Map<number, Watch>;
let store: Map<string, string>;

const pos = (lat: number, accuracy: number): GeolocationPosition =>
  ({ coords: { latitude: lat, longitude: -10.8, accuracy, heading: null, speed: null }, timestamp: Date.now() }) as unknown as GeolocationPosition;
const emit = (high: boolean, p: GeolocationPosition) => { for (const w of watches.values()) if (w.high === high) w.ok(p); };
const fail = (code: number) => {
  for (const w of watches.values()) w.err({ code, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3, message: "" } as GeolocationPositionError);
};

beforeEach(() => {
  vi.useFakeTimers();
  watches = new Map();
  store = new Map();
  let id = 0;
  vi.stubGlobal("navigator", {
    geolocation: {
      watchPosition: (ok: PositionCallback, err: PositionErrorCallback, o: PositionOptions) => { watches.set(++id, { ok, err, high: Boolean(o.enableHighAccuracy) }); return id; },
      clearWatch: (w: number) => watches.delete(w),
    },
  });
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("getCurrentFix", () => {
  it("asks for precise and quick positions at once, and returns as soon as one is within 100 m", async () => {
    const p = getCurrentFix();
    expect(watches.size).toBe(2);
    emit(true, pos(6.30, 20));
    await expect(p).resolves.toMatchObject({ lat: 6.30, accuracy: 20 });
    expect(watches.size).toBe(0);   // GPS released
  });

  it("returns the best rough fix after the soft deadline instead of timing out", async () => {
    const p = getCurrentFix({ softMs: 6_000 });
    emit(false, pos(6.31, 900));
    emit(false, pos(6.32, 400));
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(p).resolves.toMatchObject({ lat: 6.32, accuracy: 400 });
  });

  it("ignores fixes too coarse to be a pickup", async () => {
    const p = getCurrentFix({ softMs: 1_000, hardMs: 3_000 });
    const caught = p.catch((e: Error) => e);
    emit(false, pos(6.4, 20_000));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await caught).toBeInstanceOf(Error);
  });

  it("fails at once when permission is denied", async () => {
    const p = getCurrentFix();
    fail(1);
    await expect(p).rejects.toThrow(/permission was denied/);
    expect(watches.size).toBe(0);
  });

  it("falls back to a recent saved fix only when allowed", async () => {
    const first = getCurrentFix();
    emit(true, pos(6.29, 15));
    await first;                         // saved on the phone
    expect(lastKnownFix()).toMatchObject({ lat: 6.29 });

    const strict = getCurrentFix({ hardMs: 5_000 }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await strict).toBeInstanceOf(Error);   // driver GPS: never reuse an old position

    const lenient = getCurrentFix({ hardMs: 5_000, allowLastKnown: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(lenient).resolves.toMatchObject({ lat: 6.29 });
  });

  it("does not reuse a saved fix older than 5 minutes", async () => {
    store.set("lr:last-fix", JSON.stringify({ lat: 6.2, lng: -10.8, accuracy: 10, heading: null, speed: null, timestamp: Date.now() - 6 * 60_000 }));
    const p = getCurrentFix({ hardMs: 2_000, allowLastKnown: true }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p).toBeInstanceOf(Error);
  });

  it("shares one request between repeated taps", async () => {
    const a = getCurrentFix();
    const b = getCurrentFix();
    expect(a).toBe(b);
    expect(watches.size).toBe(2);
    emit(true, pos(6.3, 30));
    await Promise.all([a, b]);
  });

  it("explains that phones need https", async () => {
    vi.stubGlobal("window", { isSecureContext: false });
    await expect(getCurrentFix()).rejects.toThrow(/secure \(https\)/);
  });
});
