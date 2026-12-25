'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CalendarDays } from 'lucide-react';
import { formatCurrency } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, Sheet, useAlert, useConfirm, usePrompt } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { useMealAction } from './meal-client';
import { fitDays, startPicks, type MealMenu } from './meal-plan-model';
import { Done, Problem } from './meal-plans-view';

/** One person's meal on one date, its time and amount already written by the server. */
export interface MealRow {
  id: string;
  person: string;
  customer: string;
  plan: string;
  /** Its entry in `menus`. */
  menu: string;
  dishes: string;
  /** The dishes' ids. */
  items: string[];
  note: string | null;
  time: string;
  channel: 'pickup' | 'delivery';
  status: 'scheduled' | 'paused' | 'ordered';
  /** What skipping it gives back, `fee` included. */
  amount: string;
  /** The date's delivery fee, when nobody else on the plan eats then. */
  fee: string | null;
  /** What the kitchen order failed on; null when nothing did. */
  error: string | null;
  orderNumber: string | null;
  /** What staff may still do with it; all false once the order exists. */
  can: { pick: boolean; move: boolean; skip: boolean; card: boolean };
}

export interface MealDay {
  date: string;
  label: string;
  /** Who eats that day; people on hold are not counted, as in `dishes`. */
  people: number;
  dishes: { id: string; name: string; count: number }[];
  /** Failed orders first. */
  rows: MealRow[];
}

interface Props {
  branchId: string;
  basePath: string;
  currency: string;
  range: { from: string; to: string };
  /** Null when the read failed: an empty list would read as "nothing to cook". */
  days: MealDay[] | null;
  /** What a meal can be changed to, by plan name; every row with `can.pick` has its plan here. */
  menus: Record<string, MealMenu>;
  canChange: boolean;
  /** The viewer may open the production page. */
  production: boolean;
}

const DATE_CLS =
  'h-11 rounded-xl border border-border bg-background px-3 text-sm tabular-nums outline-none transition-colors focus-visible:border-primary';
/** meal_plan_days.error values with their own sentence; anything else is the database's own words. */
const REASONS = [
  'service_date_passed', 'no_active_dish', 'branch_closed_at_scheduled_time', 'delivery_not_available_at_that_time', 'outside_scheduling_window',
] as const;

export function MealDays({ branchId, basePath, currency, range, days, menus, canChange, production }: Props) {
  const t = useTranslations('mealPlans');
  const tRange = useTranslations('reports.range');
  const router = useRouter();
  const [draft, setDraft] = React.useState(range);
  React.useEffect(() => setDraft({ from: range.from, to: range.to }), [range.from, range.to]);
  const [open, setOpen] = React.useState<{ row: MealRow; label: string } | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  const setDate = (field: 'from' | 'to', value: string) => {
    const typed = { ...draft, [field]: value };
    // A year being typed passes through 0002, 0020 and 0202: nothing is read until it is a real one.
    if (![typed.from, typed.to].every((day) => /^2\d{3}-/.test(day))) return setDraft(typed);
    const next = fitDays(typed, field);
    setDraft(next);
    router.replace(`${basePath}?tab=days&from=${next.from}&to=${next.to}`);
  };
  const reason = (code: string) => {
    const known = REASONS.find((r) => r === code);
    return t(`days.reason_${known ?? 'other'}`);
  };

  return (
    <>
      <Done text={done} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <input type="date" aria-label={tRange('fromDate')} value={draft.from} onChange={(e) => setDate('from', e.target.value)} className={DATE_CLS} />
        <span aria-hidden>–</span>
        <input type="date" aria-label={tRange('toDate')} value={draft.to} onChange={(e) => setDate('to', e.target.value)} className={DATE_CLS} />
      </div>
      {days === null ? (
        <Problem>{t('loadFailed')}</Problem>
      ) : days.length === 0 ? (
        <Card className="p-8">
          <EmptyState icon={<CalendarDays className="h-8 w-8" />} title={t('days.empty')} />
        </Card>
      ) : (
        <ol className="space-y-4">
          {days.map((d) => {
            const failed = d.rows.filter((r) => r.error).length;
            return (
              <li key={d.date}>
                <Card className="p-4 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <h2 className="text-base font-semibold">{d.label}</h2>
                    <span className="text-muted-foreground">{t('days.people', { count: d.people })}</span>
                  </div>
                  {failed > 0 && <Problem className="mt-3">{t('days.failedCount', { count: failed })}</Problem>}
                  <ul className="mt-3 grid gap-x-6 gap-y-1 sm:grid-cols-2">
                    {d.dishes.map((dish) => (
                      <li key={dish.id} className="flex justify-between gap-3 border-b border-border/60 py-1">
                        <span className="min-w-0 break-words">{dish.name}</span>
                        <span className="font-semibold tabular-nums">×{dish.count}</span>
                      </li>
                    ))}
                  </ul>
                  {production && (
                    <Link href={`/b/${branchId}/production?day=${d.date}`} className="focus-ring mt-2 inline-flex min-h-touch items-center rounded font-semibold text-primary hover:underline">
                      {t('days.production')}
                    </Link>
                  )}
                  <details open={failed > 0} className="mt-1">
                    <summary className="focus-ring flex min-h-touch cursor-pointer items-center rounded font-semibold">
                      {t('days.meals', { count: d.rows.length })}
                    </summary>
                    <ul className="divide-y divide-border">
                      {d.rows.map((r) => (
                        <li key={r.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                          <div className="min-w-0 flex-1 basis-56">
                            <p className="font-semibold">
                              {r.person} {r.status === 'paused' && <Badge variant="info">{t('status.paused')}</Badge>}
                            </p>
                            <p>{r.dishes || t('days.noDish')}</p>
                            {r.note && <p className="font-medium">{t('days.note', { note: r.note })}</p>}
                            <p className="text-muted-foreground">{[r.time, t(`channel.${r.channel}`), r.plan].join(' · ')}</p>
                            <p className="text-muted-foreground">{r.customer}</p>
                            {r.error && (
                              <p className="mt-1 font-semibold text-danger">
                                {t(r.can.move ? 'days.orderFailed' : r.can.pick ? 'days.orderFailedPick' : 'days.orderFailedSkip')} ({reason(r.error)})
                              </p>
                            )}
                          </div>
                          {r.orderNumber ? (
                            <Link
                              href={`/b/${branchId}/orders?q=${encodeURIComponent(r.orderNumber)}`}
                              className="focus-ring inline-flex min-h-touch items-center rounded font-semibold text-primary hover:underline"
                            >
                              {t('days.order', { number: r.orderNumber })}
                            </Link>
                          ) : (
                            canChange && (r.can.pick || r.can.move || r.can.skip) && (
                              <Button
                                variant="soft"
                                size="sm"
                                className="max-md:min-h-touch"
                                aria-label={`${t('days.change')}: ${r.person}, ${d.label}`}
                                onClick={() => { setDone(null); setOpen({ row: r, label: d.label }); }}
                              >
                                {t('days.change')}
                              </Button>
                            )
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                </Card>
              </li>
            );
          })}
        </ol>
      )}
      {open && (
        <MealDaySheet
          row={open.row}
          menu={menus[open.row.menu]}
          label={open.label}
          reason={open.row.error && reason(open.row.error)}
          currency={currency}
          onClose={() => setOpen(null)}
          onDone={(text) => { setOpen(null); setDone(text); }}
        />
      )}
    </>
  );
}

function MealDaySheet({ row, menu, label, reason, currency, onClose, onDone }: {
  row: MealRow;
  menu: MealMenu | undefined;
  label: string;
  reason: string | null;
  currency: string;
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const t = useTranslations('mealPlans');
  const confirm = useConfirm();
  const prompt = usePrompt();
  const notify = useAlert();
  const { run, busy, error } = useMealAction();
  const [date, setDate] = React.useState('');
  const [picks, setPicks] = React.useState(() => (menu ? startPicks(row.items, menu) : []));
  // The place of a dish that left the menu must get another, or the meal would lose one the customer paid for.
  const needed = Math.max(1, row.items.length);
  const chosen = picks.filter(Boolean);
  const act = (action: string, args: Record<string, string | string[]>) =>
    run('staff_meal_day_action', { p_day_id: row.id, p_action: action, p_args: args });
  const skip = async (mode: 'credit' | 'refund' | 'cash') => {
    const button = t(`days.skip_${mode}`);
    const title = `${button}: ${row.person}, ${label}`;
    const body = [t(`days.body_${mode}`, { amount: row.amount }), row.fee && t('days.feeNote', { fee: row.fee })].filter(Boolean).join(' ');
    let note: string | null = null;
    if (mode === 'cash') {
      note = await prompt({ title, body, placeholder: t('subs.cashNote'), confirmLabel: button });
      if (note === null) return;
    } else if (!(await confirm({ title, body, confirmLabel: button, destructive: mode === 'refund' }))) return;
    const done = await act(`skip_${mode}`, note === null ? {} : { note });
    if (!done) return;
    // Someone else of that date may have been skipped or moved since this page was read, and the fee with them.
    const { credited, refunded } = done.data as { credited?: number; refunded?: number };
    const amount = formatCurrency(credited ?? refunded ?? 0, currency);
    onDone(t('days.doneSkipped', { name: row.person, amount }));
    if (mode === 'cash' && amount !== row.amount) await notify({ title: t('subs.cashDue', { amount }), body: t('subs.cashChanged') });
  };
  const pick = async () => {
    if (await act('pick', { items: chosen })) onDone(t('days.donePicked', { name: row.person }));
  };
  const move = async () => {
    if (await act('move', { date })) onDone(t('days.doneMoved', { name: row.person }));
  };
  const title = `${row.person}, ${label}`;
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <div className="space-y-6 px-5 pb-8 pt-2 text-sm">
        <p>
          <span className="block font-semibold">{row.dishes || t('days.noDish')}</span>
          <span className="block text-muted-foreground">{row.plan} · {row.customer}</span>
          {reason && <span className="mt-1 block font-semibold text-danger">{reason}</span>}
        </p>
        {error && <Problem>{error}</Problem>}
        {row.can.pick && menu && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (chosen.length > 0 && !busy) void pick();
            }}
          >
            {picks.map((value, i) => (
              <Labeled key={i} label={t('days.pickDish', { n: i + 1 })}>
                <select required={i < needed} className={INPUT_CLS} value={value} onChange={(e) => setPicks((all) => all.map((p, n) => (n === i ? e.target.value : p)))}>
                  <option value="">{t(i < needed ? 'editor.chooseDish' : 'editor.noDish')}</option>
                  {menu.dishes.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </Labeled>
            ))}
            <Button type="submit" fullWidth disabled={busy || chosen.length === 0}>{t('days.pick')}</Button>
          </form>
        )}
        {row.can.move && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (date && !busy) void move();
            }}
          >
            <Labeled label={t('days.moveTo')}>
              <input type="date" required className={INPUT_CLS} value={date} onChange={(e) => setDate(e.target.value)} />
            </Labeled>
            <Button type="submit" fullWidth disabled={busy || !date}>{t('days.move')}</Button>
          </form>
        )}
        {row.can.skip && (
          <div className="grid gap-2">
            <Button variant="soft" disabled={busy} onClick={() => skip('credit')}>{t('days.skip_credit')}</Button>
            {row.can.card && <Button variant="soft" disabled={busy} onClick={() => skip('refund')}>{t('days.skip_refund')}</Button>}
            <Button variant="soft" disabled={busy} onClick={() => skip('cash')}>{t('days.skip_cash')}</Button>
          </div>
        )}
      </div>
    </Sheet>
  );
}
