'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowLeft, Plus, Printer } from 'lucide-react';
import { agingBuckets, formatMoney } from '@favornoms/shared';
import { Badge, Button, Card, Sheet, useConfirm, usePrompt } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { parseWhole } from '../../catering/_components/quote-model';
import { Done, Problem } from '../../meal-plans/_components/meal-plans-view';
import { CompanyForm } from './company-form';
import { Departments, People, type CompanyAccess } from './company-people';
import { CompanyBadges } from './corporate-view';
import { useCorporateSave } from './corporate-client';
import {
  AUDIT_ACTIONS,
  WEEKDAYS,
  addressText,
  auditDetail,
  balanceOf,
  cents,
  isOwed,
  parseAmount,
  paymentKey,
  sumOf,
  type AuditRow,
  type Charge,
  type CompanyAnswer,
  type Department,
  type Office,
} from './corporate-model';
import { InvoicesTable } from './invoices-table';
import { OfficeForm } from './office-form';

/** corporate_admin_account answers this many uninvoiced lines at most. */
const CHARGE_LIMIT = 200;

export interface CompanyDetailProps {
  branchId: string;
  branchName: string;
  company: CompanyAnswer;
  /** Every date of the answer, and `today`, in words, written by the server. */
  dates: Record<string, string>;
  /** The branch's day. */
  today: string;
  /** Monday first, short, written by the server. */
  weekdays: string[];
  /** Until when staff lifted the hold, in words; null when that is over. */
  holdLiftedUntil: string | null;
  /** Null while the branch's switch is off: an invite would lead nowhere. */
  inviteBase: string | null;
  siteBase: string;
  currency: string;
  symbol: string;
  canDecide: boolean;
}

export function CompanyDetail(props: CompanyDetailProps) {
  const { branchId, company, dates, currency, symbol, canDecide } = props;
  const t = useTranslations('corporate');
  const { account } = company;
  const access: CompanyAccess = { branchId, accountId: account.id, currency, symbol, canEdit: canDecide && account.status !== 'closed' };

  return (
    <div className="container max-w-6xl py-8 print:max-w-none print:py-0">
      <div className="print:hidden">
        <Link href={`/b/${branchId}/corporate`} className="focus-ring inline-flex min-h-touch items-center gap-1.5 rounded text-sm font-semibold text-primary hover:underline">
          <ArrowLeft aria-hidden className="h-4 w-4" /> {t('title')}
        </Link>
        <h1 className="mb-2 break-words font-display text-3xl font-bold">{account.name}</h1>
        <CompanyBadges status={account.status} hold={account.blocked_reason} />
        <div className="mt-6 grid items-start gap-6 md:grid-cols-2">
          <div className="min-w-0 space-y-6">
            <Terms {...props} access={access} />
            <Uninvoiced charges={company.uninvoiced} departments={company.departments} dates={dates} today={props.today} access={access} />
          </div>
          <div className="min-w-0 space-y-6">
            <Departments departments={company.departments} access={access} />
            <People members={company.members} departments={company.departments} inviteBase={props.inviteBase} access={access} />
            <Offices offices={company.offices} weekdays={props.weekdays} access={access} />
          </div>
        </div>
        <section className="mt-8" aria-labelledby="company-invoices">
          <h2 id="company-invoices" className="mb-3 font-display text-xl font-semibold">{t('tabs.invoices')}</h2>
          <InvoicesTable
            invoices={company.invoices}
            dates={dates}
            access={{ branchId, siteBase: props.siteBase, currency, symbol, canDecide }}
            names="branch"
          />
        </section>
      </div>
      <Statement {...props} />
      <Activity rows={company.audit} dates={dates} currency={currency} />
    </div>
  );
}

/** Contact, terms and credit, and what stops or ends the account. */
function Terms({ company, holdLiftedUntil, canDecide, access }: CompanyDetailProps & { access: CompanyAccess }) {
  const t = useTranslations('corporate');
  const tCommon = useTranslations('common');
  const confirm = useConfirm();
  const prompt = usePrompt();
  const { run, busy, error, setError } = useCorporateSave(access.branchId);
  const [editing, setEditing] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);
  const { account, credit } = company;
  const ids = { account_id: account.id };
  const money = (n: number) => formatMoney(n, access.currency);

  const act = async (label: string, body: string | null, send: () => Promise<unknown>) => {
    setDone(null);
    if (body && !(await confirm({ title: `${label}: ${account.name}`, body, confirmLabel: label }))) return;
    if (await send()) setDone(tCommon('saved'));
  };
  const unblock = async () => {
    setDone(null);
    const label = t('actions.unblock');
    const text = await prompt({ title: `${label}: ${account.name}`, body: `${t('actions.unblockDays')} (1-30)`, defaultValue: '7', confirmLabel: label, required: true });
    if (text === null) return;
    const days = parseWhole(text, 1, 30);
    if (days === null) return setError(t('errors.holdDays'));
    if (await run('unblock', { ...ids, days })) setDone(tCommon('saved'));
  };

  const facts: [string, string | null][] = [
    [t('form.legalName'), account.legal_name],
    [t('form.billingEmail'), account.billing_email],
    [t('form.billingAddress'), account.billing_address],
    [t('form.taxId'), account.tax_id],
    [t('form.netTerms'), String(account.net_terms_days)],
    [t('form.graceDays'), String(account.grace_days)],
    [t('form.cadence'), t(`form.${account.cadence}`)],
    [t('form.notes'), account.notes],
  ];
  const used = credit.limit > 0 ? Math.min(Math.max(credit.open_balance / credit.limit, 0), 1) : credit.open_balance > 0 ? 1 : 0;

  return (
    <Card className="p-5 text-sm">
      <h2 className="font-display text-lg font-semibold">{t('terms.title')}</h2>
      <Done text={done} />
      <p className="mt-2 font-semibold tabular-nums">{t('credit.left', { left: money(credit.left), limit: money(credit.limit) })}</p>
      <div aria-hidden className="mt-1 h-2 overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full ${used >= 0.9 ? 'bg-danger' : 'bg-primary'}`} style={{ width: `${used * 100}%` }} />
      </div>
      <p className="mt-1 tabular-nums text-muted-foreground">{t('col.balance')}: {money(credit.open_balance)}</p>
      {holdLiftedUntil && <p className="mt-1">{t('hold.liftedUntil', { date: holdLiftedUntil })}</p>}
      <dl className="mt-4 space-y-2">
        {facts.map(([label, value]) => value && (
          <div key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="whitespace-pre-line break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {error && <Problem className="mt-4">{error}</Problem>}
      {access.canEdit && (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="soft" disabled={busy} onClick={() => { setDone(null); setEditing(true); }}>{tCommon('edit')}</Button>
          {account.status === 'paused' ? (
            <Button variant="soft" disabled={busy} onClick={() => act(t('actions.resume'), null, () => run('update_account', { ...ids, status: 'active' }))}>
              {t('actions.resume')}
            </Button>
          ) : (
            <Button variant="ghost" disabled={busy} onClick={() => act(t('actions.pause'), t('confirm.pause'), () => run('update_account', { ...ids, status: 'paused' }))}>
              {t('actions.pause')}
            </Button>
          )}
          {account.blocked_reason ? (
            <Button variant="soft" disabled={busy} onClick={unblock}>{t('actions.unblock')}</Button>
          ) : (
            <Button variant="ghost" disabled={busy} onClick={() => act(t('actions.block'), t('confirm.block'), () => run('block', ids))}>{t('actions.block')}</Button>
          )}
          <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => act(t('actions.close'), t('confirm.close'), () => run('close_account', ids))}>
            {t('actions.close')}
          </Button>
        </div>
      )}
      {canDecide && account.status === 'closed' && (
        <Button className="mt-4" disabled={busy} onClick={() => act(t('actions.reopen'), null, () => run('reopen_account', ids))}>{t('actions.reopen')}</Button>
      )}
      {editing && (
        <CompanyForm
          branchId={access.branchId}
          account={account}
          symbol={access.symbol}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); setDone(tCommon('saved')); }}
        />
      )}
    </Card>
  );
}

function Uninvoiced({ charges, departments, dates, today, access }: {
  charges: Charge[];
  departments: Department[];
  dates: Record<string, string>;
  today: string;
  access: CompanyAccess;
}) {
  const t = useTranslations('corporate');
  const tCommon = useTranslations('common');
  const confirm = useConfirm();
  const { run, busy, error } = useCorporateSave(access.branchId);
  const [adjusting, setAdjusting] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);
  const money = (n: number) => formatMoney(n, access.currency);
  // An invoice takes what is dated up to today; an order scheduled for later waits.
  const later = charges.filter((c) => c.service_date > today).length;

  const issue = async () => {
    setDone(null);
    const label = t('actions.issueNow');
    if (!(await confirm({ title: label, body: t('confirm.issue'), confirmLabel: label }))) return;
    if (await run('issue_now', { account_id: access.accountId })) setDone(t('done.issued'));
  };

  return (
    <Card className="p-5 text-sm">
      <h2 className="font-display text-lg font-semibold">{t('uninvoiced.title')}</h2>
      <Done text={done} />
      {charges.length === 0 ? (
        <p className="mt-2 text-muted-foreground">{t('errors.nothing_to_invoice')}</p>
      ) : (
        <>
          <ul className="mt-2 max-h-96 divide-y divide-border overflow-y-auto" tabIndex={0} aria-label={t('uninvoiced.title')}>
            {charges.map((c) => (
              <li key={c.id} className="flex justify-between gap-4 py-2">
                <span className="min-w-0 break-words">
                  <span className="block font-medium">{c.description}</span>
                  <span className="block text-muted-foreground">
                    {[dates[c.service_date], c.member_name, c.department, c.office_name].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums">{money(c.amount)}</span>
              </li>
            ))}
          </ul>
          {charges.length < CHARGE_LIMIT ? (
            <p className="mt-2 flex justify-between gap-4 border-t border-border pt-2 font-semibold">
              <span>{t('col.total')}</span>
              <span className="tabular-nums">{money(sumOf(charges, (c) => c.amount))}</span>
            </p>
          ) : (
            <p className="mt-2 text-muted-foreground">{t('uninvoiced.first', { count: CHARGE_LIMIT })}</p>
          )}
          {later > 0 && <p className="mt-1 text-muted-foreground">{t('uninvoiced.later')}</p>}
        </>
      )}
      {error && <Problem className="mt-3">{error}</Problem>}
      {access.canEdit && (
        <div className="mt-4 flex flex-wrap gap-2">
          {charges.length > later && <Button loading={busy} onClick={issue}>{t('actions.issueNow')}</Button>}
          <Button variant="soft" disabled={busy} onClick={() => { setDone(null); setAdjusting(true); }}>{t('actions.adjust')}</Button>
        </div>
      )}
      {adjusting && (
        <AdjustmentSheet
          departments={departments}
          access={access}
          onClose={() => setAdjusting(false)}
          onDone={() => { setAdjusting(false); setDone(tCommon('saved')); }}
        />
      )}
    </Card>
  );
}

function AdjustmentSheet({ departments, access, onClose, onDone }: {
  departments: Department[];
  access: CompanyAccess;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('corporate');
  const { run, busy, error, setError } = useCorporateSave(access.branchId);
  const [amount, setAmount] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [departmentId, setDepartmentId] = React.useState(departments.find((d) => d.is_default)?.id ?? '');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const value = parseAmount(amount, -100_000, 100_000);
    if (!value) return setError(t('errors.amount'));
    if (!description.trim()) return setError(t('errors.description'));
    if (await run('add_adjustment', { account_id: access.accountId, amount: value, description: description.trim(), department_id: departmentId })) onDone();
  };

  const title = t('actions.adjust');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <form noValidate onSubmit={save} className="space-y-4 px-5 pb-8 pt-2">
        <div>
          <Labeled label={`${t('actions.amount')} (${access.symbol})`} className="block">
            {/* A phone's decimal keypad has no minus key. */}
            <input className={INPUT_CLS} maxLength={10} autoComplete="off" value={amount} onChange={(e) => { setError(null); setAmount(e.target.value); }} />
          </Labeled>
          <p className="mt-1 text-xs text-muted-foreground">{t('actions.adjustHint')}</p>
        </div>
        <Labeled label={t('actions.description')} className="block">
          <input className={INPUT_CLS} maxLength={200} value={description} onChange={(e) => { setError(null); setDescription(e.target.value); }} />
        </Labeled>
        <Labeled label={t('people.department')} className="block">
          <select className={INPUT_CLS} value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Labeled>
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{title}</Button>
      </form>
    </Sheet>
  );
}

function Offices({ offices, weekdays, access }: { offices: Office[]; weekdays: string[]; access: CompanyAccess }) {
  const t = useTranslations('corporate');
  const tCommon = useTranslations('common');
  const [open, setOpen] = React.useState<Office | 'new' | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const start = (what: Office | 'new') => {
    setDone(null);
    setOpen(what);
  };

  return (
    <Card className="p-5 text-sm">
      <h2 className="font-display text-lg font-semibold">{t('office.title')}</h2>
      <Done text={done} />
      {offices.length === 0 ? (
        <p className="mt-2 text-muted-foreground">{t('office.empty')}</p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {offices.map((o) => {
            const days = WEEKDAYS.flatMap((day, i) => (o.drop_times[day]?.length ? [`${weekdays[i]} ${o.drop_times[day].join(', ')}`] : []));
            return (
              <li key={o.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="break-words font-semibold">
                    {o.name} {!o.is_active && <Badge variant="neutral">{t('office.inactive')}</Badge>}
                  </p>
                  <p className="break-words">{addressText(o.address)}</p>
                  {o.drop_point && <p className="break-words text-muted-foreground">{o.drop_point}</p>}
                  <p className="tabular-nums text-muted-foreground">{days.length > 0 ? days.join(' · ') : t('office.noTimes')}</p>
                  {!o.editable && <p className="text-muted-foreground">{t('office.servedBy', { branch: o.branch_name })}</p>}
                </div>
                {access.canEdit && o.editable && (
                  <Button variant="soft" size="sm" className="max-md:min-h-touch" aria-label={`${tCommon('edit')}: ${o.name}`} onClick={() => start(o)}>
                    {tCommon('edit')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {access.canEdit && (
        <Button variant="soft" className="mt-3" leftIcon={<Plus className="h-4 w-4" />} onClick={() => start('new')}>{t('office.add')}</Button>
      )}
      {open && (
        <OfficeForm
          office={open === 'new' ? null : open}
          weekdays={weekdays}
          access={access}
          onClose={() => setOpen(null)}
          onSaved={() => { setOpen(null); setDone(tCommon('saved')); }}
        />
      )}
    </Card>
  );
}

const AGING = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;

/** What the company owes by age. Printed, it is the only part of the page, with every invoice and payment under it. */
function Statement({ branchName, company, dates, today, currency }: CompanyDetailProps) {
  const t = useTranslations('corporate');
  const money = (n: number) => formatMoney(n, currency);
  const owed = company.invoices.filter((i) => isOwed(i));
  const aging = agingBuckets(owed.map((i) => ({ dueDate: i.due_date, balanceCents: cents(balanceOf(i)) })), today);
  const listed = company.invoices.filter((i) => i.status !== 'void');
  const { account } = company;

  return (
    <Card className="mt-8 p-5 text-sm print:mt-0 print:border-0 print:p-0 print:text-black print:shadow-none print:[&_*]:text-black">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-semibold">{t('statement.title')}</h2>
          <p className="hidden break-words print:block">
            {branchName} · {account.legal_name ?? account.name}
            {account.billing_address && <span className="block whitespace-pre-line">{account.billing_address}</span>}
          </p>
          <p className="text-muted-foreground">{t('statement.asOf', { date: dates[today]! })}</p>
        </div>
        <Button variant="soft" className="print:hidden" leftIcon={<Printer className="h-4 w-4" />} onClick={() => window.print()}>{t('actions.print')}</Button>
      </div>
      <dl className="mt-3 max-w-md space-y-1">
        {AGING.map((k) => (
          <div key={k} className="flex justify-between gap-4">
            <dt>{t(`statement.${k}`)}</dt>
            <dd className={`tabular-nums ${k !== 'current' && aging[k] > 0 ? 'font-semibold text-danger' : ''}`}>{money(aging[k] / 100)}</dd>
          </div>
        ))}
        <div className="flex justify-between gap-4 border-t border-border pt-1 font-semibold">
          <dt>{t('col.total')}</dt>
          <dd className="tabular-nums">{money(sumOf(owed, balanceOf))}</dd>
        </div>
      </dl>
      {listed.length > 0 && (
        <table className="mt-6 hidden w-full text-xs print:table">
          <thead className="border-b border-border text-left">
            <tr>
              {[t('col.number'), t('invoices.issued'), t('col.due'), t('col.status')].map((h) => <th key={h} scope="col" className="py-1 pr-2">{h}</th>)}
              {[t('col.total'), t('col.paid'), t('invoices.balance')].map((h) => <th key={h} scope="col" className="py-1 pl-2 text-right">{h}</th>)}
            </tr>
          </thead>
          {listed.map((i) => (
            <tbody key={i.id} className="break-inside-avoid border-b border-border">
              <tr>
                <th scope="row" className="py-1 pr-2 text-left">{i.number}</th>
                <td className="py-1 pr-2">{dates[i.issued_at]}</td>
                <td className="py-1 pr-2">{dates[i.due_date]}</td>
                <td className="py-1 pr-2">{t(`invoiceStatus.${i.status}`)}</td>
                <td className="py-1 pl-2 text-right tabular-nums">{money(i.total)}</td>
                <td className="py-1 pl-2 text-right tabular-nums">{money(i.amount_paid)}</td>
                {/* A written-off invoice is not asked for any more. */}
                <td className="py-1 pl-2 text-right tabular-nums">{money(i.status === 'written_off' ? 0 : balanceOf(i))}</td>
              </tr>
              {i.payments.map((p) => (
                <tr key={p.id}>
                  <td />
                  <td colSpan={4} className="pb-1 pr-2">
                    {[dates[p.created_at], t(paymentKey(p)), p.reference].filter(Boolean).join(' · ')}
                  </td>
                  <td className="pb-1 pl-2 text-right tabular-nums">{money(p.amount)}</td>
                  <td />
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      )}
    </Card>
  );
}

function Activity({ rows, dates, currency }: { rows: AuditRow[]; dates: Record<string, string>; currency: string }) {
  const t = useTranslations('corporate');
  const line = (row: AuditRow) => {
    const action = AUDIT_ACTIONS.find((a) => `corporate.${a}` === row.action);
    const status = row.metadata?.status;
    return [
      action ? t(`activity.did.${action}`) : row.action,
      status === 'active' || status === 'paused' ? t(`status.${status}`) : '',
      auditDetail(row.metadata, (n) => formatMoney(n, currency)),
    ].filter(Boolean).join(' · ');
  };
  return (
    <Card className="mt-8 p-5 text-sm print:hidden">
      <h2 className="font-display text-xl font-semibold">{t('activity.title')}</h2>
      {rows.length === 0 ? (
        <p className="mt-2 text-muted-foreground">{t('activity.empty')}</p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {rows.map((row, i) => (
            <li key={`${row.created_at}:${i}`} className="py-2">
              <span className="block break-words">{line(row)}</span>
              <span className="block break-words text-xs text-muted-foreground">
                {dates[row.created_at]} · {row.actor_type === 'system' ? t('activity.system') : row.actor ?? t('activity.staff')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
