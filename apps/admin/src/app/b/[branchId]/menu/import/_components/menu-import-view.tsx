'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { MenuCategory } from '@favornoms/shared';
import type { KitchenStation } from '@/lib/kitchen-stations';
import { AiImportCard, type AiImportData } from './ai-import-card';
import { CsvImportCard } from './csv-import-card';

/**
 * Importing a whole menu at once: the AI import (photos, a PDF, a spreadsheet or the restaurant's
 * own website, reviewed before anything is written) for restaurants with ai_menu_import, and the
 * fixed-format CSV import for everyone.
 */
export function MenuImportView({
  branchId,
  categories,
  stations,
  ai,
  currency,
}: {
  branchId: string;
  categories: MenuCategory[];
  stations: KitchenStation[];
  /** Null without ai_menu_import. */
  ai: AiImportData | null;
  currency: string;
}) {
  const t = useTranslations('menuExtras');
  const router = useRouter();
  const [savedCount, setSavedCount] = React.useState<number | null>(null);

  return (
    <div className="container max-w-4xl space-y-6 py-8">
      <header className="px-2 lg:px-0">
        <h1 className="font-display text-3xl font-bold">{t('import.title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('import.subtitle')}</p>
      </header>

      {ai && (
        <AiImportCard
          branchId={branchId}
          ai={ai}
          categories={categories}
          stations={stations}
          currency={currency}
          onChanged={() => router.refresh()}
        />
      )}

      <div>
        {/* Above the card, because the card empties itself on success and would otherwise be the
            only thing that changed. */}
        {savedCount !== null && (
          <p role="status" className="mb-4 rounded-xl bg-success/10 px-4 py-3 text-sm text-success">
            {t('import.imported', { count: savedCount })}
          </p>
        )}

        <CsvImportCard
          branchId={branchId}
          categories={categories}
          stations={stations}
          onImported={(n) => {
            setSavedCount(n);
            // Re-reads the branch's categories and stations, so a second paste matches the ones just
            // created instead of adding them again.
            router.refresh();
          }}
        />
      </div>
    </div>
  );
}
