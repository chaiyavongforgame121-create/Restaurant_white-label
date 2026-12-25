// A branch that delivers only with outside couriers (docs/phase2/wave5-couriers-pos.md §3.5): the courier's
// price takes the place of the branch's fee, on screen and in the order. Every other checkout asks and sends
// what it always did.

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor } from '@/i18n/messages';
import { CartProvider, getCartStore } from '@/store/cart';
import CheckoutPage from '../page';
import { CheckoutView } from './checkout-view';

const mocks = vi.hoisted(() => ({
  placeOrder: vi.fn(),
  quoteDelivery: vi.fn(),
  invoke: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn(), replace: vi.fn(), back: vi.fn() },
  status: { entitled: true, features: {} as Record<string, boolean> },
  settings: {} as Record<string, unknown>,
  addresses: [] as unknown[],
  rewards: [] as unknown[],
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
}));
vi.mock('@/components/card-payment/stripe-card-form', () => ({
  StripeCardForm: ({ onApi, onStateChange }: { onApi: (api: unknown) => void; onStateChange: (s: string) => void }) => {
    React.useEffect(() => {
      onApi({ stripeAccount: 'acct', saveCard: false, submit: async () => ({}), confirm: vi.fn() });
      onStateChange('ready');
      return () => onApi(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return null;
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
    functions: { invoke: mocks.invoke },
  }),
}));
vi.mock('@favornoms/database/queries', async (original) => ({
  ...(await original<object>()),
  getMyLoyalty: async () => null,
  listLoyaltyRewards: async () => mocks.rewards,
  listCustomerAddresses: async () => mocks.addresses,
  quoteDelivery: mocks.quoteDelivery,
  placeOrder: mocks.placeOrder,
}));
vi.mock('@favornoms/database/server', () => ({
  getServerClient: async () => ({ from: () => row({ sales_tax_rate: 0.1 }), rpc: vi.fn() }),
}));
vi.mock('@/lib/tenant', () => ({
  resolveTenant: async () => ({
    restaurant: { slug: 'x' },
    branch: { id: 'b', slug: 'y', name: 'Y', geoLocation: { lat: 0, lng: 0 }, settings: mocks.settings },
  }),
  resolveStorefrontStatus: async () => mocks.status,
  storefrontNames: () => ({ full: 'Shop' }),
}));
vi.mock('@/lib/schedule-delivery', () => ({ resolveScheduleDelivery: async () => ({}) }));

const HOME = {
  id: 'home', label: 'Home', address_line1: '1 Main St', address_line2: 'Apt 2', city: 'Reno', state: 'NV', postal_code: '89501',
  delivery_notes: null, is_default: true, lat: 39.5, lng: -119.8,
};
const WORK = { ...HOME, id: 'work', label: 'Work', address_line1: '9 Oak Ave', address_line2: null, is_default: false, lat: 39.6 };
const QUOTE = { courier_quote_id: 'q1', provider: 'uber_direct', delivery_fee: 8.4, eta_min: 28.4, expires_at: '2027-01-05T18:10:00Z' };
// Every day, all day.
const openingHours = [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ day_of_week, opens_at: '00:00', closes_at: '23:59' }));
const scheduling = { enabled: true, timezone: 'America/Los_Angeles', openingHours, minLeadMinutes: 60, maxDays: 2, slotMinutes: 60 };
// Each test draws the whole checkout several times: seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

let root: Root;
/** The checkout on a delivery to the saved address, its price asked for and answered. */
const show = async (props: Partial<React.ComponentProps<typeof CheckoutView>> = {}) => {
  await act(async () => {
    getCartStore('b').getState().setChannel('delivery');
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={messagesFor('en')} onError={(e) => { throw e; }}>
        <CartProvider branchId="b">
          <CheckoutView
            branchId="b" base="/r/x/y" branchSettings={{}} schedulePolicy={{}} salesTaxRate={0.1} canUseCard cardReady
            scheduling={scheduling} canDeliver deliveryOpenNow asapOffered canSchedulePickup courierOnly {...props}
          />
        </CartProvider>
      </NextIntlClientProvider>,
    );
  });
  await quoted();
};
const quoted = () => act(async () => { await new Promise((done) => setTimeout(done, 400)); });
const text = () => document.body.textContent!;
const bill = () => document.querySelector('dl')!.textContent!;
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const press = (el: HTMLElement) => act(async () => el.click());
const order = async () => {
  await press(button('Leave at the door')!);
  await press(submit());
};
/** The body as place-order gets it: what is undefined is not sent. */
const sent = () => JSON.parse(JSON.stringify(mocks.placeOrder.mock.calls.at(-1)![1])) as Record<string, unknown>;
const refuse = (body: object, status = 409) => mocks.placeOrder.mockRejectedValueOnce(new Error(`place_order_failed:${status}:${JSON.stringify(body)}`));
const refused = (error: string) => ({ data: null, error: { context: new Response(JSON.stringify({ error })) } });
const asked = () => mocks.invoke.mock.calls.map(([, o]) => (o as { body: Record<string, unknown> }).body);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  // jsdom has none.
  Element.prototype.scrollIntoView = vi.fn();
  // Tuesday 2027-01-05, 10:00 at the branch.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T18:00:00Z') });
  mocks.placeOrder.mockResolvedValue({ order_id: 'o', order_number: 'A-1', payment_id: null });
  mocks.quoteDelivery.mockResolvedValue({ deliverable: true, fee: 5, distance_km: 1, eta_min: 20 });
  mocks.invoke.mockResolvedValue({ data: QUOTE, error: null });
  mocks.addresses = [HOME, WORK];
  mocks.rewards = [];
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

const pickTime = (index: number) =>
  act(async () => {
    const time = [...document.querySelectorAll('select')].at(-1)!;
    time.value = time.options[index]!.value;
    time.dispatchEvent(new Event('change', { bubbles: true }));
  });

it('every other checkout asks for the branch fee once, whatever the time, and sends nothing of couriers', async () => {
  await show({ courierOnly: undefined });
  expect(text()).toContain('delivery $5.00');
  expect(button('Cash when you get your order')).toBeDefined();
  await press(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await pickTime(1);
  await quoted();
  expect(mocks.quoteDelivery.mock.calls.map((c) => c.slice(1))).toEqual([['b', 39.5, -119.8]]);
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(text()).not.toMatch(/courier/i);
  await order();
  expect(Object.keys(sent()).filter((k) => k.startsWith('courier'))).toEqual([]);
});

describe('a courier_only branch', () => {
  it("shows and sends the courier's price for the address as place-order reads it, on a card only", async () => {
    await show({ branchSettings: { tip_config: { delivery: { worker_pct: 50 } } } });
    expect(mocks.quoteDelivery).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls[0]![0]).toBe('courier-quote?forceFunctionRegion=us-east-1');
    // address_line1 alone: the form keeps "1 Main St, Apt 2", which is not the saved row's line 1.
    expect(asked()).toEqual([{
      branch_id: 'b', lat: 39.5, lng: -119.8, address_line: '1 Main St', city: 'Reno', state: 'NV', postal_code: '89501', scheduled_for: null,
    }]);
    expect(text()).toContain('Delivery $8.40 · about 28 min');
    expect(text()).toContain('Delivered by Uber');
    expect(text()).toContain('100% goes to your driver.');
    expect(bill()).toContain('Total$34.00');
    expect(button('Cash when you get your order')).toBeUndefined();
    expect(text()).toContain('Courier delivery is paid by card.');
    await order();
    expect(sent()).toMatchObject({ courier_quote_id: 'q1', courier_fee_shown: 8.4, payment_method: 'card', saved_address_id: 'home' });
  });

  it('asks again for another time or address, not for the same one, and not before there is a time', async () => {
    await show();
    await press(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    await quoted();
    expect(asked()).toHaveLength(1);
    expect(bill()).toContain('—');
    await pickTime(1);
    await quoted();
    const time = [...document.querySelectorAll('select')].at(-1)!.value;
    expect(asked()[1]).toMatchObject({ address_line: '1 Main St', scheduled_for: time });
    // The courier's minutes are not a booked order's.
    expect(text()).toContain('Delivery $8.40Delivered by Uber');
    const radios = document.querySelectorAll<HTMLInputElement>('input[name="address"]');
    await press(radios[1]!);
    await quoted();
    expect(asked()[2]).toMatchObject({ address_line: '9 Oak Ave', lat: 39.6, scheduled_for: time });
    expect(asked()).toHaveLength(3);
  });

  it('a new price waits for a second tap, which sends it', async () => {
    refuse({ error: 'courier_price_changed', delivery_fee: 10.15, courier_quote_id: 'q2', eta_min: null });
    await show();
    await order();
    expect(text()).toContain('The delivery price changed to $10.15. Tap Place order to accept.');
    expect(bill()).toContain('Total$35.75');
    // The second tap rests on this sentence, so a screen reader must say it too.
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('Tap Place order to accept.');
    // Another company may bring it at the new price.
    expect(text()).not.toContain('Delivered by');
    expect(mocks.placeOrder).toHaveBeenCalledTimes(1);
    expect(mocks.router.push).not.toHaveBeenCalled();
    await press(submit());
    expect(sent()).toMatchObject({ courier_quote_id: 'q2', courier_fee_shown: 10.15 });
    expect(asked()).toHaveLength(1);
  });

  it('no courier: says so, blocks the delivery and leaves pickup, in cash too', async () => {
    mocks.invoke.mockResolvedValue(refused('courier_unavailable'));
    await show();
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('No courier can deliver here right now. Try pickup or another address.');
    expect(submit().disabled).toBe(true);
    await press(button('Pickup')!);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await press(button('Cash when you get your order')!);
    expect(submit().disabled).toBe(false);
    expect(text()).not.toMatch(/courier/i);
  });

  it('no courier at the button either: the same, until another address has one', async () => {
    refuse({ error: 'courier_unavailable' });
    await show();
    await order();
    expect(text().match(/No courier can deliver here/g)).toHaveLength(2);
    expect(submit().disabled).toBe(true);
    await press(document.querySelectorAll<HTMLInputElement>('input[name="address"]')[1]!);
    await quoted();
    expect(text()).not.toContain('No courier can deliver here');
    expect(submit().disabled).toBe(false);
  });

  it('a saved address with no map pin has no courier, and is not asked for', async () => {
    mocks.addresses = [{ ...HOME, lat: null, lng: null }];
    await show();
    expect(text()).toContain('No courier can deliver here right now.');
    expect(submit().disabled).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('no answer: the order still goes, without a price, for place-order to ask and show one', async () => {
    mocks.invoke.mockResolvedValue({ data: null, error: new Error('offline') });
    refuse({ error: 'courier_price_changed', delivery_fee: 8.4, courier_quote_id: 'q3', eta_min: 30, hint: 'stale_client_refresh_required' });
    await show();
    expect(text()).toContain('We could not get the delivery price yet.');
    expect(bill()).toContain('Delivery fee—');
    await order();
    expect(sent()).not.toHaveProperty('courier_quote_id');
    expect(sent()).not.toHaveProperty('courier_fee_shown');
    expect(text()).toContain('The delivery price changed to $8.40.');
    expect(text()).toContain('Delivery $8.40 · about 30 min');
  });

  it('a free-delivery reward can be picked before there is a price, and frees the one that comes', async () => {
    mocks.rewards = [{
      id: 'r', name: 'Free ride', description: null, kind: 'free_delivery', points_cost: 0, value: 0, max_discount: null,
      min_subtotal: 0, menu_item_id: null, menu_item_name: null, menu_item_image_url: null, menu_item_price: null,
    }];
    mocks.invoke.mockResolvedValue({ data: null, error: new Error('offline') });
    refuse({ error: 'courier_price_changed', delivery_fee: 8.4, courier_quote_id: 'q3', eta_min: 30 });
    await show();
    expect(text()).not.toContain('Delivery orders only');
    await press([...document.querySelectorAll('button')].find((b) => b.textContent!.includes('Free ride'))!);
    await order();
    expect(bill()).toContain('Total$25.60');
    await press(submit());
    expect(sent()).toMatchObject({ courier_quote_id: 'q3', courier_fee_shown: 8.4, reward_id: 'r' });
  });

  it('with no card to pay by there is nothing to pay with, and no word of the transfer picked for a pickup', async () => {
    await show({ cardReady: false, branchSettings: { qr_transfer: { image_url: 'qr.png' }, payment_methods: { asap: { transfer: true } } } });
    await press(button('Pickup')!);
    await press(button('QR transfer')!);
    expect(text()).toContain('Place your order first.');
    await press(button('Delivery')!);
    await quoted();
    expect(text()).not.toContain('Place your order first.');
    expect(submit().disabled).toBe(true);
  });

  it("brings a company's order to its office, at the courier's price", async () => {
    await show({
      corporate: [{
        account_id: 'acme', account_name: 'Acme', member_id: 'm', role: 'employee', unusable: null, department: { id: 'd', name: 'Sales' },
        allowance: 100, spent_by_day: [], dept_monthly_budget: null, dept_spent_by_month: [], credit_left: 500,
        offices: [{ id: 'hq', name: 'HQ', address: { line1: '5 Elm St', city: 'Reno', lat: 39.7, lng: -119.8 }, drop_point: null, drop_times: {} }],
      }],
    });
    await press(document.querySelector<HTMLInputElement>('input[role="switch"]')!);
    await press(document.querySelector<HTMLInputElement>('input[name$="-office"]')!);
    await quoted();
    expect(asked().at(-1)).toMatchObject({ address_line: '5 Elm St', lat: 39.7, city: 'Reno' });
    await press(submit());
    expect(sent()).toMatchObject({
      corporate: { account_id: 'acme', office_id: 'hq' }, courier_quote_id: 'q1', courier_fee_shown: 8.4, payment_method: 'cash',
    });
  });

  it('not on couriers after all: the branch fee, as everywhere else', async () => {
    mocks.invoke.mockResolvedValue(refused('feature_not_entitled'));
    await show();
    await quoted();
    expect(mocks.quoteDelivery).toHaveBeenCalledTimes(1);
    expect(bill()).toContain('Delivery fee$5.00');
    expect(button('Cash when you get your order')).toBeDefined();
    await order();
    expect(sent()).not.toHaveProperty('courier_quote_id');
  });

  it('a phone no courier can call is asked for at its field', async () => {
    refuse({ error: 'courier_needs_phone' }, 400);
    await show();
    await order();
    expect(document.activeElement!.getAttribute('type')).toBe('tel');
    expect(text()).toContain('Add a phone number so the courier can reach you.');
    expect(submit().disabled).toBe(false);
  });
});

it.each([
  [true, 'courier_only', true],
  [true, 'own_first', false],
  [true, 'manual', false],
  [true, undefined, false],
  [false, 'courier_only', false],
])('checkout page: feature %s and mode %s is courierOnly %s', async (feature, courierMode, expected) => {
  mocks.status.features = { courier_delivery: feature };
  mocks.settings = { courierMode };
  const page = await CheckoutPage({ params: Promise.resolve({ restaurant: 'x', branch: 'y' }) });
  const [, view] = (page.props as { children: React.ReactElement<{ courierOnly: unknown }>[] }).children;
  expect(view!.props.courierOnly).toBe(expected);
});
