'use client';

import * as React from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { Download } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY, getSupabaseEnv } from '@favornoms/database/env';
import { DEFAULT_UI_LOCALE, formatInZone, formatMoney, isUiLocale } from '@favornoms/shared';
import { Badge, Button, Sheet } from '@favornoms/ui';
import type { Segment } from './customer-map-view';

/** One zone (q, r) or one ZIP code, with the filters its count on the map was made with. */
export interface ZoneTarget {
  name: string;
  from: string;
  to: string;
  minOrders: number;
  minSpend: number;
  segment: Segment;
  q?: number;
  r?: number;
  zip?: string;
}

interface ZoneList {
  count: number;
  customers: {
    id: string;
    name: string | null;
    orders: number;
    spend: number;
    last_order_at: string;
    is_new: boolean;
    marketing_consent: boolean;
  }[];
}

type Problem = 'panel.tooFew' | 'errors.generic';
const problemOf = (code: string | undefined): Problem =>
  code === 'too_few' ? 'panel.tooFew' : 'errors.generic';

interface Props {
  branchId: string;
  target: ZoneTarget | null;
  timezone: string;
  currency: string;
  canExport: boolean;
  onClose: () => void;
}

const WIDE_QUERY = '(min-width: 768px)';
function subscribeWide(onChange: () => void) {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

export function ZonePanel({ target, onClose, ...rest }: Props) {
  const t = useTranslations('customerMap');
  const wide = React.useSyncExternalStore(
    subscribeWide,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => false,
  );
  const title = target ? t('panel.titleZone', { name: target.name }) : undefined;
  return (
    <Sheet open={target !== null} onClose={onClose} side={wide ? 'right' : 'bottom'} title={title} ariaLabel={title}>
      {target && <ZoneCustomers target={target} {...rest} />}
    </Sheet>
  );
}

function ZoneCustomers({
  branchId,
  target,
  timezone,
  currency,
  canExport,
}: Omit<Props, 'target' | 'onClose'> & { target: ZoneTarget }) {
  const t = useTranslations('customerMap');
  const tCommon = useTranslations('common');
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const [list, setList] = React.useState<ZoneList | null>(null);
  const [problem, setProblem] = React.useState<Problem | null>(null);

  // Every call writes a line in the activity log, so nothing that changes while the panel is open
  // may be a dependency: `target` is made once, when the zone is opened.
  React.useEffect(() => {
    let gone = false;
    // A sheet still sliding shut keeps this component, so the next zone can start with the last one's list.
    setList(null);
    setProblem(null);
    void (async () => {
      const { data, error } = await getBrowserClient().rpc('get_customer_zone', {
        p_branch_id: branchId,
        p_from: target.from,
        p_to: target.to,
        p_min_orders: target.minOrders,
        p_min_spend: target.minSpend,
        p_segment: target.segment,
        p_zone_q: target.q,
        p_zone_r: target.r,
        p_zip: target.zip,
      });
      if (gone) return;
      if (error) {
        console.error('[customer-map] get_customer_zone failed', error);
        setProblem(problemOf(error.message));
      } else setList(data as unknown as ZoneList);
    })();
    return () => {
      gone = true;
    };
  }, [branchId, target]);

  return (
    <div className="px-5 pb-6">
      <p className="text-xs text-muted-foreground">{t('panel.logged')}</p>
      {canExport && list && <ExportZone branchId={branchId} target={target} />}

      {problem ? (
        <p role="alert" className="mt-4 text-sm text-danger">
          {t(problem)}
        </p>
      ) : !list ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {tCommon('loading')}
        </p>
      ) : (
        <>
          <ul className="mt-4 space-y-2">
            {list.customers.map((c) => (
              <li key={c.id}>
                {/* No prefetch: up to 200 rows, and each would fetch a page of the customer list. */}
                <Link
                  href={`/b/${branchId}/customers?customer=${c.id}`}
                  prefetch={false}
                  className="focus-ring block min-h-touch rounded-xl border border-border px-3 py-2 hover:bg-muted"
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">{c.name ?? t('panel.unnamed')}</span>
                    {c.is_new && <Badge variant="info">{t('panel.new')}</Badge>}
                    {c.marketing_consent && <Badge variant="success">{t('panel.consent')}</Badge>}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {t('panel.row', {
                      orders: c.orders,
                      spend: formatMoney(c.spend, currency),
                      date: formatInZone(c.last_order_at, timezone, { dateOnly: true }, locale),
                    })}
                  </span>
                  {/* Beside the row's own words, not instead of them as an aria-label would be. */}
                  <span className="sr-only">{t('panel.open')}</span>
                </Link>
              </li>
            ))}
          </ul>
          {list.count > list.customers.length && (
            <p className="mt-3 text-xs text-muted-foreground">
              {t('panel.more', { count: list.customers.length })}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function ExportZone({ branchId, target }: { branchId: string; target: ZoneTarget }) {
  const t = useTranslations('customerMap');
  const tReports = useTranslations('reports.export');
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState<string | null>(null);

  const download = async () => {
    setBusy(true);
    setNote(null);
    try {
      const { data } = await getBrowserClient().auth.getSession();
      const token = data.session?.access_token;
      if (!token) {
        setNote(tReports('sessionExpired'));
        return;
      }
      const params = new URLSearchParams({
        branch_id: branchId,
        kind: 'customer_zone',
        from: target.from,
        to: target.to,
        min_orders: String(target.minOrders),
        min_spend: String(target.minSpend),
        segment: target.segment,
        ...(target.zip ? { zip: target.zip } : { q: String(target.q), r: String(target.r) }),
      });
      const res = await fetch(
        `${getSupabaseEnv().url}/functions/v1/export-csv?${params.toString()}&${FUNCTION_REGION_QUERY}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setNote(t(problemOf(body?.error)));
        return;
      }
      const csv = await res.text();
      // The header line alone: nobody here agreed to marketing.
      if (!csv.includes('\n')) {
        setNote(t('export.none'));
        return;
      }
      const blobUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `customers-zone-${target.from}_${target.to}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch (e) {
      console.error('[customer-map] export failed', e);
      setNote(t('errors.generic'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3">
      <Button
        variant="soft"
        size="md"
        loading={busy}
        onClick={() => void download()}
        leftIcon={<Download className="h-4 w-4" />}
      >
        {t('export.button')}
      </Button>
      <p className="mt-1.5 text-xs text-muted-foreground">{t('export.note')}</p>
      {note && (
        <p role="alert" className="mt-1.5 text-sm text-danger">
          {note}
        </p>
      )}
    </div>
  );
}
