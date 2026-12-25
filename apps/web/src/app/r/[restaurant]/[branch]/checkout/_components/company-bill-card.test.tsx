import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UI_LOCALES, type UiLocale } from '@favornoms/shared';
import type { CorporateCheckoutAccount } from '@favornoms/database/queries';
import { messagesFor } from '@/i18n/messages';
import { billedCompany, CompanyBillCard, companyErrorKey, companySplit, CompanySplitLines } from './company-bill-card';

const DAY = '2027-01-05';
const acme: CorporateCheckoutAccount = {
  account_id: 'acme', account_name: 'Acme', member_id: 'm', role: 'employee', unusable: null, department: { id: 'd', name: 'Sales' },
  allowance: 25, spent_by_day: [{ day: DAY, amount: 10.1 }], dept_monthly_budget: 100, dept_spent_by_month: [{ month: '2027-01', amount: 20 }],
  credit_left: 500,
  offices: [
    { id: 'hq', name: 'HQ', address: { line1: '1 Main St', city: 'Reno', lat: 1, lng: 1 }, drop_point: 'Front desk', drop_times: { '2': ['11:30', '18:00'] } },
    { id: 'lab', name: 'Lab', address: { line1: '2 Main St', lat: 1, lng: 1 }, drop_point: null, drop_times: {} },
  ],
};
const beta: CorporateCheckoutAccount = { ...acme, account_id: 'beta', account_name: 'Beta', offices: [] };

describe('companySplit', () => {
  it.each([
    // allowance left 14.90
    ['all of a small order', acme, 1490, DAY, { companyCents: 1490, employeeCents: 0, unavailable: null }],
    ['the allowance, the card the rest', acme, 2000, DAY, { companyCents: 1490, employeeCents: 510, unavailable: null }],
    ['another day has its own allowance', acme, 2500, '2027-01-06', { companyCents: 2500, employeeCents: 0, unavailable: null }],
    ['a card part is never under 50 cents', acme, 1500, DAY, { companyCents: 1450, employeeCents: 50, unavailable: null }],
    ['the department is the smaller limit', { ...acme, dept_monthly_budget: 25 }, 2000, DAY, { companyCents: 500, employeeCents: 1500, unavailable: null }],
    ['a credit gives the month room again', { ...acme, dept_monthly_budget: 5, dept_spent_by_month: [{ month: '2027-01', amount: -3 }] }, 2000, DAY, { companyCents: 800, employeeCents: 1200, unavailable: null }],
    ['nothing left for the day', { ...acme, allowance: 10 }, 2000, DAY, { companyCents: 0, employeeCents: 2000, unavailable: 'allowance' }],
    ['no department budget left', { ...acme, dept_monthly_budget: 20 }, 2000, DAY, { companyCents: 0, employeeCents: 2000, unavailable: 'department' }],
    ['no credit left', { ...acme, credit_left: 0 }, 2000, DAY, { companyCents: 0, employeeCents: 2000, unavailable: 'credit' }],
    ['an account on hold', { ...acme, unusable: 'account_blocked' as const }, 1000, DAY, { unavailable: 'account_blocked' }],
    ['a free order needs nobody', acme, 0, DAY, { companyCents: 0, employeeCents: 0, unavailable: null }],
  ])('%s', (_name, account, total, day, expected) => {
    expect(companySplit(account, total, day)).toMatchObject(expected);
  });

  it('bills only a chosen company that can pay', () => {
    expect(billedCompany([acme], null, 1000, DAY, 'delivery')).toBeNull();
    expect(billedCompany([{ ...acme, unusable: 'account_paused' }], { accountId: 'acme', officeId: null }, 1000, DAY, 'delivery')).toBeNull();
    expect(billedCompany([acme], { accountId: 'acme', officeId: 'lab' }, 1000, DAY, 'delivery')).toMatchObject({ office: { id: 'lab' }, split: { companyCents: 1000 } });
    // Picked for a delivery, then the diner chose pickup.
    expect(billedCompany([acme], { accountId: 'acme', officeId: 'lab' }, 1000, DAY, 'pickup')).toMatchObject({ office: null, split: { companyCents: 1000 } });
  });
});

describe('companyErrorKey', () => {
  it.each(UI_LOCALES)('has words for every refusal, in %s', (locale) => {
    const at = (key: string | null) => key!.split('.').reduce<unknown>((m, k) => (m as Record<string, unknown>)[k], messagesFor(locale));
    const said = [
      companyErrorKey('corporate_nothing_left', 'allowance'), companyErrorKey('corporate_department_budget'), companyErrorKey('corporate_credit_limit'),
      ...['corporate_off', 'account_closed', 'account_paused', 'account_blocked', 'corporate_budget_changed', 'corporate_overage_card_only',
        'office_time_invalid', 'corporate_not_member', 'corporate_role', 'over_allowance', 'corporate_bill_failed'].map((c) => companyErrorKey(c)),
    ].map(at);
    expect(said.every((s) => typeof s === 'string' && s.length > 0)).toBe(true);
    expect(new Set(said).size).toBe(said.length);
  });
  it('leaves other refusals to the checkout', () => {
    expect([companyErrorKey('branch_closed'), companyErrorKey('corporate_allowance'), companyErrorKey('corporate_nothing_left')]).toEqual([
      null, 'corporate.checkout.unavailable.allowance', 'corporate.errors.generic',
    ]);
  });
});

describe('CompanyBillCard', () => {
  type Props = React.ComponentProps<typeof CompanyBillCard>;
  let root: Root;
  const onChange = vi.fn();
  const onBook = vi.fn();
  const render = (node: React.ReactNode, locale: UiLocale = 'en') =>
    act(async () =>
      root.render(
        // A missing or malformed message throws instead of printing its key.
        <NextIntlClientProvider
          locale={locale}
          timeZone="UTC"
          messages={{ corporate: { checkout: (messagesFor(locale).corporate as AbstractIntlMessages).checkout } } as AbstractIntlMessages}
          onError={(e) => { throw e; }}
        >
          {node}
        </NextIntlClientProvider>,
      ),
    );
  const show = (props: Partial<Props> = {}, locale?: UiLocale) =>
    render(
      <CompanyBillCard
        accounts={[acme]} value={null} onChange={onChange} channel="delivery" totalCents={2000} day={DAY} timezone="America/Los_Angeles"
        // Tuesday 10:00 in Reno
        now={new Date('2027-01-05T18:00:00Z')} scheduling={{ minLeadMinutes: 60, maxDays: 14 }} bookedFor="" onBook={onBook} cardReady {...props}
      />,
      locale,
    );
  const text = () => document.body.textContent!;
  const box = () => document.querySelector<HTMLInputElement>('input[role="switch"]')!;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    onChange.mockReset();
    onBook.mockReset();
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = '';
  });

  it('is off until asked, then says what is left and who pays the rest', async () => {
    await show();
    expect(box().checked).toBe(false);
    expect(text()).toBe('Bill to my company');
    await act(async () => box().click());
    expect(onChange).toHaveBeenLastCalledWith({ accountId: 'acme', officeId: null });
    await show({ value: { accountId: 'acme', officeId: null } });
    expect(text()).toContain('Department: Sales');
    expect(text()).toContain('Company allowance left on Tue, Jan 5: $14.90');
    expect(text()).toContain('The rest is charged to your card.');
    expect(text()).not.toContain('Office drop time');
    await show({ value: { accountId: 'acme', officeId: null }, cardReady: false });
    expect(text()).toContain('Your company pays $14.90 of this order');
    await show({ value: { accountId: 'acme', officeId: null }, totalCents: 1000 });
    expect(text()).not.toContain('The rest');
  });

  it.each(['account_blocked', 'account_paused', 'account_closed', 'corporate_off'] as const)('is off and disabled with the reason: %s', async (unusable) => {
    for (const locale of UI_LOCALES) {
      await show({ accounts: [{ ...acme, unusable }], value: { accountId: 'acme', officeId: null } }, locale);
      expect([box().checked, box().disabled]).toEqual([false, true]);
      const corporate = messagesFor(locale).corporate as unknown as { checkout: { unavailable: Record<string, string> } };
      expect(document.getElementById(box().getAttribute('aria-describedby')!)!.textContent).toBe(corporate.checkout.unavailable[unusable]);
    }
  });

  it('offers the other company when one cannot pay', async () => {
    const accounts = [{ ...acme, allowance: 0 }, beta];
    await show({ accounts });
    await act(async () => box().click());
    expect(onChange).toHaveBeenLastCalledWith({ accountId: 'beta', officeId: null });
    await show({ accounts, value: { accountId: 'beta', officeId: null } });
    expect([...document.querySelectorAll('option')].map((o) => [o.value, o.disabled])).toEqual([['acme', true], ['beta', false]]);
    await show({ accounts, value: { accountId: 'acme', officeId: null } });
    expect([box().checked, box().disabled]).toEqual([false, false]);
    expect(text()).toContain('Acme: Nothing left in your company allowance for that day.');
  });

  it('books an office at one of its own times', async () => {
    const value = { accountId: 'acme', officeId: 'hq' };
    await show({ value });
    expect(text()).toContain('Drop point: Front desk');
    // Today's 11:30 is still an hour away; next Tuesday is the seventh day.
    const chips = [...document.querySelectorAll<HTMLInputElement>('input.peer')];
    expect(chips.map((c) => c.parentElement!.textContent)).toEqual(['11:30 AM', '6:00 PM', '11:30 AM', '6:00 PM']);
    await act(async () => chips[0]!.click());
    expect(onBook).toHaveBeenCalledWith('2027-01-05T19:30:00.000Z');
    await show({ value, bookedFor: '2027-01-05T19:30:00.000Z' });
    expect(document.querySelectorAll('input.peer:checked')).toHaveLength(1);
    await show({ value, scheduling: null });
    expect(text()).toContain('No drop times left this week for this office.');
    // An office without its own times leaves the checkout's picker; a pickup has no office.
    await show({ value: { ...value, officeId: 'lab' } });
    expect(text()).not.toContain('Office drop time');
    await show({ value, channel: 'pickup' });
    expect(text()).not.toContain('Deliver to office');
    expect(text()).not.toContain('Office drop time');
  });

  it('adds the split under the total', async () => {
    await render(<dl><CompanySplitLines split={companySplit(acme, 2000, DAY)} /></dl>);
    expect([...document.querySelectorAll('dl > div')].map((d) => d.textContent)).toEqual(['Company pays-$14.90', 'You pay$5.10']);
  });
});
