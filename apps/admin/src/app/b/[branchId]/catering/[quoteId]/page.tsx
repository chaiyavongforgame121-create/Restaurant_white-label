import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import { listBranchModifierTree } from '@favornoms/database/queries';
import {
  DEFAULT_UI_LOCALE,
  dishGroups,
  hasFeature,
  intlLocaleFor,
  isUiLocale,
  isValidTimeZone,
  type SellUnit,
} from '@favornoms/shared';
import { Card } from '@favornoms/ui';
import { getBranchAccess, type BranchAccess } from '@/lib/capabilities';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { localDay } from '../../reports/_components/report-range';
import { productionOpen } from '../../production/_components/production-model';
import { CateringQuoteEditor } from '../_components/catering-quote-editor';
import { noWayToPay, type CateringQuote, type Dish, type OptionServes } from '../_components/quote-model';

interface Props { params: Promise<{ branchId: string; quoteId: string }> }

type Supabase = BranchAccess['supabase'];

/** The dishes a quote may hold, with their options and the people each size feeds; null when a read failed. */
async function readDishes(supabase: Supabase, branchId: string): Promise<{ dishes: Dish[]; optionServes: OptionServes } | null> {
  try {
    const [items, tree] = await Promise.all([
      supabase
        .from('menu_items')
        .select('id, name, price, sell_unit, serves, min_qty, menu_categories!inner(menu_scope)')
        .eq('branch_id', branchId)
        .eq('is_active', true)
        .in('menu_categories.menu_scope', ['catering', 'both'])
        .order('name'),
      listBranchModifierTree(supabase, branchId),
    ]);
    if (items.error) throw items.error;
    const dishes = items.data.map((d) => ({
      id: d.id, name: d.name, price: Number(d.price), sell_unit: d.sell_unit as SellUnit, serves: d.serves, min_qty: d.min_qty,
      groups: dishGroups(tree, d.id),
    }));
    const sizes = [...new Set(dishes.flatMap((d) => d.groups.filter((g) => g.kind === 'size').map((g) => g.id)))];
    if (sizes.length === 0) return { dishes, optionServes: {} };
    const options = await supabase.from('modifier_options').select('id, serves').in('group_id', sizes);
    if (options.error) throw options.error;
    return { dishes, optionServes: Object.fromEntries(options.data.flatMap((o) => (o.serves ? [[o.id, o.serves]] : []))) };
  } catch (e) {
    console.error('[catering] menu read failed', (e as { message?: string } | null)?.message ?? e);
    return null;
  }
}

export default async function CateringQuotePage({ params }: Props) {
  const { branchId, quoteId } = await params;
  const [{ supabase, branch, can, subscription }, t, requestLocale] = await Promise.all([
    getBranchAccess(branchId, `/b/${branchId}/catering/${quoteId}`),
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

  const [answer, tax] = await Promise.all([
    supabase.rpc('get_catering_quote', { p_quote_id: quoteId }),
    supabase.from('branches').select('sales_tax_rate').eq('id', branchId).maybeSingle(),
  ]);
  const failure = answer.error;
  const quote = answer.data as unknown as CateringQuote | null;
  // 22P02: the address does not hold an id.
  if (failure ? /not_found|forbidden/.test(failure.message) || failure.code === '22P02' : quote?.branch_id !== branchId) notFound();
  if (failure || !quote) {
    console.error('[catering] quote read failed', failure?.message);
    return (
      <div className="container max-w-2xl py-16">
        <Card className="p-8 text-center"><p role="alert">{t('loadFailed')}</p></Card>
      </div>
    );
  }

  const open = quote.status === 'requested' || quote.status === 'sent';
  const menu = open && can('payments.decide') ? await readDishes(supabase, branchId) : null;

  // Every date is written here, so the browser's first render matches this HTML.
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  const format = new Intl.DateTimeFormat(intlLocaleFor(isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE), {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const instants = [
    quote.event_at, quote.ready_at, quote.expires_at,
    ...quote.versions.flatMap((v) => [v.sent_at, v.event?.event_at, v.event?.ready_at]),
    ...quote.installments.flatMap((i) => [i.due_at, i.paid_at]),
  ].filter((iso): iso is string => !!iso);
  const labels = Object.fromEntries(instants.map((iso) => [iso, format.format(new Date(iso)).replace(/[\u202f\u00a0]/g, ' ')]));
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  // The production page's own gate: a link it would refuse is not shown.
  const production = productionOpen(subscription.entitlements) && (can('kitchen.access') || can('reports.view'));

  return (
    <CateringQuoteEditor
      key={`${quote.id}:${menu ? 'edit' : 'view'}`}
      branchId={branchId}
      quote={quote}
      menu={menu}
      taxRate={Number(tax.data?.sales_tax_rate ?? 0)}
      labels={labels}
      productionDay={production ? localDay(new Date(quote.ready_at), timeZone) : null}
      unpayable={open && noWayToPay(settings, quote.card_ready)}
      timeZone={timeZone}
      currency={typeof settings.currency === 'string' ? settings.currency : 'USD'}
      rights={{ decide: can('payments.decide'), cancel: can('orders.cancel'), refund: can('orders.refund') }}
    />
  );
}
