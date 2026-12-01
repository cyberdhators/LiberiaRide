"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Briefcase, Crosshair, History, Home, Link2, MapPin, Search, Star, X } from "lucide-react";
import type { ResolvedLocation } from "@liberia-ride/geospatial";
import { createClient } from "@/lib/supabase/client";
import { userMessage } from "@/lib/errors";
import { Alert, Button, Input, Spinner } from "@/components/ui";
import type { Place, SavedPlace } from "./booking-flow";

interface Props {
  title: string;
  savedPlaces: SavedPlace[];
  onPick: (p: Place) => void;
  /** Resolves to an error message, or null once the pickup is set. */
  onUseGps?: () => Promise<string | null>;
  /** Suggestions nearest this point come first. */
  near?: { lat: number; lng: number } | null;
  onChooseOnMap?: () => void;
  onClose: () => void;
}

interface Suggestion { label: string; subtitle: string | null; lat: number; lng: number; source: string; qlsRef: string | null }

/**
 * Suggestions appear AS YOU TYPE from our own landmark list (free). The paid location
 * service is only asked when the passenger presses Search (each lookup costs a credit,
 * docs/QLS_INTEGRATION.md §2) — e.g. for a street address that is not in the list.
 */
export function LocationSearch({ title, savedPlaces, onPick, onUseGps, onChooseOnMap, onClose, near }: Props) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [results, setResults] = useState<ResolvedLocation[] | null>(null);
  const isPing = /quantumloc\.io\/p\//i.test(q);
  // "place": landmarks/places with type-ahead; "address": mapped street addresses (QLS address search).
  const [mode, setMode] = useState<"place" | "address">("place");
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [locating, setLocating] = useState(false);
  const latest = useRef("");

  // Debounced type-ahead (250 ms after the last keystroke, from 2 characters).
  useEffect(() => {
    const text = q.trim();
    latest.current = text;
    if (text.length < 2 || isPing || mode === "address") { setSuggestions(null); setSuggesting(false); return; }
    setSuggesting(true);
    const t = setTimeout(async () => {
      try {
        const res = await fetch("/api/geo/suggest", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: text, lat: near?.lat, lng: near?.lng }),
        });
        const body = await res.json();
        if (latest.current === text) setSuggestions(res.ok ? body.results : []);
      } catch { /* offline: the Search button still explains */ }
      finally { if (latest.current === text) setSuggesting(false); }
    }, 250);
    return () => clearTimeout(t);
  }, [q, isPing, mode, near?.lat, near?.lng]);

  // When typing pauses (700 ms) and our free list has fewer than 3 matches — or in Address mode —
  // ask the location service once, focused on Monrovia. No comma or Search press needed. Each
  // lookup costs a credit; answers are cached for 30 days and the per-passenger budget applies.
  const [more, setMore] = useState<ResolvedLocation[] | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  useEffect(() => {
    const text = q.trim();
    setMore(null);
    setMoreBusy(false);
    if (text.length < 3 || isPing) return;
    if (mode === "place" && (suggestions === null || suggestions.length >= 3)) return;
    const t = setTimeout(async () => {
      setMoreBusy(true);
      try {
        const res = await fetch("/api/geo/search", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: text, kind: mode }),
        });
        const body = await res.json();
        if (latest.current === text) setMore(res.ok ? (body.results as ResolvedLocation[]).filter((r) => r.source !== "alias") : []);
      } catch { /* offline: the free list and map still work */ }
      finally { if (latest.current === text) setMoreBusy(false); }
    }, 700);
    return () => clearTimeout(t);
  }, [q, mode, isPing, suggestions]);

  async function useGps() {
    if (!onUseGps) return;
    setLocating(true);
    setError(null);
    const err = await onUseGps();
    setLocating(false);
    if (err) setError(err);
  }

  const localMatches = q.trim().length >= 2
    ? savedPlaces.filter((p) => (p.label + " " + p.address_text).toLowerCase().includes(q.trim().toLowerCase())).slice(0, 4)
    : [];

  async function search(e: React.FormEvent) {
    e.preventDefault();
    const text = q.trim();
    if (text.length < 3) {
      setError("Type at least 3 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(isPing ? "/api/geo/ping" : "/api/geo/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isPing ? { pin: text } : { q: text, kind: mode === "address" ? "address" : "auto" }),
      });
      const body = await res.json();
      if (!res.ok) {
        setResults([]);
        setError(body?.error?.message ?? "Search failed.");
        return;
      }
      setResults(isPing ? [body.result] : body.results);
      if (body.notice) setNotice(body.notice);
    } catch {
      setError("You appear to be offline. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const pickResolved = (r: ResolvedLocation) =>
    onPick({ lat: r.point.lat, lng: r.point.lng, address: r.label, qlsRef: r.qlsRef ?? null, source: r.source });
  const pickSaved = (s: SavedPlace) =>
    onPick({ lat: s.lat, lng: s.lng, address: s.address_text, qlsRef: s.qls_code, source: "saved" });

  const saved = savedPlaces.filter((p) => p.kind === "saved");
  const recent = savedPlaces.filter((p) => p.kind === "recent").slice(0, 5);

  return (
    <div className="surface fixed inset-0 z-50 flex flex-col" role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex items-center gap-2 border-b border-line p-3">
        <button onClick={onClose} className="grid h-10 w-10 place-items-center rounded-lg hover:bg-[var(--surface-muted)]" aria-label="Close">
          <X className="h-5 w-5" />
        </button>
        <h2 className="font-semibold">{title}</h2>
      </div>

      <form onSubmit={search} className="flex gap-2 p-3">
        <Input autoFocus value={q} onChange={(e) => { setQ(e.target.value); setResults(null); setError(null); }}
          placeholder={mode === "address" ? "Street, area or city — e.g. Monrovia" : "Search a place, street or address"}
          aria-label="Search location" enterKeyHint="search" autoComplete="off" />
        <Button type="submit" size="icon" loading={busy} aria-label="Search">{!busy && <Search className="h-5 w-5" />}</Button>
      </form>
      <div className="-mt-1 flex gap-2 px-3" role="radiogroup" aria-label="Search for">
        {(["place", "address"] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m}
            onClick={() => { setMode(m); setResults(null); setError(null); }}
            className={`rounded-full border px-3 py-1 text-xs font-semibold ${mode === m ? "border-brand-600 bg-brand-600 text-white" : "border-line text-muted"}`}>
            {m === "place" ? "Place" : "Address"}
          </button>
        ))}
      </div>
      <p className="text-muted mt-1 px-4 text-xs">
        {mode === "address"
          ? "Mapped addresses appear as you type a street or area. A shared Ping link works too."
          : "Places appear as you type. For a house address, switch to Address. A shared Ping link works too."}
      </p>

      <div className="flex-1 overflow-y-auto p-3">
        <div className="grid grid-cols-2 gap-2">
          {onUseGps && (
            <Button variant="secondary" onClick={useGps} loading={locating}>{!locating && <Crosshair className="h-4 w-4" />} My location</Button>
          )}
          {onChooseOnMap && (
            <Button variant="secondary" onClick={onChooseOnMap} className={onUseGps ? "" : "col-span-2"}>
              <MapPin className="h-4 w-4" /> Choose on map
            </Button>
          )}
        </div>

        {error && <Alert tone="warn" className="mt-3">{error}</Alert>}
        {notice && <Alert tone="info" className="mt-3">{notice}</Alert>}
        {busy && <div className="mt-6 grid place-items-center"><Spinner /></div>}

        {results && results.length > 0 && (
          <Section title="Results">
            {results.map((r, i) => (
              <Row key={`${r.qlsRef ?? ""}-${i}`} icon={r.source === "qls_ping" ? <Link2 className="h-4 w-4" /> : <MapPin className="h-4 w-4" />}
                title={r.label} subtitle={r.source === "alias" ? "Landmark" : undefined}
                onClick={() => pickResolved(r)} />
            ))}
          </Section>
        )}

        {!results && suggestions && suggestions.length > 0 && (
          <Section title="Suggestions">
            {suggestions.map((s, i) => (
              <Row key={`${s.label}-${i}`} icon={<MapPin className="h-4 w-4" />} title={s.label} subtitle={s.subtitle ?? undefined}
                onClick={() => onPick({ lat: s.lat, lng: s.lng, address: s.subtitle ? `${s.label}, ${s.subtitle.split(" · ").at(-1)}` : s.label,
                  qlsRef: s.qlsRef, source: s.source })} />
            ))}
            <li className="text-muted px-1 pt-2 text-[11px]">Map data © OpenStreetMap contributors</li>
          </Section>
        )}
        {!results && more && more.length > 0 && (
          <Section title={mode === "address" ? "Addresses" : "More places"}>
            {more.map((r, i) => (
              <Row key={`more-${r.qlsRef ?? ""}-${i}`} icon={<MapPin className="h-4 w-4" />} title={r.label} onClick={() => pickResolved(r)} />
            ))}
          </Section>
        )}
        {!results && suggesting && !suggestions?.length && (
          <p className="text-muted mt-4 flex items-center gap-2 px-1 text-sm"><Spinner /> Finding places…</p>
        )}
        {!results && moreBusy && (
          <p className="text-muted mt-4 flex items-center gap-2 px-1 text-sm"><Spinner /> Looking for more places…</p>
        )}
        {!results && !moreBusy && q.trim().length >= 3 && (mode === "address" ? more : suggestions)?.length === 0 && (!more || more.length === 0) && !busy && (
          <p className="text-muted mt-4 px-1 text-sm">No match yet. Keep typing, try another name, or choose on the map.</p>
        )}

        {localMatches.length > 0 && (
          <Section title="Your places">
            {localMatches.map((s) => (
              <Row key={s.id} icon={s.kind === "saved" ? savedIcon(s.label) : <History className="h-4 w-4" />} title={s.label} subtitle={s.address_text} onClick={() => pickSaved(s)} />
            ))}
          </Section>
        )}

        {!results && !q && saved.length > 0 && (
          <Section title="Saved places">
            {saved.map((s) => (
              <Row key={s.id} icon={savedIcon(s.label)} title={s.label} subtitle={s.address_text} onClick={() => pickSaved(s)} />
            ))}
          </Section>
        )}
        {!results && !q && recent.length > 0 && (
          <Section title="Recent">
            {recent.map((s) => (
              <Row key={s.id} icon={<History className="h-4 w-4" />} title={s.address_text} onClick={() => pickSaved(s)}
                action={<SaveRecent place={s} />} />
            ))}
          </Section>
        )}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5">
      <h3 className="text-muted mb-1 px-1 text-xs font-semibold uppercase tracking-wide">{title}</h3>
      <ul className="divide-y divide-[var(--line)]">{children}</ul>
    </section>
  );
}

function Row({ icon, title, subtitle, onClick, action }: {
  icon: React.ReactNode; title: string; subtitle?: string; onClick: () => void; action?: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-1">
      <button onClick={onClick} className="flex min-w-0 flex-1 items-start gap-3 rounded-lg px-1 py-3 text-left hover:bg-[var(--surface-muted)]">
        <span className="text-muted mt-0.5">{icon}</span>
        <span className="min-w-0">
          <span className="block truncate font-medium">{title}</span>
          {subtitle && <span className="text-muted block truncate text-xs">{subtitle}</span>}
        </span>
      </button>
      {action}
    </li>
  );
}

export function savedIcon(label: string) {
  const l = label.trim().toLowerCase();
  if (l === "home") return <Home className="h-4 w-4" />;
  if (l === "work") return <Briefcase className="h-4 w-4" />;
  return <Star className="h-4 w-4" />;
}

/** Star on a recent place → save it as Home, Work or a named place (replaces an existing place with that name). */
function SaveRecent({ place }: { place: SavedPlace }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(label: string | null) {
    const name = label ?? window.prompt("Name this place", "")?.trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    const { error } = await createClient().rpc("save_location", {
      p_kind: "saved", p_label: name, p_address: place.address_text, p_lat: place.lat, p_lng: place.lng, p_qls_code: place.qls_code ?? undefined,
    });
    setBusy(false);
    if (error) return setError(userMessage(error));
    setDone(name);
    setOpen(false);
    router.refresh();
  }

  if (done) return <span className="text-muted shrink-0 px-2 py-3 text-xs">Saved as {done}</span>;
  return (
    <div className="flex shrink-0 flex-col items-end py-2">
      {open ? (
        <div className="flex gap-1" role="group" aria-label="Save place as">
          {["Home", "Work"].map((l) => (
            <Button key={l} size="sm" variant="secondary" disabled={busy} onClick={() => save(l)}>{l}</Button>
          ))}
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => save(null)}>Other…</Button>
        </div>
      ) : (
        <button onClick={() => setOpen(true)} className="text-muted grid h-10 w-10 place-items-center rounded-lg hover:bg-[var(--surface-muted)]"
          aria-label={`Save ${place.address_text}`}>
          <Star className="h-4 w-4" />
        </button>
      )}
      {error && <span className="mt-1 max-w-40 text-xs text-signal-600">{error}</span>}
    </div>
  );
}
