import { useTranslations } from 'next-intl';
import { Skeleton } from '@favornoms/ui';

/**
 * The tab's content area while the next tab is on its way. Every driver route is dynamic, so
 * without a boundary a tap changed nothing until the server answered; with one, the tap paints at
 * once and links can prefetch up to here. The bottom tabs live in the layout and stay put.
 *
 * It paints only after 120 ms, so a quick navigation shows no flash.
 */
export default function AppLoading() {
  const t = useTranslations('common');
  return (
    <div
      role="status"
      className="container max-w-xl animate-[fade-in_.3s_ease-out_.12s_both] py-6 motion-reduce:[animation-duration:1ms]"
    >
      <Skeleton className="h-8 w-48 max-w-full" />
      <Skeleton className="mt-5 h-28" />
      <Skeleton className="mt-4 h-28" />
      <span className="sr-only">{t('loading')}</span>
    </div>
  );
}
