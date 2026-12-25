import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { UI_LOCALES } from '@favornoms/shared';
import { DialogProvider } from '@favornoms/ui';
import { CompanyDetail, type CompanyDetailProps } from './company-detail';
import { CompanyList, CorporateView } from './corporate-view';
import { CorporateReport } from './corporate-report';
import { AUDIT_ACTIONS, CORPORATE_TABS, INVOICE_STATUSES, PAYMENT_METHODS, dateWords, invoiceDates, type CompanyAnswer, type InvoiceRow } from './corporate-model';

// vitest compiles JSX to React.createElement, and the shared meal-plans-view has no React import.
vi.stubGlobal('React', React);
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock('next/form', () => ({ default: (p: { children: React.ReactNode }) => React.createElement('form', null, p.children) }));

const NAMES = ['corporate', 'common', 'errors', 'catering', 'reports', 'branch'] as const;
const messages = Object.fromEntries(
  await Promise.all(UI_LOCALES.map(async (l) => [
    l,
    Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, (await import(`../../../../../../messages/${l}/${n}.json`)).default] as const))),
  ] as const)),
);

/** A missing key or placeholder throws. */
const render = (node: React.ReactNode, locale: string = 'en') =>
  renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider,
      { locale, timeZone: 'UTC', messages: messages[locale], onError: (e: Error) => { throw e; } } as never,
      React.createElement(DialogProvider, null, node),
    ),
  );

const AT = '2026-12-01T18:00:00+00:00';
const invoices: InvoiceRow[] = INVOICE_STATUSES.map((status, i) => ({
  id: `i${i}`, account_id: 'a1', account_name: 'Acme', branch_id: i === 1 ? 'b2' : 'b1', branch_name: i === 1 ? 'Uptown' : 'Downtown',
  number: `CI-00000${i + 1}`, period_start: '2026-11-01', period_end: '2026-11-30', issued_at: AT, due_date: status === 'overdue' ? '2026-11-01' : '2026-12-16',
  total: 100, amount_paid: status === 'paid' ? 110 : 0, status, invoice_path: `/r/demo/main/invoice/t${i}`,
  payments: status === 'paid'
    ? PAYMENT_METHODS.map((method, k) => ({ id: `p${k}`, created_at: AT, method, reference: '1042', amount: 27.5, card_link: method === 'card' }))
    : [],
}));
const company: CompanyAnswer = {
  account: {
    id: 'a1', name: 'Acme', legal_name: 'Acme LLC', billing_email: 'ap@acme.com', billing_address: '1 Main St', tax_id: null, language: 'en',
    credit_limit: 1000, net_terms_days: 15, grace_days: 0, cadence: 'monthly', status: 'active', blocked_reason: 'overdue', unblocked_until: null, notes: null,
  },
  credit: { limit: 1000, open_balance: 250, left: 750 },
  departments: [{ id: 'd1', name: 'Sales', daily_allowance: null, monthly_budget: 500, is_default: true, left_this_month: -5 }],
  members: [
    { id: 'm1', email: 'ann@acme.com', display_name: 'Ann', role: 'account_manager', department_id: 'd1', department: 'Sales', daily_allowance: 20, status: 'active', invite_pending: false },
    { id: 'm2', email: 'bob@acme.com', display_name: 'Bob', role: 'employee', department_id: 'd1', department: 'Sales', daily_allowance: null, status: 'invited', invite_pending: false },
  ],
  offices: [{ id: 'o1', name: 'HQ', address: { line1: '1 Main St', lat: 1, lng: 2 }, drop_point: null, drop_times: { '1': ['11:30'] }, is_active: false, branch_name: 'Uptown', editable: false }],
  invoices,
  uninvoiced: [{ id: 'c1', service_date: '2026-12-02', description: 'Order 12', member_name: 'Ann', department: 'Sales', office_name: 'HQ', amount: 25 }],
  audit: AUDIT_ACTIONS.map((a) => ({ created_at: AT, action: `corporate.${a}`, actor_type: 'system', actor: null, metadata: { number: 'CI-000001' } })),
};

const detail = (over: Partial<CompanyDetailProps> = {}) =>
  React.createElement(CompanyDetail, {
    branchId: 'b1', branchName: 'Downtown', company, today: '2026-12-10',
    dates: dateWords(['2026-12-10', AT, '2026-12-02', ...invoiceDates(invoices)], 'en-US', 'UTC'),
    weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], holdLiftedUntil: 'Dec 20, 2026',
    inviteBase: 'https://x.test/r/demo/account/company', siteBase: 'https://x.test', currency: 'USD', symbol: '$', canDecide: true, ...over,
  });

describe('the Companies screens', () => {
  it('render in every language with every word there', () => {
    for (const locale of UI_LOCALES) {
      const list = React.createElement(CompanyList, {
        branchId: 'b1', dates: {}, currency: 'USD', symbol: '$', canAdd: true,
        companies: (['active', 'paused', 'closed'] as const).map((status) => ({
          id: status, name: status, status, blocked_reason: status === 'paused' ? 'manual' as const : null, credit_limit: 1, open_balance: 1, overdue_balance: 1, people: 1, last_order_at: null,
        })),
      });
      for (const on of [true, false]) {
        expect(render(React.createElement(CorporateView, { branchId: 'b1', basePath: '/b/b1/corporate', tab: 'companies', tabs: CORPORATE_TABS, switchedOn: on, canSwitch: false, children: list }), locale)).not.toContain('undefined');
      }
      expect(render(detail(), locale)).not.toContain('undefined');
      // The branch's switch is off: an invite would open a page that is not there.
      expect(render(detail({ inviteBase: null }), locale)).toContain(messages[locale]!.corporate.people.switchFirst.replaceAll('"', '&quot;'));
    }
    expect(render(detail({ inviteBase: null }))).not.toMatch(/>Invite<\/button>/);
  });

  it('adds up what is owed by age, without paid, void and written-off invoices', () => {
    const html = render(detail());
    const aging = [...html.matchAll(/<dt>([^<]*)<\/dt><dd class="tabular-nums[^"]*">([^<]*)<\/dd>/g)].map(([, k, v]) => [k, v]);
    expect(aging).toEqual([
      ['Not yet due', '$100.00'], ['1-30 days late', '$0.00'], ['31-60 days late', '$100.00'], ['61-90 days late', '$0.00'],
      ['Over 90 days late', '$0.00'], ['Total', '$200.00'],
    ]);
  });

  it('shows no change to someone who may only look, and only Reopen on a closed company', () => {
    const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(?:<[^>]*>)*([^<]*)/g)].map(([, text]) => text);
    const look = buttons(render(detail({ canDecide: false })));
    for (const word of ['Edit', 'Invite', 'Add department', 'Add office', 'Issue invoice now', 'Add adjustment', 'Pause', 'Close account']) {
      expect(look, word).not.toContain(word);
      expect(buttons(render(detail())), word).toContain(word);
    }
    const closed = buttons(render(detail({ company: { ...company, account: { ...company.account, status: 'closed', blocked_reason: null } } })));
    expect(closed).toContain('Reopen');
    expect(closed).not.toContain('Edit');
  });

  it('offers an invoice only for what is dated up to today', () => {
    const charge = company.uninvoiced[0]!;
    const page = (...days: string[]) =>
      render(detail({ company: { ...company, uninvoiced: days.map((service_date) => ({ ...charge, id: service_date, service_date })) } }));
    const later = 'goes on a later invoice';
    expect(page('2026-12-10')).toContain('Issue invoice now');
    expect(page('2026-12-10')).not.toContain(later);
    expect(page('2026-12-10', '2026-12-11')).toContain('Issue invoice now');
    expect(page('2026-12-10', '2026-12-11')).toContain(later);
    expect(page('2026-12-11')).not.toContain('Issue invoice now');
  });

  it('totals the report and lists the branches under a company', () => {
    const row = { orders: 2, billed: 0.1, paid: 0, open_balance: 0.1, overdue: 0 };
    const html = render(React.createElement(CorporateReport, {
      basePath: '/b/b1/corporate', months: [{ value: '2026-12', label: 'Dec 2026' }], range: { from: '2026-12', to: '2026-12' }, allBranches: true, currency: 'USD',
      companies: [
        { account_id: 'a1', name: 'Acme', ...row, by_branch: [{ branch_id: 'b1', branch_name: 'Downtown', billed: 0.1, paid: 0 }] },
        { account_id: 'a2', name: 'Beta', ...row, billed: 0.2 },
      ],
    }));
    expect(html).toContain('Downtown');
    expect(html.split('<tfoot>')[1]).toContain('$0.30');
  });
});
