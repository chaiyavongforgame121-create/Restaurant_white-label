import { getLocale, getTranslations } from 'next-intl/server';
import {
  DEFAULT_UI_LOCALE,
  branchSwitchOn,
  currencySymbol,
  hasFeature,
  intlLocaleFor,
  isUiLocale,
  isValidTimeZone,
  periodOf,
} from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { storefrontBase } from '@/lib/site-url';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { Problem } from '../meal-plans/_components/meal-plans-view';
import { localDay } from '../reports/_components/report-range';
import { CompanyList, CorporateView } from './_components/corporate-view';
import { CORPORATE_TABS, dateWords, invoiceDates, monthsBack, reportMonths, type ListAnswer, type ReportCompany } from './_components/corporate-model';
import { CorporateReport } from './_components/corporate-report';
import { InvoicesTable } from './_components/invoices-table';

interface Props {
  params: Promise<{ branchId: string }>;
  searchParams: Promise<{ tab?: string; from?: string; to?: string; all?: string }>;
}

export default async function CorporatePage({ params, searchParams }: Props) {
  const { branchId } = await params;
  const query = await searchParams;
  const basePath = `/b/${branchId}/corporate`;
  const [{ supabase, branch, can, subscription }, t, requestLocale] = await Promise.all([
    getBranchAccess(branchId, basePath),
    getTranslations('corporate'),
    getLocale(),
  ]);
  if (!can('payments.view')) {
    const tAccess = await getTranslations('shell.pageAccess');
    return <AccessDenied title={tAccess('title')} reason={t('noAccess', { branch: branch.name })} />;
  }
  if (!hasFeature(subscription.entitlements, 'corporate')) {
    return <LockedFeature feature="corporate" description={t('locked')} />;
  }

  const tabs = CORPORATE_TABS.filter((key) => key !== 'report' || can('reports.view'));
  const tab = tabs.find((key) => key === query.tab) ?? 'companies';
  const switchedOn = branchSwitchOn(branch.settings, 'corporate');
  const intl = intlLocaleFor(isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE);
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  const currency = typeof settings.currency === 'string' ? settings.currency : 'USD';
  const symbol = currencySymbol(currency);
  const read = async <T,>(name: string, args: Record<string, unknown>): Promise<T | null> => {
    const { data, error } = await supabase.rpc(name, args);
    if (error) console.error(`[corporate] ${name} failed`, error.message);
    return error ? null : (data as T);
  };

  const listTab = async () => {
    const list = await read<ListAnswer>('corporate_admin_list', { p_branch_id: branchId });
    if (!list) return <Problem>{t('loadFailed')}</Problem>;
    if (tab === 'companies') {
      return (
        <CompanyList
          branchId={branchId}
          companies={list.accounts}
          dates={dateWords(list.accounts.map((c) => c.last_order_at), intl, timeZone)}
          currency={currency}
          symbol={symbol}
          canAdd={switchedOn && can('payments.decide')}
        />
      );
    }
    return (
      <>
        <InvoicesTable
          invoices={list.invoices}
          dates={dateWords(invoiceDates(list.invoices), intl, timeZone)}
          access={{ branchId, siteBase: storefrontBase(), currency, symbol, canDecide: can('payments.decide') }}
          names="company"
        />
        <p className="mt-4 text-xs text-muted-foreground">{t('invoices.latest')}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t('legalDraft')}</p>
      </>
    );
  };

  const reportTab = async () => {
    const months = monthsBack(localDay(new Date(), timeZone), 24);
    const range = reportMonths(query, months);
    const all = can('hq.view') ? query.all === '1' : null;
    const report = await read<{ companies: ReportCompany[] }>('corporate_report', {
      p_branch_id: branchId,
      p_from: `${range.from}-01`,
      p_to: periodOf('monthly', `${range.to}-01`).end,
      p_all_branches: all === true,
    });
    const monthFormat = new Intl.DateTimeFormat(intl, { timeZone: 'UTC', month: 'short', year: 'numeric' });
    return (
      <CorporateReport
        basePath={basePath}
        months={months.map((value) => ({ value, label: monthFormat.format(new Date(`${value}-01T12:00:00Z`)) }))}
        range={range}
        allBranches={all}
        companies={report && report.companies}
        currency={currency}
      />
    );
  };

  return (
    <CorporateView
      branchId={branchId}
      basePath={basePath}
      tab={tab}
      tabs={tabs}
      switchedOn={switchedOn}
      canSwitch={can('branch.settings')}
    >
      {await (tab === 'report' ? reportTab() : listTab())}
    </CorporateView>
  );
}
