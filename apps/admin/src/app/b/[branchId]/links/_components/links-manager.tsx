'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  AlertTriangle, Archive, Check, ChevronDown, Copy, Link2, MousePointerClick, Pencil, Plus, QrCode,
  Receipt, RefreshCw, RotateCcw, UserPlus, Wallet,
} from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { formatCurrency } from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, IconButton, Sheet, cn, copyText, useConfirm } from '@favornoms/ui';
import { Kpi } from '../../reports/_components/kpi';
import type { LinksFigures, LinksReport } from '../../reports/_components/report-queries';
import { CHANNELS, codeError, conversionPct, linkUrl, normalizeCode, type Channel } from '../_lib/link-code';
import { LinkQrSheet } from './link-qr-sheet';

export interface MarketingLink {
  id: string;
  code: string;
  channel: Channel;
  label: string;
  created_at: string;
  archived_at: string | null;
}

const COLUMNS = 'id, code, channel, label, created_at, archived_at';
const ZERO: LinksFigures = { clicks: 0, unique_visitors: 0, orders: 0, sales: 0, new_customers: 0 };
// marketing_links is newer than the generated types (regenerated at wave close), hence the cast.
const linksTable = () => getBrowserClient().from('marketing_links' as never);

interface Props {
  branchId: string;
  /** null when the read failed: an empty list would read as "no links yet". */
  links: MarketingLink[] | null;
  /** The last 30 local days (get_branch_links_report); null without reports.view or on failure. */
  stats: LinksReport | null;
  statsFailed: boolean;
  canSeeStats: boolean;
  currency: string;
  /** The storefront's `/l/` address, which every link starts with. */
  linkBase: string;
}

export function LinksManager({ branchId, links, stats, statsFailed, canSeeStats, currency, linkBase }: Props) {
  const t = useTranslations('marketing.links');
  const router = useRouter();
  const confirm = useConfirm();
  const [list, setList] = React.useState<MarketingLink[]>(links ?? []);
  // The server's list wins whenever router.refresh() brings a new one.
  React.useEffect(() => setList(links ?? []), [links]);
  const [editing, setEditing] = React.useState<MarketingLink | 'new' | null>(null);
  const [qrFor, setQrFor] = React.useState<MarketingLink | null>(null);
  const [showArchived, setShowArchived] = React.useState(false);
  const [copiedId, setCopiedId] = React.useState<string | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);

  const byLink = React.useMemo(() => new Map((stats?.by_link ?? []).map((r) => [r.link_id, r])), [stats]);
  const figures = (id: string): LinksFigures => byLink.get(id) ?? ZERO;
  const money = (n: number) => formatCurrency(n, currency);
  const url = (l: MarketingLink) => linkUrl(linkBase, l.code);
  const shortUrl = (l: MarketingLink) => url(l).replace(/^https?:\/\//, '');
  const channelName = (c: string) => t(`channels.${c}`);
  const live = list.filter((l) => !l.archived_at);
  const archived = list.filter((l) => l.archived_at);

  const copy = async (l: MarketingLink) => {
    // On failure the address stays on screen to copy by hand.
    if (!(await copyText(url(l)))) return;
    setCopiedId(l.id);
    setTimeout(() => setCopiedId((c) => (c === l.id ? null : c)), 2000);
  };

  const replace = (row: MarketingLink) => setList((cur) => cur.map((l) => (l.id === row.id ? row : l)));

  const setArchived = async (l: MarketingLink, archive: boolean) => {
    if (
      archive &&
      !(await confirm({ title: t('archiveTitle', { name: l.label }), body: t('archiveBody'), confirmLabel: t('archive') }))
    ) {
      return;
    }
    setProblem(null);
    // .select().single(): an update RLS quietly skipped returns no row, and must not read as saved.
    const { data, error } = await linksTable()
      .update({ archived_at: archive ? new Date().toISOString() : null } as never)
      .eq('id', l.id)
      .select(COLUMNS)
      .single();
    if (error || !data) {
      console.error('[links] archive failed', error);
      setProblem(t('errSave'));
      return;
    }
    replace(data as unknown as MarketingLink);
    router.refresh();
  };

  const saved = (row: MarketingLink, created: boolean) => {
    setEditing(null);
    if (created) {
      setList((cur) => [row, ...cur]);
      setQrFor(row);
    } else {
      replace(row);
    }
    router.refresh();
  };

  const actions = (l: MarketingLink, isArchived: boolean) => (
    <>
      <IconButton label={t('qr')} onClick={() => setQrFor(l)}>
        <QrCode className="h-4 w-4" />
      </IconButton>
      {isArchived ? (
        <IconButton label={t('restore')} onClick={() => void setArchived(l, false)}>
          <RotateCcw className="h-4 w-4" />
        </IconButton>
      ) : (
        <>
          <IconButton label={t('edit')} onClick={() => setEditing(l)}>
            <Pencil className="h-4 w-4" />
          </IconButton>
          <IconButton label={t('archive')} onClick={() => void setArchived(l, true)}>
            <Archive className="h-4 w-4" />
          </IconButton>
        </>
      )}
    </>
  );

  const copyButton = (l: MarketingLink) => (
    <IconButton label={t('copy')} onClick={() => void copy(l)} className="shrink-0">
      {copiedId === l.id ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
    </IconButton>
  );

  const renderList = (rows: MarketingLink[], isArchived: boolean) => (
    <>
      {/* Phone: one card per link. */}
      <ul className="space-y-3 md:hidden">
        {rows.map((l) => {
          const f = figures(l.id);
          return (
            <li key={l.id}>
              <Card className="p-4">
                <div className="flex min-w-0 items-center gap-2">
                  <Badge variant="neutral" className="shrink-0">{channelName(l.channel)}</Badge>
                  <p className="min-w-0 truncate font-semibold">{l.label}</p>
                </div>
                <div className="mt-1 flex min-w-0 items-center gap-1">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{shortUrl(l)}</span>
                  {copyButton(l)}
                </div>
                {canSeeStats && (
                  <div className="mt-1 flex flex-wrap gap-1.5 text-xs">
                    <Chip>{t('kpiClicks')} {f.clicks}</Chip>
                    <Chip>{t('kpiOrders')} {f.orders}</Chip>
                    <Chip>{t('kpiSales')} {money(f.sales)}</Chip>
                    <Chip>{t('kpiNewCustomers')} {f.new_customers}</Chip>
                  </div>
                )}
                <div className="mt-2 flex justify-end gap-1">{actions(l, isArchived)}</div>
              </Card>
            </li>
          );
        })}
      </ul>

      {/* Tablet and up: a table. */}
      <Card className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="px-4 py-2 font-normal">{t('colChannel')}</th>
              <th className="px-2 py-2 font-normal">{t('colName')}</th>
              <th className="px-2 py-2 font-normal">{t('colLink')}</th>
              {canSeeStats && (
                <>
                  <th className="px-2 py-2 text-right font-normal">{t('kpiClicks')}</th>
                  <th className="px-2 py-2 text-right font-normal">{t('kpiOrders')}</th>
                  <th className="px-2 py-2 text-right font-normal">{t('kpiSales')}</th>
                  <th className="px-2 py-2 text-right font-normal">{t('kpiNewCustomers')}</th>
                  <th className="px-2 py-2 text-right font-normal">{t('colConversion')}</th>
                </>
              )}
              <th className="px-4 py-2 text-right font-normal">
                <span className="sr-only">{t('colActions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((l) => {
              const f = figures(l.id);
              const pct = conversionPct(f.orders, f.clicks);
              return (
                <tr key={l.id} className="border-t border-border">
                  <td className="px-4 py-1.5">
                    <Badge variant="neutral">{channelName(l.channel)}</Badge>
                  </td>
                  <td className="max-w-[14rem] truncate px-2 py-1.5 font-medium">{l.label}</td>
                  <td className="px-2 py-1.5">
                    <div className="flex items-center gap-1">
                      <span className="max-w-[16rem] truncate font-mono text-xs text-muted-foreground">{shortUrl(l)}</span>
                      {copyButton(l)}
                    </div>
                  </td>
                  {canSeeStats && (
                    <>
                      <td className="px-2 py-1.5 text-right tabular-nums">{f.clicks}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{f.orders}</td>
                      <td className="px-2 py-1.5 text-right font-semibold tabular-nums">{money(f.sales)}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{f.new_customers}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">
                        {pct == null ? '—' : `${pct}%`}
                      </td>
                    </>
                  )}
                  <td className="px-4 py-1.5">
                    <div className="flex justify-end gap-1">{actions(l, isArchived)}</div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
    </>
  );

  const totals = stats?.totals;

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-6 flex flex-col gap-3 px-2 sm:flex-row sm:items-end sm:justify-between lg:px-0">
        <div>
          <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
          <p className="mt-1 text-muted-foreground">{t('subtitle')}</p>
        </div>
        {links && (
          <Button
            variant="gradient"
            className="w-full sm:w-auto"
            leftIcon={<Plus className="h-4 w-4" />}
            onClick={() => setEditing('new')}
          >
            {t('new')}
          </Button>
        )}
      </header>

      {links === null ? (
        <Card className="p-6" role="alert">
          <p className="flex items-center gap-2 font-semibold text-danger">
            <AlertTriangle className="h-5 w-5" /> {t('errLoad')}
          </p>
          <Button className="mt-4" variant="outline" leftIcon={<RefreshCw className="h-4 w-4" />} onClick={() => router.refresh()}>
            {t('retry')}
          </Button>
        </Card>
      ) : (
        <>
          {!canSeeStats ? (
            <p className="mb-6 px-2 text-sm text-muted-foreground lg:px-0">{t('noStats')}</p>
          ) : statsFailed ? (
            <p className="mb-6 rounded-xl bg-warning/10 px-4 py-3 text-sm text-warning">{t('errStats')}</p>
          ) : totals ? (
            <section aria-label={t('period')} className="mb-6">
              <p className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground lg:px-0">
                {t('period')}
              </p>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Kpi icon={<MousePointerClick className="h-5 w-5" />} label={t('kpiClicks')} value={totals.clicks.toString()} />
                <Kpi icon={<Receipt className="h-5 w-5" />} label={t('kpiOrders')} value={totals.orders.toString()} />
                <Kpi icon={<Wallet className="h-5 w-5" />} label={t('kpiSales')} value={money(totals.sales)} />
                <Kpi icon={<UserPlus className="h-5 w-5" />} label={t('kpiNewCustomers')} value={totals.new_customers.toString()} tone="success" />
              </div>
            </section>
          ) : null}

          {problem && (
            <p role="alert" className="mb-4 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
              {problem}
            </p>
          )}

          {live.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Link2 className="h-7 w-7" />}
                title={t('emptyTitle')}
                description={t('emptyBody')}
                action={
                  <Button variant="gradient" leftIcon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>
                    {t('emptyCta')}
                  </Button>
                }
              />
            </Card>
          ) : (
            renderList(live, false)
          )}

          {archived.length > 0 && (
            <div className="mt-6">
              <button
                type="button"
                onClick={() => setShowArchived((v) => !v)}
                aria-expanded={showArchived}
                className="focus-ring mb-3 inline-flex min-h-[44px] items-center gap-1 rounded-xl px-2 text-sm font-semibold text-muted-foreground hover:bg-muted"
              >
                {t('archivedToggle', { count: archived.length })}
                <ChevronDown className={cn('h-4 w-4 transition-transform', showArchived && 'rotate-180')} />
              </button>
              {showArchived && renderList(archived, true)}
            </div>
          )}

          <p className="mt-4 px-2 text-xs text-muted-foreground lg:px-0">{t('privacy')}</p>
        </>
      )}

      <p aria-live="polite" className="sr-only">
        {copiedId ? t('copied') : ''}
      </p>

      <Sheet
        open={editing !== null}
        onClose={() => setEditing(null)}
        side="right"
        title={editing === 'new' ? t('formCreate') : t('formEdit')}
        ariaLabel={editing === 'new' ? t('formCreate') : t('formEdit')}
      >
        {editing !== null && (
          <LinkForm
            key={editing === 'new' ? 'new' : editing.id}
            branchId={branchId}
            link={editing === 'new' ? null : editing}
            linkBase={linkBase}
            onSaved={saved}
            onCancel={() => setEditing(null)}
          />
        )}
      </Sheet>

      <LinkQrSheet link={qrFor} url={qrFor ? url(qrFor) : ''} onClose={() => setQrFor(null)} />
    </div>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return <span className="rounded-full bg-muted px-2 py-0.5 tabular-nums text-muted-foreground">{children}</span>;
}

function LinkForm({
  branchId,
  link,
  linkBase,
  onSaved,
  onCancel,
}: {
  branchId: string;
  /** null: a new link. */
  link: MarketingLink | null;
  linkBase: string;
  onSaved: (row: MarketingLink, created: boolean) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('marketing.links');
  const channelName = (c: Channel) => t(`channels.${c}`);
  const [channel, setChannel] = React.useState<Channel>(link?.channel ?? CHANNELS[0]);
  const [label, setLabel] = React.useState(link?.label ?? channelName(CHANNELS[0]));
  // The name follows the channel until the merchant types one of their own.
  const [labelTouched, setLabelTouched] = React.useState(!!link);
  const [code, setCode] = React.useState('');
  const [codeChecked, setCodeChecked] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const group = React.useId();
  const codeId = React.useId();
  const codeHintId = `${codeId}-hint`;
  const codeErrId = `${codeId}-err`;
  const normalized = normalizeCode(code);
  const codeBad = codeError(normalized) !== null;

  const pick = (c: Channel) => {
    setChannel(c);
    if (!labelTouched) setLabel(channelName(c));
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = label.trim();
    if (!name) return setError(t('errName'));
    if (!link && codeBad) return setError(t('errCodeFormat'));
    setBusy(true);
    setError(null);
    if (link) {
      const { data, error: upErr } = await linksTable()
        .update({ label: name, channel } as never)
        .eq('id', link.id)
        .select(COLUMNS)
        .single();
      setBusy(false);
      if (upErr || !data) {
        console.error('[links] update failed', upErr);
        return setError(t('errSave'));
      }
      return onSaved(data as unknown as MarketingLink, false);
    }
    const insert = (withCode: boolean) =>
      linksTable()
        .insert({ branch_id: branchId, channel, label: name, ...(withCode ? { code: normalized } : {}) } as never)
        .select(COLUMNS)
        .single();
    let res = await insert(!!normalized);
    // An automatic code is 7 random hex characters; one retry covers a clash.
    if (res.error?.code === '23505' && !normalized) res = await insert(false);
    setBusy(false);
    const { data, error: insErr } = res;
    if (insErr || !data) {
      console.error('[links] create failed', insErr);
      return setError(
        insErr?.code === '23505' && normalized
          ? t('errCodeTaken')
          : insErr?.code === '23514'
            ? t('errCodeFormat')
            : t('errSave'),
      );
    }
    onSaved(data as unknown as MarketingLink, true);
  };

  return (
    <form onSubmit={save} className="space-y-5 px-5 pb-6 pt-2">
      <fieldset>
        <legend className="mb-2 text-sm font-medium">{t('formChannel')}</legend>
        <div className="flex flex-wrap gap-2">
          {CHANNELS.map((c) => (
            <label
              key={c}
              className={cn(
                'inline-flex min-h-[44px] cursor-pointer items-center rounded-full border px-4 text-sm font-medium transition focus-within:ring-2 focus-within:ring-primary/30',
                channel === c ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card',
              )}
            >
              <input
                type="radio"
                name={group}
                value={c}
                checked={channel === c}
                onChange={() => pick(c)}
                className="sr-only"
              />
              {channelName(c)}
            </label>
          ))}
        </div>
      </fieldset>

      <label className="block">
        <span className="mb-1.5 block text-sm font-medium">{t('formName')}</span>
        <input
          value={label}
          onChange={(e) => {
            setLabel(e.target.value);
            setLabelTouched(true);
          }}
          maxLength={80}
          placeholder={t('formNamePlaceholder')}
          className="input"
        />
      </label>

      {/* Label wraps the name only: wrapping the hint too made it part of the field's accessible name. */}
      <div>
        <label htmlFor={codeId} className="mb-1.5 block text-sm font-medium">{t('formCode')}</label>
        {link ? (
          <input id={codeId} value={link.code} readOnly aria-describedby={codeHintId} className="input font-mono opacity-70" />
        ) : (
          <input
            id={codeId}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              setCodeChecked(false);
            }}
            onBlur={() => {
              setCode(normalized);
              setCodeChecked(true);
            }}
            maxLength={40}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={codeChecked && codeBad}
            aria-describedby={codeChecked && codeBad ? `${codeHintId} ${codeErrId}` : codeHintId}
            className="input font-mono"
          />
        )}
        <p id={codeHintId} className="mt-1.5 text-xs text-muted-foreground">
          {link ? t('formCodeLocked') : t('formCodeHint')}
        </p>
        {!link && codeChecked && codeBad && (
          <p id={codeErrId} className="mt-1 text-xs text-danger">{t('errCodeFormat')}</p>
        )}
      </div>

      {!link && normalized && !codeBad && (
        <p className="break-all rounded-xl bg-muted px-3 py-2 text-xs text-muted-foreground">
          {t('formPreview', { url: linkUrl(linkBase, normalized) })}
        </p>
      )}

      {error && (
        <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="submit" variant="gradient" loading={busy}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
