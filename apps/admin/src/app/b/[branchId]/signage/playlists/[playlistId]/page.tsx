import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { hasFeature } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { LockedFeature } from '@/components/locked-feature';
import { PageAccessDenied } from '@/components/page-access-denied';
import { SLIDE_COLUMNS, type SignageSlide } from '../../_components/signage-model';
import { PlaylistEditor, type PromoOption } from './_components/playlist-editor';

interface Props { params: Promise<{ branchId: string; playlistId: string }> }

export default async function PlaylistPage({ params }: Props) {
  const { branchId, playlistId } = await params;
  const { supabase, branch, can, subscription } = await getBranchAccess(
    branchId,
    `/b/${branchId}/signage/playlists/${playlistId}`,
  );
  if (!can('menu.manage')) return <PageAccessDenied area="menu" branchName={branch.name} />;
  if (!hasFeature(subscription.entitlements, 'digital_signage')) {
    const t = await getTranslations('signage');
    return <LockedFeature feature="digital_signage" description={t('locked')} />;
  }
  if (!/^[0-9a-f-]{36}$/i.test(playlistId)) notFound();

  // The signage tables are newer than the generated types (regenerated at wave close), hence the casts.
  const [playlist, slides, categories, promos, images] = await Promise.all([
    supabase
      .from('signage_playlists' as never)
      .select('id, name')
      .eq('id', playlistId)
      .eq('branch_id', branchId)
      .maybeSingle(),
    supabase
      .from('signage_slides' as never)
      .select(SLIDE_COLUMNS)
      .eq('playlist_id', playlistId)
      .eq('branch_id', branchId)
      .order('position')
      .order('id'),
    // Inactive ones too: a board keeps a category that is only switched off for now.
    supabase
      .from('menu_categories')
      .select('id, name, is_active, menu_scope')
      .eq('branch_id', branchId)
      .order('display_order')
      .order('name'),
    // Few per branch, and all of them: the form lists the live ones, keeps a slide's own code even
    // once it ended, and clears a code that is not here (deleted).
    supabase
      .from('promos')
      .select('id, code, is_active, ends_at')
      .eq('branch_id', branchId)
      .order('created_at', { ascending: false }),
    supabase.storage.from('signage').list(branchId, { limit: 100 }),
  ]);
  if (!playlist.error && !playlist.data) notFound();
  if (playlist.error) console.error('[signage] playlist read failed', playlist.error);
  if (slides.error) console.error('[signage] slides read failed', slides.error);
  if (categories.error) console.error('[signage] categories read failed', categories.error);
  if (promos.error) console.error('[signage] promos read failed', promos.error);
  // Without these a form would drop a board's categories or a promo's code on Save.
  const failed = !!playlist.error || !!slides.error || !!categories.error || !!promos.error;

  const now = Date.now();
  return (
    <PlaylistEditor
      branchId={branchId}
      playlist={(playlist.data as unknown as { id: string; name: string } | null) ?? { id: playlistId, name: '' }}
      slides={failed ? null : ((slides.data ?? []) as unknown as SignageSlide[])}
      categories={categories.data ?? []}
      promos={(promos.data ?? []).map(
        (p): PromoOption => ({ id: p.id, code: p.code, live: p.is_active && (!p.ends_at || Date.parse(p.ends_at) > now) }),
      )}
      imageCount={(images.data ?? []).filter((f) => f.name !== '.emptyFolderPlaceholder').length}
      timeZone={branch.timezone}
      now={now}
    />
  );
}
