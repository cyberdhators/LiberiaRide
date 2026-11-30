"use client";

import { LogOut } from "lucide-react";

/** Bottom-bar "Sign out" with a confirmation, so a stray tap mid-trip does not log the person out. */
export function SignOutNavItem({ className }: { className?: string }) {
  return (
    <form
      action="/auth/signout"
      method="post"
      onSubmit={(e) => { if (!window.confirm("Sign out of LiberiaRide?")) e.preventDefault(); }}
    >
      <button type="submit" className={`w-full ${className ?? ""}`}>
        <LogOut className="h-5 w-5" aria-hidden />Sign out
      </button>
    </form>
  );
}
