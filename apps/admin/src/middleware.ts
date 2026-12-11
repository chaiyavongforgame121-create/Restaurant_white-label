import { updateSession } from '@favornoms/database/middleware';
import type { NextRequest } from 'next/server';
export async function middleware(request: NextRequest) {
  return updateSession(request);
}
export const config = {
  // Static files skip the session refresh (a Supabase getUser() round trip for a signed-in user):
  // the splash art (.webp), the icons (.png/.ico) and the install manifest included. So do the
  // service worker script, which the browser re-checks on navigations, and the build-id poll
  // (api/version) the installed app makes; neither reads a session.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|sw\\.js$|api/version$|.*\\.(?:svg|png|jpg|jpeg|webp|ico)$).*)',
  ],
};
