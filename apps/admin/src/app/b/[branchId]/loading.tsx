import { useTranslations } from 'next-intl';
import { Skeleton } from '@favornoms/ui';

/**
 * The page area while the next back-office page is on its way: a sidebar click, a filter change.
 * The root splash (app/loading.tsx) is never reached from inside /b, so without this the old page
 * sat frozen until the new one had fully arrived. The sidebar lives in the layout and stays put.
 *
 * It paints only after 120 ms, like the splash, so a quick navigation shows no flash.
 */
export default function BranchLoading() {
  const t = useTranslations('common');
  return (
    <div
      role="status"
      className="container max-w-6xl animate-[fade-in_.3s_ease-out_.12s_both] py-8 motion-reduce:[animation-duration:1ms]"
    >
      <Skeleton className="h-8 w-56 max-w-full" />
      <Skeleton className="mt-2 h-4 w-80 max-w-full" />
      <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Skeleton className="h-28" />
        <Skeleton className="h-28" />
        <Skeleton className="h-28" />
      </div>
      <Skeleton className="mt-4 h-64" />
      <span className="sr-only">{t('loading')}</span>
    </div>
  );
}
