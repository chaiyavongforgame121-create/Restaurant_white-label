'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { LogIn } from 'lucide-react';
import { formatMoney, intlLocaleFor, localDay, type UiLocale } from '@favornoms/shared';
import { getBrowserClient } from '@favornoms/database/client';
import {
  acceptCorporateInvite,
  getCorporateCheckoutContext,
  getCorporatePortal,
  manageCorporateAccount,
  type CorporateCheckoutAccount,
  type CorporateLine,
  type CorporateManagerView,
  type CorporatePortal,
  type CorporateRole,
  type CorporateSpend,
} from '@favornoms/database/queries';
import { Badge, Button, Card, DialogProvider, Segmented, useUiLocale } from '@favornoms/ui';
import { useAuth } from '@/components/auth/use-auth';
import { dateIn, dateLabel } from '../../../meal-plans/_components/meal-plans-model';
import { AccountHeader } from '../../_components/account-ui';
import { CompanyPeople, FIELD, type Manage } from './company-people';
import { CompanyInvoices } from './company-statement';

type Tab = 'overview' | 'orders' | 'invoices' | 'people';
const TABS: Record<CorporateRole, readonly Tab[]> = {
  employee: ['overview'],
  organizer: ['overview', 'orders'],
  account_manager: ['overview', 'orders', 'invoices', 'people'],
};

interface Props {
  base: string;
  branchId: string;
  store: string;
  timezone: string;
  invite: string | null;
}

export function CompanyView(props: Props) {
  // The storefront root has no dialog host; this page brings its own for the questions before a removal.
  return (
    <DialogProvider>
      <Company {...props} />
    </DialogProvider>
  );
}

// Storage can be blocked: the choice is then not remembered.
const remembered = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const remember = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not remembered */
  }
};

function Company({ base, branchId, store, timezone, invite }: Props) {
  const t = useTranslations('corporate');
  const ta = useTranslations('account');
  const { user, loading } = useAuth();
  const userId = user?.id ?? null;
  const storageKey = `favornoms.company.${branchId}`;

  const [accounts, setAccounts] = React.useState<CorporateCheckoutAccount[] | null>(null);
  const [portal, setPortal] = React.useState<CorporatePortal | null>(null);
  const [pendingMonth, setPendingMonth] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [notice, setNotice] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [tab, setTab] = React.useState<Tab>('overview');

  // The latest question asked; an older, slower answer is dropped.
  const turn = React.useRef(0);
  const inviteLeft = React.useRef(invite);
  const joining = React.useRef<ReturnType<typeof acceptCorporateInvite> | null>(null);

  const read = async (accountId: string, month: string | null) => {
    const mine = ++turn.current;
    setFailed(false);
    setPendingMonth(month);
    const { data } = await getCorporatePortal(getBrowserClient(), accountId, month);
    if (mine !== turn.current) return;
    setPendingMonth(null);
    if (data) setPortal(data);
    else setFailed(true);
  };

  const start = async () => {
    const mine = ++turn.current;
    setFailed(false);
    const supabase = getBrowserClient();
    let wanted = remembered(storageKey);
    if (inviteLeft.current) {
      // Once, whatever renders again: accepting uses the link up.
      joining.current ??= acceptCorporateInvite(supabase, inviteLeft.current);
      const { data: joined, code } = await joining.current;
      if (mine !== turn.current) return;
      if (joined) {
        wanted = joined.account_id;
        remember(storageKey, wanted);
        setNotice({ ok: true, text: t('invite.joined', { company: joined.account_name }) });
      } else if (code === 'invite_invalid') {
        setNotice({ ok: false, text: t('invite.invalid') });
      } else {
        // The link still works: it stays in the address and in the next try.
        joining.current = null;
        if (code !== 'rate_limited') return setFailed(true);
        setNotice({ ok: false, text: t('manageErrors.rate_limited') });
      }
      if (joined || code === 'invite_invalid') {
        inviteLeft.current = null;
        window.history.replaceState(null, '', window.location.pathname);
      }
    }
    const { data: context } = await getCorporateCheckoutContext(supabase, branchId);
    if (mine !== turn.current) return;
    if (!context) return setFailed(true);
    setAccounts(context.accounts);
    const account = context.accounts.find((a) => a.account_id === wanted) ?? context.accounts[0];
    if (account) await read(account.account_id, null);
    else setPortal(null);
  };

  React.useEffect(() => {
    if (!userId) return undefined;
    void start();
    return () => {
      // The next person to sign in here must not see this one's company.
      turn.current += 1;
      setAccounts(null);
      setPortal(null);
      setNotice(null);
    };
    // Only another person starts it again: every other value is fixed for the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const manage: Manage = async (action, args) => {
    const answer = await manageCorporateAccount(getBrowserClient(), portal!.account.id, action, args);
    if (!answer.data) return answer;
    const { result, ...rest } = answer.data;
    if (rest.account) {
      turn.current += 1;
      setPendingMonth(null);
      setPortal(rest as CorporatePortal);
    } else {
      // They took themselves out of the company.
      setPortal(null);
      void start();
    }
    return { data: result, code: null };
  };

  const page = (children: React.ReactNode) => (
    <div className="container max-w-4xl pb-24 pt-4">
      <div className="print:hidden">
        <AccountHeader base={base} title={t('portal.title')} />
      </div>
      {children}
    </div>
  );

  if (loading) return page(null);
  if (!user) {
    const next = `${base}/account/company${invite ? `?invite=${encodeURIComponent(invite)}` : ''}`;
    return page(
      <div className="rounded-2xl border border-border bg-card p-8 text-center">
        <p>{invite ? t('invite.prompt', { store }) : t('portal.signIn')}</p>
        <Link
          href={`${base}/sign-in?next=${encodeURIComponent(next)}`}
          className="focus-ring mt-4 inline-flex min-h-touch items-center gap-2 rounded-full bg-primary px-5 font-semibold text-primary-foreground"
        >
          <LogIn className="h-4 w-4" aria-hidden />
          {invite ? t('invite.signIn') : ta('signIn')}
        </Link>
      </div>,
    );
  }

  const tabs = portal ? TABS[portal.me.role] : [];
  // Someone who changed their own role can stand on a tab they no longer have.
  const shown = tabs.includes(tab) ? tab : 'overview';

  return page(
    <div className="space-y-4">
      {notice && (
        <p
          role={notice.ok ? 'status' : 'alert'}
          className={`rounded-2xl px-4 py-3 text-sm print:hidden ${notice.ok ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'}`}
        >
          {notice.text}
        </p>
      )}
      {failed && (
        <Card className="border-danger/30 bg-danger/5 p-4 print:hidden">
          <p role="alert" className="text-sm font-medium text-danger">{t('errors.generic')}</p>
          <Button variant="ghost" className="mt-2" onClick={() => void start()}>{t('portal.retry')}</Button>
        </Card>
      )}
      {accounts?.length === 0 ? (
        <div className="rounded-2xl border border-border bg-card p-8 text-center">
          <p>{t('portal.none', { store })}</p>
          <Link href={base} className="focus-ring mt-3 inline-flex min-h-touch items-center font-semibold text-primary underline">
            {t('portal.menu')}
          </Link>
        </div>
      ) : !portal ? (
        !failed && <p role="status" className="text-sm text-muted-foreground">{ta('loading')}</p>
      ) : (
        <>
          <div className="space-y-3 print:hidden">
            {accounts && accounts.length > 1 ? (
              <label className="block text-sm font-medium">
                {t('checkout.company')}
                <select
                  className={FIELD}
                  value={portal.account.id}
                  onChange={(e) => {
                    remember(storageKey, e.target.value);
                    setPortal(null);
                    void read(e.target.value, null);
                  }}
                >
                  {accounts.map((a) => <option key={a.account_id} value={a.account_id}>{a.account_name}</option>)}
                </select>
              </label>
            ) : (
              <h2 className="break-words font-display text-xl font-semibold">{portal.account.name}</h2>
            )}
            <Hold account={portal.account} store={store} />
          </div>
          {tabs.length > 1 && (
            <div className="sticky top-14 z-20 -mx-4 overflow-x-auto bg-background/95 px-4 py-2 backdrop-blur-xl print:hidden">
              <Segmented
                value={shown}
                onChange={setTab}
                options={tabs.map((value) => ({ value, label: t(`portal.tabs.${value}`) }))}
                className="w-max min-w-full whitespace-nowrap [&>button]:flex-1 [&>button]:justify-center"
              />
            </div>
          )}
          <div aria-busy={pendingMonth !== null} className="space-y-4">
            {tabs.length > 1 && (shown === 'overview' || shown === 'orders') && (
              <MonthPicker
                month={pendingMonth ?? portal.month}
                latest={latestMonth(portal.month, timezone)}
                onChange={(month) => void read(portal.account.id, month)}
              />
            )}
            {shown === 'overview' && <Overview portal={portal} timezone={timezone} />}
            {shown === 'orders' && <Orders portal={portal} />}
            {shown === 'invoices' && <CompanyInvoices portal={portal as CorporatePortal & CorporateManagerView} store={store} timezone={timezone} />}
            {shown === 'people' && <CompanyPeople portal={portal as CorporatePortal & CorporateManagerView} base={base} store={store} manage={manage} />}
          </div>
        </>
      )}
    </div>,
  );
}

function Hold({ account, store }: { account: CorporatePortal['account']; store: string }) {
  const t = useTranslations('corporate');
  const text =
    account.status !== 'active' ? t(`checkout.unavailable.account_${account.status}`)
      : account.blocked_reason === 'overdue' ? t('portal.onHold')
      : account.blocked_reason ? t('portal.holdByStore', { store })
      : null;
  return text && <p role="status" className="rounded-2xl bg-warning/10 px-4 py-3 text-sm font-medium text-warning">{text}</p>;
}

// ---------- Months ----------

/** The month now at this store; the company's own can be ahead of it by a time zone. */
const latestMonth = (portalMonth: string, timezone: string) => {
  const here = localDay(Date.now(), timezone).slice(0, 7);
  return portalMonth > here ? portalMonth : here;
};

const monthLabel = (month: string, locale: UiLocale) =>
  new Intl.DateTimeFormat(intlLocaleFor(locale), { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(Date.parse(`${month}-01T00:00:00Z`));

function MonthPicker({ month, latest, onChange }: { month: string; latest: string; onChange: (month: string) => void }) {
  const t = useTranslations('corporate');
  const locale = useUiLocale();
  const [year, last] = latest.split('-').map(Number) as [number, number];
  const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(year, last - 1 - i, 1)).toISOString().slice(0, 7));
  return (
    <label className="block text-sm font-medium sm:max-w-xs">
      {t('portal.month')}
      <select className={FIELD} value={month} onChange={(e) => onChange(e.target.value)}>
        {months.map((m) => <option key={m} value={m}>{monthLabel(m, locale)}</option>)}
      </select>
    </label>
  );
}

// ---------- Overview ----------

function Overview({ portal, timezone }: { portal: CorporatePortal; timezone: string }) {
  const t = useTranslations('corporate');
  const locale = useUiLocale();
  const { me, department_view: dept, credit, spend } = portal;
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        <Card className="p-5">
          <h3 className="text-sm font-semibold">{t('portal.allowanceToday')}</h3>
          {me.allowance > 0 ? (
            <>
              <p className="mt-1 font-display text-3xl font-bold tabular-nums">{formatMoney(me.allowance_left_today)}</p>
              <p className="text-sm tabular-nums text-muted-foreground">
                {t('portal.leftOf', { left: formatMoney(me.allowance_left_today), total: formatMoney(me.allowance) })}
              </p>
            </>
          ) : (
            <p className="mt-1 text-muted-foreground">{t('portal.noAllowance')}</p>
          )}
          <p className="mt-2 break-words text-sm">{t('checkout.department', { name: me.department })}</p>
        </Card>

        {dept && (
          <Card className="p-5">
            <h3 className="break-words text-sm font-semibold">
              {portal.month === latestMonth(portal.month, timezone)
                ? t('portal.departmentMonth', { department: dept.name })
                : `${dept.name}, ${monthLabel(portal.month, locale)}`}
            </h3>
            <p className="mt-1 text-xl font-semibold tabular-nums">
              {dept.monthly_budget === null
                ? formatMoney(dept.spent_this_month)
                : t('portal.spentOf', { spent: formatMoney(dept.spent_this_month), budget: formatMoney(dept.monthly_budget) })}
            </p>
            {dept.monthly_budget === null ? (
              <p className="text-sm text-muted-foreground">{t('departments.noLimit')}</p>
            ) : (
              <Bar part={dept.spent_this_month} whole={dept.monthly_budget} />
            )}
          </Card>
        )}

        {credit && (
          <Card className="p-5">
            <dl className="space-y-1 text-sm">
              {([['creditLimit', credit.limit], ['openBalance', credit.open_balance], ['creditLeft', credit.left]] as const).map(([key, amount]) => (
                <div key={key} className="flex items-baseline justify-between gap-3 last:text-base last:font-semibold">
                  <dt>{t(`portal.${key}`)}</dt>
                  <dd className="tabular-nums">{formatMoney(amount)}</dd>
                </div>
              ))}
            </dl>
          </Card>
        )}
      </div>

      {spend && (
        <div className="grid gap-4 md:grid-cols-3">
          <Spend title={t('portal.byDepartment')} rows={spend.by_department} />
          <Spend title={t('portal.byOffice')} rows={spend.by_office} />
          <Spend title={t('portal.byStore')} rows={spend.by_branch} />
        </div>
      )}

      <Card className="p-5">
        <h3 className="font-display text-lg font-semibold">{t('portal.recentOrders')}</h3>
        {portal.my_orders.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{t('portal.noOrders')}</p>
        ) : (
          <ul className="mt-2 divide-y divide-border text-sm">
            {portal.my_orders.map((o) => (
              // Two stores can have the same order number.
              <li key={`${o.branch_path}/${o.order_number}`} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <Link href={`${o.branch_path}/orders/${o.order_number}`} className="focus-ring inline-flex min-h-touch items-center font-semibold text-primary underline">
                    {o.order_number}
                  </Link>
                  <p className="break-words text-muted-foreground">{dateLabel(dateIn(o.created_at, timezone), locale)} · {o.branch_name}</p>
                </div>
                <div className="shrink-0 text-right">
                  {/* Refunded, the company keeps owing its part of a bill the diner shared (orders_corporate_release). */}
                  <p className={`font-semibold tabular-nums ${o.status === 'cancelled' || (o.status === 'refunded' && o.corporate_amount >= o.total) ? 'line-through' : ''}`}>
                    <span className="sr-only">{t('portal.col.company')}: </span>
                    {formatMoney(o.corporate_amount)}
                  </p>
                  {(o.status === 'cancelled' || o.status === 'refunded') && <Badge variant="neutral">{t(`portal.${o.status}`)}</Badge>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

/** The numbers are always written beside it. */
function Bar({ part, whole }: { part: number; whole: number }) {
  const share = whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : part > 0 ? 100 : 0;
  return (
    <div aria-hidden className="mt-1 h-2 overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-primary" style={{ width: `${share}%` }} />
    </div>
  );
}

function Spend({ title, rows }: { title: string; rows: CorporateSpend[] }) {
  const t = useTranslations('corporate');
  const most = Math.max(0, ...rows.map((r) => r.amount));
  return (
    <Card className="p-5">
      <h3 className="text-sm font-semibold">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">{t('portal.noOrdersMonth')}</p>
      ) : (
        <ul className="mt-2 space-y-3 text-sm">
          {rows.map((r, i) => (
            // Two locations can have one name.
            <li key={i}>
              <p className="flex justify-between gap-3">
                <span className="min-w-0 break-words">{r.name}</span>
                <span className="shrink-0 tabular-nums">{formatMoney(r.amount)}</span>
              </p>
              <Bar part={r.amount} whole={most} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------- Orders ----------

/** Who ordered; an adjustment says what it is for. */
const lineTitle = (l: CorporateLine) =>
  [l.member_name, !l.member_name || l.kind === 'adjustment' ? l.description : null].filter(Boolean).join(' · ');

function Orders({ portal }: { portal: CorporatePortal }) {
  const t = useTranslations('corporate');
  const locale = useUiLocale();
  const orders = portal.orders ?? portal.department_view?.orders ?? [];
  // corporate_portal's limits: 200 for an account manager, 100 for an organizer.
  const cut = orders.length === (portal.orders ? 200 : 100);
  const total = (l: CorporateLine) => (l.total === null ? '' : formatMoney(l.total));
  if (orders.length === 0) return <Card className="p-5 text-sm text-muted-foreground">{t('portal.noOrdersMonth')}</Card>;
  return (
    <Card className="p-5">
      <ul className="divide-y divide-border text-sm md:hidden">
        {orders.map((l) => (
          <li key={l.id} className="py-3">
            <div className="flex justify-between gap-3">
              <p className="min-w-0 break-words">
                <span className="text-muted-foreground">{dateLabel(l.service_date, locale)}</span> <span className="font-semibold">{lineTitle(l)}</span>
              </p>
              <p className="shrink-0 font-semibold tabular-nums">{formatMoney(l.corporate_amount)}</p>
            </div>
            <p className="break-words text-muted-foreground">{[l.office_name, l.department].filter(Boolean).join(' · ')}</p>
          </li>
        ))}
      </ul>
      <table className="hidden w-full text-left text-sm md:table">
        <thead>
          <tr className="border-b border-border">
            {(['date', 'person', 'department', 'office', 'store'] as const).map((c) => (
              <th key={c} scope="col" className="py-2 pr-3 font-semibold">{t(`portal.col.${c}`)}</th>
            ))}
            <th scope="col" className="py-2 pr-3 text-right font-semibold">{t('portal.col.total')}</th>
            <th scope="col" className="py-2 text-right font-semibold">{t('portal.col.company')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {orders.map((l) => (
            <tr key={l.id} className="align-top">
              <td className="whitespace-nowrap py-2 pr-3">{dateLabel(l.service_date, locale)}</td>
              <td className="break-words py-2 pr-3">{lineTitle(l)}</td>
              <td className="break-words py-2 pr-3">{l.department}</td>
              <td className="break-words py-2 pr-3">{l.office_name}</td>
              <td className="break-words py-2 pr-3">{l.branch_name}</td>
              <td className="py-2 pr-3 text-right tabular-nums">{total(l)}</td>
              <td className="py-2 text-right font-semibold tabular-nums">{formatMoney(l.corporate_amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {cut && <p className="mt-3 text-sm text-muted-foreground">{t('portal.latestOnly', { count: orders.length })}</p>}
    </Card>
  );
}
