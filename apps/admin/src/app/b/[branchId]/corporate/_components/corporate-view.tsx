'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Building2, Plus } from 'lucide-react';
import { formatMoney } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, cn } from '@favornoms/ui';
import { patchBranchSettings } from '../../branch/_components/patch-settings';
import { Problem } from '../../meal-plans/_components/meal-plans-view';
import { CompanyForm } from './company-form';
import type { AccountStatus, CompanyRow, CorporateTab, HoldReason } from './corporate-model';

/** The screen's frame: the branch's switch and the tabs. Every tab is an address, so only the open one is read. */
export function CorporateView({ branchId, basePath, tab, tabs, switchedOn, canSwitch, children }: {
  branchId: string;
  basePath: string;
  tab: CorporateTab;
  tabs: readonly CorporateTab[];
  switchedOn: boolean;
  canSwitch: boolean;
  children: React.ReactNode;
}) {
  const t = useTranslations('corporate');
  return (
    <div className="container max-w-6xl py-8">
      <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
      <BranchSwitch branchId={branchId} switchedOn={switchedOn} canSwitch={canSwitch} />
      <nav aria-label={t('title')} className="mt-6 flex gap-2 overflow-x-auto pb-2">
        {tabs.map((key) => (
          <Link
            key={key}
            href={`${basePath}?tab=${key}`}
            aria-current={key === tab ? 'page' : undefined}
            className={cn(
              'focus-ring inline-flex min-h-touch shrink-0 items-center rounded-full border px-4 text-sm font-semibold transition-colors',
              key === tab ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card hover:bg-muted',
            )}
          >
            {t(`tabs.${key}`)}
          </Link>
        ))}
      </nav>
      <div className="mt-4">{children}</div>
    </div>
  );
}

function BranchSwitch({ branchId, switchedOn, canSwitch }: { branchId: string; switchedOn: boolean; canSwitch: boolean }) {
  const t = useTranslations('corporate');
  const tErrors = useTranslations('errors');
  const router = useRouter();
  const [on, setOn] = React.useState(switchedOn);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => setOn(switchedOn), [switchedOn]);

  const change = async (next: boolean) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setOn(next);
    const { error: failed } = await patchBranchSettings(branchId, { corporate_enabled: next });
    setSaving(false);
    if (failed) {
      console.error('[corporate] switch failed', failed.message);
      setOn(!next);
      setError(tErrors(failed.code === '42501' ? 'permissionDenied' : 'generic'));
      return;
    }
    router.refresh();
  };

  return (
    <Card className="mt-4 p-4 text-sm">
      <label className={cn('flex min-h-touch items-center gap-3', canSwitch && 'cursor-pointer')}>
        <input
          type="checkbox"
          role="switch"
          className="focus-ring h-5 w-5 shrink-0 accent-primary"
          checked={on}
          disabled={!canSwitch}
          onChange={(e) => void change(e.target.checked)}
        />
        <span className="font-semibold">{t('switch.label')}</span>
      </label>
      <p role="status" className="text-muted-foreground">{t(on ? 'switch.hint' : 'switch.offNote')}</p>
      {!canSwitch && <p className="mt-1 text-xs text-muted-foreground">{t('switch.noAccess')}</p>}
      {error && <Problem className="mt-3">{error}</Problem>}
    </Card>
  );
}

const STATUS_VARIANT: Record<AccountStatus, React.ComponentProps<typeof Badge>['variant']> = {
  active: 'success',
  paused: 'warning',
  closed: 'neutral',
};

/** Whether the company may bill, and what stops it. */
export function CompanyBadges({ status, hold }: { status: AccountStatus; hold: HoldReason | null }) {
  const t = useTranslations('corporate');
  return (
    <span className="flex flex-wrap gap-1.5">
      {(status !== 'active' || !hold) && <Badge variant={STATUS_VARIANT[status]}>{t(`status.${status}`)}</Badge>}
      {hold && <Badge variant="danger">{t(`hold.${hold}`)}</Badge>}
    </span>
  );
}

export function CompanyList({ branchId, companies, dates, currency, symbol, canAdd }: {
  branchId: string;
  companies: CompanyRow[];
  dates: Record<string, string>;
  currency: string;
  symbol: string;
  canAdd: boolean;
}) {
  const t = useTranslations('corporate');
  const router = useRouter();
  const [adding, setAdding] = React.useState(false);
  const money = (n: number) => formatMoney(n, currency);
  const href = (id: string) => `/b/${branchId}/corporate/${id}`;
  const overdue = (c: CompanyRow) => c.overdue_balance > 0 && 'font-semibold text-danger';
  const add = canAdd && <Button leftIcon={<Plus className="h-4 w-4" />} onClick={() => setAdding(true)}>{t('list.add')}</Button>;

  return (
    <>
      {companies.length === 0 ? (
        <Card className="p-8">
          <EmptyState icon={<Building2 className="h-8 w-8" />} title={t('list.empty')} description={t('list.emptyBody')} action={add} />
        </Card>
      ) : (
        <>
          {add && <div className="mb-4">{add}</div>}
          <ul className="space-y-3 md:hidden">
            {companies.map((c) => (
              <li key={c.id}>
                <Link href={href(c.id)} className="focus-ring block rounded-2xl">
                  <Card className="p-4 text-sm">
                    <span className="block break-words text-base font-semibold">{c.name}</span>
                    <CompanyBadges status={c.status} hold={c.blocked_reason} />
                    <span className="mt-2 block tabular-nums">{t('col.balance')}: {money(c.open_balance)}</span>
                    {c.overdue_balance > 0 && <span className={cn('block tabular-nums', overdue(c))}>{t('col.overdue')}: {money(c.overdue_balance)}</span>}
                    <span className="block tabular-nums text-muted-foreground">{t('col.credit')}: {money(c.credit_limit)}</span>
                  </Card>
                </Link>
              </li>
            ))}
          </ul>
          <Card className="hidden overflow-x-auto md:block" tabIndex={0} role="region" aria-label={t('tabs.companies')}>
            <table className="w-full text-sm">
              <thead className="border-b border-border text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('col.name')}</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.balance')}</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.overdue')}</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.credit')}</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">{t('col.people')}</th>
                  <th scope="col" className="px-4 py-3 font-semibold">{t('col.lastOrder')}</th>
                </tr>
              </thead>
              <tbody>
                {companies.map((c) => (
                  <tr key={c.id} className="border-b border-border align-top last:border-0">
                    <th scope="row" className="px-4 py-3 text-left font-normal">
                      <Link href={href(c.id)} className="focus-ring rounded font-semibold text-primary hover:underline">{c.name}</Link>
                      <CompanyBadges status={c.status} hold={c.blocked_reason} />
                    </th>
                    <td className="px-4 py-3 text-right tabular-nums">{money(c.open_balance)}</td>
                    <td className={cn('px-4 py-3 text-right tabular-nums', overdue(c))}>{money(c.overdue_balance)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(c.credit_limit)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{c.people}</td>
                    <td className="px-4 py-3">{c.last_order_at ? dates[c.last_order_at] : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
      {adding && (
        <CompanyForm
          branchId={branchId}
          account={null}
          symbol={symbol}
          onClose={() => setAdding(false)}
          onSaved={(id) => router.push(href(id))}
        />
      )}
    </>
  );
}
