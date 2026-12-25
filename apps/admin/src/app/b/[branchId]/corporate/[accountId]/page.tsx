import { notFound } from 'next/navigation';
import { getLocale, getTranslations } from 'next-intl/server';
import {
  DEFAULT_UI_LOCALE,
  branchSwitchOn,
  currencySymbol,
  hasFeature,
  intlLocaleFor,
  isUiLocale,
  isValidTimeZone,
} from '@favornoms/shared';
import { Card } from '@favornoms/ui';
import { getBranchAccess } from '@/lib/capabilities';
import { storefrontBase } from '@/lib/site-url';
import { AccessDenied } from '@/components/access-denied';
import { LockedFeature } from '@/components/locked-feature';
import { branchMenuLink } from '../../qr/_lib/menu-url';
import { localDay } from '../../reports/_components/report-range';
import { CompanyDetail } from '../_components/company-detail';
import { WEEKDAYS, dateWords, invoiceDates, type CompanyAnswer } from '../_components/corporate-model';

interface Props { params: Promise<{ branchId: string; accountId: string }> }

export default async function CompanyPage({ params }: Props) {
  const { branchId, accountId } = await params;
  const [{ supabase, branch, can, subscription }, t, requestLocale] = await Promise.all([
    getBranchAccess(branchId, `/b/${branchId}/corporate/${accountId}`),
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

  const [answer, address, restaurant] = await Promise.all([
    supabase.rpc('corporate_admin_account', { p_branch_id: branchId, p_account_id: accountId }),
    supabase.from('branches').select('slug, public_slug').eq('id', branchId).maybeSingle(),
    supabase.from('restaurants').select('slug').eq('id', branch.restaurant_id).maybeSingle(),
  ]);
  const failure = answer.error;
  // 22P02: the address does not hold an id.
  if (failure && (failure.message === 'not_found' || failure.code === '22P02')) notFound();
  const company = answer.data as unknown as CompanyAnswer | null;
  // Without the menu's address an invite link would lead nowhere.
  const menuUrl = branchMenuLink(address.data?.slug, restaurant.data?.slug, address.data?.public_slug).url;
  if (failure || !company || !menuUrl) {
    console.error('[corporate] company read failed', (failure ?? address.error ?? restaurant.error)?.message);
    return (
      <div className="container max-w-2xl py-16">
        <Card className="p-8 text-center"><p role="alert">{t('loadFailed')}</p></Card>
      </div>
    );
  }

  const intl = intlLocaleFor(isUiLocale(requestLocale) ? requestLocale : DEFAULT_UI_LOCALE);
  const timeZone = isValidTimeZone(branch.timezone) ? branch.timezone : 'America/New_York';
  const now = new Date();
  const today = localDay(now, timeZone);
  const until = company.account.unblocked_until;
  const dates = dateWords(
    [today, until, ...invoiceDates(company.invoices), ...company.uninvoiced.map((c) => c.service_date), ...company.audit.map((a) => a.created_at)],
    intl,
    timeZone,
  );
  const weekday = new Intl.DateTimeFormat(intl, { weekday: 'short', timeZone: 'UTC' });
  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  const currency = typeof settings.currency === 'string' ? settings.currency : 'USD';

  return (
    <CompanyDetail
      branchId={branchId}
      branchName={branch.name}
      company={company}
      dates={dates}
      today={today}
      // 1 January 2024 was a Monday.
      weekdays={WEEKDAYS.map((d) => weekday.format(new Date(Date.UTC(2024, 0, Number(d), 12))))}
      holdLiftedUntil={until && new Date(until) > now ? dates[until]! : null}
      // The company page is only there while the branch's switch is on.
      inviteBase={branchSwitchOn(branch.settings, 'corporate') ? `${menuUrl}/account/company` : null}
      siteBase={storefrontBase()}
      currency={currency}
      symbol={currencySymbol(currency)}
      canDecide={can('payments.decide')}
    />
  );
}
