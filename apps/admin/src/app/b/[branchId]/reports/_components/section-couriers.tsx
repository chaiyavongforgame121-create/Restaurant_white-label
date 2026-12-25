'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, Bike, Coins, Receipt, Scale, Wallet, XCircle } from 'lucide-react';
import { Card } from '@favornoms/ui';
import { formatCurrency } from '@favornoms/shared';
import { courierProvider } from '../../deliveries/_components/live-ops-model';
import { Kpi } from './kpi';
import { SectionFrame } from './section-frame';
import type { CourierReport, SectionResult } from './report-queries';

/** What outside couriers cost and what customers paid for them (docs/phase2/wave5-couriers-pos.md §3.4). */
export function SectionCouriers({ result, currency }: { result: SectionResult<CourierReport>; currency: string }) {
  const t = useTranslations('couriers');
  const data = result.data;
  const money = (n: number) => formatCurrency(n, currency);

  return (
    <SectionFrame id="couriers" title={t('report.title')} icon={<Bike className="h-5 w-5" />} error={result.error}>
      {data && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Kpi icon={<Bike className="h-5 w-5" />} label={t('report.deliveries')} value={data.totals.deliveries.toString()} />
            <Kpi icon={<Wallet className="h-5 w-5" />} label={t('report.customerPaid')} value={money(data.totals.customer_paid)} />
            <Kpi icon={<Receipt className="h-5 w-5" />} label={t('report.courierCost')} value={money(data.totals.courier_cost)} />
            <Kpi
              icon={<Scale className="h-5 w-5" />}
              label={t('report.storeNet')}
              value={`${data.totals.store_net > 0 ? '+' : ''}${money(data.totals.store_net)}`}
            />
            <Kpi icon={<Coins className="h-5 w-5" />} label={t('report.tips')} value={money(data.totals.tips)} />
            <Kpi icon={<XCircle className="h-5 w-5" />} label={t('report.cancelFees')} value={money(data.totals.cancel_fees)} />
            <Kpi icon={<AlertTriangle className="h-5 w-5" />} label={t('report.failed')} value={data.totals.failed.toString()} />
          </div>

          {data.by_provider.length > 0 && (
            <Card className="mt-4 p-5">
              <h3 className="font-display text-lg font-semibold">{t('report.byProvider')}</h3>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[28rem] text-sm">
                  <thead>
                    <tr className="text-left text-xs text-muted-foreground">
                      <th className="pb-1 font-normal">
                        <span className="sr-only">{t('report.byProvider')}</span>
                      </th>
                      <th className="pb-1 text-right font-normal">{t('report.deliveries')}</th>
                      <th className="pb-1 text-right font-normal">{t('report.courierCost')}</th>
                      <th className="pb-1 text-right font-normal">{t('report.avgMinutes')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.by_provider.map((p) => {
                      const known = courierProvider(p.provider);
                      return (
                        <tr key={p.provider} className="border-t border-border">
                          <td className="py-1.5 pr-2 font-medium">{known ? t(`provider.${known}`) : p.provider}</td>
                          <td className="py-1.5 pr-2 text-right tabular-nums">{p.delivered}</td>
                          <td className="py-1.5 pr-2 text-right font-semibold tabular-nums">{money(p.courier_cost)}</td>
                          <td className="py-1.5 text-right tabular-nums text-muted-foreground">
                            {p.avg_minutes > 0 ? p.avg_minutes : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
    </SectionFrame>
  );
}
