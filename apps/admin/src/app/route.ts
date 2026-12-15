import { NextResponse } from 'next/server';
import { getServerClient } from '@favornoms/database/server';
import { isPlatformAdmin } from '@favornoms/database/queries';

// '/' only decides where someone belongs and sends them there. It is a route handler rather than
// a page so the answer is a real 307: under app/loading.tsx (the FavorNoms splash) a page's
// redirect() is streamed as a 200 with a client-side redirect instead, which painted the splash,
// waited for hydration and painted it again on every launch of the installed app (its start_url)
// and every sign-in.
export const dynamic = 'force-dynamic';

// Each staff role lands on its own surface after sign-in.
function landingPath(role: string, branchId: string): string {
  switch (role) {
    case 'kitchen':
      return `/kitchen/${branchId}`;
    // A cashier has a back office too (its dashboard and the screens its capabilities open,
    // owner decision D1, 2026-10-16), but the day starts at the till; its header has a
    // Dashboard button for the way across.
    case 'cashier':
    case 'server':
    case 'staff':
      return `/counter/${branchId}`;
    // A rider has no back-office surface at all; the driver app is a separate
    // deployment, so there is nothing here to land on but the sign-in explainer.
    case 'driver':
      return '/no-access';
    default: // owner, admin, manager
      return `/b/${branchId}/dashboard`;
  }
}

// When a user holds several memberships, the highest-privilege one wins the landing.
//
// Every staff_role value must appear here. A missing one gets indexOf === -1 and
// therefore sorts FIRST, ahead of owner — so an omission is not a cosmetic bug, it
// silently changes which membership decides where a multi-role user lands.
const ROLE_PRIORITY = ['owner', 'admin', 'manager', 'cashier', 'server', 'kitchen', 'staff', 'driver'];

type ServerClient = Awaited<ReturnType<typeof getServerClient>>;

/** The restaurant's first branch, preferring an active one: where an owner known only through
 *  restaurants.owner_user_id lands. With every branch closed (a platform suspension closes them
 *  all) it is still their restaurant, and the branch's own gates show them why; sending them to
 *  /onboarding instead offered a second restaurant, whose "Go to dashboard" came straight back. */
async function ownedLandingBranchId(supabase: ServerClient, restaurantId: string): Promise<string | null> {
  const active = await firstActiveBranchId(supabase, restaurantId);
  if (active) return active;
  const { data: branch } = await supabase
    .from('branches')
    .select('id')
    .eq('restaurant_id', restaurantId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  return branch?.id ?? null;
}

/** The restaurant's first active branch: where a restaurant-wide membership lands. */
async function firstActiveBranchId(supabase: ServerClient, restaurantId: string): Promise<string | null> {
  const { data: branch } = await supabase
    .from('branches')
    .select('id')
    .eq('restaurant_id', restaurantId)
    .eq('is_active', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  return branch?.id ?? null;
}

export async function GET() {
  // A relative Location, resolved by the browser against the address it asked for. An absolute
  // one built from request.url named the host the server saw, which is not always the one in the
  // address bar (127.0.0.1 vs localhost in development, a proxy's host behind one), and the
  // session cookie belongs to the address bar's host.
  return new NextResponse(null, { status: 307, headers: { Location: await landing() } });
}

async function landing(): Promise<string> {
  const supabase = await getServerClient();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) return '/login';

  // The platform owner lands on the platform console, even when the account also holds a staff
  // row somewhere (owner@test.com owns the demo restaurant): the console is their home, and it
  // links to every restaurant. A deep link (/login?next=/b/…) still goes where it points.
  // The memberships are read beside the check; the check still wins.
  const [platformAdmin, { data: memberships }] = await Promise.all([
    isPlatformAdmin(supabase),
    supabase
      .from('staff_members')
      .select('branch_id, restaurant_id, role')
      .eq('user_id', userData.user.id)
      .eq('status', 'active'),
  ]);
  if (platformAdmin) return '/platform';

  if (!memberships || memberships.length === 0) {
    // Someone invited to a restaurant who signed in without the link (it was used up, or they
    // reset their password) has no membership yet. They belong on their invitation, not in the
    // wizard that creates a restaurant of their own.
    const { data: pendingInvite } = await supabase.rpc('my_pending_staff_invite');
    if (pendingInvite) return `/invite/accept?staff_id=${pendingInvite}`;
    // An owner known only through restaurants.owner_user_id has no staff row, yet my_capabilities
    // gives them the owner set: they belong in their back office, not in the wizard that would
    // make them a second restaurant (D10). The filter matters: restaurants_public_read shows every
    // restaurant with a live branch to anyone.
    const { data: owned } = await supabase
      .from('restaurants')
      .select('id')
      .eq('owner_user_id', userData.user.id)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    const ownedBranchId = owned ? await ownedLandingBranchId(supabase, owned.id) : null;
    if (ownedBranchId) return landingPath('owner', ownedBranchId);
    return '/onboarding';
  }

  const chosen = [...memberships].sort(
    (a, b) => ROLE_PRIORITY.indexOf(a.role) - ROLE_PRIORITY.indexOf(b.role),
  )[0]!;
  const role = chosen.role as string;

  let branchId = chosen.branch_id as string | null;
  if (!branchId && chosen.restaurant_id) {
    branchId = await firstActiveBranchId(supabase, chosen.restaurant_id);
  }

  if (branchId) return landingPath(role, branchId);
  return '/onboarding';
}
