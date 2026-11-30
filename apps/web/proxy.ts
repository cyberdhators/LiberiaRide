import { createServerClient } from "@supabase/ssr";
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";

const PROTECTED = ["/passenger", "/driver", "/admin", "/fleet", "/notifications"];

/**
 * Refreshes the Supabase session cookie on every request and performs an
 * optimistic redirect to /login for protected areas. Real authorization is
 * enforced by layouts (role checks) and by RLS/RPC checks in the database.
 */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
          response = NextResponse.next({ request });
          for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
        },
      },
    },
  );

  // A passing Auth hiccup (rate limit, 5xx, network) must not sign the person out: retry once, and
  // if Auth is still unreachable let the request through — the layouts and RLS still enforce access.
  let { data, error } = await supabase.auth.getClaims();
  if (isAuthRetryableFetchError(error)) ({ data, error } = await supabase.auth.getClaims());
  const path = request.nextUrl.pathname;
  if (!data?.claims && !isAuthRetryableFetchError(error) && PROTECTED.some((p) => path === p || path.startsWith(`${p}/`))) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|sw.js|manifest.webmanifest|api/whatsapp|api/payments|api/health|maplibre/|.*\\.(?:png|jpg|svg|webp)$).*)"],
};
