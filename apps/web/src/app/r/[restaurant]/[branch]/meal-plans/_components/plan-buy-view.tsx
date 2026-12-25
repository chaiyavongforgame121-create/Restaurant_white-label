'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ChevronLeft, Plus, Trash2 } from 'lucide-react';
import type { CorporateCheckoutAccount } from '@favornoms/database/queries';
import { formatMoney, termAmounts } from '@favornoms/shared';
import { Badge, Button, Card, cn, IconButton } from '@favornoms/ui';
import { companyErrorKey } from '../../checkout/_components/company-bill-card';
import { buyPlan, isSignedOut, mealPlanErrorKey } from './meal-plans-client';
import { dateLabel, dishesById, menuByDay, nutritionOf, renewEveryDays, type deliveryProblem, type MealPlan, type PlanDish } from './meal-plans-model';
import { DishRow, nutritionText, PlanFacts, useUiLocale } from './plan-parts';

const inputClass = 'focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base';

interface Props {
  base: string;
  plan: MealPlan & { dishes: PlanDish[] };
  taxRate: number;
  /** The branch takes cards online; otherwise the plan is paid at the counter. */
  cardReady: boolean;
  /** The plan may renew itself and the branch can charge a saved card. */
  canAutoRenew: boolean;
  /** The diner's own, the default one first; `fee` is per delivery date. Empty for a pickup plan. */
  addresses: { id: string; label: string; fee: number; problem: ReturnType<typeof deliveryProblem> }[];
  /** The ones this customer may bill a plan to. */
  companies: CorporateCheckoutAccount[];
  /** The first delivery date of a plan paid for now. */
  firstMeal: string | null;
}

export function PlanBuyView({ base, plan, taxRate, cardReady, canAutoRenew, addresses, companies, firstMeal }: Props) {
  const t = useTranslations('mealPlans');
  const tAll = useTranslations();
  const tCheckout = useTranslations('checkout');
  const tCompany = useTranslations('corporate.checkout');
  const tr = useTranslations('orders.receipt');
  const locale = useUiLocale();
  const router = useRouter();
  const pack = plan.kind === 'credit_pack';
  const delivery = plan.channel === 'delivery' && !pack;

  const [people, setPeople] = React.useState([{ key: 0, name: '', note: '' }]);
  const change = (key: number, patch: { name?: string; note?: string }) =>
    setPeople((list) => list.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  const [addressId, setAddressId] = React.useState<string | null>(null);
  const address = addresses.find((a) => a.id === addressId) ?? addresses.find((a) => a.problem === null) ?? addresses[0];
  const [companyId, setCompanyId] = React.useState<string>();
  // One put on hold since it was chosen no longer pays.
  const company = companies.find((c) => c.account_id === companyId && !c.unusable);
  // A renewal charges the customer's own card, never the company.
  const renewable = canAutoRenew && !company;
  const [autoRenew, setAutoRenew] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const sent = React.useRef({ what: '', id: '' });

  const term = termAmounts(plan, people.length, taxRate, address?.fee ?? 0);
  const rows: [string, number][] = pack
    ? []
    : [
        [tr('subtotal'), term.food],
        [tr('delivery'), term.delivery],
        [tr('salesTax'), term.tax],
      ];

  const buy = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = {
      plan_id: plan.id,
      members: pack ? [] : people.map((p) => ({ name: p.name.trim(), ...(p.note.trim() ? { note: p.note.trim() } : {}) })),
      ...(delivery ? { address_id: address?.id } : {}),
      auto_renew: renewable && autoRenew,
      ...(company ? { bill_to: { account_id: company.account_id } } : {}),
    };
    // The company is billed at once: sent again after a lost answer, the same purchase has to be known as the same.
    const what = JSON.stringify(body);
    if (company && sent.current.what !== what) sent.current = { what, id: crypto.randomUUID() };
    const res = await buyPlan({ ...body, ...(company ? { request_id: sent.current.id } : {}) });
    if (res.error) {
      setBusy(false);
      const companyKey = companyErrorKey(res.error.code);
      const key = mealPlanErrorKey(res.error);
      if (isSignedOut(res.error)) router.push(`${base}/sign-in?next=${encodeURIComponent(`${base}/meal-plans/${plan.id}`)}`);
      // A lost answer may be of a plan the company already pays for: bought again from a new page, it is billed again.
      else setError(companyKey ? tAll(companyKey) : t(`err.${company && key === 'generic' ? 'company_unconfirmed' : key}`));
      // Whether the company can still pay is read again; what was typed stays.
      if (companyKey) router.refresh();
      return;
    }
    // Replaced: going back must not land on a form that would buy the plan a second time.
    router.replace(res.data.pay_path ?? `${base}/account/meal-plans/${res.data.subscription_id}`);
  };

  return (
    <div className={cn('container space-y-5 py-6', pack ? 'max-w-lg' : 'max-w-5xl')}>
      <header className="space-y-3">
        <Link href={`${base}/meal-plans`} className="focus-ring inline-flex min-h-touch items-center gap-1 rounded-full pr-3 text-sm font-semibold text-primary">
          <ChevronLeft className="h-4 w-4" aria-hidden />
          {t('title')}
        </Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="min-w-0 break-words font-display text-2xl font-bold">{plan.name}</h1>
          <Badge variant="neutral">{t(`kind.${plan.kind}`)}</Badge>
        </div>
        {plan.description && <p className="whitespace-pre-line break-words text-sm text-muted-foreground">{plan.description}</p>}
        <PlanFacts plan={plan} />
      </header>

      <div className={cn('space-y-5', !pack && 'gap-6 md:grid md:grid-cols-[3fr_2fr] md:items-start md:space-y-0')}>
        {!pack && <PlanMenu plan={plan} />}

        <form onSubmit={buy} className={cn(!pack && 'md:sticky md:top-20')}>
          <Card className="space-y-5 p-4 md:p-6">
            {/* Above the people: adding a first address leaves the page, and their names with it. */}
            {delivery && (
              <div className="space-y-1.5">
                <label htmlFor="plan-address" className="text-sm font-medium">
                  {t('address')}
                </label>
                {/* Kept with no address too: `required` is what stops the form then. */}
                <select
                  id="plan-address"
                  required
                  value={address?.id ?? ''}
                  onChange={(e) => setAddressId(e.target.value)}
                  aria-describedby={address?.problem ? 'plan-address-problem' : undefined}
                  className={inputClass}
                >
                  {addresses.length === 0 && <option value="">—</option>}
                  {addresses.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
                {address?.problem && (
                  <p id="plan-address-problem" className="text-sm text-destructive" role="alert">
                    {t(`err.${address.problem}`)}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => {
                    router.push(`${base}/account/addresses`);
                    // Back from the address book must not show this page as it was without the new address.
                    router.refresh();
                  }}
                  className="focus-ring inline-flex min-h-touch items-center text-sm text-primary underline"
                >
                  {t('addAddress')}
                </button>
              </div>
            )}

            {!pack && (
              <fieldset className="space-y-3">
                <legend className="mb-2 text-sm font-medium">{t('people')}</legend>
                {people.map((p, i) => (
                  <div key={p.key} role="group" aria-label={t('personN', { n: i + 1 })} className="flex items-start gap-2 rounded-xl border border-border p-3">
                    <div className="min-w-0 flex-1 space-y-2">
                      <input
                        required
                        maxLength={60}
                        aria-label={t('personName')}
                        placeholder={t('personName')}
                        value={p.name}
                        onChange={(e) => change(p.key, { name: e.target.value })}
                        className={inputClass}
                      />
                      <input
                        maxLength={200}
                        aria-label={t('personNote')}
                        placeholder={t('personNote')}
                        value={p.note}
                        onChange={(e) => change(p.key, { note: e.target.value })}
                        className={inputClass}
                      />
                    </div>
                    {people.length > 1 && (
                      <IconButton type="button" label={t('removePerson', { n: i + 1 })} onClick={() => setPeople((list) => list.filter((x) => x.key !== p.key))}>
                        <Trash2 className="h-4 w-4" />
                      </IconButton>
                    )}
                  </div>
                ))}
                {people.length < plan.max_members && (
                  <Button
                    type="button"
                    variant="outline"
                    leftIcon={<Plus className="h-4 w-4" aria-hidden />}
                    onClick={() => setPeople((list) => [...list, { key: Math.max(...list.map((p) => p.key)) + 1, name: '', note: '' }])}
                  >
                    {t('addPerson')}
                  </Button>
                )}
              </fieldset>
            )}

            <dl className="space-y-1.5 text-sm" aria-live="polite">
              {rows
                .filter(([, amount]) => amount !== 0)
                .map(([label, amount]) => (
                  <div key={label} className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="tabular-nums">{formatMoney(amount)}</dd>
                  </div>
                ))}
              <div className="flex justify-between gap-3 border-t border-border pt-2 text-base font-bold">
                <dt>{pack ? tr('total') : t('termTotal', { days: term.days })}</dt>
                <dd className="tabular-nums">{formatMoney(term.total)}</dd>
              </div>
            </dl>

            {companies.length > 0 && (
              <fieldset className="min-w-0 space-y-2">
                <legend className="mb-2 text-sm font-medium">{tCheckout('paymentMethod')}</legend>
                {[undefined, ...companies].map((c) => {
                  const selected = c?.account_id === company?.account_id;
                  return (
                    <label
                      key={c?.account_id ?? ''}
                      className={cn(
                        'flex min-h-touch items-center gap-3 rounded-xl border p-3 text-sm font-medium',
                        selected ? 'border-primary bg-primary/5' : 'border-border',
                        c?.unusable ? 'text-muted-foreground' : 'cursor-pointer',
                      )}
                    >
                      <input
                        type="radio"
                        name="plan-pay"
                        checked={selected}
                        disabled={!!c?.unusable}
                        onChange={() => setCompanyId(c?.account_id)}
                        className="focus-ring h-4 w-4 shrink-0 accent-primary"
                      />
                      <span className="min-w-0 break-words">
                        {c ? t('billTo', { company: c.account_name }) : tCompany('youPay')}
                        {c && (
                          <span className="block font-normal text-muted-foreground">
                            {c.unusable ? tCompany(`unavailable.${c.unusable}`) : tCompany('department', { name: c.department.name })}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            )}

            {renewable && (
              <div className="space-y-2 rounded-xl border border-border p-3">
                <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm font-medium">
                  <input
                    type="checkbox"
                    checked={autoRenew}
                    onChange={(e) => setAutoRenew(e.target.checked)}
                    aria-describedby="plan-renew-terms"
                    className="h-5 w-5 shrink-0 accent-primary"
                  />
                  {t('autoRenew')}
                </label>
                <div id="plan-renew-terms" className="space-y-1 text-xs text-muted-foreground">
                  <p>{t('legal.autoRenew', { amount: formatMoney(term.total), days: renewEveryDays(plan) })}</p>
                  <p>{t('autoRenewNote')}</p>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <p id="plan-terms" className="text-xs text-muted-foreground">
                {t('legal.terms')}
              </p>
              <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm font-medium">
                <input type="checkbox" required aria-describedby="plan-terms" className="h-5 w-5 shrink-0 accent-primary" />
                {t('agree')}
              </label>
            </div>

            {!cardReady && !company && <p className="rounded-xl bg-muted px-4 py-3 text-sm">{t('payAtCounter')}</p>}
            {(cardReady || company) && firstMeal && (
              <p className="text-sm">{t(company ? 'firstMealBilled' : 'firstMeal', { date: dateLabel(firstMeal, locale) })}</p>
            )}
            {error && (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            )}
            <Button type="submit" size="lg" fullWidth loading={busy} disabled={busy || !!address?.problem}>
              {t('buy')} · {formatMoney(term.total)}
            </Button>
          </Card>
        </form>
      </div>
    </div>
  );
}

/** The first cycle day by day and, for a plan the customer steers, every dish they may choose. */
function PlanMenu({ plan }: { plan: Props['plan'] }) {
  const t = useTranslations('mealPlans');
  const byId = dishesById(plan.dishes);
  const row = (dish: PlanDish, key: React.Key) => (
    <li key={key}>
      <DishRow dish={dish} nutrition={nutritionText(t, nutritionOf([dish.id], byId))} />
    </li>
  );
  return (
    <div className="space-y-5">
      <section aria-labelledby="plan-menu" className="space-y-3">
        <h2 id="plan-menu" className="font-display text-lg font-semibold">
          {t('menu')}
        </h2>
        {plan.kind === 'choose' && <p className="text-sm text-muted-foreground">{t('chooseNote')}</p>}
        <ol className="space-y-3">
          {menuByDay(plan).map(({ day, dishes }) => (
            <li key={day} className="space-y-3 rounded-2xl border border-border bg-card p-4">
              <h3 className="text-sm font-semibold text-muted-foreground">{t('menuDay', { n: day })}</h3>
              {/* A dish may be on a day twice: each one is a portion. */}
              <ul className="space-y-3">{dishes.map((d, i) => row(d, i))}</ul>
            </li>
          ))}
        </ol>
      </section>
      {plan.kind === 'choose' && (
        <section aria-labelledby="plan-choices" className="space-y-3">
          <h2 id="plan-choices" className="font-display text-lg font-semibold">
            {t('choices')}
          </h2>
          <ul className="grid gap-4 rounded-2xl border border-border bg-card p-4 sm:grid-cols-2">
            {plan.dishes.filter((d) => plan.allowed_item_ids.includes(d.id)).map((d) => row(d, d.id))}
          </ul>
        </section>
      )}
    </div>
  );
}
