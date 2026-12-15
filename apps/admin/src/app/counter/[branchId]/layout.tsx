import type { Metadata } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getMessages, getTranslations } from 'next-intl/server';
import { getMyStaffAccessRows } from '@favornoms/database/queries';
import { getBranchAccess } from '@/lib/capabilities';
import { branchTabIconsMetadata } from '@/lib/branch-app-icon';
import { BranchTabIcons } from '@/components/branch-tab-icons';
import { AccessDenied } from '@/components/access-denied';
import { StaffAccessWatcher } from '@/components/staff-access-watcher';
import { SubscriptionEndedBanner, SubscriptionUnknownBanner } from '@/components/suspension-screen';
import { COUNTER_NAMESPACES, pickMessages } from '@/i18n/sections';

interface Props {
  params: Promise<{ branchId: string }>;
  children: React.ReactNode;
}

/** The branch's own App icon in the tab, as in the back office (see the /b layout). */
export async function generateMetadata({ params }: Pick<Props, 'params'>): Promise<Metadata> {
  const { branchId } = await params;
  return branchTabIconsMetadata(branchId);
}

export default async function CounterLayout({ params, children }: Props) {
  const { branchId } = await params;
  // While the subscription has ended this layout stays up only as long as orders are still being
  // finished: Recent (which asks the same) is open until then, and the till and Tables send
  // everyone on themselves. A layout is not rendered again on a click between those pages, so each
  // page decides for itself; this is the full-load answer.
  const { supabase, user, branch, can, subscription } = await getBranchAccess(
    branchId,
    `/counter/${branchId}`,
    { whileLocked: 'ordersInProgress' },
  );
  // What this render was decided from, so the watcher can tell when the restaurant changes it.
  const myRows = await getMyStaffAccessRows(supabase, user.id, branch.restaurant_id);
  // On the denied screen too: a suspended cashier waiting there is let back in the moment the
  // owner reactivates them. Scoped to this branch, so a change to the same person's row at
  // another branch does not reload a till mid-sale here.
  const watcher = (
    <StaffAccessWatcher
      userId={user.id}
      restaurantId={branch.restaurant_id}
      branchId={branchId}
      initialRows={myRows}
    />
  );
  // The till's own message sections only, for this screen's client components (i18n/sections).
  const messages = pickMessages(await getMessages(), COUNTER_NAMESPACES);
  const locale = await getLocale();

  if (!can('counter.access')) {
    const t = await getTranslations('counter');
    return (
      <NextIntlClientProvider locale={locale} messages={messages}>
        <AccessDenied
          title={t('access.title')}
          reason={t('access.reason', { branch: branch.name })}
        />
        {watcher}
        <BranchTabIcons branchId={branchId} />
      </NextIntlClientProvider>
    );
  }

  return (
    <NextIntlClientProvider locale={locale} messages={messages}>
      {subscription.locked && <SubscriptionEndedBanner />}
      {!subscription.known && <SubscriptionUnknownBanner />}
      {children}
      {watcher}
      <BranchTabIcons branchId={branchId} />
    </NextIntlClientProvider>
  );
}
