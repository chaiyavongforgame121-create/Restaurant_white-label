'use client';

import * as React from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { AlertTriangle, ClipboardList, Printer } from 'lucide-react';
import { DEFAULT_UI_LOCALE, intlLocaleFor, isUiLocale } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, cn } from '@favornoms/ui';
import { stationLabel, type KitchenStation } from '@/lib/kitchen-stations';
import {
  eventsOf,
  labelsOf,
  packList,
  productionSummary,
  stockWarnings,
  type ProductionData,
  type ProductionEvent,
} from './production-model';
import {
  LABEL_SIZES,
  labelsHtml,
  packListHtml,
  prepSheetHtml,
  printHtml,
  type LabelSize,
  type PrintHeader,
  type PrintWords,
} from './print-html';

interface Props {
  branchId: string;
  /** Null when the read failed: an empty day would read as "nothing booked". */
  data: ProductionData | null;
  /** The branch's stations in its order; null when that read failed (keys are shown instead). */
  stations: KitchenStation[] | null;
  /** Today and the next 6 days of the branch's calendar, labelled by the server. */
  days: { key: string; label: string }[];
  day: string;
  dayLabel: string;
  initialEvent: string | null;
  initialStation: string | null;
  /** Each line's due time in the branch zone, written by the server (hydration-safe). */
  timeLabels: Record<string, string>;
  timeZone: string;
}

const SIZE_KEY: Record<LabelSize, 'size3x2' | 'size4x6' | 'sizeLetter'> = {
  '3x2': 'size3x2',
  '4x6': 'size4x6',
  letter: 'sizeLetter',
};

const SELECT_CLS =
  'h-11 w-full rounded-xl border border-border bg-background px-3 text-sm outline-none transition-colors focus-visible:border-primary';

/** The station keys of what is shown for `event`, as the pills list them: a filter never empties the summary. */
function stationsOf(lines: ProductionData['lines'], event: string | null, order: readonly string[]): string[] {
  return productionSummary(lines, { event, order }).map((s) => s.station);
}

/** Keeps ?event= and ?station= in the address without a new server read. */
function setQuery(name: 'event' | 'station', value: string | null) {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(name, value);
  else url.searchParams.delete(name);
  window.history.replaceState(null, '', url.toString());
}

export function ProductionView({
  branchId,
  data,
  stations,
  days,
  day,
  dayLabel,
  initialEvent,
  initialStation,
  timeLabels,
  timeZone,
}: Props) {
  const t = useTranslations('production');
  const tMenu = useTranslations('menu');
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const eventSelectId = React.useId();
  const eventsHeadingId = React.useId();

  const lines = React.useMemo(() => data?.lines ?? [], [data]);
  const order = React.useMemo(() => (stations ?? []).map((s) => s.key), [stations]);
  const events = React.useMemo(() => eventsOf(lines), [lines]);
  const [event, setEvent] = React.useState<string | null>(() =>
    initialEvent && events.some((e) => e.key === initialEvent) ? initialEvent : null,
  );
  const pills = React.useMemo(() => stationsOf(lines, event, order), [lines, event, order]);
  const [station, setStation] = React.useState<string | null>(() =>
    initialStation && stationsOf(lines, event, order).includes(initialStation) ? initialStation : null,
  );
  const [size, setSize] = React.useState<LabelSize>('3x2');
  const [problem, setProblem] = React.useState<string | null>(null);

  const summary = React.useMemo(() => productionSummary(lines, { event, station, order }), [lines, event, station, order]);
  const warnings = React.useMemo(() => stockWarnings(lines, data?.stock ?? []), [lines, data]);
  const notFinal = summary.some((s) => s.notFinal > 0);
  const selected = events.find((e) => e.key === event) ?? null;

  const stationName = (key: string) =>
    stationLabel(key, stations ?? [], (k) => tMenu(`stations.${k}`), t('noStation'));
  const eventTitle = (e: ProductionEvent) => e.title ?? (e.order_number ? t('order', { number: e.order_number }) : '');
  const eventDetails = (e: ProductionEvent) =>
    [
      e.round_name,
      timeLabels[e.due_at],
      e.title && e.order_number ? t('order', { number: e.order_number }) : null,
      e.people > 0 ? t('people', { count: e.people }) : null,
      t('portions', { count: e.portions }),
    ].filter((x): x is string => !!x);

  const chooseEvent = (value: string | null) => {
    setEvent(value);
    setQuery('event', value);
    if (station && !stationsOf(lines, value, order).includes(station)) {
      setStation(null);
      setQuery('station', null);
    }
  };
  const chooseStation = (value: string | null) => {
    setStation(value);
    setQuery('station', value);
  };

  // Words and times for a sheet, made when it is printed (never during render).
  const words = (): PrintWords => ({
    final: t('final'),
    notFinal: t('notFinal'),
    dish: t('dish'),
    qty: t('qty'),
    dropPoint: t('dropPoint'),
    noDropPoint: t('noDropPoint'),
    everyone: t('everyone'),
    nOfTotal: (n, total) => t('nOfTotal', { n, total }),
    allergens: (list) => t('allergens', { list }),
    packedAt: (time) => t('packedAt', { time }),
    order: (number) => t('order', { number }),
    station: stationName,
  });
  const header = (kind: string, e: ProductionEvent | null, extra: string[], final: boolean): PrintHeader => ({
    title: `${kind} · ${e ? eventTitle(e) : dayLabel}`,
    details: [...(e ? [dayLabel, ...eventDetails(e)] : []), ...extra],
    final,
  });
  const print = (html: string) => setProblem(printHtml(html) ? null : t('popupBlocked'));

  // The summary as shown (its event and station); an event's own buttons print all of it.
  const printShown = () =>
    print(
      prepSheetHtml(
        summary,
        header(t('printPrep'), selected, [station ? stationName(station) : t('allStations')], !notFinal),
        words(),
      ),
    );
  const printPrep = (e: ProductionEvent) =>
    print(prepSheetHtml(productionSummary(lines, { event: e.key, order }), header(t('printPrep'), e, [], e.final), words()));
  const printPack = (e: ProductionEvent) =>
    print(packListHtml(packList(lines, e.key), header(t('printPack'), e, [], e.final), words()));
  const printLabels = (e: ProductionEvent) => {
    const packedAt = new Intl.DateTimeFormat(intlLocaleFor(locale), {
      timeZone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date());
    print(labelsHtml(labelsOf(lines, e.key), size, words(), { title: `${t('printLabels')} · ${eventTitle(e)}`, packedAt }));
  };

  const dayHref = (key: string) => {
    const q = new URLSearchParams({ day: key });
    if (station) q.set('station', station);
    return `/b/${branchId}/production?${q.toString()}`;
  };

  const pill = (value: string | null, label: string) => (
    <button
      key={value ?? 'all'}
      type="button"
      aria-pressed={station === value}
      onClick={() => chooseStation(value)}
      className={cn(
        'focus-ring inline-flex min-h-touch items-center whitespace-nowrap rounded-full border px-4 text-sm font-medium',
        station === value ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:bg-muted',
      )}
    >
      {label}
    </button>
  );

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-4 px-2 lg:px-0">
        <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
        <p className="mt-1 text-muted-foreground">{dayLabel}</p>
      </header>

      <div className="space-y-4 px-2 lg:px-0">
        <nav aria-label={t('day')}>
          <ul className="flex gap-2 overflow-x-auto pb-1">
            {days.map((d) => (
              <li key={d.key}>
                <Link
                  href={dayHref(d.key)}
                  scroll={false}
                  aria-current={d.key === day ? 'date' : undefined}
                  className={cn(
                    'focus-ring inline-flex min-h-touch items-center whitespace-nowrap rounded-full border px-4 text-sm font-medium',
                    d.key === day ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:bg-muted',
                  )}
                >
                  {d.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        {problem && (
          <p role="alert" className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {problem}
          </p>
        )}

        {data === null ? (
          <p role="alert" className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {t('loadFailed')}
          </p>
        ) : lines.length === 0 ? (
          <Card>
            <EmptyState icon={<ClipboardList className="h-7 w-7" />} title={t('empty')} />
          </Card>
        ) : (
          <>
            {warnings.length > 0 && (
              <div role="status" className="flex items-start gap-2 rounded-xl bg-warning/10 px-4 py-3 text-sm">
                <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <ul className="space-y-0.5">
                  {warnings.map((w) => (
                    <li key={w.menu_item_id}>{t('stockWarn', { dish: w.name, booked: w.booked, stock: w.stock })}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_20rem]">
              <div className="min-w-0 space-y-3">
                <div className="flex flex-wrap items-end gap-3">
                  <label htmlFor={eventSelectId} className="min-w-0 flex-1 sm:max-w-sm">
                    <span className="mb-1 block text-sm font-medium">{t('events')}</span>
                    <select
                      id={eventSelectId}
                      value={event ?? ''}
                      onChange={(e) => chooseEvent(e.target.value || null)}
                      className={SELECT_CLS}
                    >
                      <option value="">{t('allEvents')}</option>
                      {events.map((e) => (
                        <option key={e.key} value={e.key}>
                          {[eventTitle(e), e.round_name, timeLabels[e.due_at]].filter(Boolean).join(' · ')}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-touch"
                    leftIcon={<Printer className="h-4 w-4" />}
                    onClick={printShown}
                  >
                    {t('printPrep')}
                  </Button>
                </div>

                <div role="group" aria-label={t('allStations')} className="flex gap-2 overflow-x-auto pb-1">
                  {pill(null, t('allStations'))}
                  {pills.map((key) => pill(key, stationName(key)))}
                </div>

                {notFinal && (
                  <p className="rounded-xl bg-warning/10 px-4 py-3 text-sm">{t('notFinalHint')}</p>
                )}

                {summary.map((s) => (
                  <Card key={s.station} className="overflow-hidden p-0">
                    <table className="w-full text-sm">
                      <caption className="px-4 pt-3 text-left font-display text-base font-semibold">
                        {stationName(s.station)}
                      </caption>
                      <thead>
                        <tr className="text-xs text-muted-foreground">
                          <th scope="col" className="px-4 py-2 text-left font-medium">{t('dish')}</th>
                          <th scope="col" className="px-3 py-2 text-right font-medium">{notFinal ? t('final') : t('qty')}</th>
                          {notFinal && <th scope="col" className="px-4 py-2 text-right font-medium">{t('notFinal')}</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {s.rows.map((r) => (
                          <tr key={r.key} className="border-t border-border/60">
                            <th scope="row" className="px-4 py-2 text-left font-medium">
                              {r.name}
                              {r.options.length > 0 && (
                                <span className="block text-xs font-normal text-muted-foreground">{r.options.join(', ')}</span>
                              )}
                            </th>
                            <td className="px-3 py-2 text-right font-semibold tabular-nums">{r.final}</td>
                            {notFinal && (
                              <td className="px-4 py-2 text-right font-semibold tabular-nums text-warning">
                                {r.notFinal > 0 ? r.notFinal : ''}
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </Card>
                ))}
              </div>

              <section aria-labelledby={eventsHeadingId} className="min-w-0 space-y-3">
                <div className="flex flex-wrap items-end justify-between gap-2">
                  <h2 id={eventsHeadingId} className="font-display text-lg font-semibold">{t('events')}</h2>
                  <label className="text-sm">
                    <span className="mb-1 block font-medium">{t('labelSize')}</span>
                    <select value={size} onChange={(e) => setSize(e.target.value as LabelSize)} className={SELECT_CLS}>
                      {LABEL_SIZES.map((s) => (
                        <option key={s} value={s}>{t(SIZE_KEY[s])}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <ul className="space-y-2">
                  {events.map((e) => {
                    const title = eventTitle(e);
                    return (
                      <li key={e.key}>
                        <Card className="p-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="truncate font-semibold">{title}</p>
                              <p className="text-xs text-muted-foreground">{eventDetails(e).join(' · ')}</p>
                            </div>
                            <Badge variant={e.final ? 'success' : 'warning'} className="shrink-0">
                              {e.final ? t('final') : t('notFinal')}
                            </Badge>
                          </div>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <Button size="sm" variant="soft" className="min-h-touch" aria-label={`${t('printPrep')} · ${title}`} onClick={() => printPrep(e)}>
                              {t('printPrep')}
                            </Button>
                            <Button size="sm" variant="soft" className="min-h-touch" aria-label={`${t('printPack')} · ${title}`} onClick={() => printPack(e)}>
                              {t('printPack')}
                            </Button>
                            <Button size="sm" variant="soft" className="min-h-touch" aria-label={`${t('printLabels')} · ${title}`} onClick={() => printLabels(e)}>
                              {t('printLabels')}
                            </Button>
                          </div>
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
