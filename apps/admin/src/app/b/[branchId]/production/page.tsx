import { getLocale, getTranslations } from 'next-intl/server';
import { listKitchenStations } from '@favornoms/database/queries';
import {
  DEFAULT_UI_LOCALE,
  hasFeature,
  intlLocaleFor,
  isUiLocale,
  isValidTimeZone,
  utcToLocalInput,
  wallTimeToUtc,
} from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { parseProduction, productionOpen } from './_components/production-model';
import { ProductionView } from './_components/production-view';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ day?: string; event?: string; station?: string }>;
}

/** A YYYY-MM-DD that names a real calendar day. */
function isDayKey(v: string | undefined): v is string {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) === v;
}

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export default async function ProductionPage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const query = await searchParams;
  const { supabase, branch, can, subscription } = await getBranchAccess(branchId, `/b/${branchId}/production`);
  const [t, requestLocale] = await Promise.all([getTranslations('production'), getLocale()]);
  // The kitchen plans from it and the manager reads it: either one, as get_branch_production asks.
  if (!can('kitchen.access') && !can('reports.view')) {
    const tAccess = await getTranslations('shell.pageAccess');
    return <AccessDenied title={tAccess('title')} reason={t('noAccess', { branch: branch.name })} />;
  }
  if (!productionOpen(subscription.entitlements)) {
    return <LockedFeature feature="group_ordering" description={t('locked')} />;
  }

  const locale = isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE;
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  // Days are the branch's calendar days, whatever zone the viewer is in.
  const today = utcToLocalInput(new Date().toISOString(), timeZone).slice(0, 10);
  const day = isDayKey(query.day) ? query.day : today;
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];

  const [production, stations] = await Promise.all([
    supabase.rpc('get_branch_production', {
      p_branch_id: branchId,
      p_from: new Date(wallTimeToUtc(y, m, d, 0, 0, timeZone)).toISOString(),
      p_to: new Date(wallTimeToUtc(y, m, d + 1, 0, 0, timeZone)).toISOString(),
    }),
    listKitchenStations(supabase, branchId).catch((e: unknown) => {
      console.error('[production] stations read failed', (e as { message?: string } | null)?.message ?? e);
      return null;
    }),
  ]);
  if (production.error) console.error('[production] read failed', production.error.message);
  const data = production.error ? null : parseProduction(production.data, hasFeature(subscription.entitlements, 'group_ordering'));

  // Every date and time is written here, so the browser's first render matches this HTML.
  const intl = intlLocaleFor(locale);
  const chipFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', weekday: 'short', day: 'numeric' });
  const dayFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  const timeFormat = new Intl.DateTimeFormat(intl, { timeZone, hour: 'numeric', minute: '2-digit' });
  const noonOf = (key: string) => {
    const [yy, mm, dd] = key.split('-').map(Number) as [number, number, number];
    return Date.UTC(yy, mm - 1, dd, 12);
  };
  const days = Array.from({ length: 7 }, (_, i) => {
    const key = addDays(today, i);
    return { key, label: i === 0 ? t('today') : chipFormat.format(noonOf(key)) };
  });
  const timeLabels = Object.fromEntries(
    [...new Set((data?.lines ?? []).map((l) => l.due_at))].map((iso) => [
      iso,
      timeFormat.format(new Date(iso)).replace(/[  ]/g, ' '),
    ]),
  );

  return (
    <ProductionView
      key={day}
      branchId={branchId}
      data={data}
      stations={stations}
      days={days}
      day={day}
      dayLabel={dayFormat.format(noonOf(day))}
      initialEvent={query.event ?? null}
      initialStation={query.station ?? null}
      timeLabels={timeLabels}
      timeZone={timeZone}
    />
  );
}
