import { Car, CarTaxiFront, Motorbike, Van } from "lucide-react";

/** Keke (tricycle / tuk-tuk): there is no stock icon, so a small one in the same line style. */
function KekeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M2 6.5h12.5c1.2 0 2 .6 2.5 1.6L19 12" />
      <path d="M3.5 6.5V15" />
      <path d="M3.5 12.5h6v2.5" />
      <path d="M3.5 15h11.5l3-3" />
      <path d="M19 12l1.3 4.2" />
      <circle cx="7" cy="17.5" r="2.2" />
      <circle cx="20.3" cy="18" r="1.5" />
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
