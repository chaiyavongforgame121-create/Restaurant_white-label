import { listCategories, listKitchenStations, listMenuItems } from '@favornoms/database/queries';
import { hasFeature } from '@favornoms/shared';
import { getBranchAccess } from '@/lib/capabilities';
import { PageAccessDenied } from '@/components/page-access-denied';
import type { AiImportData, OpenImportJob } from './_components/ai-import-card';
import { UNIT_COLUMNS } from './_components/ai-import-model';
import type { Usage } from './_components/ai-import-run';
import { MenuImportView } from './_components/menu-import-view';

interface Props { params: Promise<{ branchId: string }> }

/** An open job older than this has expired (the edge's sweep marks it so on its next run). */
const OPEN_JOB_DAYS = 7;

export default async function MenuImportPage({ params }: Props) {
  const { branchId } = await params;
  // An import writes the whole menu at once: the menu editor's own gate.
  const { supabase, branch, can, subscription } = await getBranchAccess(branchId, `/b/${branchId}/menu/import`);
  if (!can('menu.manage')) return <PageAccessDenied area="menu" branchName={branch.name} />;
  // getBranchAccess already read the entitlements: a restaurant without the key reads nothing more.
  const aiOn = hasFeature(subscription.entitlements, 'ai_menu_import');
  const since = new Date(Date.now() - OPEN_JOB_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const [categories, stations, usage, openJob, items] = await Promise.all([
    listCategories(supabase, branchId),
    // Only for the preview of the stations an import would add: the import itself reads them
    // again, so a failed read here costs the preview, not the page.
    listKitchenStations(supabase, branchId).catch((err) => {
      console.error('[menu-import] stations read failed', err);
      return [];
    }),
    // The AI tables and RPCs are newer than the generated types (regenerated at wave close), hence
    // the casts. A failed read hides the usage line or the resume banner, never the page.
    aiOn
      ? supabase.rpc('menu_import_usage' as never, { p_branch_id: branchId } as never).then(({ data, error }) => {
          if (error) console.error('[menu-import] menu_import_usage failed', error.message);
          return error ? null : (data as unknown as Usage);
        })
      : null,
    aiOn
      ? supabase
          .from('menu_import_jobs' as never)
          .select(`id, source_kind, files_purged_at, units:menu_import_units(${UNIT_COLUMNS})`)
          .eq('branch_id', branchId)
          .eq('status', 'open')
          // A POS import is worked on from the POS page.
          .neq('source_kind', 'pos')
          .gte('created_at', since)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
          .then(({ data, error }) => {
            if (error) console.error('[menu-import] open job read failed', error.message);
            const job = error ? null : (data as unknown as OpenImportJob | null);
            return job ? { ...job, units: [...job.units].sort((a, b) => a.idx - b.idx) } : null;
          })
      : null,
    // For the duplicate check, dishes on sale or not; only what the check needs crosses to the browser.
    aiOn
      ? listMenuItems(supabase, branchId, { includeInactive: true }).then(
          (list) => list.map((i) => ({ id: i.id, name: i.name, price: i.price })),
          (err) => {
            console.error('[menu-import] menu items read failed', err);
            return [];
          },
        )
      : null,
  ]);

  const settings = (branch.settings ?? {}) as Record<string, unknown>;
  const ai: AiImportData | null = aiOn ? { usage, openJob, existingItems: items ?? [] } : null;
  return (
    <MenuImportView
      branchId={branchId}
      categories={categories}
      stations={stations}
      ai={ai}
      currency={typeof settings.currency === 'string' && settings.currency ? settings.currency : 'USD'}
    />
  );
}
