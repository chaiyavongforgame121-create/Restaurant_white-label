// An event billed to a company (docs/phase2/wave5-corporate.md §9): who is offered it, what it does to the accept
// form, and what is sent.

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CorporateCheckoutAccount } from '@favornoms/database/queries';
import { UI_LOCALES, type UiLocale } from '@favornoms/shared';
import { messagesFor } from '@/i18n/messages';
import CateringQuotePage from '../[quoteId]/page';
import type { CateringQuote } from './catering-model';
import { CateringQuoteView } from './catering-quote-view';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  rpc: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn() },
  features: {} as Record<string, boolean>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, redirect: vi.fn(), notFound: vi.fn() }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke: mocks.invoke } }) }));
vi.mock('@favornoms/database/server', () => ({
  getServerClient: async () => ({ auth: { getSession: async () => ({ data: { session: {} } }) }, rpc: mocks.rpc }),
}));
vi.mock('@/lib/tenant', () => ({
  resolveTenant: async () => ({ restaurant: { slug: 'x' }, branch: { id: 'b', slug: 'y', address: '1 Main St' } }),
  resolveStorefrontStatus: async () => ({ features: mocks.features }),
  storefrontNames: () => ({ full: 'X' }),
}));

const ACME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const acme: CorporateCheckoutAccount = {
  account_id: ACME, account_name: 'Acme', member_id: 'm', role: 'organizer', unusable: null, department: { id: 'd', name: 'Sales' },
  allowance: 0, spent_by_day: [], dept_monthly_budget: null, dept_spent_by_month: [], credit_left: 5000, offices: [],
};
const quote = {
  id: 'q', branch_id: 'b', status: 'sent', board_status: 'quoted', event_name: 'Office lunch', event_at: '2027-01-21T17:00:00Z', ready_at: '2027-01-21T16:00:00Z',
  guests: 40, channel: 'pickup', event_address: null, onsite_contact_name: null, onsite_contact_phone: null, customer_notes: null, equipment: null,
  current_version: 1, accepted_version: null, expires_at: null, tip_amount: 0, cancel_reason: null, refund_suggestion: null,
  version: {
    version: 1, lines: [], message: null, sent_at: '2027-01-02T00:00:00Z',
    totals: { subtotal: 200, discount: 0, service_charge: 0, delivery_fee: 0, tax: 20, total: 220 },
  },
  versions: [], order: null, installments: [], policy: null,
  settings: {
    min_lead_hours: 24, max_days_ahead: 60, deposit_percent: 50, balance_days: 3, refund_tiers: [{ min_days: 7, percent: 100 }],
    deduction_percent: 0, service_charge_percent: 0, service_charge_taxed: false,
  },
  card_ready: true, saved_cards: false, cash_allowed: true, timezone: 'America/Chicago',
} as unknown as CateringQuote;

let root: Root;
const show = (companies: CorporateCheckoutAccount[], over: Partial<CateringQuote> = {}, locale: UiLocale = 'en') =>
  act(async () =>
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messagesFor(locale)} onError={(e) => { throw e; }}>
        <CateringQuoteView base="/r/x/y" quote={{ ...quote, ...over }} restaurant={{ name: 'X', address: '1 Main St', logoUrl: null }} companies={companies} />
      </NextIntlClientProvider>,
    ),
  );
const text = () => document.body.textContent!;
const ways = () => [...document.querySelectorAll<HTMLInputElement>('input[name="catering-pay"]')];
const terms = () => document.querySelector<HTMLInputElement>('input[type="checkbox"]');
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const press = (el: HTMLElement) => act(async () => el.click());
/** The body as the function gets it: what is undefined is not sent. */
const sent = () => JSON.parse(JSON.stringify(mocks.invoke.mock.calls.at(-1)![1].body)) as Record<string, unknown>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  // jsdom has none.
  Element.prototype.scrollIntoView = vi.fn();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T10:00:00Z') });
  mocks.invoke.mockResolvedValue({ data: { order_number: 'A-1', pay_path: null }, error: null });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the accept form', () => {
  it('without a company is as it was: the deposit, its terms, and no bill_to', async () => {
    await show([]);
    expect(ways()).toEqual([]);
    expect(submit().textContent).toBe('Accept and pay deposit');
    await press(terms()!);
    await press(submit());
    expect(sent()).toEqual({ action: 'accept', quote_id: 'q', version: 1, tip: 0, agree: true });
  });

  it('billed to a company: no deposit and no terms, the tip stays, and the company is sent', async () => {
    await show([acme]);
    expect(ways().map((w) => [w.parentElement!.textContent, w.checked])).toEqual([['You pay', true], ['Bill to AcmeDepartment: Sales', false]]);
    expect(text()).toContain('Deposit $110.00 today');
    await press(ways()[1]!);
    expect(text()).not.toContain('Deposit $');
    expect(text()).not.toContain('Catering terms');
    expect(terms()).toBeNull();
    expect(submit().textContent).toBe('Accept');
    await press([...document.querySelectorAll<HTMLInputElement>('input[name="catering-tip"]')].find((i) => i.parentElement!.textContent === '10%')!);
    await press(submit());
    expect(sent()).toEqual({ action: 'accept', quote_id: 'q', version: 1, tip: 20, agree: false, bill_to: { account_id: ACME } });
    expect(mocks.router.refresh).toHaveBeenCalled();
  });

  it('back to paying themselves asks for the terms again', async () => {
    await show([acme]);
    await press(ways()[1]!);
    await press(ways()[0]!);
    expect(terms()!.required).toBe(true);
    await press(terms()!);
    await press(submit());
    expect(sent()).not.toHaveProperty('bill_to');
  });

  it('a store that takes neither a card nor cash can still bill the company', async () => {
    await show([acme], { card_ready: false, cash_allowed: false });
    expect(submit().disabled).toBe(true);
    await press(ways()[1]!);
    expect(submit().disabled).toBe(false);
  });

  it('a company on hold cannot be chosen, says why, and no longer pays when it was', async () => {
    await show([acme]);
    await press(ways()[1]!);
    await show([{ ...acme, unusable: 'account_blocked' }]);
    expect(ways().map((w) => [w.checked, w.disabled])).toEqual([[true, false], [false, true]]);
    expect(text()).toContain("Your company's account is on hold.");
    expect(terms()).not.toBeNull();
  });

  it.each([
    ['corporate_credit_limit', 'Your company has reached its credit limit.'],
    ['corporate_department_budget', "Your department's monthly budget is used up."],
    ['corporate_role', 'Only Organizers and account managers can bill this to the company.'],
    ['department_not_found', 'Something went wrong. Try again.'],
    ['quote_expired', 'This quote has expired.'],
  ])('a refusal is explained where the customer sees it: %s', async (error, message) => {
    mocks.invoke.mockResolvedValue({ data: null, error: { context: new Response(JSON.stringify({ error }), { status: 409 }) } });
    await show([acme]);
    await press(ways()[1]!);
    await press(submit());
    const alert = document.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain(message);
    expect(vi.mocked(alert.scrollIntoView).mock.contexts).toContain(alert);
    expect(mocks.router.refresh).toHaveBeenCalled();
  });

  it.each(UI_LOCALES)('has the words in %s', async (locale) => {
    await show([acme, { ...acme, account_id: 'z', unusable: 'account_paused' }], {}, locale);
    expect(text()).toContain('Acme');
  });
});

describe('the quote page', () => {
  const companies = async () => {
    const page = (await CateringQuotePage({
      params: Promise.resolve({ restaurant: 'x', branch: 'y', quoteId: ACME }),
      searchParams: Promise.resolve({}),
    })) as React.ReactElement<{ companies: CorporateCheckoutAccount[] }>;
    return page.props.companies.map((c) => c.account_id);
  };
  const answer = (context: object) =>
    mocks.rpc.mockImplementation(async (name: string) => (name === 'get_my_catering_quote' ? { data: quote, error: null } : context));

  it('offers a company to its organizers and account managers only', async () => {
    mocks.features = { catering: true, corporate: true };
    answer({ data: { accounts: [acme, { ...acme, account_id: 'e', role: 'employee' }, { ...acme, account_id: 'boss', role: 'account_manager' }] }, error: null });
    expect(await companies()).toEqual([ACME, 'boss']);
  });

  it('reads no company where company accounts are off, and none when the read fails', async () => {
    mocks.features = { catering: true, corporate: true };
    answer({ data: null, error: { code: 'P0001', message: 'x' } });
    expect(await companies()).toEqual([]);
    mocks.rpc.mockClear();
    mocks.features = { catering: true };
    expect(await companies()).toEqual([]);
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual(['get_my_catering_quote']);
  });
});
