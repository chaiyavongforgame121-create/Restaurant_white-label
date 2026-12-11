'use client';

import * as React from 'react';
import { Check, Download } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@favornoms/ui';
import { InstallStepsSheet, useInstallAvailability } from './install-prompt';

// Gone in the installed app before any script runs (no flash of a row that is about to vanish);
// the isStandalone check below covers browsers that do not match the media query, such as older
// iOS home-screen apps, which only set navigator.standalone.
const HIDE_WHEN_INSTALLED = '[@media(display-mode:standalone)]:hidden';

/**
 * One place for what every Install app entry does on a tap: with the browser's install event in
 * hand, open its install window; otherwise (iPhone, iPad, LINE and other in-app browsers, or a
 * browser that has not offered one) open the steps for the browser in hand.
 */
function useInstallEntry() {
  const availability = useInstallAvailability();
  const [stepsOpen, setStepsOpen] = React.useState(false);
  const { canInstall, installed, install } = availability;

  const onClick = async () => {
    if (installed) return;
    if (canInstall) {
      const outcome = await install();
      if (outcome !== 'unavailable') return;
    }
    setStepsOpen(true);
  };

  const sheet = (
    <InstallStepsSheet
      open={stepsOpen}
      onClose={() => setStepsOpen(false)}
      platform={availability.platform}
      ios={availability.ios}
      ipad={availability.ipad}
    />
  );

  return { ...availability, onClick, sheet };
}

/**
 * "Install app" for the back office: the always-there counterpart to the auto banner
 * (install-prompt.tsx), so it ignores the banner's 30-day "Not now". Hidden inside the installed
 * app itself.
 *
 * - `sidebar` (default): a full-width row in the merchant sidebar footer, styled like the theme
 *   toggle above the sign-out button.
 * - `menu`: a pill in the till's dropdown menu (counter-view.tsx). That menu turns into an inline
 *   header row from xl, where the pill stays out of it (xl:hidden): the dropdown is where a phone
 *   or tablet till looks for it, and a desktop browser offers install in its own address bar.
 */
export function AdminInstallRow({ variant = 'sidebar' }: { variant?: 'sidebar' | 'menu' }) {
  const t = useTranslations('shell.install');
  const { isStandalone, installed, onClick, sheet } = useInstallEntry();

  if (isStandalone && !installed) return null;

  const label = installed ? t('rowInstalled') : t('rowTitle');
  const icon = installed ? (
    <Check className="h-4 w-4 text-success" aria-hidden />
  ) : (
    <Download className="h-4 w-4" aria-hidden />
  );

  return (
    <>
      <button
        type="button"
        onClick={() => void onClick()}
        aria-disabled={installed || undefined}
        className={cn(
          'focus-ring inline-flex items-center text-xs font-semibold transition-colors',
          variant === 'menu'
            ? 'gap-1.5 rounded-full bg-muted px-3 py-1.5 hover:bg-muted/70 xl:hidden'
            : 'h-9 w-full justify-center gap-2 rounded-xl border border-border bg-card px-3 hover:bg-muted',
          installed && 'text-success',
          HIDE_WHEN_INSTALLED,
        )}
      >
        {icon}
        {label}
      </button>
      {sheet}
    </>
  );
}

/**
 * The same entry as an icon, for the platform console's tab row (platform-nav.tsx), which has no
 * sidebar: it sits next to the sign-out button and matches it.
 */
export function AdminInstallIconButton() {
  const t = useTranslations('shell.install');
  const { isStandalone, installed, onClick, sheet } = useInstallEntry();

  if (isStandalone && !installed) return null;

  const label = installed ? t('rowInstalled') : t('rowTitle');
  return (
    <>
      <button
        type="button"
        onClick={() => void onClick()}
        aria-label={label}
        title={label}
        aria-disabled={installed || undefined}
        className={cn(
          'focus-ring inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          installed && 'text-success hover:text-success',
          HIDE_WHEN_INSTALLED,
        )}
      >
        {installed ? <Check className="h-[18px] w-[18px]" aria-hidden /> : <Download className="h-[18px] w-[18px]" aria-hidden />}
      </button>
      {sheet}
    </>
  );
}
