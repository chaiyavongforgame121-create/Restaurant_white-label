import { redirect } from 'next/navigation';
import { getFormatter, getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { listBillingProducts, listRestaurantSubscriptions } from '@favornoms/database/queries';
import { storefrontBase } from '@/lib/site-url';
import { PlatformAccessDenied } from './_components/platform-nav';
import { PlatformDashboard } from './_components/platform-dashboard';
import type { PlatformHealth } from './_components/platform-health';
import type { BranchClosureLite, BranchLite, TenantRow } from './_components/tenant-health';

export default async function PlatformPage() {
  const supabase = await getServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login?next=/platform');

  // billing_entitlements is granted to service_role only, so the entitlement
  // truth cannot be selected even by a superadmin — it has to come through this
  // SECURITY DEFINER RPC. It also returns every restaurant, uncapped. Read beside the
  // summary; it is only used once the summary has let the viewer in.
  // platform_health is cast: types.ts is not regenerated until Phase 2 wave 1 closes.
  const [{ data: summary, error }, subRows, healthRes] = await Promise.all([
    supabase.rpc('platform_ops_summary'),
    listRestaurantSubscriptions(supabase),
    supabase.rpc('platform_health' as never),
  ]);
  if (error) return <PlatformAccessDenied />;
  const ids = subRows.map((r) => r.restaurant_id);
  const nowIso = new Date().toISOString();

  // Scope the child reads to the rows actually being rendered, so the result
  // sets are consistent by construction instead of by four limits.
  const [restaurantsRes, branchesRes, subsRes, catalog, chargesRes] = await Promise.all([
    supabase.from('restaurants').select('id, franchise_group_id').in('id', ids),
    // The closure filters are on the EMBEDDED resource, so they prune the child
    // rows to the window that is open right now without dropping the branch.
    supabase
      .from('branches')
      .select(
        `id, restaurant_id, name, slug, public_slug, is_active, settings, timezone, entitled_through,
         branch_hours(day_of_week),
         branch_closures(starts_at, ends_at, reason)`,
      )
      .in('restaurant_id', ids)
      .lte('branch_closures.starts_at', nowIso)
      .gte('branch_closures.ends_at', nowIso)
      .order('name', { ascending: true }),
    // Only for cancel_at_period_end — entitlements_json does not expose it.
    supabase.from('subscriptions').select('restaurant_id, cancel_at_period_end').in('restaurant_id', ids),
    listBillingProducts(supabase),
    // The one-time ledger. The monthly totals never contain the one-time fees (the
    // $199 first-time setup, $89 per additional branch, and whatever older setup fees
    // were paid), so without this the console's only revenue figures are the
    // restaurants' own takings.
    supabase.from('billing_charges').select('net_amount').eq('status', 'paid'),
  ]);

  const meta = new Map((restaurantsRes.data ?? []).map((r) => [r.id, r]));
  const subs = new Map((subsRes.data ?? []).map((s) => [s.restaurant_id, s]));

  // Narrow the jsonb and the hours array server-side: shipping every branch's
  // full settings blob and weekly schedule to the browser for a few booleans would
  // be a large, pointless payload.
  const branches: BranchLite[] = (branchesRes.data ?? []).map((b) => ({
    id: b.id,
    restaurant_id: b.restaurant_id,
    name: b.name,
    slug: b.slug,
    // The drawer's storefront link goes to the web address when there is one.
    public_slug: b.public_slug,
    is_active: b.is_active,
    orders_paused: readOrdersPaused(b.settings),
    entitled_through: b.entitled_through,
    timezone: b.timezone,
    has_hours: (b.branch_hours ?? []).length > 0,
    delivery_hours_on: readHoursOn(b.settings, 'delivery_hours_enabled'),
    pickup_hours_on: readHoursOn(b.settings, 'pickup_hours_enabled'),
    closure: firstClosure(b.branch_closures),
  }));

  const rows: TenantRow[] = subRows.map((row) => ({
    id: row.restaurant_id,
    name: row.restaurant_name,
    slug: row.restaurant_slug,
    createdAt: row.created_at,
    ent: row.entitlements,
    franchise: Boolean(meta.get(row.restaurant_id)?.franchise_group_id),
    // Loyalty is always per branch (restaurants.loyalty_scope is pinned to 'branch' and legacy).
    loyaltyScope: 'branch',
    cancelAtPeriodEnd: subs.get(row.restaurant_id)?.cancel_at_period_end === true,
    // How it pays: a card-paying store renews by itself and takes no manual repair.
    billing: row.billing,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    openInvoice: row.open_invoice,
  }));

  // A discarded `.error` turns "the read was denied" into "this tenant has no
  // branches" — the single most misleading thing this page could say, because a
  // dark tenant then renders as the healthiest row on the screen. Name the
  // failure and let the dashboard warn on it.
  const failed = [
    restaurantsRes.error && 'restaurantMeta',
    branchesRes.error && 'branches',
    subsRes.error && 'subscriptionFlags',
  ].filter((v): v is string => typeof v === 'string');

  let loadError: string | null = null;
  if (failed.length > 0) {
    const t = await getTranslations('platform.page');
    const format = await getFormatter();
    loadError = t('loadFailed', {
      parts: format.list(
        failed.map((part) => t(`loadParts.${part}`)),
        { type: 'conjunction' },
      ),
    });
  }

  // Deliberately NOT in `failed` above: the branch and subscription reads decide
  // whether the tenant table can be trusted, while this one only feeds a single
  // stat. A missing ledger shows that stat as a dash instead of putting a
  // page-wide warning over a table that is perfectly fine.
  const oneTimePaid = chargesRes.error
    ? null
    : (chargesRes.data ?? []).reduce((sum, c) => sum + Number(c.net_amount ?? 0), 0);

  return (
    <PlatformDashboard
      summary={summary as Record<string, number>}
      rows={rows}
      branches={branches}
      nowMs={Date.now()}
      catalog={catalog}
      oneTimePaid={oneTimePaid}
      siteBase={storefrontBase()}
      loadError={loadError}
      health={readHealth(healthRes.data)}
      healthError={healthRes.error?.message ?? null}
    />
  );
}

// The browser gets plain ISO (milliseconds, Z), whatever timestamp text Postgres sent.
function readHealth(data: unknown): PlatformHealth | null {
  if (!data || typeof data !== 'object') return null;
  const health = data as PlatformHealth;
  const ran = health.purge_last_run ? Date.parse(health.purge_last_run) : NaN;
  return { ...health, purge_last_run: Number.isNaN(ran) ? null : new Date(ran).toISOString() };
}

// One branch stores `false`, another omits the key entirely — both mean "not
// paused", so only an explicit `true` counts.
function readOrdersPaused(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  return (settings as Record<string, unknown>).orders_paused === true;
}

// "Set delivery hours" / "Set pickup hours" (the Delivery hours and Pickup hours cards), read as
// is_branch_open_for reads them ((settings->>'<key>')::boolean): a JSON true or the string "true".
function readHoursOn(
  settings: unknown,
  key: 'delivery_hours_enabled' | 'pickup_hours_enabled',
): boolean {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const value = (settings as Record<string, unknown>)[key];
  return value === true || value === 'true';
}

function firstClosure(rows: BranchClosureLite[] | null): BranchClosureLite | null {
  const c = (rows ?? [])[0];
  return c ? { starts_at: c.starts_at, ends_at: c.ends_at, reason: c.reason } : null;
}
