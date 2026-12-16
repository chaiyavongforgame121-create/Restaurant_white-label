import Link from 'next/link';
import { getLocale, getTranslations } from 'next-intl/server';
import { Badge, Card } from '@favornoms/ui';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import type { MyGroup } from '@/lib/group-api';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

/** "My group orders" (wave2-group-ordering.md §9.1): the ones I organize and the ones I joined signed in. */
export default async function GroupListPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  const base = storefrontBase(tenant);
  const supabase = await getServerClient();
  const [t, locale, status, { data: auth }] = await Promise.all([
    getTranslations('group'),
    getLocale(),
    resolveStorefrontStatus(tenant.branch.id),
    supabase.auth.getUser(),
  ]);
  const canStart = status.features?.group_ordering === true;

  if (!auth.user) {
    return (
      <div className="container max-w-lg py-10">
        <Card className="p-6">
          <Link
            href={`${base}/sign-in?next=${encodeURIComponent(`${base}/group`)}`}
            className="font-semibold text-primary underline"
          >
            {t('setup.signIn')}
          </Link>
        </Card>
      </div>
    );
  }

  const { data } = await supabase.rpc('get_my_group_orders', { p_branch_id: tenant.branch.id });
  const groups = (Array.isArray(data) ? data : []) as unknown as MyGroup[];

  return (
    <div className="container max-w-2xl space-y-5 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl font-bold">{t('list.title')}</h1>
        {canStart && (
          <Link
            href={`${base}/group/new`}
            className="focus-ring inline-flex min-h-touch items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground"
          >
            {t('setup.title')}
          </Link>
        )}
      </div>
      {groups.length === 0 ? (
        <p className="rounded-2xl bg-muted px-4 py-8 text-center text-muted-foreground">{t('list.empty')}</p>
      ) : (
        <ul className="space-y-3">
          {groups.map((g) => (
            <li key={g.id}>
              <Link
                href={g.role === 'organizer' ? `${base}/group/${g.id}` : `${base}/g/${g.share_token}`}
                className="focus-ring flex items-center justify-between gap-3 rounded-2xl border border-border bg-card p-4 hover:bg-muted"
              >
                <span className="min-w-0">
                  <span className="block font-semibold">{g.title}</span>
                  {g.next_service_at && (
                    <span className="block text-sm text-muted-foreground">
                      {t('setup.when')} {bookedTimeLabel(g.next_service_at, status.timezone, locale)}
                    </span>
                  )}
                </span>
                <Badge variant={g.status === 'open' ? 'success' : g.status === 'cancelled' ? 'muted' : 'info'}>
                  {t(`status.${g.status}`)}
                </Badge>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
