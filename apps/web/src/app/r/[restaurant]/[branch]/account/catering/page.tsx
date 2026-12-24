import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { formatMoney } from '@favornoms/shared';
import { Badge } from '@favornoms/ui';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';
import { STATUS_BADGE, type CateringListRow } from '../../catering/_components/catering-model';
import { AccountHeader } from '../_components/account-ui';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
}

/** "Catering events" (wave4-catering-meal-plans.md §9.2): the diner's own, newest first. */
export default async function CateringEventsPage({ params }: Props) {
  const { restaurant, branch } = await params;
  const tenant = await resolveTenant(restaurant, branch);
  // A preview feature: off at every branch but the demo store's.
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (status.features?.catering !== true) notFound();
  const base = storefrontBase(tenant);
  const signIn = `${base}/sign-in?next=${encodeURIComponent(`${base}/account/catering`)}`;
  const supabase = await getServerClient();
  // The session is a cookie read; the RPC is what checks who is asking.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) redirect(signIn);
  const [t, locale, { data, error }] = await Promise.all([
    getTranslations('catering'),
    getLocale(),
    supabase.rpc('list_my_catering_quotes', { p_branch_id: tenant.branch.id }),
  ]);
  if (error) {
    if (error.message === 'auth_required') redirect(signIn);
    throw error;
  }
  const events = data as unknown as CateringListRow[];

  return (
    <div className="container max-w-4xl py-6">
      <AccountHeader base={base} title={t('myEvents')} />
      <Link
        href={`${base}/catering`}
        className="focus-ring mb-5 inline-flex min-h-touch items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground"
      >
        {t('newEvent')}
      </Link>
      {events.length === 0 ? (
        <p className="rounded-2xl bg-muted px-4 py-8 text-center text-muted-foreground">{t('empty')}</p>
      ) : (
        // Cards on a phone, one line per event in columns from a tablet up.
        <ul className="space-y-3 md:divide-y md:divide-border md:space-y-0 md:rounded-2xl md:border md:border-border md:bg-card">
          {events.map((e) => (
            <li
              key={e.id}
              className="space-y-2 rounded-2xl border border-border bg-card p-4 text-sm md:grid md:grid-cols-[2fr_2fr_1fr_1fr_2fr_auto] md:items-center md:gap-4 md:space-y-0 md:rounded-none md:border-0 md:bg-transparent"
            >
              <Link href={`${base}/catering/${e.id}`} className="focus-ring inline-flex min-h-touch min-w-0 items-center break-words text-base font-semibold text-primary underline">
                {e.event_name}
              </Link>
              <p>{bookedTimeLabel(e.event_at, status.timezone, locale)}</p>
              <p className="text-muted-foreground">{t('guestsCount', { n: e.guests })}</p>
              <p className="font-semibold tabular-nums">{e.total === null ? '' : formatMoney(Number(e.total))}</p>
              <p>
                <Badge variant={STATUS_BADGE[e.board_status]}>{t(`status.${e.board_status}`)}</Badge>
              </p>
              <p className="md:min-w-24 md:text-right">
                {(e.status === 'expired' || e.status === 'declined') && (
                  <Link href={`${base}/catering?from=${e.id}`} className="focus-ring inline-flex min-h-touch items-center font-semibold text-primary underline">
                    {t('askAgain')}
                  </Link>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
