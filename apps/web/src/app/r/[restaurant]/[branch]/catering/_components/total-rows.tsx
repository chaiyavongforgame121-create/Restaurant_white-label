'use client';

import { useTranslations } from 'next-intl';
import { formatMoney, type QuoteTotals } from '@favornoms/shared';

/** The estimate's and the quote's sums; a part that is zero is left out. */
export function TotalRows({ totals, tip = 0, totalLabel }: { totals: QuoteTotals; tip?: number; totalLabel: string }) {
  const t = useTranslations('catering');
  const tr = useTranslations('orders.receipt');
  const rows: [string, number][] = [
    [tr('subtotal'), totals.subtotal],
    [tr('discount'), -totals.discount],
    [t('serviceCharge'), totals.service_charge],
    [tr('delivery'), totals.delivery_fee],
    [tr('salesTax'), totals.tax],
    [tr('tip'), tip],
  ];
  return (
    <dl className="space-y-1.5 text-sm">
      {rows
        .filter(([, amount]) => amount !== 0)
        .map(([label, amount]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{formatMoney(amount)}</dd>
          </div>
        ))}
      <div className="flex justify-between gap-3 border-t border-border pt-2 text-base font-bold">
        <dt>{totalLabel}</dt>
        <dd className="tabular-nums">{formatMoney((Math.round(totals.total * 100) + Math.round(tip * 100)) / 100)}</dd>
      </div>
    </dl>
  );
}
