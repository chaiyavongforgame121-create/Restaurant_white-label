import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { AlertTriangle, CalendarDays, CheckCircle2, UtensilsCrossed, Users, Wallet } from 'lucide-react';
import { cn } from '@favornoms/ui';

export const MEAL_TABS = ['plans', 'subscribers', 'days', 'credits'] as const;
export type MealTab = (typeof MEAL_TABS)[number];

const ICON: Record<MealTab, typeof Users> = {
  plans: UtensilsCrossed,
  subscribers: Users,
  days: CalendarDays,
  credits: Wallet,
};

/** The screen's frame. Every tab is an address, so only the open one is read: a row on a phone, a side list from a tablet up. */
export function MealPlansView({ basePath, tab, tabs, children }: {
  basePath: string;
  tab: MealTab;
  tabs: readonly MealTab[];
  children: React.ReactNode;
}) {
  const t = useTranslations('mealPlans');
  return (
    <div className="container max-w-6xl py-8">
      <h1 className="font-display text-3xl font-bold">{t('nav.mealPlans')}</h1>
      <div className="mt-6 md:flex md:gap-8">
        <nav aria-label={t('nav.mealPlans')} className="flex gap-2 overflow-x-auto pb-2 md:w-44 md:shrink-0 md:flex-col md:overflow-visible">
          {tabs.map((key) => {
            const Icon = ICON[key];
            return (
              <Link
                key={key}
                href={`${basePath}?tab=${key}`}
                aria-current={key === tab ? 'page' : undefined}
                className={cn(
                  'focus-ring inline-flex min-h-touch shrink-0 items-center gap-2 rounded-full border px-4 text-sm font-semibold transition-colors md:rounded-xl',
                  key === tab ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card hover:bg-muted',
                )}
              >
                <Icon aria-hidden className="h-4 w-4" /> {t(`tab.${key}`)}
              </Link>
            );
          })}
        </nav>
        <div className="mt-4 min-w-0 flex-1 md:mt-0">{children}</div>
      </div>
    </div>
  );
}

/** What went wrong, read out at once. */
export function Problem({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <p role="alert" className={cn('flex items-start gap-2 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger', className)}>
      <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> <span>{children}</span>
    </p>
  );
}

/** What was just done. Always there, so a screen reader hears the text arrive. */
export function Done({ text }: { text: string | null }) {
  return (
    <div role="status">
      {text && (
        <p className="mb-4 flex items-start gap-2 rounded-xl bg-success/10 px-4 py-3 text-sm text-success">
          <CheckCircle2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> <span>{text}</span>
        </p>
      )}
    </div>
  );
}
