import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CorporateCheckoutAccount } from '@favornoms/database/queries';
import { UI_LOCALES, type UiLocale } from '@favornoms/shared';
import { messagesFor } from '@/i18n/messages';
import MealPlanPage from '../[planId]/page';
import { PlanBuyView } from './plan-buy-view';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), replace: vi.fn(), refresh: vi.fn(), rpc: vi.fn(), features: {} as Record<string, boolean> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: mocks.refresh, replace: mocks.replace }),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke: mocks.invoke } }) }));
vi.mock('@favornoms/database/server', () => {
  const row = { select: () => row, eq: () => row, maybeSingle: async () => ({ data: null, error: null }) };
  return { getServerClient: async () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: 'u' } } } }) }, from: () => row, rpc: mocks.rpc }) };
});
vi.mock('@/lib/tenant', () => ({
  resolveTenant: async () => ({ restaurant: { slug: 'x' }, branch: { id: 'b', slug: 'y' } }),
  resolveStorefrontStatus: async () => ({ entitled: true, timezone: 'America/Chicago', features: mocks.features }),
  storefrontNames: () => ({ full: 'X' }),
}));

const plan: React.ComponentProps<typeof PlanBuyView>['plan'] = {
  id: 'p', name: 'Lunches', description: null, image_url: null, kind: 'fixed', meal_price: 12.5, days_per_cycle: 5, weekdays: [1, 2, 3, 4, 5],
  term_cycles: 1, service_time: '11:30:00', channel: 'delivery', delivery_fee_mode: 'per_day', max_members: 2, picks_per_meal: 1,
  allowed_item_ids: [], default_menu: [{ day: 1, items: ['a'] }], deadline_mode: 'day_before_at', deadline_time: '18:00:00', deadline_hours: 24,
  allow_card_refund: false, auto_renew_allowed: true, pack_price: null, pack_credit: null, bonus_days: null,
  dishes: [{ id: 'a', name: 'Pad Thai', image_url: null, calories: 520, protein_g: 30, carbs_g: 60, fat_g: 12, sodium_mg: null, sugar_g: null, allergens: ['peanut'], dietary_tags: ['spicy'] }],
};
const far = { id: 'far', label: 'Far', fee: 0, problem: 'out_of_range' as const };
const home = { id: 'home', label: 'Home', fee: 4.5, problem: null };
const acme: CorporateCheckoutAccount = {
  account_id: 'acme', account_name: 'Acme', member_id: 'm', role: 'organizer', unusable: null, department: { id: 'd', name: 'Sales' },
  allowance: 0, spent_by_day: [], dept_monthly_budget: null, dept_spent_by_month: [], credit_left: 5000, offices: [],
};

let root: Root;
const show = (props: Partial<React.ComponentProps<typeof PlanBuyView>> = {}, locale: UiLocale = 'en') =>
  act(async () =>
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messagesFor(locale)} onError={(e) => { throw e; }}>
        <PlanBuyView base="/r/x/y" plan={plan} taxRate={0.0725} cardReady canAutoRenew addresses={[far, home]} companies={[]} firstMeal="2027-01-05" {...props} />
      </NextIntlClientProvider>,
    ),
  );
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const press = (el: HTMLElement) => act(async () => el.click());
const ways = () => [...document.querySelectorAll<HTMLInputElement>('input[name="plan-pay"]')];
const box = (label: string) =>
  [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((i) => i.parentElement!.textContent!.includes(label));
const text = () => document.body.textContent!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.replace.mockReset();
  mocks.refresh.mockReset();
  mocks.invoke.mockReset().mockResolvedValue({ data: { subscription_id: 's', pay_path: null }, error: null });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('PlanBuyView', () => {
  it('starts on an address it can deliver to, shows the full total, and sends what is on the form', async () => {
    await show();
    // 5 x 12.50 + 7.25% + 5 x 4.50
    expect(submit().textContent).toBe('Buy plan · $89.53');
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, ' Ann ');
    await act(async () => [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].forEach((box) => box.click()));
    await act(async () => submit().click());
    expect(mocks.invoke.mock.calls[0]![1]).toEqual({
      body: { action: 'buy', plan_id: 'p', members: [{ name: 'Ann' }], address_id: 'home', auto_renew: true, consent_version: 'meal_renew_v1', agree: true },
    });
    // Nothing to pay online: straight to the plan, and Back cannot buy it again.
    expect(mocks.replace.mock.calls).toEqual([['/r/x/y/account/meal-plans/s']]);
  });

  it('sells nothing without the terms, a name, or an address inside the delivery area', async () => {
    await show();
    await act(async () => submit().click());
    expect(mocks.invoke).not.toHaveBeenCalled();
    await show({ addresses: [far] });
    expect(document.body.textContent).toContain('outside the delivery area');
    expect(submit().disabled).toBe(true);
  });

  it('sells a credit pack without people, address, tax or a delivery date', async () => {
    await show({ plan: { ...plan, kind: 'credit_pack', channel: null, weekdays: null as never, default_menu: [], pack_price: 100, pack_credit: 110, bonus_days: 90, dishes: [] }, addresses: [], canAutoRenew: false, firstMeal: null });
    expect(submit().textContent).toBe('Buy plan · $100.00');
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => submit().click());
    expect(mocks.invoke.mock.calls[0]![1].body).toMatchObject({ members: [], auto_renew: false });
    expect(mocks.invoke.mock.calls[0]![1].body).not.toHaveProperty('address_id');
  });
});

describe('billed to a company', () => {
  it('sends the company, hides auto-renew even when it was ticked, and starts without a payment', async () => {
    await show({ companies: [acme], cardReady: false });
    expect(ways().map((w) => [w.parentElement!.textContent, w.checked])).toEqual([['You pay', true], ['Bill to AcmeDepartment: Sales', false]]);
    expect(text()).toContain('Pay at the restaurant.');
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'Ann');
    await press(box('Renew automatically')!);
    await press(ways()[1]!);
    expect(box('Renew automatically')).toBeUndefined();
    expect(text()).not.toContain('Pay at the restaurant.');
    expect(text()).toContain('First meal Tue, Jan 5');
    expect(text()).not.toContain('if you pay now');
    await press(box('I agree')!);
    await press(submit());
    expect(mocks.invoke.mock.calls[0]![1]).toEqual({
      body: { action: 'buy', plan_id: 'p', members: [{ name: 'Ann' }], address_id: 'home', auto_renew: false, bill_to: { account_id: 'acme' }, request_id: expect.any(String), agree: true },
    });
    expect(mocks.replace.mock.calls).toEqual([['/r/x/y/account/meal-plans/s']]);
  });

  it('cannot be chosen while on hold, says why, and no longer pays when it was', async () => {
    await show({ companies: [acme] });
    await press(ways()[1]!);
    await show({ companies: [{ ...acme, unusable: 'account_blocked' }] });
    expect(ways().map((w) => [w.checked, w.disabled])).toEqual([[true, false], [false, true]]);
    expect(text()).toContain("Your company's account is on hold.");
    expect(box('Renew automatically')).toBeDefined();
  });

  it.each([
    ['corporate_credit_limit', 'Your company has reached its credit limit.', 1],
    ['corporate_department_budget', "Your department's monthly budget is used up.", 1],
    ['department_not_found', 'Something went wrong. Try again.', 1],
    ['payment_in_progress', 'Your card is already being charged for this plan.', 0],
    ['plan_unavailable', 'The restaurant changed this plan.', 0],
    ['server_error', 'your company may already be billed', 0],
  ])('explains a refusal and keeps what was typed: %s', async (error, message, refreshes) => {
    mocks.invoke.mockResolvedValue({ data: null, error: { context: new Response(JSON.stringify({ error }), { status: 409 }) } });
    await show({ companies: [acme] });
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'Ann');
    await press(ways()[1]!);
    await press(box('I agree')!);
    await press(submit());
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(message);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!.value).toBe('Ann');
    expect(submit().disabled).toBe(false);
    expect(mocks.refresh).toHaveBeenCalledTimes(refreshes);
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('says to try again after a lost answer only when the customer pays', async () => {
    mocks.invoke.mockResolvedValue({ data: null, error: {} });
    await show({ companies: [acme] });
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'Ann');
    await press(box('I agree')!);
    await press(submit());
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('Something went wrong. Please try again.');
    await press(ways()[1]!);
    await press(submit());
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('before you try again');
  });

  it('keeps its request id while the same purchase is sent again, and takes a new one when the form changes', async () => {
    mocks.invoke.mockResolvedValue({ data: null, error: {} });
    await show({ companies: [acme] });
    const name = document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await type(name, 'Ann');
    await press(ways()[1]!);
    await press(box('I agree')!);
    await press(submit());
    await press(submit());
    await type(name, 'Bo');
    await press(submit());
    const [a, b, c] = mocks.invoke.mock.calls.map((call) => call[1].body.request_id);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it.each(UI_LOCALES)('has the words in %s', async (locale) => {
    mocks.invoke.mockResolvedValue({ data: null, error: {} });
    await show({ companies: [acme, { ...acme, account_id: 'z', unusable: 'account_paused' }], addresses: [home] }, locale);
    await press(ways()[1]!);
    expect(text()).toContain('Acme');
    await type(document.querySelector<HTMLInputElement>('fieldset input')!, 'Ann');
    await press(document.querySelector<HTMLInputElement>('input[type="checkbox"][required]')!);
    await press(submit());
    expect(document.querySelector('[role="alert"]')!.textContent).toBe((messagesFor(locale).mealPlans as { err: Record<string, string> }).err.company_unconfirmed);
  });
});

describe('the plan page', () => {
  const companies = async () => {
    const page = (await MealPlanPage({ params: Promise.resolve({ restaurant: 'x', branch: 'y', planId: 'p' }) })) as React.ReactElement<
      React.ComponentProps<typeof PlanBuyView>
    >;
    return page.props.companies.map((c) => c.account_id);
  };
  const answer = (context: object) =>
    mocks.rpc.mockReset().mockImplementation(async (name: string) =>
      name === 'meal_plans_setup'
        ? { data: { enabled: true, card_ready: true, saved_cards: false, plans: [{ ...plan, channel: 'pickup' }] }, error: null }
        : context,
    );

  it('offers a company to its organizers and account managers only', async () => {
    mocks.features = { meal_plans: true, corporate: true };
    answer({ data: { accounts: [acme, { ...acme, account_id: 'e', role: 'employee' }, { ...acme, account_id: 'boss', role: 'account_manager' }] }, error: null });
    expect(await companies()).toEqual(['acme', 'boss']);
  });

  it('reads no company where company accounts are off, and offers none when the read fails', async () => {
    mocks.features = { meal_plans: true, corporate: true };
    answer({ data: null, error: { code: 'P0001', message: 'x' } });
    expect(await companies()).toEqual([]);
    answer({ data: null, error: null });
    mocks.features = { meal_plans: true };
    expect(await companies()).toEqual([]);
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual(['meal_plans_setup']);
  });
});
