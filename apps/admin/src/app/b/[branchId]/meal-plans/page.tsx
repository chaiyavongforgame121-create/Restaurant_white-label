import { redirect } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { listBranchModifierTree } from '@favornoms/database/queries';
import type { Database } from '@favornoms/database/types';
import {
  DEFAULT_UI_LOCALE,
  branchSwitchOn,
  currencySymbol,
  dayActionAllowed,
  deliveryRangesForDay,
  dishGroups,
  formatCurrency,
  hasFeature,
  intlLocaleFor,
  isUiLocale,
  isValidTimeZone,
  type DayAction,
  type WeekdayWindow,
} from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { CHANNEL_HOURS, type HoursChannel } from '../branch/_components/channel-hours-model';
import { productionOpen } from '../production/_components/production-model';
import { addDays, localDay } from '../reports/_components/report-range';
import type { InstallmentStatus } from '../catering/_components/quote-model';
import type { CreditAccess } from './_components/meal-credit-sheet';
import { MealCredits } from './_components/meal-credits';
import { MealDays, type MealDay, type MealRow } from './_components/meal-days';
import { MealPlanList } from './_components/meal-plan-list';
import {
  SUBSCRIPTION_STATUSES,
  fitDays,
  isDay,
  mealMenu,
  needsOptions,
  type CreditReport,
  type MealMenu,
  type PlanDish,
  type PlanHours,
  type PlanKind,
  type PlanRow,
  type SubscriptionStatus,
} from './_components/meal-plan-model';
import { MEAL_TABS, MealPlansView } from './_components/meal-plans-view';
import { MealSubscribers, type SubscriberRow } from './_components/meal-subscribers';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ tab?: string; status?: string; q?: string; page?: string; from?: string; to?: string }>;
}

/** What get_meal_subscribers answers. */
interface SubscribersAnswer {
  total: number;
  rows: {
    id: string;
    customer_id: string;
    customer_name: string | null;
    customer_phone: string | null;
    plan_name: string;
    kind: PlanKind;
    status: SubscriptionStatus;
    members: number;
    term_start: string | null;
    term_end: string | null;
    auto_renew: boolean;
    next_date: string | null;
    days_left: number;
    days_failed: number;
    balance: number;
    refund_ok: boolean;
    open_installment: { id: string; amount: number; due_at: string; status: InstallmentStatus } | null;
  }[];
}

/** One date of get_meal_plan_days. */
interface DayAnswer {
  date: string;
  dishes: { menu_item_id: string; name: string; count: number }[];
  days: {
    id: string;
    plan_name: string;
    kind: PlanKind;
    channel: 'pickup' | 'delivery';
    customer_name: string | null;
    customer_phone: string | null;
    member: string | null;
    note: string | null;
    items: { menu_item_id: string; name: string }[];
    status: MealRow['status'];
    service_at: string;
    deadline_at: string;
    amount: number;
    /** On top of `amount` when the meal is skipped. */
    delivery_fee: number;
    refund_ok: boolean;
    order_id: string | null;
    order_number: string | null;
    error: string | null;
  }[];
}

type Functions = Database['public']['Functions'];

const PAGE_SIZE = 50;

export default async function MealPlansPage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const query = await searchParams;
  const basePath = `/b/${branchId}/meal-plans`;
  const [{ supabase, branch, can, subscription }, t, requestLocale] = await Promise.all([
    getBranchAccess(branchId, basePath),
    getTranslations('mealPlans'),
    getLocale(),
  ]);
  if (!can('orders.view')) {
    const tAccess = await getTranslations('shell.pageAccess');
    return <AccessDenied title={tAccess('title')} reason={t('noAccess', { branch: branch.name })} />;
  }
  if (!hasFeature(subscription.entitlements, 'meal_plans')) {
    return <LockedFeature feature="meal_plans" description={t('locked')} />;
  }

  const tabs = MEAL_TABS.filter((key) => key !== 'credits' || can('reports.view'));
  const tab = tabs.find((key) => key === query.tab) ?? 'plans';

  // Every date is written here, so the browser's first render matches this HTML.
  const intl = intlLocaleFor(isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE);
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  const today = localDay(new Date(), timeZone);
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  const currency = typeof settings.currency === 'string' ? settings.currency : 'USD';
  const symbol = currencySymbol(currency);
  const money = (n: number | null) => formatCurrency(Number(n ?? 0), currency);
  const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, ' ');
  const dayFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const dayWords = (day: string) => dayFormat.format(new Date(`${day}T12:00:00Z`));
  const timeFormat = (zone: string) => new Intl.DateTimeFormat(intl, { timeZone: zone, hour: 'numeric', minute: '2-digit' });
  const credit: CreditAccess = { timeZone, currency, symbol };
  const read = async <N extends keyof Functions>(name: N, args: Functions[N]['Args']): Promise<Functions[N]['Returns'] | null> => {
    const { data, error } = await supabase.rpc(name, args);
    if (error) console.error(`[meal-plans] ${name} failed`, error.message);
    return error ? null : (data as Functions[N]['Returns']);
  };

  const plansTab = async () => {
    const canEdit = can('menu.manage');
    const [planRows, dishes, hours] = await Promise.all([
      read('list_meal_plans_admin', { p_branch_id: branchId }),
      canEdit ? readDishes() : null,
      canEdit ? readHours() : null,
    ]);
    const plans = planRows as unknown as PlanRow[] | null;
    const weekdayFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', weekday: 'short' });
    // 4 January 2026 is a Sunday.
    const weekdays = Array.from({ length: 7 }, (_, i) => weekdayFormat.format(new Date(Date.UTC(2026, 0, 4 + i))));
    const clock = (time: string | null) => plain(timeFormat('UTC').format(new Date(`2026-01-04T${(time ?? '00:00').slice(0, 5)}:00Z`)));
    const facts = (p: PlanRow): string[] =>
      p.kind === 'credit_pack'
        ? [
            t('plans.pack', { price: money(p.pack_price), credit: money(p.pack_credit) }),
            ...(p.bonus_days ? [t('plans.packExpires', { days: p.bonus_days })] : []),
          ]
        : [
            t('plans.perMeal', { price: money(p.meal_price) }),
            t('plans.days', { count: p.days_per_cycle ?? 0, weekdays: (p.weekdays ?? []).map((d) => weekdays[d]).join(', ') }),
            t('plans.cycles', { count: p.term_cycles }),
            `${t(`channel.${p.channel ?? 'pickup'}`)} · ${t('plans.ready', { time: clock(p.service_time) })}`,
          ];
    const selling = branchSwitchOn(branch.settings, 'meal_plans');
    return (
      <MealPlanList
        branchId={branchId}
        restaurantId={branch.restaurant_id}
        plans={plans && plans.map((plan) => ({ plan, facts: facts(plan) }))}
        dishes={dishes}
        hours={hours}
        weekdays={weekdays}
        symbol={symbol}
        savedCards={hasFeature(subscription.entitlements, 'saved_cards')}
        canEdit={canEdit}
        notSelling={selling ? null : { href: can('branch.settings') ? `/b/${branchId}/branch` : null }}
      />
    );
  };

  const readDishes = async (): Promise<PlanDish[] | null> => {
    try {
      const [items, tree] = await Promise.all([
        supabase.from('menu_items').select('id, name, is_active').eq('branch_id', branchId).order('name'),
        listBranchModifierTree(supabase, branchId),
      ]);
      if (items.error) throw items.error;
      return items.data.map((d) => ({
        id: d.id,
        name: d.name,
        state: needsOptions(dishGroups(tree, d.id)) ? 'needs_options' : d.is_active === false ? 'hidden' : 'ok',
      }));
    } catch (error) {
      console.error('[meal-plans] dishes read failed', error);
      return null;
    }
  };

  /** When the branch takes pickup and delivery orders, as is_branch_open_for asks: the channel's own hours while they are on, else opening hours. */
  const readHours = async (): Promise<PlanHours | null> => {
    const week = async (table: string): Promise<WeekdayWindow[]> => {
      const { data, error } = await supabase.from(table as 'branch_hours').select('day_of_week, opens_at, closes_at').eq('branch_id', branchId);
      if (error) throw error;
      return data;
    };
    const own = (channel: HoursChannel) =>
      String(settings[CHANNEL_HOURS[channel].settingsKey]) === 'true' ? week(CHANNEL_HOURS[channel].table) : null;
    try {
      const [opening, pickup, delivery] = await Promise.all([week('branch_hours'), own('pickup'), own('delivery')]);
      const byDay = (windows: WeekdayWindow[] | null) => Array.from({ length: 7 }, (_, dow) => deliveryRangesForDay(opening, windows, dow));
      return { pickup: byDay(pickup), delivery: byDay(delivery) };
    } catch (error) {
      console.error('[meal-plans] hours read failed', error);
      return null;
    }
  };

  const subscribersTab = async () => {
    const status = SUBSCRIPTION_STATUSES.find((s) => s === query.status) ?? null;
    const q = (query.q ?? '').trim().slice(0, 80);
    const page = Math.min(Math.max(Math.trunc(Number(query.page)) || 1, 1), 10_000);
    const list = (await read('get_meal_subscribers', {
      p_branch_id: branchId,
      // null asks for every status; the generated types cannot say an argument takes null.
      p_status: status as string,
      p_search: q,
      p_limit: PAGE_SIZE,
      p_offset: (page - 1) * PAGE_SIZE,
    })) as unknown as SubscribersAnswer | null;
    // The last row of the last page was just dealt with: an empty page would read as "no subscribers".
    const last = Math.max(1, Math.ceil((list?.total ?? 0) / PAGE_SIZE));
    if (list && page > last) redirect(`${basePath}?${new URLSearchParams({ tab: 'subscribers', status: status ?? '', q, page: String(last) })}`);
    const dueFormat = new Intl.DateTimeFormat(intl, { timeZone, month: 'short', day: 'numeric' });
    const rows: SubscriberRow[] = (list?.rows ?? []).map((r) => ({
      id: r.id,
      customerId: r.customer_id,
      customer: r.customer_name || r.customer_phone || t('subs.noName'),
      phone: r.customer_name ? r.customer_phone : null,
      plan: r.plan_name,
      kind: r.kind,
      status: r.status,
      members: r.members,
      term: r.term_start && r.term_end ? `${dayWords(r.term_start)} – ${dayWords(r.term_end)}` : null,
      next: r.next_date && dayWords(r.next_date),
      mealsLeft: r.days_left,
      mealsFailed: r.days_failed,
      // A failed one may be days old, so this looks back as far as 31 days allow.
      failedHref: `${basePath}?tab=days&from=${addDays(today, -23)}&to=${addDays(today, 7)}`,
      autoRenew: r.auto_renew,
      balance: money(r.balance),
      refundOk: r.refund_ok,
      due: r.open_installment && {
        id: r.open_installment.id,
        amount: money(r.open_installment.amount),
        date: dueFormat.format(new Date(r.open_installment.due_at)),
        status: r.open_installment.status,
      },
    }));
    return (
      <MealSubscribers
        basePath={basePath}
        filter={{ status, q, page }}
        pageSize={PAGE_SIZE}
        list={list && { total: list.total, rows }}
        rights={{ refund: can('orders.refund'), recordPayment: can('payments.decide') }}
        credit={credit}
      />
    );
  };

  const daysTab = async () => {
    const from = isDay(query.from) ? query.from : today;
    const range = fitDays({ from, to: isDay(query.to) ? query.to : addDays(from, 6) }, 'from');
    const answer = (await read('get_meal_plan_days', {
      p_branch_id: branchId,
      p_from: range.from,
      p_to: range.to,
    })) as unknown as DayAnswer[] | null;
    const allows = (r: DayAnswer['days'][number], action: DayAction) =>
      dayActionAllowed(r, action, 'staff', { nowMs: 0, refundAllowed: r.refund_ok, planKind: r.kind }).ok;
    // A meal of a day gone by can no longer be cooked, whatever is on it.
    const canPick = (date: string, r: DayAnswer['days'][number]) => can('orders.refund') && date >= today && allows(r, 'pick');
    // Two plans may share a name, not what staff may give on them.
    const menuKey = (r: DayAnswer['days'][number]) => `${r.kind}:${r.plan_name}`;
    const pickPlans = new Map((answer ?? []).flatMap((d) => d.days.filter((r) => canPick(d.date, r)).map((r) => [menuKey(r), { name: r.plan_name, kind: r.kind }] as const)));
    // Only then: the dishes staff can put on those meals.
    const [plans, menuDishes] = pickPlans.size > 0 ? await Promise.all([read('list_meal_plans_admin', { p_branch_id: branchId }), readDishes()]) : [null, null];
    const menus: Record<string, MealMenu> = {};
    if (plans && menuDishes) {
      for (const [key, plan] of pickPlans) {
        const onMeals = (answer ?? []).flatMap((d) => d.days.filter((r) => menuKey(r) === key).flatMap((r) => r.items.map((x) => x.menu_item_id)));
        menus[key] = mealMenu(plan, plans as unknown as PlanRow[], menuDishes, onMeals);
      }
    }
    const labelFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
    const time = timeFormat(timeZone);
    const days: MealDay[] = (answer ?? []).map((d) => ({
      date: d.date,
      label: labelFormat.format(new Date(`${d.date}T12:00:00Z`)),
      people: d.days.filter((r) => r.status !== 'paused').length,
      dishes: d.dishes.map((x) => ({ id: x.menu_item_id, name: x.name, count: x.count })),
      rows: d.days.map((r) => ({
        id: r.id,
        person: r.member || r.customer_name || t('subs.noName'),
        customer: [r.customer_name, r.customer_phone].filter(Boolean).join(' · '),
        plan: r.plan_name,
        menu: menuKey(r),
        dishes: r.items.map((x) => x.name).join(', '),
        items: r.items.map((x) => x.menu_item_id),
        note: r.note,
        time: plain(time.format(new Date(r.service_at))),
        channel: r.channel,
        status: r.status,
        amount: money(r.amount + r.delivery_fee),
        fee: r.delivery_fee > 0 ? money(r.delivery_fee) : null,
        error: r.error,
        orderNumber: r.order_number,
        // A meal with no dish left has nothing to cook on another day either.
        can: {
          pick: canPick(d.date, r) && (menus[menuKey(r)]?.dishes.length ?? 0) > 0,
          move: allows(r, 'move') && r.items.length > 0,
          skip: allows(r, 'skip_credit'),
          card: allows(r, 'skip_refund'),
        },
      })),
    }));
    return (
      <MealDays
        branchId={branchId}
        basePath={basePath}
        currency={currency}
        range={range}
        days={answer && days}
        menus={menus}
        canChange={can('orders.refund')}
        production={productionOpen(subscription.entitlements) && (can('kitchen.access') || can('reports.view'))}
      />
    );
  };

  const creditsTab = async () => {
    const report = (await read('meal_credit_liability', { p_branch_id: branchId })) as unknown as CreditReport | null;
    const monthFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', month: 'short', year: 'numeric' });
    const asOfFormat = new Intl.DateTimeFormat(intl, { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return (
      <MealCredits
        report={report}
        asOf={report ? plain(asOfFormat.format(new Date(report.as_of))) : ''}
        months={(report?.by_month ?? []).map((m) => monthFormat.format(new Date(`${m.month}-01T12:00:00Z`)))}
        today={today}
        canAdjust={can('orders.refund')}
        credit={credit}
      />
    );
  };

  const content = { plans: plansTab, subscribers: subscribersTab, days: daysTab, credits: creditsTab }[tab];
  return (
    <MealPlansView basePath={basePath} tab={tab} tabs={tabs}>
      {await content()}
    </MealPlansView>
  );
}
