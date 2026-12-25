'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { Button, Sheet, cn, useConfirm } from '@favornoms/ui';
import { ImageUpload } from '@/components/image-upload';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { useMealAction } from './meal-client';
import {
  PLAN_KINDS,
  closedWeekdays,
  cycleDays,
  formOf,
  planPayload,
  planProblem,
  type PlanDish,
  type PlanForm,
  type PlanHours,
  type PlanRow,
} from './meal-plan-model';
import { Problem } from './meal-plans-view';

interface Props {
  branchId: string;
  restaurantId: string;
  plan: PlanRow | null;
  dishes: PlanDish[] | null;
  hours: PlanHours | null;
  weekdays: string[];
  symbol: string;
  savedCards: boolean;
  onClose: () => void;
  onSaved: () => void;
}

const chip = (on: boolean) =>
  cn(
    'focus-ring min-h-touch rounded-full border px-4 text-sm font-semibold transition-colors',
    on ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card hover:bg-muted',
  );

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm">
      <input type="checkbox" className="h-5 w-5 shrink-0 accent-primary" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function MealPlanEditor({ branchId, restaurantId, plan, dishes, hours, weekdays, symbol, savedCards, onClose, onSaved }: Props) {
  const t = useTranslations('mealPlans');
  const tCommon = useTranslations('common');
  const confirm = useConfirm();
  const { run, busy, error, setError } = useMealAction();
  const [initial] = React.useState(() => formOf(plan, dishes));
  const [form, setForm] = React.useState<PlanForm>(initial);
  const [find, setFind] = React.useState('');
  const set = (patch: Partial<PlanForm>) => {
    setError(null);
    setForm((f) => ({ ...f, ...patch }));
  };

  const pack = form.kind === 'credit_pack';
  const closed = hours ? closedWeekdays(form, hours) : [];
  const dishById = React.useMemo(() => new Map((dishes ?? []).map((d) => [d.id, d])), [dishes]);
  const label = (d: PlanDish) => (d.state === 'ok' ? d.name : `${d.name} (${t(`editor.dish_${d.state}`)})`);
  // The same elements in every select: a menu of 31 days would otherwise build them all again on each key.
  const offered = React.useMemo(
    () => (dishes ?? []).filter((d) => d.state === 'ok' && (form.kind !== 'choose' || form.allowed.includes(d.id))),
    [dishes, form.kind, form.allowed],
  );
  const offeredOptions = React.useMemo(() => offered.map((d) => <option key={d.id} value={d.id}>{d.name}</option>), [offered]);
  const offeredIds = React.useMemo(() => new Set(offered.map((d) => d.id)), [offered]);
  // A dish already in the plan stays in the list whatever became of it, so it can be seen and taken out.
  const [startAllowed] = React.useState(() => new Set(initial.allowed));
  const term = find.trim().toLowerCase();
  const pickable = (dishes ?? []).filter((d) => (d.state === 'ok' || startAllowed.has(d.id)) && d.name.toLowerCase().includes(term));

  const setDish = (day: number, place: number, id: string) => {
    const menu = Array.from({ length: Math.max(form.menu.length, day + 1) }, (_, i) => form.menu[i] ?? []);
    const items = menu[day] ?? [];
    menu[day] = Array.from({ length: Math.max(items.length, place + 1) }, (_, i) => (i === place ? id : items[i] ?? ''));
    set({ menu });
  };

  const close = async () => {
    if (busy) return;
    const changed = JSON.stringify(form) !== JSON.stringify(initial);
    if (changed && !(await confirm({ title: t('editor.discardTitle'), body: t('editor.discardBody'), confirmLabel: t('editor.discard'), destructive: true }))) return;
    onClose();
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || (!pack && !dishes)) return;
    const problem = planProblem(form, dishes ?? []);
    if (problem) return setError(t(`err.${problem}`));
    if (await run('save_meal_plan', { p_branch_id: branchId, p_plan: planPayload(form, plan) })) onSaved();
  };

  const title = t(plan ? 'editor.editTitle' : 'editor.newTitle');
  const money = (key: 'mealPrice' | 'packPrice' | 'packCredit', text: string) => (
    <Labeled label={text}>
      <input className={INPUT_CLS} inputMode="decimal" maxLength={8} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </Labeled>
  );
  const whole = (key: 'daysPerCycle' | 'termCycles' | 'maxPeople' | 'bonusDays', text: string, max: number) => (
    <Labeled label={text}>
      <input className={INPUT_CLS} type="number" inputMode="numeric" min={1} max={max} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </Labeled>
  );

  return (
    <Sheet open onClose={close} side="right" title={title} ariaLabel={title} className="md:max-w-2xl">
      <form noValidate onSubmit={save} className="space-y-5 px-5 pt-2">
        {plan && <p className="text-sm text-muted-foreground">{t('editor.runningNote')}</p>}
        <div role="group" aria-label={t('editor.kind')} className="flex flex-wrap gap-2">
          {PLAN_KINDS.map((kind) => (
            <button key={kind} type="button" aria-pressed={form.kind === kind} onClick={() => set({ kind })} className={chip(form.kind === kind)}>
              {t(`kind.${kind}`)}
            </button>
          ))}
        </div>
        <Labeled label={t('editor.name')}>
          <input className={INPUT_CLS} maxLength={80} value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </Labeled>
        <Labeled label={t('editor.description')}>
          <textarea className={cn(INPUT_CLS, 'h-auto py-2')} rows={3} maxLength={1000} value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </Labeled>
        <ImageUpload restaurantId={restaurantId} folder="meal-plans" value={form.imageUrl} onChange={(imageUrl) => set({ imageUrl })} label={t('editor.image')} />

        {pack ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {money('packPrice', t('editor.packPrice', { symbol }))}
            {money('packCredit', t('editor.packCredit', { symbol }))}
            <div>
              {whole('bonusDays', t('editor.bonusDays'), 3650)}
              <p className="mt-1 text-xs text-muted-foreground">{t('editor.bonusHint')}</p>
            </div>
          </div>
        ) : (
          <>
            <fieldset>
              <legend className="mb-1 text-sm font-medium">{t('editor.weekdays')}</legend>
              <div className="flex flex-wrap gap-2">
                {weekdays.map((day, i) => {
                  const on = form.weekdays.includes(i);
                  return (
                    <button
                      key={i}
                      type="button"
                      aria-pressed={on}
                      onClick={() => set({ weekdays: on ? form.weekdays.filter((d) => d !== i) : [...form.weekdays, i] })}
                      className={chip(on)}
                    >
                      {day}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <div className="grid items-end gap-4 sm:grid-cols-2">
              {money('mealPrice', t('editor.pricePerMeal', { symbol }))}
              {whole('daysPerCycle', t('editor.daysPerCycle'), 31)}
              {whole('termCycles', t('editor.termCycles'), 12)}
              {whole('maxPeople', t('editor.maxPeople'), 50)}
              <Labeled label={t('editor.channel')}>
                <select className={INPUT_CLS} value={form.channel} onChange={(e) => set({ channel: e.target.value as PlanForm['channel'] })}>
                  <option value="pickup">{t('channel.pickup')}</option>
                  <option value="delivery">{t('channel.delivery')}</option>
                </select>
              </Labeled>
              <Labeled label={t('editor.serviceTime')}>
                <input className={INPUT_CLS} type="time" value={form.serviceTime} onChange={(e) => set({ serviceTime: e.target.value })} />
              </Labeled>
              {form.channel === 'delivery' && (
                <Labeled label={t('editor.deliveryFee')}>
                  <select className={INPUT_CLS} value={form.feeMode} onChange={(e) => set({ feeMode: e.target.value as PlanForm['feeMode'] })}>
                    <option value="included">{t('editor.deliveryIncluded')}</option>
                    <option value="per_day">{t('editor.deliveryPerDay')}</option>
                  </select>
                </Labeled>
              )}
              <Labeled label={t('editor.dishesPerDay')}>
                <select className={INPUT_CLS} value={form.picks} onChange={(e) => set({ picks: Number(e.target.value) })}>
                  {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </Labeled>
              {/* Said, not refused: the branch's hours may be about to change. */}
              {closed.length > 0 && (
                <p role="status" className="rounded-xl bg-warning/10 px-4 py-3 text-sm sm:col-span-2">
                  {t(`editor.closed_${form.channel}`, { days: closed.map((d) => weekdays[d]).join(', ') })}
                </p>
              )}
            </div>
            <fieldset className="grid gap-4 sm:grid-cols-2">
              <legend className="mb-1 text-sm font-medium">{t('editor.cutoff')}</legend>
              <select
                aria-label={t('editor.cutoff')}
                className={INPUT_CLS}
                value={form.deadlineMode}
                onChange={(e) => set({ deadlineMode: e.target.value as PlanForm['deadlineMode'] })}
              >
                <option value="day_before_at">{t('editor.cutoffDayBefore')}</option>
                <option value="hours_before">{t('editor.cutoffHours')}</option>
              </select>
              {form.deadlineMode === 'day_before_at' ? (
                <input
                  aria-label={t('editor.cutoffDayBefore')}
                  className={INPUT_CLS}
                  type="time"
                  value={form.deadlineTime}
                  onChange={(e) => set({ deadlineTime: e.target.value })}
                />
              ) : (
                <input
                  aria-label={t('editor.cutoffHours')}
                  className={INPUT_CLS}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={168}
                  value={form.deadlineHours}
                  onChange={(e) => set({ deadlineHours: e.target.value })}
                />
              )}
            </fieldset>

            {!dishes ? (
              <Problem>{t('editor.dishesFailed')}</Problem>
            ) : (
              <>
                {form.kind === 'choose' && (
                  <fieldset>
                    <legend className="mb-1 text-sm font-medium">
                      {t('editor.allowedDishes')} <span className="tabular-nums text-muted-foreground">({form.allowed.length})</span>
                    </legend>
                    <input
                      type="search"
                      aria-label={t('editor.findDish')}
                      placeholder={t('editor.findDish')}
                      className={INPUT_CLS}
                      value={find}
                      onChange={(e) => setFind(e.target.value)}
                      // Enter here looks for a dish; it must not save the plan.
                      onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
                    />
                    <div className="mt-2 max-h-72 overflow-y-auto rounded-xl border border-border px-3">
                      {pickable.map((d) => (
                        <Check
                          key={d.id}
                          label={label(d)}
                          checked={form.allowed.includes(d.id)}
                          onChange={(on) => set({ allowed: on ? [...form.allowed, d.id] : form.allowed.filter((id) => id !== d.id) })}
                        />
                      ))}
                      {pickable.length === 0 && <p className="py-3 text-sm text-muted-foreground">{t('editor.noDishes')}</p>}
                    </div>
                  </fieldset>
                )}
                <section aria-label={t('editor.defaultMenu')}>
                  <h3 className="text-sm font-medium">{t('editor.defaultMenu')}</h3>
                  <p className="mb-2 text-xs text-muted-foreground">{t(form.kind === 'choose' ? 'editor.menuHintChoose' : 'editor.menuHint')}</p>
                  <ol className="space-y-3">
                    {Array.from({ length: cycleDays(form) ?? 0 }, (_, day) => (
                      <li key={day} className="grid items-center gap-2 sm:grid-cols-[5rem_1fr]">
                        <span className="text-sm text-muted-foreground">{t('editor.day', { n: day + 1 })}</span>
                        <span className="grid gap-2">
                          {Array.from({ length: form.picks }, (_, place) => {
                            const value = form.menu[day]?.[place] ?? '';
                            const kept = offeredIds.has(value) ? undefined : dishById.get(value);
                            return (
                              <select
                                key={place}
                                aria-label={t('editor.dishOfDay', { day: day + 1, n: place + 1 })}
                                className={INPUT_CLS}
                                value={value}
                                onChange={(e) => setDish(day, place, e.target.value)}
                              >
                                <option value="">{t(place === 0 ? 'editor.chooseDish' : 'editor.noDish')}</option>
                                {kept && <option value={kept.id}>{label(kept)}</option>}
                                {offeredOptions}
                              </select>
                            );
                          })}
                        </span>
                      </li>
                    ))}
                  </ol>
                </section>
              </>
            )}
            <div>
              <Check label={t('editor.refundsAllowed')} checked={form.cardRefund} onChange={(cardRefund) => set({ cardRefund })} />
              <Check label={t('editor.autoRenewAllowed')} checked={form.autoRenew} onChange={(autoRenew) => set({ autoRenew })} />
              {form.autoRenew && !savedCards && <p className="text-xs text-muted-foreground">{t('editor.autoRenewHint')}</p>}
            </div>
          </>
        )}

        <div className="sticky bottom-0 -mx-5 space-y-3 border-t border-border bg-card px-5 pb-safe pt-4">
          {error && <Problem>{error}</Problem>}
          <Button type="submit" fullWidth loading={busy} disabled={busy || (!pack && !dishes)}>{tCommon('save')}</Button>
        </div>
      </form>
    </Sheet>
  );
}
