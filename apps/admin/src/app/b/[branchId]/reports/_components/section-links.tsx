'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Link2, MousePointerClick, Receipt, UserPlus, Users, Wallet } from 'lucide-react';
import { Card } from '@favornoms/ui';
import { formatCurrency } from '@favornoms/shared';
import { conversionPct } from '../../links/_lib/link-code';
import { Kpi } from './kpi';
import { EmptyNote, SectionFrame } from './section-frame';
import type { LinksFigures, LinksReport, SectionResult } from './report-queries';

const TOP_LINKS = 20;

export function SectionLinks({
  result,
  currency,
  branchId,
}: {
  result: SectionResult<LinksReport>;
  currency: string;
  branchId: string;
}) {
  const t = useTranslations('marketing');
  const data = result.data;
  const money = (n: number) => formatCurrency(n, currency);
  const totals = data?.totals;
  const active = !!totals && (totals.clicks > 0 || totals.orders > 0);

  return (
    <SectionFrame
      id="links"
      title={t('report.title')}
      icon={<Link2 className="h-5 w-5" />}
      caption={t('report.caption')}
      error={result.error}
    >
      {totals && active ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5">
            <Kpi icon={<MousePointerClick className="h-5 w-5" />} label={t('links.kpiClicks')} value={totals.clicks.toString()} />
            <Kpi icon={<Users className="h-5 w-5" />} label={t('links.kpiVisitors')} value={totals.unique_visitors.toString()} />
            <Kpi
              icon={<Receipt className="h-5 w-5" />}
              label={t('links.kpiOrders')}
              value={totals.orders.toString()}
              hint={totals.conversion_pct == null ? undefined : `${t('links.colConversion')} ${totals.conversion_pct}%`}
            />
            <Kpi icon={<Wallet className="h-5 w-5" />} label={t('links.kpiSales')} value={money(totals.sales)} />
            <Kpi icon={<UserPlus className="h-5 w-5" />} label={t('links.kpiNewCustomers')} value={totals.new_customers.toString()} tone="success" />
          </div>

          <Card className="mt-4 p-5">
            <h3 className="font-display text-lg font-semibold">{t('report.byChannel')}</h3>
            <FiguresTable
              firstHeader={t('links.colChannel')}
              secondHeader={t('links.colLinks')}
              rows={(data?.by_channel ?? []).map((c) => ({
                key: c.channel,
                first: t(`links.channels.${c.channel}`),
                second: c.links.toString(),
                figures: c,
              }))}
              money={money}
            />
          </Card>

          <Card className="mt-4 p-5">
            <h3 className="font-display text-lg font-semibold">{t('report.byLink')}</h3>
            <FiguresTable
              firstHeader={t('links.colName')}
              secondHeader={t('links.colChannel')}
              rows={(data?.by_link ?? []).slice(0, TOP_LINKS).map((l) => ({
                key: l.link_id,
                first: l.label,
                second: t(`links.channels.${l.channel}`),
                figures: l,
              }))}
              money={money}
            />
          </Card>
        </>
      ) : (
        <Card className="p-5">
          <EmptyNote>{t('report.none')}</EmptyNote>
        </Card>
      )}
      <p className="mt-3 text-sm">
        <Link href={`/b/${branchId}/links`} className="focus-ring rounded font-semibold text-primary underline-offset-2 hover:underline">
          {t('report.manage')}
        </Link>
      </p>
    </SectionFrame>
  );
}

function FiguresTable({
  firstHeader,
  secondHeader,
  rows,
  money,
}: {
  firstHeader: string;
  secondHeader: string;
  rows: { key: string; first: string; second: string; figures: LinksFigures }[];
  money: (n: number) => string;
}) {
  const t = useTranslations('marketing.links');
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full min-w-[40rem] text-sm">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            <th className="pb-1 font-normal">{firstHeader}</th>
            <th className="pb-1 font-normal">{secondHeader}</th>
            <th className="pb-1 text-right font-normal">{t('kpiClicks')}</th>
            <th className="pb-1 text-right font-normal">{t('kpiOrders')}</th>
            <th className="pb-1 text-right font-normal">{t('kpiSales')}</th>
            <th className="pb-1 text-right font-normal">{t('kpiNewCustomers')}</th>
            <th className="pb-1 text-right font-normal">{t('colConversion')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const pct = conversionPct(r.figures.orders, r.figures.clicks);
            return (
              <tr key={r.key} className="border-t border-border">
                <td className="max-w-[14rem] truncate py-1.5 pr-2 font-medium">{r.first}</td>
                <td className="py-1.5 pr-2 text-muted-foreground">{r.second}</td>
                <td className="py-1.5 pr-2 text-right tabular-nums">{r.figures.clicks}</td>
                <td className="py-1.5 pr-2 text-right tabular-nums">{r.figures.orders}</td>
                <td className="py-1.5 pr-2 text-right font-semibold tabular-nums">{money(r.figures.sales)}</td>
                <td className="py-1.5 pr-2 text-right tabular-nums">{r.figures.new_customers}</td>
                <td className="py-1.5 text-right tabular-nums text-muted-foreground">{pct == null ? '—' : `${pct}%`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
