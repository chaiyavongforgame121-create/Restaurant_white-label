// Meal credit at checkout (docs/phase2/wave4-catering-meal-plans.md §9.2): what the switch does to the
// total and to the order sent, and that a branch without meal plans sees and asks for nothing new. Also
// the two refusals place-order v12.4 added for a dish's own minimum and notice.

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor } from '@/i18n/messages';
import en from '../../../../../../../messages/en/checkout.json';
import { CartProvider, getCartStore, type OrderChannel } from '@/store/cart';
import { mealCreditOf, orderTotalOf } from '../../../../../../../../../supabase/functions/_shared/order-pricing';
import CheckoutPage from '../page';
import { CheckoutView } from './checkout-view';

const mocks = vi.hoisted(() => ({
  placeOrder: vi.fn(),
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
vi.mock('@/components/card-payment/stripe-card-form', () => ({ StripeCardForm: () => null }));
vi.mock('@/lib/customer', () => ({ resolveMyCustomerId: async () => 'c' }));
vi.mock('../../_components/table-pin', () => ({ useTablePin: () => ({ table: null, bill: null }), LeaveTableButton: () => null }));
vi.mock('@favornoms/maps', () => ({ AddressAutofillInput: () => null, LocationPicker: () => null, GeolocationError: Error }));
vi.mock('@favornoms/database/client', () => ({
  getBrowserClient: () => ({
    auth: {
      getSession: async () => ({ data: { session: { access_token: 't', user: { id: 'u' } } } }),
      getUser: async () => ({ data: { user: null }, error: null }),
    },
    from: () => row({ id: 'c', full_name: 'Ann', phone: '5552345678', email: null }),
    // check_gift_card, the one rpc a pickup checkout makes from the browser.
    rpc: async () => ({ data: { valid: true, balance: 15 }, error: null }),
  }),
}));
vi.mock('@favornoms/database/queries', async (original) => ({
  ...(await original<object>()),
  getMyLoyalty: async () => null,
  listLoyaltyRewards: async () => [],
  listCustomerAddresses: async () => [],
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

let root: Root;
const show = (props: Partial<React.ComponentProps<typeof CheckoutView>> = {}, channel: OrderChannel = 'pickup') =>
  act(async () => {
    getCartStore('b').getState().setChannel(channel);
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={messagesFor('en')} onError={(e) => { throw e; }}>
        <CartProvider branchId="b">
          <CheckoutView branchId="b" base="/r/x/y" branchSettings={{}} salesTaxRate={0.1} {...props} />
        </CartProvider>
      </NextIntlClientProvider>,
    );
  });
const creditSwitch = () => document.querySelector<HTMLInputElement>('input[role="switch"]');
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const press = (el: HTMLElement) => act(async () => el.click());
const sent = () => mocks.placeOrder.mock.calls.at(-1)![1] as Record<string, unknown>;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.placeOrder.mockResolvedValue({ order_id: 'o', order_number: 'A-1', payment_id: null });
  mocks.rpc.mockResolvedValue({ data: 12.34, error: null });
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
});

describe('meal credit switch', () => {
  it('takes the credit off the total and asks place-order for it', async () => {
    await show({ mealCreditAvailable: 12.34 });
    expect(submit().textContent).toContain('$25.60');
    expect(creditSwitch()!.checked).toBe(false);
    expect(creditSwitch()!.closest('label')!.textContent).toBe('Use meal credit ($12.34 available)');
    await press(creditSwitch()!);
    expect(document.querySelector('dl')!.textContent).toContain('Meal credit-$12.34');
    expect(submit().textContent).toContain('$13.26');
    await press(submit());
    expect(sent()).toMatchObject({ use_meal_credit: true, meal_credit_shown: 12.34 });
  });

  it('leaves the tip to pay when there is more credit than food and tax, as place-order does', async () => {
    await show({ mealCreditAvailable: 100 });
    await press(creditSwitch()!);
    const bill = { taxableBase: 20, giftCardCredit: 0, tax: 2, deliveryFee: 0 };
    const mealCredit = mealCreditOf(100, bill.taxableBase, bill.giftCardCredit, bill.tax, bill.deliveryFee);
    expect(orderTotalOf({ ...bill, serviceFee: 0, tip: 3.6, mealCredit })).toBe(3.6);
    expect(submit().textContent).toContain('$3.60');
  });

  it('comes after the gift card, on what the card left of the food and on the tax', async () => {
    await show({ mealCreditAvailable: 100 });
    const code = document.querySelector<HTMLInputElement>(`input[placeholder="${en.giftCard.placeholder}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(code, 'GIFT');
      code.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await press(code.parentElement!.querySelector('button')!);
    await press(creditSwitch()!);
    // $20 food less the $15 card, plus $2 tax: $7.00 of credit, and the $3.60 tip is left to pay.
    expect(document.querySelector('dl')!.textContent).toContain('Meal credit-$7.00');
    expect(submit().textContent).toContain('$3.60');
    await press(submit());
    // What came off, not what the diner has.
    expect(sent()).toMatchObject({ gift_card_code: 'GIFT', use_meal_credit: true, meal_credit_shown: 7 });
  });

  it('refused as changed: says so, comes off the total, and the next press orders without it', async () => {
    mocks.placeOrder.mockRejectedValueOnce(
      new Error('place_order_failed:409:{"error":"meal_credit_changed","hint":"stale_client_refresh_required"}'),
    );
    await show({ mealCreditAvailable: 12.34 });
    await press(creditSwitch()!);
    await press(submit());
    expect(document.body.textContent).toContain('Your meal credit changed. Review your total.');
    expect(creditSwitch()!.checked).toBe(false);
    expect(submit().textContent).toContain('$25.60');
    expect(mocks.router.refresh).toHaveBeenCalledTimes(1);
    await press(submit());
    expect(JSON.parse(JSON.stringify(sent()))).not.toHaveProperty('use_meal_credit');
    expect(JSON.parse(JSON.stringify(sent()))).not.toHaveProperty('meal_credit_shown');
  });

  it('is not there without credit, nor on a table order, and the payload says nothing about it', async () => {
    await show({ mealCreditAvailable: 12.34 }, 'dine_in');
    expect(creditSwitch()).toBeNull();
    await show();
    expect(creditSwitch()).toBeNull();
    await press(submit());
    expect(JSON.parse(JSON.stringify(sent()))).not.toHaveProperty('use_meal_credit');
    expect(JSON.parse(JSON.stringify(sent()))).not.toHaveProperty('meal_credit_shown');
  });
});

describe('a dish under its own minimum or notice', () => {
  it.each([
    [{ error: 'below_min_qty', item_id: 'a', min_qty: 5 }, 'Pad Thai: Order at least 5 of this dish.'],
    [{ error: 'needs_lead_time', item_id: 'a', lead_hours: 24 }, "Pad Thai: This dish needs 24 hours' notice."],
  ])('%o names the dish and keeps the cart', async (refusal, sentence) => {
    mocks.placeOrder.mockRejectedValueOnce(new Error(`place_order_failed:409:${JSON.stringify(refusal)}`));
    await show();
    await press(submit());
    expect(document.body.textContent).toContain(sentence);
    expect(getCartStore('b').getState().lines).toHaveLength(1);
  });
});

describe('checkout page', () => {
  const creditProp = async () => {
    const page = await CheckoutPage({ params: Promise.resolve({ restaurant: 'x', branch: 'y' }) });
    const [, view] = (page.props as { children: React.ReactElement<{ mealCreditAvailable: number }>[] }).children;
    return view!.props.mealCreditAvailable;
  };

  it('reads the credit only where meal plans are on', async () => {
    mocks.status.features = { saved_cards: true };
    expect(await creditProp()).toBe(0);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.status.features = { meal_plans: true };
    expect(await creditProp()).toBe(12.34);
    expect(mocks.rpc.mock.calls).toEqual([['my_meal_credit_available', { p_branch_id: 'b' }]]);
  });

  it('a failed read is no credit', async () => {
    mocks.status.features = { meal_plans: true };
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    expect(await creditProp()).toBe(0);
  });
});
