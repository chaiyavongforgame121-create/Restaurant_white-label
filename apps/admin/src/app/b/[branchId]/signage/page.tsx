import { getTranslations } from 'next-intl/server';
import { branchFeatureOn, hasFeature } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { LockedFeature } from '@/components/locked-feature';
import { PageAccessDenied } from '@/components/page-access-denied';
import { storefrontBase } from '@/lib/site-url';
import { SCREEN_COLUMNS, type SignagePlaylist, type SignageScreen } from './_components/signage-model';
import { SignageView } from './_components/signage-view';

interface Props { params: Promise<{ branchId: string }> }

export default async function SignagePage({ params }: Props) {
  const { branchId } = await params;
  // The people who run the menu run the menu boards (no capability of its own).
  const { supabase, branch, can, subscription } = await getBranchAccess(branchId, `/b/${branchId}/signage`);
  if (!can('menu.manage')) return <PageAccessDenied area="menu" branchName={branch.name} />;
  const ent = subscription.entitlements;
  if (!hasFeature(ent, 'digital_signage')) {
    const t = await getTranslations('signage');
    return <LockedFeature feature="digital_signage" description={t('locked')} />;
  }

  // The signage tables are newer than the generated types (regenerated at wave close), hence the casts.
  const [screens, playlists, slides, images] = await Promise.all([
    supabase
      .from('signage_screens' as never)
      .select(SCREEN_COLUMNS)
      .eq('branch_id', branchId)
      .order('created_at'),
    supabase
      .from('signage_playlists' as never)
      .select('id, name, created_at')
      .eq('branch_id', branchId)
      .order('created_at'),
    supabase.from('signage_slides' as never).select('playlist_id').eq('branch_id', branchId),
    supabase.storage.from('signage').list(branchId, { limit: 100 }),
  ]);
  if (screens.error) console.error('[signage] screens read failed', screens.error);
  if (playlists.error) console.error('[signage] playlists read failed', playlists.error);
  if (slides.error) console.error('[signage] slide counts read failed', slides.error);

  const counts = new Map<string, number>();
  for (const s of (slides.data ?? []) as Array<{ playlist_id: string }>) {
    counts.set(s.playlist_id, (counts.get(s.playlist_id) ?? 0) + 1);
  }
  const loaded = !screens.error && !playlists.error;

  return (
    <SignageView
      branchId={branchId}
      screens={loaded ? ((screens.data ?? []) as unknown as SignageScreen[]) : null}
      playlists={
        loaded
          ? ((playlists.data ?? []) as unknown as Array<Omit<SignagePlaylist, 'slide_count'>>).map((p) => ({
              ...p,
              slide_count: counts.get(p.id) ?? 0,
            }))
          : null
      }
      imageCount={(images.data ?? []).filter((f) => f.name !== '.emptyFolderPlaceholder').length}
      switchOn={branchFeatureOn(ent, branch.settings, 'digital_signage')}
      canSwitch={can('branch.settings')}
      playerUrl={`${storefrontBase()}/screen`}
      timeZone={branch.timezone}
      now={Date.now()}
    />
  );
}
