import { Car, CarTaxiFront, Motorbike, Van } from "lucide-react";

/** Keke (tricycle / tuk-tuk): there is no stock icon, so a small one in the same line style. */
function KekeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M4 16V9a4 4 0 0 1 4-4h6l4 6v5" />
      <path d="M4 11h14" />
      <path d="M11 5v6" />
      <circle cx="6.5" cy="17.5" r="2" />
      <circle cx="17.5" cy="17.5" r="2" />
      <path d="M8.5 17.5h7" />
    </svg>
  );
}

/** One icon per ride type: Bike, Keke, Cab, Comfort, XL. */
export function CategoryIcon({ code, className }: { code: string; className?: string }) {
  switch (code) {
    case "motorbike": return <Motorbike className={className} aria-hidden />;
    case "keke": return <KekeIcon className={className} />;
    case "car": return <CarTaxiFront className={className} aria-hidden />;
    case "xl": return <Van className={className} aria-hidden />;
    default: return <Car className={className} aria-hidden />;
  }
}
