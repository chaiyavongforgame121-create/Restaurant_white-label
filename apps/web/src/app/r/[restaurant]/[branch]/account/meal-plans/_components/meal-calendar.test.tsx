import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MotionGlobalConfig } from 'framer-motion';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import menu from '../../../../../../../../messages/en/menu.json';
import common from '../../../../../../../../messages/en/common.json';
import mealPlans from '../../../../../../../../messages/en/mealPlans.json';
import type { MySubscription } from '../../../meal-plans/_components/meal-plans-model';
import { MealCalendar } from './meal-calendar';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ rpc }) }));

// The clock is real here, so the plan is laid around it: one day with the kitchen, one still open.
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const date = (hours: number) => at(hours).slice(0, 10);
const items = [{ menu_item_id: 'a', name: 'Pad Thai' }];
const dish = { image_url: null, calories: 520, protein_g: 30, carbs_g: 60, fat_g: 12, sodium_mg: null, sugar_g: null, allergens: ['peanut'], dietary_tags: null };

const sub = (): MySubscription => ({
  id: 's', branch_id: 'b', status: 'active', timezone: 'UTC', term_start: date(0), term_end: date(96), term_amounts: { days: 2, total: 26.82 },
  delivery_address: null, delivery_fee_per_day: 0, auto_renew: true, card_ready: true, saved_cards: true, refund_ok: false,
  remaining: { days: 1, amount: 13.41 },
  plan: {
    id: 'p', name: 'Lunches', description: null, image_url: null, kind: 'choose', meal_price: 12.5, days_per_cycle: 2, weekdays: [0, 1, 2, 3, 4, 5, 6],
    term_cycles: 1, service_time: '11:30:00', channel: 'pickup', delivery_fee_mode: 'included', max_members: 1, picks_per_meal: 1,
    allowed_item_ids: ['a', 'b'], default_menu: [{ day: 1, items: ['a'] }], deadline_mode: 'day_before_at', deadline_time: '18:00:00', deadline_hours: 24,
    allow_card_refund: false, auto_renew_allowed: true, pack_price: null, pack_credit: null, bonus_days: null,
  },
  members: [{ id: 'm', name: 'Ann', note: null }],
  days: [
    { id: 'd1', member_id: 'm', service_date: date(0), deadline_at: at(-24), items, status: 'ordered', amount: 13.41, order_id: 'o', order_number: 'A-7', order_status: 'confirmed' },
    { id: 'd2', member_id: 'm', service_date: date(72), deadline_at: at(48), items, status: 'scheduled', amount: 13.41, order_id: null, order_number: null, order_status: null },
  ],
  installments: [],
  dishes: [{ id: 'a', name: 'Pad Thai', ...dish }, { id: 'b', name: 'Green curry', ...dish }],
});

let root: Root;
const button = (text: string, last = false) => {
  const found = [...document.querySelectorAll('button')].filter((b) => b.textContent === text || b.getAttribute('aria-label')?.startsWith(text));
  const b = last ? found.at(-1) : found[0];
  if (!b) throw new Error(`no button ${text}`);
  return b;
};
const click = (el: HTMLElement) => act(async () => el.click());

const show = (over: Partial<MySubscription> = {}) =>
  act(async () =>
    root.render(
      // A missing or malformed message throws instead of printing its key.
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ mealPlans, menu, common }} onError={(e) => { throw e; }}>
        <MealCalendar base="/r/x/y" sub={{ ...sub(), ...over }} renderedAt={Date.now()} />
      </NextIntlClientProvider>,
    ),
  );

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  rpc.mockReset().mockResolvedValue({ data: { credited: 13.41 }, error: null });
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await show();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('MealCalendar', () => {
  it('says in words where each day stands, and offers changes on the open one only', () => {
    expect(document.body.textContent).toContain('Sent to the kitchen #A-7');
    expect(document.body.textContent).toContain('Change until');
    expect(document.body.textContent).toContain('520 kcal');
    expect(document.querySelectorAll('[aria-label^="Manage Ann"]')).toHaveLength(1);
  });

  it('skips a day only after the question, and reports what the server gave back', async () => {
    await click(button('Manage Ann'));
    // No card paid for it: credit is the only way back.
    expect(document.body.textContent).not.toContain('Skip and refund to card');
    await click(button('Skip and keep as credit'));
    expect(document.body.textContent).toContain('About $13.41 comes back to you');
    expect(rpc).not.toHaveBeenCalled();
    await click(button('Confirm'));
    expect(rpc.mock.calls).toEqual([['meal_day_skip', { p_day_id: 'd2', p_mode: 'credit' }]]);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('$13.41 was added to your meal credit.');
  });

  it('sends the dish picked for the day', async () => {
    await click(button('Manage Ann'));
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Dish 1"]')!;
    await act(async () => {
      select.value = 'b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(button('Change dish'));
    expect(rpc.mock.calls).toEqual([['meal_day_pick', { p_day_id: 'd2', p_items: ['b'] }]]);
  });

  it('names what cancelling gives back as the server counted it, days the page does not hold included', async () => {
    await show({ remaining: { days: 52, amount: 6973.2 } });
    await click(button('Cancel remaining days'));
    expect(document.body.textContent).toContain('52 days, $6,973.20 back as');
    expect(rpc).not.toHaveBeenCalled();
    await click(button('Cancel remaining days', true));
    expect(rpc.mock.calls).toEqual([['meal_plan_cancel', { p_subscription_id: 's', p_mode: 'credit' }]]);
    // The last cutoff passed.
    await show({ remaining: { days: 0, amount: 0 } });
    expect(document.body.textContent).not.toContain('Cancel remaining days');
  });

  it('turns auto-renew off in one click, with no question', async () => {
    await click(document.querySelector<HTMLElement>('[role="switch"]')!);
    expect(rpc.mock.calls).toEqual([['meal_plan_auto_renew', { p_subscription_id: 's', p_on: false, p_consent_version: '' }]]);
  });

  it('explains a refusal instead of showing its code', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'deadline_passed' } });
    await click(button('Pause plan'));
    await click(button('Pause plan', true));
    expect(rpc.mock.calls).toEqual([['meal_plan_pause', { p_subscription_id: 's' }]]);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('The cutoff for this day has passed.');
  });

  it('opens a credit pack that waits for its payment at the counter: it has no weekdays, days or people', async () => {
    const pack = { ...sub().plan, kind: 'credit_pack', meal_price: null, days_per_cycle: null, service_time: null, channel: null, default_menu: [], pack_price: 100, pack_credit: 110 } as const;
    await show({
      status: 'pending', auto_renew: false, card_ready: false, term_start: null, term_end: null, term_amounts: { days: 0, total: 100 },
      // save_meal_plan stores a pack's weekdays as null, whatever the shared type says.
      plan: { ...pack, weekdays: null as never, default_menu: [] }, members: [], days: [], dishes: [],
      installments: [{ seq: 1, kind: 'charge', amount: 100, due_at: at(168), status: 'link_sent' }],
    });
    expect(document.body.textContent).toContain('Pay $100.00, get $110.00 credit');
    expect(document.body.textContent).toContain('$100.00 · Pay at the restaurant.');
  });

  it('names no renewal date before the first payment: that date is a placeholder until then', async () => {
    const installments: MySubscription['installments'] = [
      { seq: 1, kind: 'charge', amount: 26.82, due_at: at(1), status: 'link_sent' },
      { seq: 2, kind: 'renewal', amount: 26.82, due_at: at(192), status: 'scheduled' },
    ];
    await show({ status: 'pending', term_start: null, term_end: null, days: [], installments });
    expect(document.body.textContent).toContain('Pay $26.82');
    expect(document.body.textContent).not.toContain('Renews');
    await show({ installments: installments.slice(1) });
    expect(document.body.textContent).toContain('Renews');
  });
});
