import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import menu from '../../../../../../../messages/en/menu.json';
import mealPlans from '../../../../../../../messages/en/mealPlans.json';
import orders from '../../../../../../../messages/en/orders.json';
import { PlanBuyView } from './plan-buy-view';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: mocks.replace }) }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke: mocks.invoke } }) }));

const plan: React.ComponentProps<typeof PlanBuyView>['plan'] = {
  id: 'p', name: 'Lunches', description: null, image_url: null, kind: 'fixed', meal_price: 12.5, days_per_cycle: 5, weekdays: [1, 2, 3, 4, 5],
  term_cycles: 1, service_time: '11:30:00', channel: 'delivery', delivery_fee_mode: 'per_day', max_members: 2, picks_per_meal: 1,
  allowed_item_ids: [], default_menu: [{ day: 1, items: ['a'] }], deadline_mode: 'day_before_at', deadline_time: '18:00:00', deadline_hours: 24,
  allow_card_refund: false, auto_renew_allowed: true, pack_price: null, pack_credit: null, bonus_days: null,
  dishes: [{ id: 'a', name: 'Pad Thai', image_url: null, calories: 520, protein_g: 30, carbs_g: 60, fat_g: 12, sodium_mg: null, sugar_g: null, allergens: ['peanut'], dietary_tags: ['spicy'] }],
};
const far = { id: 'far', label: 'Far', fee: 0, problem: 'out_of_range' as const };
const home = { id: 'home', label: 'Home', fee: 4.5, problem: null };

let root: Root;
const show = (props: Partial<React.ComponentProps<typeof PlanBuyView>> = {}) =>
  act(async () =>
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ mealPlans, menu, orders }} onError={(e) => { throw e; }}>
        <PlanBuyView base="/r/x/y" plan={plan} taxRate={0.0725} cardReady canAutoRenew addresses={[far, home]} firstMeal="2027-01-05" {...props} />
      </NextIntlClientProvider>,
    ),
  );
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.replace.mockReset();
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
