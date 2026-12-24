import { getLocale, getTranslations } from 'next-intl/server';
import { DEFAULT_UI_LOCALE, formatCurrency, hasFeature, intlLocaleFor, isUiLocale, isValidTimeZone } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { addDays, localDay } from '../reports/_components/report-range';
import { CateringBoard, type BoardRow } from './_components/catering-board';
import { BOARD_DAYS, cardDeclined, type BoardStatus, type InstallmentStatus } from './_components/quote-model';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ from?: string; to?: string }>;
}

/** What get_catering_board answers, as far as this page reads it. */
interface BoardAnswer {
  max_events_per_day: number;
  quotes: {
    id: string;
    event_name: string;
    event_at: string;
    guests: number;
    customer_name: string | null;
    phone: string | null;
    board_status: BoardStatus;
    total: number | null;
    paid: number;
    due_next: { amount: number; due_at: string; status: InstallmentStatus; last_error: string | null } | null;
    refund_open: boolean;
  }[];
  counts: Partial<Record<BoardStatus, number>>;
  events_per_day: { date: string; events: number }[];
}

/** A real calendar day: Date.parse alone takes 2026-02-31, which the database then refuses. */
const isDay = (v: string | undefined): v is string =>
  !!v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`)) && addDays(v, 0) === v;

/** The dates in the address, else a week back to 60 days on. get_catering_board reads 92 days at most. */
function boardRange(from: string | undefined, to: string | undefined, today: string) {
  const a = isDay(from) ? from : addDays(today, -7);
  const b = isDay(to) ? to : addDays(today, 60);
  const start = a < b ? a : b;
  const end = a < b ? b : a;
  const last = addDays(start, BOARD_DAYS);
  return { from: start, to: end < last ? end : last };
}

export default async function CateringPage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const query = await searchParams;
  const [{ supabase, branch, can, subscription }, t, requestLocale] = await Promise.all([
    getBranchAccess(branchId, `/b/${branchId}/catering`),
    getTranslations('catering'),
    getLocale(),
  ]);
  if (!can('orders.view')) {
    const tAccess = await getTranslations('shell.pageAccess');
    return <AccessDenied title={tAccess('title')} reason={t('noAccess', { branch: branch.name })} />;
  }
  if (!hasFeature(subscription.entitlements, 'catering')) {
    return <LockedFeature feature="catering" description={t('locked')} />;
  }

  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  const today = localDay(new Date(), timeZone);
  const range = boardRange(query.from, query.to, today);
  const { data, error } = await supabase.rpc('get_catering_board', {
    p_branch_id: branchId,
    p_from: range.from,
    p_to: range.to,
  });
  if (error) console.error('[catering] board read failed', error.message);
  const board = error ? null : (data as unknown as BoardAnswer);

  // Every date and amount is written here, so the browser's first render matches this HTML.
  const intl = intlLocaleFor(isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE);
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  const currency = typeof settings.currency === 'string' ? settings.currency : 'USD';
  const money = (n: number | null) => (n === null ? '—' : formatCurrency(Number(n), currency));
  const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, ' ');
  const whenFormat = new Intl.DateTimeFormat(intl, { timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const dueFormat = new Intl.DateTimeFormat(intl, { timeZone, month: 'short', day: 'numeric' });
  const dayFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

  const rows: BoardRow[] = (board?.quotes ?? []).map((q) => ({
    id: q.id,
    name: q.event_name,
    when: plain(whenFormat.format(new Date(q.event_at))),
    customer: [q.customer_name, q.phone].filter(Boolean).join(' · '),
    guests: q.guests,
    total: money(q.total),
    paid: money(q.paid),
    status: q.board_status,
    due: q.due_next && {
      date: dueFormat.format(new Date(q.due_next.due_at)),
      amount: money(q.due_next.amount),
      status: q.due_next.status,
      declined: cardDeclined(q.due_next),
    },
    refundOpen: q.refund_open,
  }));
  // Two weeks of the range, from today when the range has it.
  const first = today >= range.from && today <= range.to ? today : range.from;
  const booked = new Map((board?.events_per_day ?? []).map((d) => [d.date, d.events]));
  const days = Array.from({ length: 14 }, (_, i) => addDays(first, i))
    .filter((day) => day <= range.to)
    .map((day) => ({ day, label: dayFormat.format(new Date(`${day}T12:00:00Z`)), events: booked.get(day) ?? 0 }));

  return (
    <CateringBoard
      branchId={branchId}
      range={range}
      rows={board && rows}
      counts={board?.counts ?? {}}
      days={days}
      limit={board?.max_events_per_day ?? 0}
    />
  );
}
