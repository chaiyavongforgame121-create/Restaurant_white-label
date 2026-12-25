// A Square account that exists only in here (docs/phase2/wave5-couriers-pos.md §4.5), so the demo can connect,
// import a menu and see a dish sold out without an account anywhere. pos-square.ts decides who may use it: a
// 'stub' connection of the demo restaurant, with POS_STUB=1.
//
// Its catalog is in Square's own shape and goes through the same code as a real one. It never changes.

import type { PosAdapter } from './pos-core.ts';

type Json = Record<string, unknown>;

export const STUB_LOCATION = 'STUB_LOCATION';
const DAY_MS = 86_400_000;
const money = (amount: number) => ({ amount, currency: 'USD' });

const variation = (id: string, name: string, cents: number, ordinal: number, soldOut: boolean): Json => ({
  type: 'ITEM_VARIATION',
  id,
  item_variation_data: {
    name,
    ordinal,
    pricing_type: 'FIXED_PRICING',
    price_money: money(cents),
    ...(soldOut && { location_overrides: [{ location_id: STUB_LOCATION, sold_out: true }] }),
  },
});

/** One price, or a price for each size. */
function item(id: string, name: string, description: string, category: string, price: number | [string, number][], o: { addOns?: boolean; soldOut?: boolean } = {}): Json {
  const sizes: [string, number][] = typeof price === 'number' ? [['Regular', price]] : price;
  return {
    type: 'ITEM',
    id: `STUB_${id}`,
    item_data: {
      name,
      description_plaintext: description,
      categories: [{ id: `STUB_${category}`, ordinal: 0 }],
      variations: sizes.map(([size, cents], i) => variation(`STUB_${id}_${i + 1}`, size, cents, i, o.soldOut === true)),
      ...(o.addOns && { modifier_list_info: [{ modifier_list_id: 'STUB_ADDONS', enabled: true }] }),
    },
  };
}
const category = (id: string, name: string): Json => ({ type: 'CATEGORY', id: `STUB_${id}`, category_data: { name } });
const addOn = (id: string, name: string, cents: number, ordinal: number): Json => ({
  type: 'MODIFIER',
  id: `STUB_${id}`,
  modifier_data: { name, ordinal, price_money: money(cents), modifier_list_id: 'STUB_ADDONS' },
});

const CATALOG: Json[] = [
  category('STARTERS', 'Starters'),
  category('MAINS', 'Mains'),
  category('SWEETS', 'Desserts and drinks'),
  {
    type: 'MODIFIER_LIST',
    id: 'STUB_ADDONS',
    modifier_list_data: {
      name: 'Add-ons',
      min_selected_modifiers: 0,
      max_selected_modifiers: 3,
      modifiers: [addOn('EGG', 'Fried egg', 200, 0), addOn('RICE', 'Extra rice', 150, 1), addOn('SHRIMP', 'Shrimp', 400, 2)],
    },
  },
  item('ROLLS', 'Crispy Spring Rolls', 'Four vegetable rolls with sweet chili sauce.', 'STARTERS', 695),
  item('TOMYUM', 'Tom Yum Soup', 'Hot and sour soup with mushrooms and lemongrass.', 'STARTERS', [['Cup', 650], ['Bowl', 1150]]),
  item('PADTHAI', 'Pad Thai', 'Rice noodles with egg, peanuts and tamarind.', 'MAINS', 1495, { addOns: true }),
  item('CURRY', 'Green Curry', 'Coconut curry with basil, served with rice.', 'MAINS', 1595, { addOns: true }),
  item('BASIL', 'Basil Fried Rice', 'Wok-fried rice with Thai basil and chili.', 'MAINS', 1395, { addOns: true }),
  item('SATAY', 'Chicken Satay', 'Grilled skewers with peanut sauce.', 'STARTERS', 995),
  item('MANGO', 'Mango Sticky Rice', 'Sweet coconut rice with fresh mango.', 'SWEETS', 850, { soldOut: true }),
  item('TEA', 'Thai Iced Tea', 'Strong tea with sweet milk.', 'SWEETS', [['Regular', 450], ['Large', 595]]),
];

/** `callbackUrl`: pos-connect's own callback, where Square would send the browser after its consent page. */
export function stubAdapter(nowMs: () => number, callbackUrl: string): PosAdapter {
  const tokens = () => Promise.resolve({
    access: 'stub', refresh: 'stub', expiresAt: new Date(nowMs() + 30 * DAY_MS).toISOString(), merchantId: 'STUB_MERCHANT',
  });
  return {
    provider: 'square',
    authorizeUrl: (state) => `${callbackUrl}?${new URLSearchParams({ code: 'stub', state })}`,
    exchangeCode: tokens,
    refresh: tokens,
    revoke: () => Promise.resolve(),
    listLocations: () => Promise.resolve([{ id: STUB_LOCATION, name: 'Demo Location', merchantName: 'Square test account' }]),
    listCatalog: () => Promise.resolve({ objects: structuredClone(CATALOG), latestTime: new Date(nowMs()).toISOString() }),
    pushOrder: ({ order }) => Promise.resolve({ externalId: `stub_${order.id}`, diffCents: 0 }),
    getOrder: () => Promise.resolve({ fulfillmentState: null }),
  };
}
