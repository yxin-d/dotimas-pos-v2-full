import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

export const updateSession = async (request: NextRequest) => {
  // Create an unmodified response
  let supabaseResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabase = createServerClient(
    supabaseUrl!,
    supabaseKey!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    },
  );

  // Refresh the session if it exists — required for Server Components,
  // which can't set cookies themselves.
  //
  // getClaims() verifies the login token locally when the Supabase project uses
  // asymmetric JWT signing keys, so page loads don't wait on the Auth server.
  // With the legacy shared secret it asks the Auth server instead (what
  // getUser() did). That can be slow, so it still races a timeout: a
  // slow/unreachable Supabase means "bounced to login", not a site-wide 504.
  const AUTH_CHECK_TIMEOUT_MS = 8000;
  let user = null;
  try {
    const { data } = await Promise.race([
      supabase.auth.getClaims(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Auth check timed out')), AUTH_CHECK_TIMEOUT_MS)
      ),
    ]);
    user = data?.claims ?? null;
  } catch {
    // Timed out or errored talking to Supabase — treat as "not confirmed
    // logged in" rather than hanging. Fails closed (safer for an app
    // handling money and credit balances) rather than letting an
    // unauthenticated request through.
    user = null;
  }

  const pathname = request.nextUrl.pathname
  const isAuthRoute = pathname.startsWith('/login')

  // Not logged in and hitting a protected route -> bounce to /login
  if (!user && !isAuthRoute) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return NextResponse.redirect(url)
  }

  // Logged in and hitting /login -> send them into the app instead
  if (user && isAuthRoute) {
    const url = request.nextUrl.clone()
    url.pathname = '/dashboard'
    return NextResponse.redirect(url)
  }

  return supabaseResponse
};
