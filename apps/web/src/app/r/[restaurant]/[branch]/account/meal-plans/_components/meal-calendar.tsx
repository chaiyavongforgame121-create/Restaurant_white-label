'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ChevronLeft } from 'lucide-react';
import { formatOrderAddress } from '@favornoms/database/queries';
import { formatMoney } from '@favornoms/shared';
import { Badge, Button, Card, cn, DialogProvider, Sheet, useConfirm } from '@favornoms/ui';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import {
  cancelPlan,
  isSignedOut,
  mealPlanErrorText,
  moveDay,
  pausePlan,
  payPlan,
  pickDishes,
  renewPlan,
  resumePlan,
  setAutoRenew,
  skipDay,
  type MealPlanError,
  type MealPlanResult,
} from '../../../meal-plans/_components/meal-plans-client';
import {
  calendarWeeks,
  canRenew,
  dateIn,
  dateLabel,
  dayActions,
  dayState,
  dishesById,
  givesBack,
  moveDates,
  nutritionOf,
  payableNow,
  renewEveryDays,
  STATUS_BADGE,
  type CalendarDate,
  type MealDay,
  type Member,
  type MySubscription,
} from '../../../meal-plans/_components/meal-plans-model';
import { Allergens, nutritionText, PlanFacts, useUiLocale } from '../../../meal-plans/_components/plan-parts';

interface Props {
  base: string;
  sub: MySubscription;
  /** The server's clock: the first render on both sides reads the same cutoffs. */
  renderedAt: number;
}

export function MealCalendar(props: Props) {
  return (
    <DialogProvider>
      <Calendar {...props} />
    </DialogProvider>
  );
}

type Panel = { kind: 'day'; dayId: string } | { kind: 'cancel' } | { kind: 'renew' };

function Calendar({ base, sub, renderedAt }: Props) {
  const t = useTranslations('mealPlans');
  const tc = useTranslations('common');
  const locale = useUiLocale();
  const router = useRouter();
  const confirm = useConfirm();
  const [now, setNow] = React.useState(renderedAt);
  React.useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const [panel, setPanel] = React.useState<Panel | null>(null);
  const [working, setWorking] = React.useState<'pay' | 'change' | null>(null);
  // Busy until the fresh plan is on the page: nothing is pressed twice on what was there before.
  const [refreshing, startRefresh] = React.useTransition();
  const busy = working !== null || refreshing;
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const path = `${base}/account/meal-plans/${sub.id}`;
  const { plan } = sub;
  const dishes = dishesById(sub.dishes);
  const due = payableNow(sub, now);
  const renewal = sub.installments.find((i) => i.kind === 'renewal' && i !== due);
  const live = sub.status === 'active' || sub.status === 'paused';
  const cancellable = live && sub.remaining.days > 0;
  const autoRenewShown = sub.auto_renew || (live && plan.auto_renew_allowed && sub.saved_cards && sub.card_ready);
  const openDay = panel?.kind === 'day' ? sub.days.find((d) => d.id === panel.dayId) : undefined;
  const openMember = openDay && sub.members.find((m) => m.id === openDay.member_id);

  const refused = (e: MealPlanError) => {
    if (isSignedOut(e)) {
      router.push(`${base}/sign-in?next=${encodeURIComponent(path)}`);
      return;
    }
    setError(mealPlanErrorText(t, e));
  };
  /** One change; the page then shows the plan as it stands now, refused or not. */
  const run = async <R,>(call: () => Promise<MealPlanResult<R>>, done?: (data: R) => string) => {
    setWorking('change');
    setError(null);
    setNotice(null);
    const res = await call();
    setWorking(null);
    setPanel(null);
    if (res.error) refused(res.error);
    else setNotice(done ? done(res.data) : t('done.saved'));
    startRefresh(() => router.refresh());
  };
  /** Pay or renew: on to the pay page, or back to this one when the counter takes the money. */
  const pay = async (call: () => Promise<MealPlanResult<{ pay_path: string | null }>>) => {
    setWorking('pay');
    setError(null);
    setNotice(null);
    const res = await call();
    setWorking(null);
    if (res.error) refused(res.error);
    else if (res.data.pay_path) router.push(res.data.pay_path);
    // Back from the pay page must not show the plan as it was before it was paid.
    startRefresh(() => router.refresh());
  };

  const pause = async () => {
    if (await confirm({ title: t('pause'), body: t('pauseConfirm'), confirmLabel: t('pause'), cancelLabel: tc('back') })) {
      await run(() => pausePlan(sub.id));
    }
  };
  const skip = async (day: MealDay, mode: 'credit' | 'refund') => {
    const ok = await confirm({
      title: t(mode === 'credit' ? 'day.skipCredit' : 'day.skipRefund'),
      body: t('skipConfirm', { amount: formatMoney(givesBack(sub, [day])) }),
      cancelLabel: tc('back'),
    });
    if (!ok) return;
    await run(
      () => skipDay(day.id, mode),
      (d) => (mode === 'credit' ? t('done.credited', { amount: formatMoney(Number(d.credited)) }) : t('done.refunded', { amount: formatMoney(Number(d.refunded)) })),
    );
  };
  const cancel = (mode: 'credit' | 'refund') =>
    run(
      () => cancelPlan(sub.id, mode),
      (d) => (Number(d.amount) > 0 ? t(mode === 'credit' ? 'done.credited' : 'done.refunded', { amount: formatMoney(Number(d.amount)) }) : t('done.saved')),
    );
  /** Nothing was paid yet, so there is nothing to give back. */
  const cancelUnpaid = async () => {
    if (await confirm({ title: t('cancelUnpaid'), confirmLabel: t('cancelUnpaid'), cancelLabel: tc('back'), destructive: true })) {
      await cancel('credit');
    }
  };

  return (
    <div className="container max-w-6xl space-y-5 py-6">
      <header className="space-y-3">
        <Link
          href={`${base}/account/meal-plans`}
          className="focus-ring inline-flex min-h-touch items-center gap-1 rounded-full pr-3 text-sm font-semibold text-primary"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          {t('myPlans')}
        </Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="min-w-0 break-words font-display text-2xl font-bold">{plan.name}</h1>
          <Badge variant={STATUS_BADGE[sub.status]} className="px-3 py-1 text-sm">
            {t(`status.${sub.status}`)}
          </Badge>
        </div>
      </header>

      <Card className="space-y-4 p-4 md:p-6">
        <div className="space-y-1">
          <PlanFacts plan={plan} />
          {sub.term_start && sub.term_end && (
            <p className="text-sm">
              {dateLabel(sub.term_start, locale)} – {dateLabel(sub.term_end, locale)}
            </p>
          )}
          {sub.delivery_address != null && (
            <p className="break-words text-sm">
              {t('address')}: {formatOrderAddress(sub.delivery_address as Parameters<typeof formatOrderAddress>[0])}
            </p>
          )}
        </div>

        {sub.installments.some((i) => i.status === 'processing') && (
          <p className="text-sm" role="status">
            {t('paymentProcessing')}
          </p>
        )}
        {due && !sub.card_ready && (
          <p className="rounded-xl bg-muted px-4 py-3 text-sm">
            <span className="font-semibold tabular-nums">{formatMoney(Number(due.amount))}</span> · {t('payAtCounter')}
          </p>
        )}
        {/* Not before the first payment: until a term starts, the renewal's date is a placeholder. */}
        {live && sub.auto_renew && renewal && renewal.status !== 'processing' && (
          <p className="text-sm">
            {t('renewsOn', { date: dateLabel(dateIn(renewal.due_at, sub.timezone), locale), amount: formatMoney(Number(renewal.amount)) })}
          </p>
        )}

        {autoRenewShown && (
          <button
            type="button"
            role="switch"
            aria-checked={sub.auto_renew}
            disabled={busy}
            // Off is one click with no question; on asks for the consent first.
            onClick={() => (sub.auto_renew ? run(() => setAutoRenew(sub.id, false)) : setPanel({ kind: 'renew' }))}
            className="focus-ring flex min-h-touch w-full max-w-md items-center justify-between gap-3 rounded-xl border border-border px-3 py-2 text-left text-sm font-medium disabled:opacity-60"
          >
            {t('autoRenew')}
            <span className={cn('shrink-0 rounded-full px-3 py-1 font-semibold', sub.auto_renew ? 'bg-primary text-primary-foreground' : 'bg-muted')} aria-hidden>
              {t(sub.auto_renew ? 'on' : 'off')}
            </span>
          </button>
        )}

        <div className="flex flex-wrap gap-2">
          {due && sub.card_ready && (
            <Button disabled={busy} loading={working === 'pay'} onClick={() => pay(() => payPlan(sub.id))}>
              {t('pay', { amount: formatMoney(Number(due.amount)) })}
            </Button>
          )}
          {canRenew(sub, now) && (
            <Button disabled={busy} loading={working === 'pay'} onClick={() => pay(() => renewPlan(sub.id))}>
              {t('renew')} · {formatMoney(Number(sub.term_amounts.total))}
            </Button>
          )}
          {sub.status === 'active' && (
            <Button variant="outline" disabled={busy} onClick={pause}>
              {t('pause')}
            </Button>
          )}
          {sub.status === 'paused' && (
            <Button disabled={busy} onClick={() => run(() => resumePlan(sub.id))}>
              {t('resume')}
            </Button>
          )}
          {cancellable && (
            <Button
              variant="ghost"
              className="text-destructive"
              disabled={busy}
              onClick={() => {
                setPanel({ kind: 'cancel' });
                // A cutoff may have passed since the page was read, and the sum with it.
                startRefresh(() => router.refresh());
              }}
            >
              {t('cancelRemaining')}
            </Button>
          )}
          {sub.status === 'pending' && (
            <Button variant="ghost" className="text-destructive" disabled={busy} onClick={cancelUnpaid}>
              {t('cancelUnpaid')}
            </Button>
          )}
        </div>
      </Card>

      {/* Stays in sight down the list: the answer is about the day just changed there. */}
      <div className="sticky top-20 z-10 text-sm font-medium">
        {error && (
          <p className="rounded-xl border border-destructive bg-card px-4 py-3 text-destructive shadow-soft" role="alert">
            {error}
          </p>
        )}
        <p className={cn(notice && 'rounded-xl border border-border bg-card px-4 py-3 shadow-soft')} role="status">
          {notice}
        </p>
      </div>

      {/* A list of days on a phone; from a tablet up each week is a row of seven columns, people lined up across it. */}
      {calendarWeeks(sub).map((week) => (
        <ul key={week.start} className="space-y-3 md:grid md:grid-cols-7 md:gap-2 md:space-y-0">
          {week.dates.map((d) => (
            <DateCard key={d.date} date={d} sub={sub} dishes={dishes} now={now} busy={busy} base={base} onOpen={(dayId) => setPanel({ kind: 'day', dayId })} />
          ))}
        </ul>
      ))}

      <Sheet
        open={!!openDay && !!openMember}
        onClose={() => setPanel(null)}
        title={openDay && openMember ? `${openMember.name} · ${dateLabel(openDay.service_date, locale)}` : undefined}
        ariaLabel={openDay && openMember ? t('day.manageFor', { name: openMember.name, date: dateLabel(openDay.service_date, locale) }) : undefined}
        className="md:mx-auto md:max-w-xl"
      >
        {openDay && openMember && (
          <PanelBody key={openDay.id}>
            <DayPanel
              sub={sub}
              day={openDay}
              member={openMember}
              dishes={dishes}
              now={now}
              busy={busy}
              onPick={(items) => run(() => pickDishes(openDay.id, items))}
              onMove={(date) => run(() => moveDay(openDay.id, date))}
              onSkip={(mode) => skip(openDay, mode)}
              onPause={pause}
            />
          </PanelBody>
        )}
      </Sheet>

      <Sheet
        open={panel?.kind === 'cancel' && cancellable}
        onClose={() => setPanel(null)}
        title={t('cancelRemaining')}
        ariaLabel={t('cancelRemaining')}
        className="md:mx-auto md:max-w-xl"
      >
        <PanelBody>
          <CancelForm sub={sub} busy={busy} onCancel={cancel} />
        </PanelBody>
      </Sheet>

      <Sheet
        open={panel?.kind === 'renew'}
        onClose={() => setPanel(null)}
        title={t('autoRenew')}
        ariaLabel={t('autoRenew')}
        className="md:mx-auto md:max-w-xl"
      >
        {/* Built only when asked for: a credit pack has no weekdays to count a term from. */}
        {panel?.kind === 'renew' && (
          <PanelBody>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => setAutoRenew(sub.id, true));
              }}
            >
              <label className="flex min-h-touch cursor-pointer items-start gap-3 text-sm">
                <input type="checkbox" required className="mt-0.5 h-5 w-5 shrink-0 accent-primary" />
                {t('legal.autoRenew', { amount: formatMoney(Number(sub.term_amounts.total)), days: renewEveryDays(plan) })}
              </label>
              <p className="text-sm text-muted-foreground">{t('autoRenewNote')}</p>
              <Button type="submit" fullWidth loading={busy} disabled={busy}>
                {t('turnOn')}
              </Button>
            </form>
          </PanelBody>
        )}
      </Sheet>
    </div>
  );
}

/** Takes the focus while its sheet is open, and hands it back to the button that opened it. */
function PanelBody({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const opener = document.activeElement;
    ref.current?.focus();
    return () => {
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return (
    <div ref={ref} tabIndex={-1} className="space-y-5 px-5 pb-6 outline-none">
      {children}
    </div>
  );
}

type Dishes = ReturnType<typeof dishesById>;

function DateCard({
  date: { date, weekday, meals },
  sub,
  dishes,
  now,
  busy,
  base,
  onOpen,
}: {
  date: CalendarDate;
  sub: MySubscription;
  dishes: Dishes;
  now: number;
  busy: boolean;
  base: string;
  onOpen: (dayId: string) => void;
}) {
  const t = useTranslations('mealPlans');
  const locale = useUiLocale();
  // What will be eaten that day: not the skipped meals.
  const eaten = meals.flatMap((m) => m.days.filter((d) => d.status === 'scheduled' || (d.status === 'ordered' && dayState(d, now) === 'sent')));
  const total = eaten.length > 1 ? nutritionText(t, nutritionOf(eaten.flatMap((d) => d.items.map((i) => i.menu_item_id)), dishes)) : null;

  return (
    <li
      className="min-w-0 rounded-2xl border border-border bg-card p-3 md:grid md:grid-rows-subgrid md:p-2 lg:p-3"
      // Only a grid reads these: on a phone the list is not one.
      style={{ gridColumnStart: weekday + 1, gridRow: `1 / span ${meals.length + 2}` }}
    >
      <h2 className="font-semibold">{dateLabel(date, locale)}</h2>
      {meals.map(({ member, days }) => (
        <div key={member.id} className={cn('min-w-0 space-y-3', days.length > 0 && 'mt-2 border-t border-border/60 py-3')}>
          {days.map((d) => (
            <Meal key={d.id} day={d} member={member} sub={sub} dishes={dishes} now={now} busy={busy} base={base} onOpen={onOpen} />
          ))}
        </div>
      ))}
      {total && (
        <p className="hidden border-t border-border/60 pt-3 text-xs text-muted-foreground md:block">
          {t('dayTotal', { nutrition: total })}
        </p>
      )}
    </li>
  );
}

/** One person's meal on one date: what it is, where it stands in words, and a button when it can still change. */
function Meal({
  day,
  member,
  sub,
  dishes,
  now,
  busy,
  base,
  onOpen,
}: {
  day: MealDay;
  member: Member;
  sub: MySubscription;
  dishes: Dishes;
  now: number;
  busy: boolean;
  base: string;
  onOpen: (dayId: string) => void;
}) {
  const t = useTranslations('mealPlans');
  const locale = useUiLocale();
  const state = dayState(day, now);
  const gone = state === 'credited' || state === 'refunded' || state === 'cancelled';
  const nutrition = gone ? null : nutritionText(t, nutritionOf(day.items.map((i) => i.menu_item_id), dishes));
  return (
    <div className="space-y-1 text-sm">
      <p className="break-words font-medium">{member.name}</p>
      <p className={cn('break-words', gone && 'text-muted-foreground line-through')}>
        {day.items.map((i) => i.name).join(', ') || t('day.noDish')}
      </p>
      {nutrition && <p className="text-xs text-muted-foreground">{nutrition}</p>}
      {state === 'sent' || state === 'cancelled' ? (
        <Link href={`${base}/orders/${day.order_number}`} className="focus-ring inline-flex min-h-touch items-center break-all text-xs font-semibold text-primary underline">
          {t(state === 'sent' ? 'day.sent' : 'day.orderCancelled', { order: day.order_number ?? '' })}
        </Link>
      ) : (
        <p className="text-xs text-muted-foreground">
          {state === 'open' ? t('day.changeUntil', { time: bookedTimeLabel(day.deadline_at, sub.timezone, locale) }) : t(`day.${state}`)}
        </p>
      )}
      {dayActions(sub, day, now).length > 0 && (
        <Button
          variant="soft"
          // A seventh of an upright tablet is under 100 px: the usual padding would cut the word.
          className="max-w-full px-4 text-sm md:px-1 lg:px-4"
          disabled={busy}
          aria-haspopup="dialog"
          aria-label={t('day.manageFor', { name: member.name, date: dateLabel(day.service_date, locale) })}
          onClick={() => onOpen(day.id)}
        >
          {t('day.manage')}
        </Button>
      )}
    </div>
  );
}

const selectClass = 'focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base';

function DayPanel({
  sub,
  day,
  member,
  dishes,
  now,
  busy,
  onPick,
  onMove,
  onSkip,
  onPause,
}: {
  sub: MySubscription;
  day: MealDay;
  member: Member;
  dishes: Dishes;
  now: number;
  busy: boolean;
  onPick: (items: string[]) => void;
  onMove: (date: string) => void;
  onSkip: (mode: 'credit' | 'refund') => void;
  onPause: () => void;
}) {
  const t = useTranslations('mealPlans');
  const locale = useUiLocale();
  const { plan } = sub;
  // The cutoff may pass with the sheet open: its actions go away with it.
  const actions = dayActions(sub, day, now);
  const choices = plan.allowed_item_ids.flatMap((id) => dishes.get(id) ?? []);
  const [picks, setPicks] = React.useState(() =>
    Array.from({ length: plan.picks_per_meal }, (_, i) => {
      const id = day.items[i]?.menu_item_id;
      return id && choices.some((c) => c.id === id) ? id : '';
    }),
  );
  const chosen = picks.filter(Boolean);
  const nutrition = nutritionText(t, nutritionOf(chosen, dishes));
  const dates = actions.includes('move') ? moveDates(sub, day, now) : [];

  return (
    <>
      <p className="text-sm text-muted-foreground">
        {actions.length > 0
          ? t('day.changeUntil', { time: bookedTimeLabel(day.deadline_at, sub.timezone, locale) })
          : t('err.deadline_passed')}
      </p>
      {member.note && (
        <p className="break-words text-sm">
          {t('personNote')}: {member.note}
        </p>
      )}

      {actions.includes('pick') && choices.length > 0 && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            onPick(chosen);
          }}
        >
          <fieldset className="space-y-3">
            <legend className="mb-2 font-semibold">{t('day.change')}</legend>
            {picks.map((pick, i) => {
              const dish = dishes.get(pick);
              return (
                <div key={i} className="space-y-1">
                  <select
                    aria-label={t('day.dishN', { n: i + 1 })}
                    required={i === 0}
                    value={pick}
                    onChange={(e) => setPicks((list) => list.map((p, n) => (n === i ? e.target.value : p)))}
                    className={selectClass}
                  >
                    <option value="">{t('day.pickDish')}</option>
                    {choices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  {dish && <Allergens dish={dish} />}
                </div>
              );
            })}
          </fieldset>
          {nutrition && (
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {nutrition}
            </p>
          )}
          <Button type="submit" fullWidth disabled={busy} loading={busy}>
            {t('day.change')}
          </Button>
        </form>
      )}

      {dates.length > 0 && (
        <form
          className="space-y-3 border-t border-border pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            onMove(String(new FormData(e.currentTarget).get('date')));
          }}
        >
          <label className="block space-y-2">
            <span className="font-semibold">{t('day.move')}</span>
            <select name="date" required defaultValue="" className={selectClass}>
              <option value="">{t('day.pickDate')}</option>
              {dates.map((d) => (
                <option key={d} value={d}>
                  {dateLabel(d, locale)}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" variant="outline" fullWidth disabled={busy}>
            {t('day.move')}
          </Button>
        </form>
      )}

      {actions.some((a) => a === 'skip_credit' || a === 'skip_refund' || a === 'pause') && (
        <div className="space-y-2 border-t border-border pt-4">
          {actions.includes('skip_credit') && (
            <Button variant="outline" fullWidth disabled={busy} onClick={() => onSkip('credit')}>
              {t('day.skipCredit')}
            </Button>
          )}
          {actions.includes('skip_refund') && (
            <Button variant="outline" fullWidth disabled={busy} onClick={() => onSkip('refund')}>
              {t('day.skipRefund')}
            </Button>
          )}
          {actions.includes('pause') && (
            <Button variant="ghost" fullWidth disabled={busy} onClick={onPause}>
              {t('pause')}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

function CancelForm({
  sub,
  busy,
  onCancel,
}: {
  sub: MySubscription;
  busy: boolean;
  onCancel: (mode: 'credit' | 'refund') => void;
}) {
  const t = useTranslations('mealPlans');
  const [mode, setMode] = React.useState<'credit' | 'refund'>('credit');
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        onCancel(mode);
      }}
    >
      <fieldset className="space-y-1">
        <legend className="mb-1 text-sm">
          {t('cancelSummary', { days: sub.remaining.days, amount: formatMoney(Number(sub.remaining.amount)) })}
        </legend>
        {(['credit', 'refund'] as const)
          .filter((m) => m === 'credit' || sub.refund_ok)
          .map((m) => (
            <label key={m} className="flex min-h-touch cursor-pointer items-center gap-3 text-sm font-medium">
              <input type="radio" name="give-back" checked={mode === m} onChange={() => setMode(m)} className="h-5 w-5 shrink-0 accent-primary" />
              {t(m === 'credit' ? 'asCredit' : 'asRefund')}
            </label>
          ))}
      </fieldset>
      <Button type="submit" variant="danger" fullWidth loading={busy} disabled={busy}>
        {t('cancelRemaining')}
      </Button>
    </form>
  );
}
