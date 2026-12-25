// An order billed to a company at checkout (docs/phase2/wave5-corporate.md §11.1): what the switch does to
// the total, the payment and the order sent, and that every other checkout sends exactly what it did.

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CorporateCheckoutAccount } from '@favornoms/database/queries';
import { messagesFor } from '@/i18n/messages';
import { CartProvider, getCartStore, type OrderChannel } from '@/store/cart';
import { corporatePlanOf } from '../../../../../../../../../supabase/functions/_shared/order-pricing';
import CheckoutPage from '../page';
import { CheckoutView } from './checkout-view';

const mocks = vi.hoisted(() => ({
  placeOrder: vi.fn(),
  quoteDelivery: vi.fn(),
  startCardPayment: vi.fn(),
  confirm: vi.fn(),
  rpc: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn(), replace: vi.fn(), back: vi.fn() },
  status: { entitled: true, features: {} as Record<string, boolean> },
}));
const row = (data: unknown) => {
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data, error: null }) };
  return q;
};
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router }));
vi.mock('@/components/auth/use-auth', () => ({ useAuth: () => ({ user: { id: 'u' }, loading: false }) }));
vi.mock('@/components/install-prompt', () => ({ useApplicationName: () => 'Shop' }));
vi.mock('@/lib/card-payment', async (original) => ({
  ...(await original<object>()),
  fetchCardConfig: async () => ({ publishable_key: 'pk', stripe_account: 'acct' }),
  startCardPayment: mocks.startCardPayment,
}));
vi.mock('@/components/card-payment/stripe-card-form', () => ({
  StripeCardForm: ({ amountCents, onApi, onStateChange }: { amountCents: number; onApi: (api: unknown) => void; onStateChange: (s: string) => void }) => {
    React.useEffect(() => {
      onApi({ stripeAccount: 'acct', saveCard: false, submit: async () => ({}), confirm: mocks.confirm });
      onStateChange('ready');
      return () => onApi(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <p>card form {amountCents}</p>;
  },
}));
vi.mock('@/lib/customer', () => ({ resolveMyCustomerId: async () => 'c' }));
vi.mock('../../_components/table-pin', () => ({ useTablePin: () => ({ table: null, bill: null }), LeaveTableButton: () => null }));
vi.mock('@favornoms/maps', () => ({ AddressAutofillInput: () => <p>address form</p>, LocationPicker: () => null, GeolocationError: Error }));
vi.mock('@favornoms/database/client', () => ({
  getBrowserClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { access_token: 't', user: { id: 'u' } } } }),
      getUser: async () => ({ data: { user: null }, error: null }),
    },
    from: () => row({ id: 'c', full_name: 'Ann', phone: '5552345678', email: null }),
    rpc: async () => ({ data: null, error: null }),
  }),
}));
vi.mock('@favornoms/database/queries', async (original) => ({
  ...(await original<object>()),
  getMyLoyalty: async () => null,
  listLoyaltyRewards: async () => [],
  listCustomerAddresses: async () => [],
  quoteDelivery: mocks.quoteDelivery,
  placeOrder: mocks.placeOrder,
}));
vi.mock('@favornoms/database/server', () => ({
  getServerClient: async () => ({ from: () => row({ sales_tax_rate: 0.1 }), rpc: mocks.rpc }),
}));
vi.mock('@/lib/tenant', () => ({
  resolveTenant: async () => ({
    restaurant: { slug: 'x' },
    branch: { id: 'b', slug: 'y', name: 'Y', geoLocation: { lat: 0, lng: 0 }, settings: {} },
  }),
  resolveStorefrontStatus: async () => mocks.status,
  storefrontNames: () => ({ full: 'Shop' }),
}));
vi.mock('@/lib/schedule-delivery', () => ({ resolveScheduleDelivery: async () => ({}) }));

const ACME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HQ = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
// Tuesday 2027-01-05, 10:00 at the branch.
const NOW = new Date('2027-01-05T18:00:00Z');
const acme: CorporateCheckoutAccount = {
  account_id: ACME, account_name: 'Acme', member_id: 'm', role: 'employee', unusable: null, department: { id: 'd', name: 'Sales' },
  allowance: 100, spent_by_day: [], dept_monthly_budget: null, dept_spent_by_month: [], credit_left: 500,
  offices: [
    { id: HQ, name: 'HQ', address: { line1: '1 Main St', city: 'Reno', lat: 39.5, lng: -119.8 }, drop_point: 'Front desk', drop_times: { '2': ['12:00'], '3': ['12:00'] } },
  ],
};
const scheduling = { enabled: true, timezone: 'America/Los_Angeles', openingHours: [], minLeadMinutes: 60, maxDays: 14, slotMinutes: 15 };
const card = { canUseCard: true, cardReady: true };
// Each test draws the whole checkout several times: seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

let root: Root;
const show = (props: Partial<React.ComponentProps<typeof CheckoutView>> = {}, channel: OrderChannel = 'pickup') =>
  act(async () => {
    getCartStore('b').getState().setChannel(channel);
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={messagesFor('en')} onError={(e) => { throw e; }}>
        <CartProvider branchId="b">
          <CheckoutView
            branchId="b" base="/r/x/y" branchSettings={{}} schedulePolicy={{}} salesTaxRate={0.1} serviceFeePercent={3}
            scheduling={scheduling} canDeliver deliveryOpenNow asapOffered {...props}
          />
        </CartProvider>
      </NextIntlClientProvider>,
    );
  });
const text = () => document.body.textContent!;
const billSwitch = () => [...document.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find((i) => i.parentElement!.textContent === 'Bill to my company');
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const press = (el: HTMLElement) => act(async () => el.click());
/** The body as place-order gets it: what is undefined is not sent. */
const sent = () => JSON.parse(JSON.stringify(mocks.placeOrder.mock.calls.at(-1)![1])) as Record<string, unknown>;
const refuse = (body: object) => mocks.placeOrder.mockRejectedValueOnce(new Error(`place_order_failed:409:${JSON.stringify(body)}`));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  // jsdom has none.
  Element.prototype.scrollIntoView = vi.fn();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  mocks.placeOrder.mockResolvedValue({ order_id: 'o', order_number: 'A-1', payment_id: null });
  mocks.quoteDelivery.mockResolvedValue({ deliverable: true, fee: 5, distance_km: 1, eta_min: 20 });
  mocks.rpc.mockResolvedValue({ data: { accounts: [acme] }, error: null });
  localStorage.clear();
  // $20.00 of food, 10% tax, the 18% tip checkout opens with: $25.60.
  getCartStore('b').setState({
    lines: [{ id: 'l', branchId: 'b', menuItemId: 'a', name: 'Pad Thai', unitPrice: 10, quantity: 2, imageUrl: null }],
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('every other checkout', () => {
  it('sends the same order without a company, and with one the diner does not use', async () => {
    await show();
    expect(billSwitch()).toBeUndefined();
    await press(submit());
    const plain = sent();
    expect(plain).not.toHaveProperty('corporate');
    expect(plain).toMatchObject({ channel: 'pickup', payment_method: 'cash' });

    getCartStore('b').setState({
      lines: [{ id: 'l', branchId: 'b', menuItemId: 'a', name: 'Pad Thai', unitPrice: 10, quantity: 2, imageUrl: null }],
    });
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await show({ corporate: [acme] });
    expect(billSwitch()!.checked).toBe(false);
    expect(submit().textContent).toContain('$25.60');
    await press(submit());
    expect(sent()).toEqual(plain);
  });

  it('has no company on a table order', async () => {
    await show({ corporate: [acme] }, 'dine_in');
    expect(billSwitch()).toBeUndefined();
  });
});

describe('billed to a company', () => {
  it('that pays it all: nothing to pay with, and no credit of the diner beside it', async () => {
    await show({ corporate: [acme], mealCreditAvailable: 10, ...card });
    // On a card the 3% fee is $0.60.
    expect(submit().textContent).toContain('$26.20');
    await press([...document.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find((i) => i.parentElement!.textContent!.startsWith('Use meal credit'))!);
    expect(submit().textContent).toContain('$16.20');
    await press(billSwitch()!);
    const bill = document.querySelector('dl')!.textContent!;
    expect(bill).toContain('Total$25.60Company pays-$25.60You pay$0.00');
    expect(bill).not.toMatch(/Service fee|Meal credit/);
    expect(text()).not.toMatch(/Payment method|Use meal credit/);
    expect(submit().textContent).toContain('$0.00');
    await press(submit());
    expect(sent()).toMatchObject({ corporate: { account_id: ACME }, payment_method: 'cash' });
    expect(sent().corporate).not.toHaveProperty('office_id');
    // place-order takes the body: no field it refuses beside a company.
    expect(corporatePlanOf(sent(), false)).toMatchObject({ plan: { accountId: ACME, officeId: null } });
    expect(mocks.router.push).toHaveBeenCalledWith('/r/x/y/orders/A-1');
  });

  it('that pays a part: only the card can pay the rest, and it is charged that much', async () => {
    mocks.placeOrder.mockResolvedValue({ order_id: 'o', order_number: 'A-1', payment_id: 'p' });
    mocks.startCardPayment.mockResolvedValue({ state: 'awaiting', stripe_account: 'acct', client_secret: 's', amount: 1060 });
    mocks.confirm.mockResolvedValue({ paymentIntent: { id: 'pi', status: 'succeeded' } });
    await show({ corporate: [{ ...acme, allowance: 15 }], ...card });
    await press(button('Cash when you get your order')!);
    expect(text()).toContain('card form 2560');
    await press(billSwitch()!);
    expect(document.querySelector('dl')!.textContent).toContain('Total$25.60Company pays-$15.00You pay$10.60');
    expect(button('Cash when you get your order')!.disabled).toBe(true);
    expect(text()).toContain('card form 1060');
    expect(text()).not.toContain('service fee applies');
    expect(submit().textContent).toContain('$10.60');
    await press(submit());
    expect(sent()).toMatchObject({ corporate: { account_id: ACME }, payment_method: 'card' });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });

  it('is not charged another amount than the one shown', async () => {
    mocks.placeOrder.mockResolvedValue({ order_id: 'o', order_number: 'A-1', payment_id: 'p' });
    mocks.startCardPayment.mockResolvedValue({ state: 'awaiting', stripe_account: 'acct', client_secret: 's', amount: 1560 });
    await show({ corporate: [{ ...acme, allowance: 15 }], ...card });
    await press(billSwitch()!);
    await press(submit());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.router.push).toHaveBeenCalledWith('/r/x/y/orders/A-1?card=retry');
  });

  it('that pays a part, where no card can be taken: says so and cannot be placed', async () => {
    await show({ corporate: [{ ...acme, allowance: 15 }] });
    await press(billSwitch()!);
    expect(text()).toContain('Your company pays $15.00 of this order');
    expect(submit().disabled).toBe(true);
    await press(billSwitch()!);
    expect(submit().disabled).toBe(false);
  });

  it.each([
    [{ error: 'corporate_budget_changed', reason: 'corporate_allowance' }, 'Your company budget just changed.'],
    [{ error: 'corporate_nothing_left', limited_by: 'department' }, "Your department's monthly budget is used up."],
    [{ error: 'account_paused' }, "Your company's account is paused."],
    [{ error: 'feature_not_entitled', feature: 'corporate' }, 'Company billing is not available at this location.'],
    [{ error: 'corporate_sign_in_required' }, 'Please sign in to place your order.'],
  ])('refused with %o: says why and reads the company again', async (body, sentence) => {
    refuse(body);
    await show({ corporate: [acme] });
    await press(billSwitch()!);
    await press(submit());
    expect(text()).toContain(sentence);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(1);
    expect(submit().disabled).toBe(false);
  });
});

describe("a company's office", () => {
  const chips = () => [...document.querySelectorAll<HTMLInputElement>('input.peer')];
  const quoted = () => act(async () => { await new Promise((done) => setTimeout(done, 400)); });
  const toOffice = async (account: CorporateCheckoutAccount) => {
    await show({ corporate: [account] }, 'delivery');
    expect(text()).toContain('address form');
    await press(billSwitch()!);
    await press(document.querySelector<HTMLInputElement>('fieldset input[type="radio"]')!);
    await quoted();
  };

  it('takes the place of the address and the pickers, at one of its own times', async () => {
    await toOffice(acme);
    expect(mocks.quoteDelivery.mock.calls.at(-1)!.slice(1)).toEqual(['b', 39.5, -119.8]);
    expect(text()).not.toMatch(/address form|As soon as possible/);
    expect(text()).toContain('1 Main St, Reno');
    // $25.60 and the $5.00 ride.
    expect(document.querySelector('dl')!.textContent).toContain('Company pays-$30.60');

    await press(submit());
    expect(mocks.placeOrder).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('Pick one of the office drop times.');

    await press(chips()[1]!);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await press(submit());
    expect(sent()).toMatchObject({
      corporate: { account_id: ACME, office_id: HQ },
      delivery_address: { line1: '1 Main St' },
      scheduled_for: '2027-01-06T20:00:00.000Z',
    });
    expect(sent()).not.toHaveProperty('saved_address_id');
  });

  it('keeps its times on screen when a day has nothing left', async () => {
    await toOffice({ ...acme, spent_by_day: [{ day: '2027-01-06', amount: 100 }] });
    await press(chips()[0]!);
    await press(chips()[1]!);
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('Nothing left in your company allowance for that day.');
    expect(chips().map((c) => c.checked).slice(0, 2)).toEqual([true, false]);
    expect(billSwitch()!.checked).toBe(true);
  });

  it('asks for a time again after a refusal, and for one still ahead at the button', async () => {
    refuse({ error: 'office_time_invalid' });
    await toOffice(acme);
    await press(chips()[0]!);
    await press(submit());
    expect(text()).toContain('Pick one of the office drop times.');
    expect(chips().some((c) => c.checked)).toBe(false);

    await press(chips()[0]!);
    // 11:30: the noon drop is now inside the hour's notice.
    vi.setSystemTime(new Date('2027-01-05T19:30:00Z'));
    await press(submit());
    expect(mocks.placeOrder).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('Pick one of the office drop times.');
    expect(chips()[0]!.closest('[role="group"]')!.getAttribute('aria-label')).toContain('Jan 6');
  });

  it('is left behind on a pickup', async () => {
    await toOffice(acme);
    await press(chips()[1]!);
    await press(button('Pickup')!);
    expect(billSwitch()!.checked).toBe(true);
    await press(submit());
    expect(sent()).toMatchObject({ channel: 'pickup', corporate: { account_id: ACME } });
    expect(sent()).not.toHaveProperty('scheduled_for');
    expect(sent()).not.toHaveProperty('delivery_address');
    expect(sent().corporate).not.toHaveProperty('office_id');
  });
});

describe('checkout page', () => {
  const companies = async () => {
    const page = await CheckoutPage({ params: Promise.resolve({ restaurant: 'x', branch: 'y' }) });
    const [, view] = (page.props as { children: React.ReactElement<{ corporate: unknown }>[] }).children;
    return view!.props.corporate;
  };

  it('asks for the companies only where company accounts are on', async () => {
    mocks.status.features = { saved_cards: true };
    expect(await companies()).toEqual([]);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.status.features = { corporate: true };
    expect(await companies()).toEqual([acme]);
    expect(mocks.rpc.mock.calls).toEqual([['corporate_checkout_context', { p_branch_id: 'b' }]]);
  });

  it('a failed read is no company', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    mocks.status.features = { corporate: true };
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014', message: 'timeout' } });
    expect(await companies()).toEqual([]);
  });
});
