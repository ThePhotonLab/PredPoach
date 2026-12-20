import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

// Refreshes the Supabase session cookie on every request and sends anyone
// who isn't signed in to /login.
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (toSet) => {
          toSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          toSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );

  // getUser() checks the token with Supabase Auth; don't trust the cookie alone.
  const { data } = await supabase.auth.getUser();
  const path = request.nextUrl.pathname;
  const isLogin = path.startsWith("/login");
  const isMfa = path.startsWith("/mfa");
  const go = (to: string) => NextResponse.redirect(new URL(to, request.url));

  if (!data.user) return isLogin ? response : go("/login");

  // Signed in with a password only (aal1) means: finish the second factor
  // first. The database refuses aal1 sessions anyway; this just routes them.
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  const fullySignedIn = aal?.currentLevel === "aal2";
  if (!fullySignedIn) return isMfa ? response : go("/mfa");
  if (isLogin || isMfa) return go("/cases");
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
