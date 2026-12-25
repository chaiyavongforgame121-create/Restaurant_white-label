// The order-pricing case table: what place-order must answer for a dish's option groups and picks,
// for a request line's options, for folding lines, and for the order's money. One table for every
// reader of these rules, so none can drift:
//   - ./order-pricing.test.ts (deno test) runs it against ./order-pricing.ts, the server;
//   - packages/shared/src/utils/order-pricing-parity.test.ts (vitest) runs it against the same file
//     and the clients' copies in packages/shared (modifiers.ts, money.ts).
// Expected values are written out by hand (the totals and line money were computed with the
// expressions place-order v11.14 used inline), never produced by the code under test.
//
// Imports nothing (Node and Deno both load it), so the engine's shapes are restated below; they
// match CoreGroup, PricedPick and SelectionRefusal in ./order-pricing.ts. Test data only: index.ts
// does not import it, so it is not part of the deployed function.

export interface CaseRule {
  target_group_id: string;
  effect: 'show' | 'limit';
  min_select: number | null;
  max_select: number | null;
}
export interface CaseOption {
  id: string;
  name: string;
  price_delta: number;
  max_quantity: number;
  rules: readonly CaseRule[];
}
export interface CaseGroup {
  id: string;
  name: string;
  source_group_id: string | null;
  kind: 'options' | 'size';
  selection_type: 'single' | 'multiple';
  is_required: boolean;
  min_select: number;
  max_select: number | null;
  free_quantity: number;
  options: readonly CaseOption[];
}
export interface CaseEntry {
  group_id: string;
  option_id: string;
  option_name: string;
  name: string;
  unit_price_delta: number;
  quantity: number;
  free_quantity: number;
  price_delta: number;
}
export interface CaseRefusal {
  group_id: string;
  option_id?: string;
  reason: 'below_min' | 'above_max' | 'over_max_quantity' | 'hidden_group';
}

export interface SelectionCase {
  name: string;
  /** The dish's groups in link order, active options in position order. */
  groups: readonly CaseGroup[];
  /** Option id -> units, in the order sent (the answer must not depend on it). */
  picks: ReadonlyArray<readonly [optionId: string, units: number]>;
  /** activeGroups(): [group id, effective min, effective max], size first, then link order. */
  active: ReadonlyArray<readonly [groupId: string, min: number, max: number]>;
  expect: { refusal: CaseRefusal } | { entries: readonly CaseEntry[]; delta: number };
}

// Builders. A group is multiple-choice, optional, 0..1 unless told otherwise (the database's defaults).
const opt = (id: string, name: string, price_delta: number, more: Partial<CaseOption> = {}): CaseOption => ({
  id,
  name,
  price_delta,
  max_quantity: 1,
  rules: [],
  ...more,
});
const grp = (id: string, name: string, options: readonly CaseOption[], more: Partial<CaseGroup> = {}): CaseGroup => ({
  id,
  name,
  source_group_id: null,
  kind: 'options',
  selection_type: 'multiple',
  is_required: false,
  min_select: 0,
  max_select: 1,
  free_quantity: 0,
  options,
  ...more,
});
const pickOne = { selection_type: 'single', is_required: true, min_select: 1, max_select: 1 } as const;
const show = (target: string): CaseRule => ({ target_group_id: target, effect: 'show', min_select: null, max_select: null });
const limit = (target: string, max: number, min: number | null = null): CaseRule => ({
  target_group_id: target,
  effect: 'limit',
  min_select: min,
  max_select: max,
});
/** An expected entry; `name` defaults to the option name (one unit). */
const e = (
  group_id: string,
  option_id: string,
  option_name: string,
  unit_price_delta: number,
  quantity: number,
  free_quantity: number,
  price_delta: number,
  name = option_name,
): CaseEntry => ({ group_id, option_id, option_name, name, unit_price_delta, quantity, free_quantity, price_delta });
const refuse = (group_id: string, reason: CaseRefusal['reason'], option_id?: string) => ({
  refusal: option_id ? { group_id, option_id, reason } : { group_id, reason },
});

// The owner's dishes.
const EXTRAS = grp('g-extras', 'Extras', [
  opt('o-egg', 'Fried egg', 1, { max_quantity: 2 }),
  opt('o-bacon', 'Bacon', 2),
], { max_select: 5 });

const SAUCES = grp('g-sauces', 'Sauces', [
  opt('o-ranch', 'Ranch', 0.5, { max_quantity: 3 }),
  opt('o-bbq', 'BBQ', 0.5, { max_quantity: 3 }),
  opt('o-honey', 'Honey mustard', 0.5, { max_quantity: 3 }),
], { max_select: 6, free_quantity: 2 });

const BURRITO = [
  grp('g-style', 'Style', [
    opt('o-bowl', 'Bowl', 0, { rules: [show('g-rice')] }),
    opt('o-burrito', 'Burrito', 1, { rules: [show('g-tortilla')] }),
  ], pickOne),
  grp('g-tortilla', 'Tortilla', [opt('o-flour', 'Flour', 0), opt('o-corn', 'Corn', 0)], pickOne),
  grp('g-rice', 'Rice', [opt('o-white', 'White rice', 0), opt('o-brown', 'Brown rice', 0.5)], pickOne),
];

// Size listed after Meats on the dish: still checked, and stored, first. A limit rule only lowers a
// group's own max (section 3.3: least), so Meats allows the most any size does (2) and Small lowers it.
const TRAY = [
  grp('g-meats', 'Meats', [opt('o-chicken', 'Chicken', 0), opt('o-beef', 'Beef', 1.5), opt('o-pork', 'Pork', 0)], {
    is_required: true,
    min_select: 1,
    max_select: 2,
  }),
  grp('g-size', 'Tray size', [
    opt('o-small', 'Small tray', 0, { rules: [limit('g-meats', 1)] }),
    opt('o-large', 'Large tray', 12, { rules: [limit('g-meats', 2)] }),
  ], { ...pickOne, kind: 'size' }),
];

const DEAL = [
  grp('g-deal', 'Deal', [
    opt('o-party', 'Party', 5, { rules: [limit('g-sides', 3, 3)] }),
    opt('o-lunch', 'Lunch', 2, { rules: [limit('g-sides', 2)] }),
  ], { max_select: 2 }),
  grp('g-sides', 'Sides', [opt('o-fries', 'Fries', 0), opt('o-salad', 'Salad', 0), opt('o-slaw', 'Slaw', 0)], {
    is_required: true,
    min_select: 1,
    max_select: 3,
  }),
];

// The rule names the library Tortilla; this dish shows its own copy of it.
const COPY = [
  grp('g-style', 'Style', [
    opt('o-bowl', 'Bowl', 0),
    opt('o-burrito', 'Burrito', 1, { rules: [show('g-lib-tortilla')] }),
  ], pickOne),
  grp('g-own-tortilla', 'Tortilla', [opt('o-own-flour', 'Flour', 0)], { ...pickOne, source_group_id: 'g-lib-tortilla' }),
];

const LOOP = [
  grp('g-a', 'A', [opt('o-a1', 'A1', 0, { rules: [show('g-b')] })], pickOne),
  grp('g-b', 'B', [opt('o-b1', 'B1', 0, { rules: [show('g-a')] })], pickOne),
  grp('g-c', 'Cutlery', [opt('o-fork', 'Fork', 0)]),
];

const CHAIN = [
  grp('g-a', 'Plate', [opt('o-a1', 'Combo plate', 3, { rules: [show('g-b')] })]),
  grp('g-b', 'Side', [opt('o-b1', 'Soup', 0, { rules: [show('g-c')] })]),
  grp('g-c', 'Soup base', [opt('o-c1', 'Clear', 0), opt('o-c2', 'Spicy', 0)], pickOne),
];

// The rules were made while Size was an ordinary group; the merchant then made it the size group.
// A rule aimed at a size group is ignored: Size stays shown, required and one pick.
const SIZE_TARGET = [
  grp('g-style', 'Style', [
    opt('o-plain', 'Plain', 0, { rules: [show('g-size')] }),
    opt('o-deluxe', 'Deluxe', 3, { rules: [limit('g-size', 0)] }),
  ]),
  grp('g-size', 'Size', [opt('o-small', 'Small', 0), opt('o-big', 'Big', 2)], { ...pickOne, kind: 'size' }),
];

export const ORDER_PRICING_CASES: readonly SelectionCase[] = [
  // 1. Legacy: no rules, one unit each: today's delta and today's names, in position order.
  {
    name: 'legacy: egg +1.00 and bacon +2.00 at one unit each',
    groups: [EXTRAS],
    picks: [['o-bacon', 1], ['o-egg', 1]],
    active: [['g-extras', 0, 5]],
    expect: { entries: [e('g-extras', 'o-egg', 'Fried egg', 1, 1, 0, 1), e('g-extras', 'o-bacon', 'Bacon', 2, 1, 0, 2)], delta: 3 },
  },
  // 2.
  {
    name: 'two fried eggs at 1.00: one entry, 2.00, "Fried egg ×2"',
    groups: [EXTRAS],
    picks: [['o-egg', 2]],
    active: [['g-extras', 0, 5]],
    expect: { entries: [e('g-extras', 'o-egg', 'Fried egg', 1, 2, 0, 2, 'Fried egg ×2')], delta: 2 },
  },
  // 3.
  {
    name: 'Ranch ×3 at 0.50 with 2 free: 0.50',
    groups: [SAUCES],
    picks: [['o-ranch', 3]],
    active: [['g-sauces', 0, 6]],
    expect: { entries: [e('g-sauces', 'o-ranch', 'Ranch', 0.5, 3, 2, 0.5, 'Ranch ×3')], delta: 0.5 },
  },
  // 4.
  {
    name: 'Ranch, BBQ, Honey at 0.50 with 2 free: the last in position is charged',
    groups: [SAUCES],
    picks: [['o-honey', 1], ['o-bbq', 1], ['o-ranch', 1]],
    active: [['g-sauces', 0, 6]],
    expect: {
      entries: [
        e('g-sauces', 'o-ranch', 'Ranch', 0.5, 1, 1, 0),
        e('g-sauces', 'o-bbq', 'BBQ', 0.5, 1, 1, 0),
        e('g-sauces', 'o-honey', 'Honey mustard', 0.5, 1, 0, 0.5),
      ],
      delta: 0.5,
    },
  },
  // 5.
  {
    name: 'Guac 2.00 and Cheese 1.00 with 1 free: the cheaper is free whatever its position',
    groups: [grp('g-top', 'Toppings', [opt('o-guac', 'Guac', 2), opt('o-cheese', 'Cheese', 1)], { max_select: 3, free_quantity: 1 })],
    picks: [['o-guac', 1], ['o-cheese', 1]],
    active: [['g-top', 0, 3]],
    expect: { entries: [e('g-top', 'o-guac', 'Guac', 2, 1, 0, 2), e('g-top', 'o-cheese', 'Cheese', 1, 1, 1, 0)], delta: 2 },
  },
  // 6.
  {
    name: 'a discount and a $0 option do not use the free pick',
    groups: [grp('g-top', 'Toppings', [
      opt('o-no-onion', 'No onion', -0.25),
      opt('o-ketchup', 'Ketchup', 0),
      opt('o-ranch', 'Ranch', 0.5),
    ], { max_select: 3, free_quantity: 1 })],
    picks: [['o-ranch', 1], ['o-ketchup', 1], ['o-no-onion', 1]],
    active: [['g-top', 0, 3]],
    expect: {
      entries: [
        e('g-top', 'o-no-onion', 'No onion', -0.25, 1, 0, -0.25),
        e('g-top', 'o-ketchup', 'Ketchup', 0, 1, 0, 0),
        e('g-top', 'o-ranch', 'Ranch', 0.5, 1, 1, 0),
      ],
      delta: -0.25,
    },
  },
  // 7.
  {
    name: 'Burrito shows Tortilla (required): nothing picked in it is below_min',
    groups: BURRITO,
    picks: [['o-burrito', 1]],
    active: [['g-style', 1, 1], ['g-tortilla', 1, 1]],
    expect: refuse('g-tortilla', 'below_min'),
  },
  {
    name: 'Burrito with a tortilla: Rice stays hidden and is not required',
    groups: BURRITO,
    picks: [['o-flour', 1], ['o-burrito', 1]],
    active: [['g-style', 1, 1], ['g-tortilla', 1, 1]],
    expect: { entries: [e('g-style', 'o-burrito', 'Burrito', 1, 1, 0, 1), e('g-tortilla', 'o-flour', 'Flour', 0, 1, 0, 0)], delta: 1 },
  },
  // 8.
  {
    name: 'Bowl: Tortilla hidden, its requirement not enforced',
    groups: BURRITO,
    picks: [['o-bowl', 1], ['o-white', 1]],
    active: [['g-style', 1, 1], ['g-rice', 1, 1]],
    expect: { entries: [e('g-style', 'o-bowl', 'Bowl', 0, 1, 0, 0), e('g-rice', 'o-white', 'White rice', 0, 1, 0, 0)], delta: 0 },
  },
  {
    name: 'Bowl with a tortilla sent: hidden_group',
    groups: BURRITO,
    picks: [['o-bowl', 1], ['o-white', 1], ['o-flour', 1]],
    active: [['g-style', 1, 1], ['g-rice', 1, 1]],
    expect: refuse('g-tortilla', 'hidden_group', 'o-flour'),
  },
  {
    name: 'nothing picked: only the visible Style is required',
    groups: BURRITO,
    picks: [],
    active: [['g-style', 1, 1]],
    expect: refuse('g-style', 'below_min'),
  },
  // 9.
  {
    name: 'Large tray (Meats max 2): two meats, size listed first',
    groups: TRAY,
    picks: [['o-beef', 1], ['o-chicken', 1], ['o-large', 1]],
    active: [['g-size', 1, 1], ['g-meats', 1, 2]],
    expect: {
      entries: [
        e('g-size', 'o-large', 'Large tray', 12, 1, 0, 12),
        e('g-meats', 'o-chicken', 'Chicken', 0, 1, 0, 0),
        e('g-meats', 'o-beef', 'Beef', 1.5, 1, 0, 1.5),
      ],
      delta: 13.5,
    },
  },
  {
    name: 'Small tray (Meats max 1): two meats are above_max',
    groups: TRAY,
    picks: [['o-small', 1], ['o-chicken', 1], ['o-beef', 1]],
    active: [['g-size', 1, 1], ['g-meats', 1, 1]],
    expect: refuse('g-meats', 'above_max'),
  },
  {
    name: 'no size and three meats: both fail, the size group first',
    groups: TRAY,
    picks: [['o-chicken', 1], ['o-beef', 1], ['o-pork', 1]],
    active: [['g-size', 1, 1], ['g-meats', 1, 2]],
    expect: refuse('g-size', 'below_min'),
  },
  {
    name: 'Large tray with three meats: above_max',
    groups: TRAY,
    picks: [['o-large', 1], ['o-chicken', 1], ['o-beef', 1], ['o-pork', 1]],
    active: [['g-size', 1, 1], ['g-meats', 1, 2]],
    expect: refuse('g-meats', 'above_max'),
  },
  // 10.
  {
    name: 'two limit rules: smallest max (2), largest min (3) clamped to 2: one side is below_min',
    groups: DEAL,
    picks: [['o-party', 1], ['o-lunch', 1], ['o-fries', 1]],
    active: [['g-deal', 0, 2], ['g-sides', 2, 2]],
    expect: refuse('g-sides', 'below_min'),
  },
  {
    name: 'two limit rules: two sides are right',
    groups: DEAL,
    picks: [['o-party', 1], ['o-lunch', 1], ['o-fries', 1], ['o-salad', 1]],
    active: [['g-deal', 0, 2], ['g-sides', 2, 2]],
    expect: {
      entries: [
        e('g-deal', 'o-party', 'Party', 5, 1, 0, 5),
        e('g-deal', 'o-lunch', 'Lunch', 2, 1, 0, 2),
        e('g-sides', 'o-fries', 'Fries', 0, 1, 0, 0),
        e('g-sides', 'o-salad', 'Salad', 0, 1, 0, 0),
      ],
      delta: 7,
    },
  },
  {
    name: 'two limit rules: three sides are above_max',
    groups: DEAL,
    picks: [['o-party', 1], ['o-lunch', 1], ['o-fries', 1], ['o-salad', 1], ['o-slaw', 1]],
    active: [['g-deal', 0, 2], ['g-sides', 2, 2]],
    expect: refuse('g-sides', 'above_max'),
  },
  {
    name: 'one limit rule raises min to 3: two sides are below_min',
    groups: DEAL,
    picks: [['o-party', 1], ['o-fries', 1], ['o-salad', 1]],
    active: [['g-deal', 0, 2], ['g-sides', 3, 3]],
    expect: refuse('g-sides', 'below_min'),
  },
  // 11.
  {
    name: 'a rule on the library group hides the dish’s copy until picked',
    groups: COPY,
    picks: [['o-bowl', 1]],
    active: [['g-style', 1, 1]],
    expect: { entries: [e('g-style', 'o-bowl', 'Bowl', 0, 1, 0, 0)], delta: 0 },
  },
  {
    name: 'a rule on the library group reveals the dish’s copy',
    groups: COPY,
    picks: [['o-burrito', 1]],
    active: [['g-style', 1, 1], ['g-own-tortilla', 1, 1]],
    expect: refuse('g-own-tortilla', 'below_min'),
  },
  // 12.
  {
    name: 'three eggs where max each is 2: over_max_quantity',
    groups: [EXTRAS],
    picks: [['o-egg', 3]],
    active: [['g-extras', 0, 5]],
    expect: refuse('g-extras', 'over_max_quantity', 'o-egg'),
  },
  // 13.
  {
    name: 'two options in a single group: above_max even where max_select says 2',
    groups: [grp('g-spice', 'Spice level', [opt('o-mild', 'Mild', 0), opt('o-hot', 'Hot', 0)], { selection_type: 'single', max_select: 2 })],
    picks: [['o-mild', 1], ['o-hot', 1]],
    active: [['g-spice', 0, 2]],
    expect: refuse('g-spice', 'above_max'),
  },
  // 14.
  {
    name: 'max_select null reads as 1: two picks are above_max',
    groups: [{ ...EXTRAS, max_select: null }],
    picks: [['o-egg', 1], ['o-bacon', 1]],
    active: [['g-extras', 0, 1]],
    expect: refuse('g-extras', 'above_max'),
  },
  {
    name: 'max_select null reads as 1: one pick is fine',
    groups: [{ ...EXTRAS, max_select: null }],
    picks: [['o-bacon', 1]],
    active: [['g-extras', 0, 1]],
    expect: { entries: [e('g-extras', 'o-bacon', 'Bacon', 2, 1, 0, 2)], delta: 2 },
  },
  // 15.
  {
    name: 'a required group and no options sent: below_min',
    groups: [grp('g-temp', 'Doneness', [opt('o-rare', 'Rare', 0), opt('o-medium', 'Medium', 0)], pickOne)],
    picks: [],
    active: [['g-temp', 1, 1]],
    expect: refuse('g-temp', 'below_min'),
  },
  // 16.
  {
    name: 'A and B reveal each other and nothing else does: both hidden, not required',
    groups: LOOP,
    picks: [],
    active: [['g-c', 0, 1]],
    expect: { entries: [], delta: 0 },
  },
  {
    name: 'a pick in a group of the loop: hidden_group',
    groups: LOOP,
    picks: [['o-a1', 1]],
    active: [['g-c', 0, 1]],
    expect: refuse('g-a', 'hidden_group', 'o-a1'),
  },
  // More edges.
  {
    name: 'a chain: a pick in a revealed group reveals the next',
    groups: CHAIN,
    picks: [['o-a1', 1]],
    active: [['g-a', 0, 1], ['g-b', 0, 1]],
    expect: { entries: [e('g-a', 'o-a1', 'Combo plate', 3, 1, 0, 3)], delta: 3 },
  },
  {
    name: 'a chain: the third level is required once revealed',
    groups: CHAIN,
    picks: [['o-a1', 1], ['o-b1', 1]],
    active: [['g-a', 0, 1], ['g-b', 0, 1], ['g-c', 1, 1]],
    expect: refuse('g-c', 'below_min'),
  },
  {
    name: 'a chain: a pick in a hidden group reveals nothing',
    groups: CHAIN,
    picks: [['o-b1', 1]],
    active: [['g-a', 0, 1]],
    expect: refuse('g-b', 'hidden_group', 'o-b1'),
  },
  {
    name: 'two show rules on one group: either reveals it',
    groups: [
      grp('g-style', 'Style', [
        opt('o-bowl', 'Bowl', 0, { rules: [show('g-rice')] }),
        opt('o-plate', 'Plate', 2, { rules: [show('g-rice')] }),
      ], pickOne),
      grp('g-rice', 'Rice', [opt('o-white', 'White rice', 0)], pickOne),
    ],
    picks: [['o-plate', 1], ['o-white', 1]],
    active: [['g-style', 1, 1], ['g-rice', 1, 1]],
    expect: { entries: [e('g-style', 'o-plate', 'Plate', 2, 1, 0, 2), e('g-rice', 'o-white', 'White rice', 0, 1, 0, 0)], delta: 2 },
  },
  {
    name: 'a rule aimed at a group not on this dish is ignored',
    groups: [grp('g-style', 'Style', [opt('o-burrito', 'Burrito', 1, { rules: [show('g-gone')] })], pickOne)],
    picks: [['o-burrito', 1]],
    active: [['g-style', 1, 1]],
    expect: { entries: [e('g-style', 'o-burrito', 'Burrito', 1, 1, 0, 1)], delta: 1 },
  },
  {
    name: 'max each reads as 1 in a single group',
    groups: [grp('g-spice', 'Spice level', [opt('o-mild', 'Mild', 0, { max_quantity: 3 })], { selection_type: 'single' })],
    picks: [['o-mild', 2]],
    active: [['g-spice', 0, 1]],
    expect: refuse('g-spice', 'over_max_quantity', 'o-mild'),
  },
  {
    name: 'max each reads as 1 in a size group, whatever its selection type says',
    groups: [grp('g-size', 'Size', [opt('o-big', 'Big', 2, { max_quantity: 3 })], {
      kind: 'size',
      is_required: true,
      min_select: 1,
      max_select: 1,
    })],
    picks: [['o-big', 2]],
    active: [['g-size', 1, 1]],
    expect: refuse('g-size', 'over_max_quantity', 'o-big'),
  },
  {
    name: 'a free pick in a single group: the one pick is free',
    groups: [grp('g-bread', 'Bread', [opt('o-naan', 'Garlic naan', 1.5), opt('o-roti', 'Roti', 1)], {
      selection_type: 'single',
      free_quantity: 1,
    })],
    picks: [['o-naan', 1]],
    active: [['g-bread', 0, 1]],
    expect: { entries: [e('g-bread', 'o-naan', 'Garlic naan', 1.5, 1, 1, 0)], delta: 0 },
  },
  {
    name: 'two free: both units of Ranch ×2 (0.50) are free before Guac (2.00)',
    groups: [grp('g-top', 'Toppings', [opt('o-ranch', 'Ranch', 0.5, { max_quantity: 3 }), opt('o-guac', 'Guac', 2)], {
      max_select: 5,
      free_quantity: 2,
    })],
    picks: [['o-guac', 1], ['o-ranch', 2]],
    active: [['g-top', 0, 5]],
    expect: {
      entries: [e('g-top', 'o-ranch', 'Ranch', 0.5, 2, 2, 0, 'Ranch ×2'), e('g-top', 'o-guac', 'Guac', 2, 1, 0, 2)],
      delta: 2,
    },
  },
  {
    name: 'two free split across picks: BBQ (0.50) free, one of Ranch ×3 (0.75) free',
    groups: [grp('g-sauces', 'Sauces', [opt('o-ranch', 'Ranch', 0.75, { max_quantity: 3 }), opt('o-bbq', 'BBQ', 0.5, { max_quantity: 3 })], {
      max_select: 6,
      free_quantity: 2,
    })],
    picks: [['o-ranch', 3], ['o-bbq', 1]],
    active: [['g-sauces', 0, 6]],
    expect: {
      entries: [e('g-sauces', 'o-ranch', 'Ranch', 0.75, 3, 1, 1.5, 'Ranch ×3'), e('g-sauces', 'o-bbq', 'BBQ', 0.5, 1, 1, 0)],
      delta: 1.5,
    },
  },
  {
    name: 'a discount at three units: -0.10 ×3 is -0.30',
    groups: [grp('g-drink', 'Drink', [opt('o-ice', 'Less ice', -0.1, { max_quantity: 3 })], { max_select: 3 })],
    picks: [['o-ice', 3]],
    active: [['g-drink', 0, 3]],
    expect: { entries: [e('g-drink', 'o-ice', 'Less ice', -0.1, 3, 0, -0.3, 'Less ice ×3')], delta: -0.3 },
  },
  {
    name: '0.10 + 0.20 is 0.30, not 0.30000000000000004',
    groups: [grp('g-extras', 'Extras', [opt('o-lime', 'Lime', 0.1), opt('o-chili', 'Chili', 0.2)], { max_select: 2 })],
    picks: [['o-chili', 1], ['o-lime', 1]],
    active: [['g-extras', 0, 2]],
    expect: { entries: [e('g-extras', 'o-lime', 'Lime', 0.1, 1, 0, 0.1), e('g-extras', 'o-chili', 'Chili', 0.2, 1, 0, 0.2)], delta: 0.3 },
  },
  // Rules aimed at a size group (wave-1 review).
  {
    name: 'a show rule aimed at a size group is ignored: Size is shown and required',
    groups: SIZE_TARGET,
    picks: [],
    active: [['g-size', 1, 1], ['g-style', 0, 1]],
    expect: refuse('g-size', 'below_min'),
  },
  {
    name: 'a limit rule aimed at a size group is ignored: Deluxe leaves Size at one pick',
    groups: SIZE_TARGET,
    picks: [['o-deluxe', 1], ['o-big', 1]],
    active: [['g-size', 1, 1], ['g-style', 0, 1]],
    expect: { entries: [e('g-size', 'o-big', 'Big', 2, 1, 0, 2), e('g-style', 'o-deluxe', 'Deluxe', 3, 1, 0, 3)], delta: 5 },
  },
  {
    name: 'a show rule aimed at the library group of a dish’s size copy is ignored',
    groups: [
      grp('g-style', 'Style', [opt('o-plain', 'Plain', 0, { rules: [show('g-lib-size')] })]),
      grp('g-own-size', 'Size', [opt('o-big', 'Big', 2)], { ...pickOne, kind: 'size', source_group_id: 'g-lib-size' }),
    ],
    picks: [['o-big', 1]],
    active: [['g-own-size', 1, 1], ['g-style', 0, 1]],
    expect: { entries: [e('g-own-size', 'o-big', 'Big', 2, 1, 0, 2)], delta: 2 },
  },
];

// ---------------------------------------------------------------------------------------------
// A request line's options (picksOf): the picks as [option id, units], or 'invalid' (400).

export const PICKS_OF_CASES: ReadonlyArray<{
  name: string;
  line: { modifier_selections?: unknown; modifier_option_ids?: unknown };
  expect: ReadonlyArray<readonly [string, number]> | 'invalid';
}> = [
  { name: 'no options', line: {}, expect: [] },
  { name: 'legacy ids, one unit each, a repeat counted once', line: { modifier_option_ids: ['a', 'b', 'a'] }, expect: [['a', 1], ['b', 1]] },
  { name: 'legacy ids null', line: { modifier_option_ids: null }, expect: [] },
  { name: 'legacy ids as a string', line: { modifier_option_ids: 'a' }, expect: 'invalid' },
  { name: 'legacy id not a string', line: { modifier_option_ids: ['a', 7] }, expect: 'invalid' },
  { name: 'legacy id empty', line: { modifier_option_ids: [''] }, expect: 'invalid' },
  { name: 'selections', line: { modifier_selections: [{ option_id: 'a', quantity: 2 }, { option_id: 'b', quantity: 1 }] }, expect: [['a', 2], ['b', 1]] },
  { name: 'selections win over ids', line: { modifier_selections: [{ option_id: 'b', quantity: 3 }], modifier_option_ids: ['a'] }, expect: [['b', 3]] },
  { name: 'empty selections win over ids', line: { modifier_selections: [], modifier_option_ids: ['a'] }, expect: [] },
  { name: 'null selections fall back to ids', line: { modifier_selections: null, modifier_option_ids: ['a'] }, expect: [['a', 1]] },
  { name: 'selections not an array', line: { modifier_selections: { option_id: 'a', quantity: 1 } }, expect: 'invalid' },
  { name: 'a selection that is a string', line: { modifier_selections: ['a'] }, expect: 'invalid' },
  { name: 'a selection that is null', line: { modifier_selections: [null] }, expect: 'invalid' },
  { name: 'a selection that is an array', line: { modifier_selections: [['a', 1]] }, expect: 'invalid' },
  { name: 'option_id empty', line: { modifier_selections: [{ option_id: '', quantity: 1 }] }, expect: 'invalid' },
  { name: 'option_id a number', line: { modifier_selections: [{ option_id: 5, quantity: 1 }] }, expect: 'invalid' },
  { name: 'quantity 0', line: { modifier_selections: [{ option_id: 'a', quantity: 0 }] }, expect: 'invalid' },
  { name: 'quantity 21', line: { modifier_selections: [{ option_id: 'a', quantity: 21 }] }, expect: 'invalid' },
  { name: 'quantity 20', line: { modifier_selections: [{ option_id: 'a', quantity: 20 }] }, expect: [['a', 20]] },
  { name: 'quantity 1.5', line: { modifier_selections: [{ option_id: 'a', quantity: 1.5 }] }, expect: 'invalid' },
  { name: 'quantity as text', line: { modifier_selections: [{ option_id: 'a', quantity: '2' }] }, expect: 'invalid' },
  { name: 'quantity missing', line: { modifier_selections: [{ option_id: 'a' }] }, expect: 'invalid' },
  { name: 'one option twice', line: { modifier_selections: [{ option_id: 'a', quantity: 1 }, { option_id: 'a', quantity: 1 }] }, expect: 'invalid' },
];

// ---------------------------------------------------------------------------------------------
// One line per selection (consolidateLines). `keys` are the folded dish lines' keys (lineKey).

interface CaseItemLine {
  menu_item_id: string;
  quantity: number;
  notes?: string;
  modifier_option_ids?: string[];
  modifier_selections?: Array<{ option_id: string; quantity: number }>;
  group_participant_id?: string;
  recipient_name?: string;
}
interface CaseComboLine {
  combo_id: string;
  quantity: number;
  notes?: string;
  group_participant_id?: string;
  recipient_name?: string;
}

export const CONSOLIDATION_CASES: ReadonlyArray<{
  name: string;
  items: readonly CaseItemLine[];
  combos: readonly CaseComboLine[];
  expect: { items: readonly CaseItemLine[]; combos: readonly CaseComboLine[]; keys: readonly string[] };
}> = [
  {
    name: 'legacy: options in any order, a repeated id, a padded note: one line',
    items: [
      { menu_item_id: 'd1', quantity: 2, notes: ' no ice ', modifier_option_ids: ['o-b', 'o-a'] },
      { menu_item_id: 'd1', quantity: 3, notes: 'no ice', modifier_option_ids: ['o-a', 'o-b', 'o-a'] },
    ],
    combos: [],
    expect: {
      items: [{
        menu_item_id: 'd1',
        quantity: 5,
        notes: 'no ice',
        modifier_option_ids: ['o-b', 'o-a'],
        modifier_selections: [{ option_id: 'o-b', quantity: 1 }, { option_id: 'o-a', quantity: 1 }],
      }],
      combos: [],
      keys: ['d1|o-a,o-b|no ice'],
    },
  },
  {
    name: 'legacy: a blank note is no note, no options is a key too',
    items: [{ menu_item_id: 'd1', quantity: 1, notes: '   ' }, { menu_item_id: 'd1', quantity: 1 }],
    combos: [],
    expect: { items: [{ menu_item_id: 'd1', quantity: 2, modifier_option_ids: [], modifier_selections: [] }], combos: [], keys: ['d1||'] },
  },
  {
    name: 'egg ×1 by ids and by selections fold into one line; egg ×2 stays apart',
    items: [
      { menu_item_id: 'd1', quantity: 1, modifier_option_ids: ['o-egg'] },
      { menu_item_id: 'd1', quantity: 2, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 1 }] },
      { menu_item_id: 'd1', quantity: 1, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 2 }] },
    ],
    combos: [],
    expect: {
      items: [
        { menu_item_id: 'd1', quantity: 3, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 1 }] },
        { menu_item_id: 'd1', quantity: 1, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 2 }] },
      ],
      combos: [],
      keys: ['d1|o-egg|', 'd1|o-egg*2|'],
    },
  },
  {
    name: 'empty selections win over ids',
    items: [{ menu_item_id: 'd1', quantity: 1, modifier_option_ids: ['o-egg'], modifier_selections: [] }],
    combos: [],
    expect: { items: [{ menu_item_id: 'd1', quantity: 1, modifier_option_ids: [], modifier_selections: [] }], combos: [], keys: ['d1||'] },
  },
  {
    name: 'units in any order: same picks, same line',
    items: [
      { menu_item_id: 'd1', quantity: 1, modifier_selections: [{ option_id: 'o-b', quantity: 3 }, { option_id: 'o-a', quantity: 1 }] },
      { menu_item_id: 'd1', quantity: 1, modifier_selections: [{ option_id: 'o-a', quantity: 1 }, { option_id: 'o-b', quantity: 3 }] },
    ],
    combos: [],
    expect: {
      items: [{
        menu_item_id: 'd1',
        quantity: 2,
        modifier_option_ids: ['o-b', 'o-a'],
        modifier_selections: [{ option_id: 'o-b', quantity: 3 }, { option_id: 'o-a', quantity: 1 }],
      }],
      combos: [],
      keys: ['d1|o-a,o-b*3|'],
    },
  },
  {
    name: 'other dishes and notes stay apart; the first line keeps its place; combos fold by note',
    items: [
      { menu_item_id: 'd2', quantity: 1 },
      { menu_item_id: 'd1', quantity: 1 },
      { menu_item_id: 'd2', quantity: 2, notes: 'x' },
      { menu_item_id: 'd2', quantity: 4 },
    ],
    combos: [{ combo_id: 'c1', quantity: 1, notes: ' ' }, { combo_id: 'c2', quantity: 1, notes: 'extra napkins' }, { combo_id: 'c1', quantity: 2 }],
    expect: {
      items: [
        { menu_item_id: 'd2', quantity: 5, modifier_option_ids: [], modifier_selections: [] },
        { menu_item_id: 'd1', quantity: 1, modifier_option_ids: [], modifier_selections: [] },
        { menu_item_id: 'd2', quantity: 2, notes: 'x', modifier_option_ids: [], modifier_selections: [] },
      ],
      combos: [{ combo_id: 'c1', quantity: 3 }, { combo_id: 'c2', quantity: 1, notes: 'extra napkins' }],
      keys: ['d2||', 'd1||', 'd2||x'],
    },
  },
];

// Group orders (place-order v12.2, internal mode only): the person is part of the selection. Server
// only: the clients never send group fields, so the parity test does not run these.
const ANN = { group_participant_id: 'p-ann', recipient_name: 'Ann' };
const BO = { group_participant_id: 'p-bo', recipient_name: 'Bo' };

export const GROUP_CONSOLIDATION_CASES: typeof CONSOLIDATION_CASES = [
  {
    name: 'group: two people’s equal lines stay apart',
    items: [{ menu_item_id: 'd1', quantity: 1, ...ANN }, { menu_item_id: 'd1', quantity: 1, ...BO }],
    combos: [{ combo_id: 'c1', quantity: 1, ...ANN }, { combo_id: 'c1', quantity: 2, ...BO }],
    expect: {
      items: [
        { menu_item_id: 'd1', quantity: 1, modifier_option_ids: [], modifier_selections: [], ...ANN },
        { menu_item_id: 'd1', quantity: 1, modifier_option_ids: [], modifier_selections: [], ...BO },
      ],
      combos: [{ combo_id: 'c1', quantity: 1, ...ANN }, { combo_id: 'c1', quantity: 2, ...BO }],
      keys: ['d1||', 'd1||'],
    },
  },
  {
    name: 'group: one person’s equal lines merge and keep the person',
    items: [
      { menu_item_id: 'd1', quantity: 1, modifier_selections: [{ option_id: 'o-egg', quantity: 1 }], ...ANN },
      { menu_item_id: 'd1', quantity: 2, modifier_option_ids: ['o-egg'], ...ANN },
      { menu_item_id: 'd1', quantity: 4, modifier_option_ids: ['o-egg'] },
    ],
    combos: [{ combo_id: 'c1', quantity: 1, notes: ' ', ...ANN }, { combo_id: 'c1', quantity: 2, ...ANN }],
    expect: {
      items: [
        { menu_item_id: 'd1', quantity: 3, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 1 }], ...ANN },
        { menu_item_id: 'd1', quantity: 4, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 1 }] },
      ],
      combos: [{ combo_id: 'c1', quantity: 3, ...ANN }],
      keys: ['d1|o-egg|', 'd1|o-egg|'],
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Line money: [unit, modDelta, quantity, lineTotal]; [n, unitPrice4]; [amounts, sumMoney].

export const LINE_TOTAL_CASES: ReadonlyArray<readonly [unit: number, modDelta: number, quantity: number, total: number]> = [
  [7.995, 0, 7, 55.97], // half of SET A's 15.99: never rounded to 8.00 first
  [8, 0, 7, 56],
  [10, 0.1 + 0.2, 3, 30.9],
  [4.995, 0, 1, 5],
  [1.0049, 0, 1, 1],
  [0.125, 0, 1, 0.13],
  [2.675, 0, 1, 2.68],
  [12.5, -0.25, 2, 24.5],
  [7.995, 0.5, 3, 25.49],
  [3.3333, 0.33, 3, 10.99],
  [0, 0, 1, 0],
  [19.99, 1.15, 99, 2092.86],
];

export const UNIT_PRICE_CASES: ReadonlyArray<readonly [n: number, unit4: number]> = [
  [7.995, 7.995],
  [15.99 / 2, 7.995],
  [1 / 3, 0.3333],
  [2 / 3, 0.6667],
  [-0.00005, -0.0001],
  [1.00005, 1.0001],
  [2.675, 2.675],
];

export const SUM_MONEY_CASES: ReadonlyArray<readonly [amounts: readonly number[], sum: number]> = [
  [[0.1, 0.2], 0.3],
  [[55.97, 0.03], 56],
  [[], 0],
  [[1.15, 1.15, 1.15], 3.45],
];

// ---------------------------------------------------------------------------------------------
// The order's money, in index.ts's order: staff discount, card fee, tax, gift card, total.

export const TOTALS_CASES: ReadonlyArray<{
  name: string;
  input: {
    subtotal: number;
    staffPercent: number;
    isCard: boolean;
    serviceFeePercent: number;
    loyaltyOff: number;
    promoOff: number;
    taxRate: number;
    deliveryFee: number;
    tip: number;
    /** null: no gift card on the order. */
    giftBalance: number | null;
  };
  expect: {
    staffDiscount: number;
    serviceFee: number;
    taxableBase: number;
    tax: number;
    discountAmount: number;
    giftCardCredit: number;
    total: number;
  };
}> = [
  {
    name: 'staff 10% of 23.50, card fee 3%, tax 8.875%, gift card 5.00',
    input: { subtotal: 23.5, staffPercent: 10, isCard: true, serviceFeePercent: 3, loyaltyOff: 0, promoOff: 0, taxRate: 0.08875, deliveryFee: 0, tip: 0, giftBalance: 5 },
    expect: { staffDiscount: 2.35, serviceFee: 0.63, taxableBase: 21.15, tax: 1.88, discountAmount: 2.35, giftCardCredit: 5, total: 18.66 },
  },
  {
    name: 'delivery with a promo, a reward and a tip, by card',
    input: { subtotal: 41.37, staffPercent: 0, isCard: true, serviceFeePercent: 3, loyaltyOff: 3.5, promoOff: 5, taxRate: 0.0725, deliveryFee: 3.99, tip: 4, giftBalance: null },
    expect: { staffDiscount: 0, serviceFee: 1.24, taxableBase: 32.87, tax: 2.38, discountAmount: 8.5, giftCardCredit: 0, total: 44.48 },
  },
  {
    name: 'cash pays no card fee',
    input: { subtotal: 41.37, staffPercent: 0, isCard: false, serviceFeePercent: 3, loyaltyOff: 0, promoOff: 0, taxRate: 0.0725, deliveryFee: 3.99, tip: 0, giftBalance: null },
    expect: { staffDiscount: 0, serviceFee: 0, taxableBase: 41.37, tax: 3, discountAmount: 0, giftCardCredit: 0, total: 48.36 },
  },
  {
    name: 'a 100% till discount leaves the tip',
    input: { subtotal: 18.75, staffPercent: 100, isCard: true, serviceFeePercent: 3, loyaltyOff: 0, promoOff: 0, taxRate: 0.08875, deliveryFee: 0, tip: 2, giftBalance: null },
    expect: { staffDiscount: 18.75, serviceFee: 0, taxableBase: 0, tax: 0, discountAmount: 18.75, giftCardCredit: 0, total: 2 },
  },
  {
    name: 'a gift card covers the food, not the delivery, fee or tax',
    input: { subtotal: 12.4, staffPercent: 0, isCard: true, serviceFeePercent: 2.5, loyaltyOff: 0, promoOff: 0, taxRate: 0.1, deliveryFee: 3.99, tip: 0, giftBalance: 50 },
    expect: { staffDiscount: 0, serviceFee: 0.31, taxableBase: 12.4, tax: 1.24, discountAmount: 0, giftCardCredit: 12.4, total: 5.54 },
  },
  {
    name: 'discounts above the food: the base stops at 0, the card fee is on the food',
    input: { subtotal: 10, staffPercent: 0, isCard: true, serviceFeePercent: 3, loyaltyOff: 5, promoOff: 8, taxRate: 0.07, deliveryFee: 0, tip: 0, giftBalance: null },
    expect: { staffDiscount: 0, serviceFee: 0.3, taxableBase: 0, tax: 0, discountAmount: 13, giftCardCredit: 0, total: 0.3 },
  },
  {
    name: 'staff 33% of 0.10',
    input: { subtotal: 0.1, staffPercent: 33, isCard: true, serviceFeePercent: 3, loyaltyOff: 0, promoOff: 0, taxRate: 0.0825, deliveryFee: 0, tip: 0, giftBalance: null },
    expect: { staffDiscount: 0.03, serviceFee: 0, taxableBase: 0.07, tax: 0.01, discountAmount: 0.03, giftCardCredit: 0, total: 0.08 },
  },
  {
    name: 'staff 12.5% of 99.99, card fee 2.9%, tip 7.50',
    input: { subtotal: 99.99, staffPercent: 12.5, isCard: true, serviceFeePercent: 2.9, loyaltyOff: 0, promoOff: 0, taxRate: 0.06625, deliveryFee: 0, tip: 7.5, giftBalance: null },
    expect: { staffDiscount: 12.5, serviceFee: 2.54, taxableBase: 87.49, tax: 5.8, discountAmount: 12.5, giftCardCredit: 0, total: 103.33 },
  },
];

// ---------------------------------------------------------------------------------------------
// Group split payments (place-order v12.3, internal group mode only). Server only: the clients
// never send these fields, so the parity test does not run them.

// Bodies as each place-order version's callers send them. None before v12.3 carries
// payment_plan or group_tip_percent, so every one of them takes the old path (plan null).
const V11_CARD = {
  branch_id: 'b1',
  channel: 'pickup',
  customer_name: 'Ann',
  customer_phone: '+16265550100',
  payment_method: 'card',
  tip_amount: 3,
  items: [{ menu_item_id: 'd1', quantity: 2, modifier_option_ids: ['o-egg'] }],
};
const V12_0_CASH = {
  ...V11_CARD,
  payment_method: 'cash',
  tip_amount: undefined,
  items: [{ menu_item_id: 'd1', quantity: 1, modifier_option_ids: ['o-egg'], modifier_selections: [{ option_id: 'o-egg', quantity: 2 }] }],
  combos: [{ combo_id: 'c1', quantity: 1 }],
};
const V12_1_CARD = { ...V11_CARD, customer_locale: 'th', marketing_click_id: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f' };
const V12_2_GROUP = {
  branch_id: 'b1',
  channel: 'pickup',
  source: 'web',
  customer_name: 'Ann',
  customer_phone: '+16265550100',
  payment_method: 'cash',
  scheduled_for: '2026-12-24T19:00:00Z',
  items: [{ menu_item_id: 'd1', quantity: 1, modifier_selections: [], ...ANN }],
  combos: [{ combo_id: 'c1', quantity: 2, ...BO }],
  group_order_id: 'g1',
  group_round_id: 'r1',
  acting_user_id: 'u1',
};
const SPLIT = { ...V12_2_GROUP, payment_method: 'card', payment_plan: 'split', group_tip_percent: 15 };

export const SPLIT_PLAN_CASES: ReadonlyArray<{
  name: string;
  body: Readonly<Record<string, unknown>>;
  /** The caller signed with the service-role key (group-orders). */
  internal: boolean;
  expect: { plan: { tipPercent: number } | null } | { refused: string };
}> = [
  { name: 'v11 storefront card order with a tip', body: V11_CARD, internal: false, expect: { plan: null } },
  { name: 'v12.0 selections and a combo, cash', body: V12_0_CASH, internal: false, expect: { plan: null } },
  { name: 'v12.1 language and tracked click', body: V12_1_CARD, internal: false, expect: { plan: null } },
  { name: 'a till card sale', body: { ...V11_CARD, source: 'counter', discount_percent: 10 }, internal: false, expect: { plan: null } },
  { name: 'v12.2 group round, cash', body: V12_2_GROUP, internal: true, expect: { plan: null } },
  { name: 'v12.2 group round with a tip_amount', body: { ...V12_2_GROUP, tip_amount: 4 }, internal: true, expect: { plan: null } },
  { name: 'both fields sent as null', body: { ...V12_2_GROUP, payment_plan: null, group_tip_percent: null }, internal: true, expect: { plan: null } },
  { name: 'split: a card group, 15% tip', body: SPLIT, internal: true, expect: { plan: { tipPercent: 15 } } },
  { name: 'split with no tip percent tips nothing', body: { ...SPLIT, group_tip_percent: undefined }, internal: true, expect: { plan: { tipPercent: 0 } } },
  { name: 'split at the 30% ceiling', body: { ...SPLIT, group_tip_percent: 30 }, internal: true, expect: { plan: { tipPercent: 30 } } },
  { name: 'split from a diner (no service-role key)', body: SPLIT, internal: false, expect: { refused: 'payment_plan' } },
  { name: 'a diner sends a tip percent alone', body: { ...V11_CARD, group_tip_percent: 10 }, internal: false, expect: { refused: 'payment_plan' } },
  { name: 'a tip percent without a plan', body: { ...V12_2_GROUP, group_tip_percent: 10 }, internal: true, expect: { refused: 'payment_plan' } },
  { name: 'another plan', body: { ...SPLIT, payment_plan: 'schedule' }, internal: true, expect: { refused: 'payment_plan' } },
  { name: 'split paid in cash', body: { ...SPLIT, payment_method: 'cash' }, internal: true, expect: { refused: 'payment_method' } },
  { name: 'split by transfer', body: { ...SPLIT, payment_method: 'transfer' }, internal: true, expect: { refused: 'payment_method' } },
  { name: 'tip above 30%', body: { ...SPLIT, group_tip_percent: 31 }, internal: true, expect: { refused: 'group_tip_percent' } },
  { name: 'negative tip', body: { ...SPLIT, group_tip_percent: -1 }, internal: true, expect: { refused: 'group_tip_percent' } },
  { name: 'fractional tip', body: { ...SPLIT, group_tip_percent: 12.5 }, internal: true, expect: { refused: 'group_tip_percent' } },
  { name: 'tip as text', body: { ...SPLIT, group_tip_percent: '15' }, internal: true, expect: { refused: 'group_tip_percent' } },
  {
    name: 'a dish line naming nobody',
    body: { ...SPLIT, items: [...SPLIT.items, { menu_item_id: 'd2', quantity: 1 }] },
    internal: true,
    expect: { refused: 'group_participant_id' },
  },
  {
    name: 'a combo naming nobody',
    body: { ...SPLIT, combos: [{ combo_id: 'c1', quantity: 1, recipient_name: 'Bo' }] },
    internal: true,
    expect: { refused: 'group_participant_id' },
  },
];

// Whom a body bills (corporatePlanOf, v12.5): plan null for every body before it.
const V12_4_CREDIT = { ...V12_1_CARD, use_meal_credit: true, meal_credit_shown: 5 };
const caseId = (c: string) => `${c.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const [ACCOUNT, DEPARTMENT, OFFICE] = [caseId('1'), caseId('2'), caseId('3')] as const;
const COMPANY = { ...V11_CARD, corporate: { account_id: ACCOUNT } };
const COMPANY_GROUP = { ...V12_2_GROUP, corporate: { account_id: ACCOUNT, department_id: DEPARTMENT, kind: 'group' } };
const ORDER_PLAN = { kind: 'order', accountId: ACCOUNT, departmentId: null, officeId: null } as const;
export const CORPORATE_PLAN_CASES: ReadonlyArray<{
  name: string;
  body: Readonly<Record<string, unknown>>;
  /** The caller signed with the service-role key (group-orders). */
  internal: boolean;
  expect: { plan: { kind: 'order' | 'group'; accountId: string; departmentId: string | null; officeId: string | null } | null } | { refused: string };
}> = [
  { name: 'v11 card', body: V11_CARD, internal: false, expect: { plan: null } },
  { name: 'v12.0 cash', body: V12_0_CASH, internal: false, expect: { plan: null } },
  { name: 'v12.1 card', body: V12_1_CARD, internal: false, expect: { plan: null } },
  { name: 'v12.2 group round', body: V12_2_GROUP, internal: true, expect: { plan: null } },
  { name: 'v12.3 split round', body: SPLIT, internal: true, expect: { plan: null } },
  { name: 'v12.4 meal credit', body: V12_4_CREDIT, internal: false, expect: { plan: null } },
  { name: 'a till sale', body: { ...V11_CARD, source: 'counter' }, internal: false, expect: { plan: null } },
  { name: 'corporate sent as null', body: { ...V11_CARD, corporate: null }, internal: false, expect: { plan: null } },
  { name: 'a pickup on the company', body: COMPANY, internal: false, expect: { plan: ORDER_PLAN } },
  { name: 'ids sent as null', body: { ...COMPANY, corporate: { account_id: ACCOUNT, department_id: null, office_id: null } }, internal: false, expect: { plan: ORDER_PLAN } },
  {
    name: 'a delivery to an office, for a department',
    body: { ...COMPANY, channel: 'delivery', corporate: { account_id: ACCOUNT, department_id: DEPARTMENT, office_id: OFFICE } },
    internal: false,
    expect: { plan: { ...ORDER_PLAN, departmentId: DEPARTMENT, officeId: OFFICE } },
  },
  { name: 'a pickup has no office', body: { ...COMPANY, corporate: { account_id: ACCOUNT, office_id: OFFICE } }, internal: false, expect: { plan: ORDER_PLAN } },
  { name: 'a promo code may go with it', body: { ...COMPANY, promo_code: 'SAVE' }, internal: false, expect: { plan: ORDER_PLAN } },
  { name: 'a group on the company', body: COMPANY_GROUP, internal: true, expect: { plan: { ...ORDER_PLAN, kind: 'group', departmentId: DEPARTMENT } } },
  { name: 'a diner says group', body: { ...COMPANY, corporate: COMPANY_GROUP.corporate }, internal: false, expect: { refused: 'kind' } },
  { name: "a group spends nobody's allowance", body: { ...COMPANY_GROUP, corporate: { account_id: ACCOUNT } }, internal: true, expect: { refused: 'kind' } },
  { name: 'another kind', body: { ...COMPANY, corporate: { account_id: ACCOUNT, kind: 'catering' } }, internal: false, expect: { refused: 'kind' } },
  { name: 'a group paid by card holds', body: { ...SPLIT, corporate: COMPANY_GROUP.corporate }, internal: true, expect: { refused: 'payment_plan' } },
  { name: 'not an object', body: { ...COMPANY, corporate: ACCOUNT }, internal: false, expect: { refused: 'corporate' } },
  { name: 'no account', body: { ...COMPANY, corporate: {} }, internal: false, expect: { refused: 'account_id' } },
  { name: 'a bad account id', body: { ...COMPANY, corporate: { account_id: 'acme' } }, internal: false, expect: { refused: 'account_id' } },
  { name: 'a bad department id', body: { ...COMPANY, corporate: { account_id: ACCOUNT, department_id: '' } }, internal: false, expect: { refused: 'department_id' } },
  { name: 'a bad office id', body: { ...COMPANY, corporate: { account_id: ACCOUNT, office_id: 7 } }, internal: false, expect: { refused: 'office_id' } },
  ...['counter', 'pos'].map((source) => ({ name: `from the ${source}`, body: { ...COMPANY, source }, internal: false, expect: { refused: 'source' } })),
  ...['dine_in', 'qr_ordering'].map((channel) => ({ name: `on ${channel}`, body: { ...COMPANY, channel }, internal: false, expect: { refused: 'channel' } })),
  ...Object.entries({ reward_id: 'r1', gift_card_code: 'GIFT', use_meal_credit: true, table_id: 't1', table_number: '4', session_id: 's1' })
    .map(([field, value]) => ({ name: `with ${field}`, body: { ...COMPANY, [field]: value }, internal: false, expect: { refused: field } })),
];

// Each person's food in cents (foodCentsByParticipant), from priced lines as index.ts holds them:
// [person, unit, modDelta, quantity], a combo being its price with no options. tipCents is
// groupTipCents of the people's food at tipPercent: each person's tip rounded on its own, then added.
export const GROUP_FOOD_CASES: ReadonlyArray<{
  name: string;
  lines: ReadonlyArray<readonly [person: string, unit: number, modDelta: number, quantity: number]>;
  /** In first-line order. */
  expect: Readonly<Record<string, number>>;
  tipPercent: number;
  tipCents: number;
}> = [
  {
    name: 'two people, one dish each',
    lines: [['p-ann', 12.5, 0, 1], ['p-bo', 8, 0, 2]],
    expect: { 'p-ann': 1250, 'p-bo': 1600 },
    tipPercent: 10,
    tipCents: 285,
  },
  {
    name: 'combos and quantities: three 15.99 combos, options times units, a 7.995 unit never rounded first',
    lines: [['p-ann', 15.99, 0, 3], ['p-bo', 10, 0.3, 3], ['p-ann', 7.995, 0, 7]],
    expect: { 'p-ann': 10394, 'p-bo': 3090 },
    tipPercent: 15,
    tipCents: 2023,
  },
  {
    name: 'money spec 4 worked example: Host 20.00, A 12.50, B a 7.49 combo',
    lines: [['p-host', 20, 0, 1], ['p-a', 12.5, 0, 1], ['p-b', 7.49, 0, 1]],
    expect: { 'p-host': 2000, 'p-a': 1250, 'p-b': 749 },
    tipPercent: 15,
    tipCents: 600,
  },
  {
    name: 'a free dish counts 0 and a 4.995 unit is 5.00',
    lines: [['p-ann', 0, 0, 2], ['p-ann', 4.995, 0, 1]],
    expect: { 'p-ann': 500 },
    tipPercent: 20,
    tipCents: 100,
  },
  {
    name: 'tip rounded per person: two 0.10 dishes at 15% tip 2 cents each, not 3 on 0.20',
    lines: [['p-a', 0.1, 0, 1], ['p-b', 0.1, 0, 1]],
    expect: { 'p-a': 10, 'p-b': 10 },
    tipPercent: 15,
    tipCents: 4,
  },
];

// ---------------------------------------------------------------------------------------------
// Meal credit and catering rules (place-order v12.4). The web copies of rateOfCents and
// mealCreditOf (packages/shared/src/utils/catering.ts and meal-plan.ts) run the same rows.

export const RATE_OF_CENTS_CASES: ReadonlyArray<readonly [cents: number, rate: number, expect: number]> = [
  [2000, 0.08875, 178],
  // Half cents a float product loses, so a copy without the 6-decimal step fails here.
  [200, 0.0725, 15], // 14.5: r2(2 x 0.0725) gives 0.14, and 200 x 0.0725 is 14.499999999999998
  [5800, 0.0725, 421], // 420.5: 5800 x 0.0725 is 420.49999999999994
  [2300, 0.055, 127], // 126.5: r2(23 x 0.055) gives 1.26
  [1005, 0.10, 101],
  [5, 0.30, 2],
  [0, 0.0725, 0],
  [1000, 0.0725, 73],
  [250, 0.07, 18],
  [1500, 2.9 / 100, 44], // a percent setting divided by 100: 0.028999999999999998
  [50, 2.9 / 100, 1],
  [1234, 1, 1234],
  [1234, 0, 0],
];

/** Credit on an order and the total left for card or cash. Amounts in dollars, as place-order holds them. */
export const MEAL_CREDIT_CASES: ReadonlyArray<{
  name: string;
  input: {
    available: number;
    taxableBase: number;
    giftCardCredit: number;
    tax: number;
    deliveryFee: number;
    serviceFee: number;
    tip: number;
  };
  expect: { mealCredit: number; total: number };
}> = [
  {
    name: 'less credit than the bill: all of it is used',
    input: { available: 10, taxableBase: 24, giftCardCredit: 0, tax: 1.74, deliveryFee: 3.99, serviceFee: 0.72, tip: 4 },
    expect: { mealCredit: 10, total: 24.45 },
  },
  {
    name: 'capped by the food, tax and delivery: the tip and the card fee stay to pay',
    input: { available: 100, taxableBase: 24, giftCardCredit: 0, tax: 1.74, deliveryFee: 3.99, serviceFee: 0.72, tip: 4 },
    expect: { mealCredit: 29.73, total: 4.72 },
  },
  {
    name: 'the gift card goes first, credit covers the rest of the food and the tax',
    input: { available: 100, taxableBase: 24, giftCardCredit: 5, tax: 1.74, deliveryFee: 0, serviceFee: 0.72, tip: 0 },
    expect: { mealCredit: 20.74, total: 0.72 },
  },
  {
    name: 'a gift card that covers the food leaves the tax and delivery to the credit',
    input: { available: 50, taxableBase: 12.4, giftCardCredit: 12.4, tax: 1.24, deliveryFee: 3.99, serviceFee: 0.31, tip: 2 },
    expect: { mealCredit: 5.23, total: 2.31 },
  },
  {
    name: 'credit for exactly the whole bill: nothing left to pay',
    input: { available: 19.38, taxableBase: 15.5, giftCardCredit: 0, tax: 1.38, deliveryFee: 2.5, serviceFee: 0, tip: 0 },
    expect: { mealCredit: 19.38, total: 0 },
  },
  {
    name: 'one cent short',
    input: { available: 19.37, taxableBase: 15.5, giftCardCredit: 0, tax: 1.38, deliveryFee: 2.5, serviceFee: 0, tip: 0 },
    expect: { mealCredit: 19.37, total: 0.01 },
  },
  {
    name: 'no credit: the total as before',
    input: { available: 0, taxableBase: 15.5, giftCardCredit: 0, tax: 1.38, deliveryFee: 2.5, serviceFee: 0, tip: 0 },
    expect: { mealCredit: 0, total: 19.38 },
  },
  {
    name: 'food discounted to nothing: credit pays the delivery, not the tip',
    input: { available: 5, taxableBase: 0, giftCardCredit: 0, tax: 0, deliveryFee: 3.99, serviceFee: 0, tip: 2 },
    expect: { mealCredit: 3.99, total: 2 },
  },
  {
    name: '0.10 + 0.20 is 0.30',
    input: { available: 1, taxableBase: 0.1, giftCardCredit: 0, tax: 0, deliveryFee: 0.2, serviceFee: 0, tip: 0 },
    expect: { mealCredit: 0.3, total: 0 },
  },
];

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 28, 18, 0, 0);

export const CATERING_LINE_CASES: ReadonlyArray<{
  name: string;
  quantity: number;
  item: { min_qty?: number | null; lead_hours?: number | null };
  /** null: an ASAP order. */
  serviceAtMs: number | null;
  nowMs: number;
  /** The refusal without its item_id. */
  expect: { error: 'below_min_qty'; min_qty: number } | { error: 'needs_lead_time'; lead_hours: number } | null;
}> = [
  { name: 'an ordinary dish (the defaults), ASAP', quantity: 1, item: { min_qty: 1, lead_hours: 0 }, serviceAtMs: null, nowMs: NOW, expect: null },
  { name: 'a dish read without the columns', quantity: 1, item: {}, serviceAtMs: null, nowMs: NOW, expect: null },
  { name: 'both columns null', quantity: 1, item: { min_qty: null, lead_hours: null }, serviceAtMs: null, nowMs: NOW, expect: null },
  { name: 'one under the minimum', quantity: 9, item: { min_qty: 10, lead_hours: 0 }, serviceAtMs: null, nowMs: NOW, expect: { error: 'below_min_qty', min_qty: 10 } },
  { name: 'exactly the minimum', quantity: 10, item: { min_qty: 10, lead_hours: 0 }, serviceAtMs: null, nowMs: NOW, expect: null },
  { name: 'ASAP with a lead time', quantity: 1, item: { min_qty: 1, lead_hours: 24 }, serviceAtMs: null, nowMs: NOW, expect: { error: 'needs_lead_time', lead_hours: 24 } },
  { name: 'scheduled inside the lead time by a second', quantity: 1, item: { min_qty: 1, lead_hours: 24 }, serviceAtMs: NOW + 24 * HOUR - 1000, nowMs: NOW, expect: { error: 'needs_lead_time', lead_hours: 24 } },
  { name: 'scheduled exactly the lead time ahead', quantity: 1, item: { min_qty: 1, lead_hours: 24 }, serviceAtMs: NOW + 24 * HOUR, nowMs: NOW, expect: null },
  { name: 'both broken: the minimum is told first', quantity: 2, item: { min_qty: 10, lead_hours: 48 }, serviceAtMs: NOW + HOUR, nowMs: NOW, expect: { error: 'below_min_qty', min_qty: 10 } },
  { name: 'no lead time: any scheduled time is fine', quantity: 1, item: { min_qty: 1, lead_hours: 0 }, serviceAtMs: NOW - HOUR, nowMs: NOW, expect: null },
];
