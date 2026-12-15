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
import { KITCHEN_NAMESPACES, pickMessages } from '@/i18n/sections';

interface Props {
  params: Promise<{ branchId: string }>;
  children: React.ReactNode;
}

/** The branch's own App icon in the tab, as in the back office (see the /b layout). */
export async function generateMetadata({ params }: Pick<Props, 'params'>): Promise<Metadata> {
  const { branchId } = await params;
  return branchTabIconsMetadata(branchId);
}

export default async function KitchenLayout({ params, children }: Props) {
  const { branchId } = await params;
  // While the subscription has ended the board stays open only for the orders already placed
  // (owner decision 2026-10-27); once none is left, the next load sends everyone on.
  const { supabase, user, branch, can, subscription } = await getBranchAccess(
    branchId,
    `/kitchen/${branchId}`,
    { whileLocked: 'ordersInProgress' },
  );
  // What this render was decided from, so the watcher can tell when the restaurant changes it.
  const myRows = await getMyStaffAccessRows(supabase, user.id, branch.restaurant_id);
  // On the denied screen too, so someone given the kitchen role while waiting there gets the board.
  // Scoped to this branch: the board keeps its fullscreen and sound when the owner changes what
  // the same person does at another branch.
  const watcher = (
    <StaffAccessWatcher
      userId={user.id}
      restaurantId={branch.restaurant_id}
      branchId={branchId}
      initialRows={myRows}
    />
  );
  // The board's own message sections only, for this screen's client components (i18n/sections).
  const messages = pickMessages(await getMessages(), KITCHEN_NAMESPACES);
  const locale = await getLocale();

  if (!can('kitchen.access')) {
    const t = await getTranslations('kitchen');
    return (
      <NextIntlClientProvider locale={locale} messages={messages}>
        <AccessDenied
          title={t('accessDenied.title')}
          reason={t('accessDenied.reason', { branch: branch.name })}
        />
        {watcher}
        <BranchTabIcons branchId={branchId} />
      </NextIntlClientProvider>
    );
  }

  // Force the light, warm "Sunset" kitchen aesthetic regardless of the app theme.
  // The board paints its own full-height surface; this cream backstop matches it
  // so any overscroll/safe-area shows the same warm tone (never the dark app shell).
  return (
    <NextIntlClientProvider locale={locale} messages={messages}>
      <div className="min-h-dynamic-screen" style={{ background: '#FCF3EA' }}>
        {subscription.locked && <SubscriptionEndedBanner />}
        {!subscription.known && <SubscriptionUnknownBanner />}
        {children}
        {watcher}
        <BranchTabIcons branchId={branchId} />
      </div>
    </NextIntlClientProvider>
  );
}
