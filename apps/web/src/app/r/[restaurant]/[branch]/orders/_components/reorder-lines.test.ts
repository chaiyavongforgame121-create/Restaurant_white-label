import { describe, expect, it } from 'vitest';
import type { ModifierGroup, ModifierOption, ModifierTree } from '@favornoms/shared';
import { planReorder, reorderIds, type LiveCombo, type LiveDish, type PastLine } from './reorder-lines';

const BRANCH = 'branch-1';
const CURRY = 'dish-curry';
const KRAPOW = 'dish-krapow';
/** The library's Spicy Level (Modifier groups page): required, pick one; on Curry and Pad Krapow. */
const SPICY = 'group-spicy';
/** Curry's own copy of it, made when the owner deleted Thai Hot in Curry's editor. */
const SPICY_CURRY = 'group-spicy-curry';

const dish = (id: string, name: string, over: Partial<LiveDish> = {}): LiveDish => ({
  id,
  branch_id: BRANCH,
  category_id: 'cat-mains',
  name,
  price: 100,
  image_url: null,
  is_active: true,
  ...over,
});

/** An option as listBranchModifierTree returns it: active, price a number. */
const choice = (id: string, name: string, over: Partial<ModifierOption> = {}): ModifierOption => ({
  id,
  name,
  price_delta: 0,
  is_default: false,
  is_active: true,
  ...over,
});

/** A group as the tree holds it; by default the shape of Spicy Level (required, pick one). */
const group = (id: string, options: ModifierOption[], over: Partial<ModifierGroup> = {}): ModifierGroup => ({
  id,
  name: 'Spicy Level',
  min_select: 1,
  max_select: 1,
  is_required: true,
  selection_type: 'single',
  display_order: 0,
  source_group_id: null,
  options,
  ...over,
});

const LIBRARY = group(SPICY, [choice('mild', 'Mild'), choice('medium', 'Medium'), choice('hot', 'Hot'), choice('thai-hot', 'Thai Hot')]);

/** Curry's own copy of Spicy Level: every option has a new id, Thai Hot is gone. */
const curryCopy = (
  over: Partial<ModifierGroup> = {},
  options: ModifierOption[] = [choice('copy-mild', 'Mild', { price_delta: 5 }), choice('copy-medium', 'Medium'), choice('copy-hot', 'Hot')],
): ModifierGroup => group(SPICY_CURRY, options, { source_group_id: SPICY, ...over });

/** The branch's tree from each dish's groups in link order. */
const tree = (shown: Record<string, ModifierGroup[]>): ModifierTree => ({
  groups: Object.fromEntries(Object.values(shown).flat().map((g) => [g.id, g])),
  links: Object.fromEntries(Object.entries(shown).map(([dishId, groups]) => [dishId, groups.map((g) => g.id)])),
});

/** A past line of a dish with Spicy Level options, as place-order stored them before v12. */
const ordered = (menuItemId: string, picks: Array<[string, string]>, over: Partial<PastLine> = {}): PastLine => ({
  menu_item_id: menuItemId,
  combo_id: null,
  quantity: 1,
  notes: null,
  modifiers: picks.map(([option_id, name]) => ({ group_id: SPICY, option_id, name, price_delta: 0 })),
  ...over,
});

const live = (over: { dishes?: LiveDish[]; combos?: LiveCombo[]; tree?: ModifierTree }) => ({
  dishes: over.dishes ?? [dish(CURRY, 'Curry'), dish(KRAPOW, 'Pad Krapow')],
  combos: over.combos ?? [],
  tree: over.tree ?? tree({ [CURRY]: [curryCopy()], [KRAPOW]: [LIBRARY] }),
});

/** A cart entry as flattenSelections makes it. */
const entry = (group_id: string, option_id: string, option_name: string, price_delta = 0, over = {}) => ({
  group_id,
  group_name: 'Spicy Level',
  option_id,
  option_name,
  price_delta,
  quantity: 1,
  free_quantity: 0,
  ...over,
});

describe('planReorder', () => {
  it('leaves out, and counts, what only a catering quote sells', () => {
    const setupFee: PastLine = { menu_item_id: null, combo_id: null, quantity: 1, notes: null, modifiers: [] };
    const plan = planReorder(
      [ordered(CURRY, []), ordered(KRAPOW, [['mild', 'Mild']]), setupFee],
      live({
        dishes: [
          dish(CURRY, 'Curry tray', { menu_categories: { menu_scope: 'catering' } }),
          dish(KRAPOW, 'Pad Krapow', { menu_categories: { menu_scope: 'both' } }),
        ],
      }),
    );
    expect(plan.adds).toMatchObject([{ kind: 'item', dish: { id: KRAPOW } }]);
    expect(plan.dropped).toBe(2);
  });

  it('puts a dish back with the options it still shows, priced and named as they are now', () => {
    const plan = planReorder(
      [ordered(KRAPOW, [['medium', 'Medium']], { quantity: 3, notes: 'no onions' })],
      live({
        dishes: [dish(KRAPOW, 'Pad Krapow', { price: '89.5' as unknown as number })],
        tree: tree({ [KRAPOW]: [group(SPICY, [choice('medium', 'Medium (new)', { price_delta: 2 })])] }),
      }),
    );
    expect(plan).toEqual({
      adds: [
        {
          kind: 'item',
          dish: { id: KRAPOW, branchId: BRANCH, categoryId: 'cat-mains', name: 'Pad Krapow', price: 89.5, imageUrl: null },
          quantity: 3,
          notes: 'no onions',
          modifiers: [entry(SPICY, 'medium', 'Medium (new)', 2)],
        },
      ],
      dropped: 0,
    });
  });

  it("carries an old choice over to the dish's own copy of the library group, by group and name", () => {
    // The scenario of the review: Curry + Mild, then Thai Hot deleted in Curry's editor, which gave
    // Curry its own Spicy Level with a new id for every option, Mild included. Curry still offers Mild.
    const plan = planReorder([ordered(CURRY, [['mild', 'Mild']]), ordered(KRAPOW, [['mild', 'Mild']])], live({}));
    expect(plan.dropped).toBe(0);
    expect(plan.adds.map((a) => (a.kind === 'item' ? [a.dish.id, a.modifiers] : null))).toEqual([
      [CURRY, [entry(SPICY_CURRY, 'copy-mild', 'Mild', 5)]],
      // Pad Krapow still shows the library group, so its Mild stays the library's.
      [KRAPOW, [entry(SPICY, 'mild', 'Mild')]],
    ]);
  });

  it('names the carried choice the way the copy is named now', () => {
    const plan = planReorder(
      [ordered(CURRY, [['mild', 'Mild']])],
      live({ tree: tree({ [CURRY]: [curryCopy({ name: 'Spice' })], [KRAPOW]: [LIBRARY] }) }),
    );
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers?.[0]?.group_name).toBe('Spice');
  });

  it("finds the copy by the order's own group and name once the library option is deleted", () => {
    // Mild deleted from the library group after Curry's copy was made: the copy still has its own.
    const withoutMild = group(SPICY, LIBRARY.options.filter((o) => o.id !== 'mild'));
    const plan = planReorder(
      [ordered(CURRY, [['mild', 'Mild']])],
      live({ tree: tree({ [CURRY]: [curryCopy()], [KRAPOW]: [withoutMild] }) }),
    );
    expect(plan.dropped).toBe(0);
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers?.map((m) => m.option_id)).toEqual(['copy-mild']);
  });

  it('finds the twin by the library name of today when the option was renamed before the copy', () => {
    const plan = planReorder(
      [ordered(CURRY, [['mild', 'Mild']])],
      live({
        tree: tree({
          [CURRY]: [curryCopy({}, [choice('copy-mild', 'Mild 🌶'), choice('copy-hot', 'Hot')])],
          [KRAPOW]: [group(SPICY, [choice('mild', 'Mild 🌶')])],
        }),
      }),
    );
    expect(plan.dropped).toBe(0);
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers?.map((m) => m.option_name)).toEqual(['Mild 🌶']);
  });

  it('keeps a choice made on the copy itself as it is', () => {
    const plan = planReorder(
      [{ ...ordered(CURRY, []), modifiers: [{ group_id: SPICY_CURRY, option_id: 'copy-hot', name: 'Hot', price_delta: 0 }] }],
      live({}),
    );
    expect(plan.dropped).toBe(0);
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers?.map((m) => [m.group_id, m.option_id])).toEqual([[SPICY_CURRY, 'copy-hot']]);
  });

  it('does not put a dish back without a required choice its copy no longer has', () => {
    // Thai Hot is gone from Curry's copy. Re-added bare, the curry would have no spice level, which
    // place-order refuses for a required group.
    const plan = planReorder(
      [ordered(CURRY, [['thai-hot', 'Thai Hot']]), ordered(KRAPOW, [['thai-hot', 'Thai Hot']])],
      live({}),
    );
    expect(plan.adds.map((a) => (a.kind === 'item' ? a.dish.id : a.combo.comboId))).toEqual([KRAPOW]);
    expect(plan.dropped).toBe(1);
  });

  it('leaves out only the option when the copy does not need a choice', () => {
    const plan = planReorder(
      [ordered(CURRY, [['thai-hot', 'Thai Hot']])],
      live({ tree: tree({ [CURRY]: [curryCopy({ is_required: false, min_select: 0 })], [KRAPOW]: [LIBRARY] }) }),
    );
    expect(plan.dropped).toBe(1);
    expect(plan.adds).toHaveLength(1);
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers).toBeUndefined();
  });

  it('puts a dish back when its copy keeps as many choices as it needs, and not when it keeps fewer', () => {
    const toppings = (options: ModifierOption[]) =>
      tree({
        [CURRY]: [curryCopy({ name: 'Toppings', selection_type: 'multiple', is_required: true, min_select: 2, max_select: 3 }, options)],
      });
    const line = ordered(CURRY, [
      ['egg', 'Egg'],
      ['cheese', 'Cheese'],
      ['bacon', 'Bacon'],
    ]);

    const keptTwo = planReorder([line], live({ tree: toppings([choice('c-egg', 'Egg'), choice('c-cheese', 'Cheese')]) }));
    expect(keptTwo.dropped).toBe(1);
    const add = keptTwo.adds[0];
    expect(add?.kind === 'item' && add.modifiers?.map((m) => m.option_id)).toEqual(['c-egg', 'c-cheese']);

    const keptOne = planReorder([line], live({ tree: toppings([choice('c-egg', 'Egg')]) }));
    expect(keptOne.adds).toEqual([]);
    expect(keptOne.dropped).toBe(2);
  });

  it('needs one choice in a required copy whose minimum is 0, and its minimum in one not marked required', () => {
    const lost = [ordered(CURRY, [['thai-hot', 'Thai Hot']])];
    const withCopy = (over: Partial<ModifierGroup>) => live({ tree: tree({ [CURRY]: [curryCopy(over)], [KRAPOW]: [LIBRARY] }) });
    expect(planReorder(lost, withCopy({ is_required: true, min_select: 0 })).adds).toEqual([]);
    expect(planReorder(lost, withCopy({ is_required: false, min_select: 1 })).adds).toEqual([]);
  });

  it('does not carry a choice over to a switched-off option of the copy', () => {
    // The tree holds active options only: the copy's Mild is switched off.
    const plan = planReorder(
      [ordered(CURRY, [['mild', 'Mild']])],
      live({ tree: tree({ [CURRY]: [curryCopy({}, [choice('copy-hot', 'Hot')])], [KRAPOW]: [LIBRARY] }) }),
    );
    expect(plan.adds).toEqual([]);
    expect(plan.dropped).toBe(1);
  });

  it('leaves out an option whose group is no longer on the dish at all, and puts the dish back', () => {
    const plan = planReorder([ordered(CURRY, [['mild', 'Mild']])], live({ tree: tree({}) }));
    expect(plan.dropped).toBe(1);
    expect(plan.adds).toHaveLength(1);
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers).toBeUndefined();
  });

  it('leaves out an option switched off in a group the dish still shows, as before, and puts the dish back', () => {
    const plan = planReorder(
      [ordered(KRAPOW, [['mild', 'Mild'], ['hot', 'Hot']])],
      live({ tree: tree({ [KRAPOW]: [group(SPICY, [choice('hot', 'Hot')])] }) }),
    );
    expect(plan.dropped).toBe(1);
    const add = plan.adds[0];
    expect(add?.kind === 'item' && add.modifiers?.map((m) => m.option_id)).toEqual(['hot']);
  });

  describe('modifiers v2', () => {
    const SAUCES = 'group-sauces';
    const sauces = (over: Partial<ModifierGroup> = {}, ranch: Partial<ModifierOption> = {}) =>
      group(
        SAUCES,
        [choice('ranch', 'Ranch', { price_delta: 0.5, max_quantity: 3, ...ranch }), choice('bbq', 'BBQ', { price_delta: 0.5 })],
        { name: 'Sauces', selection_type: 'multiple', is_required: false, min_select: 0, max_select: 3, free_quantity: 2, ...over },
      );
    /** Ranch ×3 as place-order v12 stored it. */
    const ranchTimesThree = {
      group_id: SAUCES,
      option_id: 'ranch',
      name: 'Ranch ×3',
      price_delta: 0.5,
      option_name: 'Ranch',
      quantity: 3,
      unit_price_delta: 0.5,
    };

    it('carries the units over, with the free units and unit delta of today', () => {
      const plan = planReorder(
        [{ ...ordered(KRAPOW, []), modifiers: [ranchTimesThree] }],
        live({ tree: tree({ [KRAPOW]: [sauces({}, { price_delta: 0.75 })] }) }),
      );
      expect(plan.dropped).toBe(0);
      const add = plan.adds[0];
      expect(add?.kind === 'item' && add.modifiers).toEqual([
        entry(SAUCES, 'ranch', 'Ranch', 0.75, { group_name: 'Sauces', quantity: 3, free_quantity: 2 }),
      ]);
    });

    it("matches a copy's option by option_name, not by the printed 'Ranch ×3'", () => {
      const copy = group(SAUCES + '-copy', [choice('copy-ranch', 'Ranch', { max_quantity: 3, price_delta: 0.5 })], {
        name: 'Sauces',
        selection_type: 'multiple',
        is_required: false,
        min_select: 0,
        max_select: 3,
        source_group_id: SAUCES,
      });
      const plan = planReorder(
        [{ ...ordered(CURRY, []), modifiers: [ranchTimesThree] }],
        live({ tree: tree({ [CURRY]: [copy], [KRAPOW]: [sauces()] }) }),
      );
      expect(plan.dropped).toBe(0);
      const add = plan.adds[0];
      expect(add?.kind === 'item' && add.modifiers?.map((m) => [m.option_id, m.quantity])).toEqual([['copy-ranch', 3]]);
    });

    it('drops a dish its option rules now refuse, and counts it', () => {
      // Ranch is capped at 2 each now.
      const capped = planReorder(
        [{ ...ordered(KRAPOW, []), modifiers: [ranchTimesThree] }],
        live({ tree: tree({ [KRAPOW]: [sauces({}, { max_quantity: 2 })] }) }),
      );
      expect(capped).toEqual({ adds: [], dropped: 1 });
      // A required size group was added since: the old line has no size.
      const size = group('group-size', [choice('small', 'Small'), choice('large', 'Large')], { name: 'Size', kind: 'size' });
      const sized = planReorder(
        [ordered(KRAPOW, [])],
        live({ tree: tree({ [KRAPOW]: [size] }) }),
      );
      expect(sized).toEqual({ adds: [], dropped: 1 });
    });

    it('leaves out a pick in a group the dish now hides, counts it, and keeps the dish', () => {
      // Tortilla now shows only once Burrito is picked; the old order was a Bowl with a flour tortilla.
      const style = group('group-style', [choice('bowl', 'Bowl'), choice('burrito', 'Burrito', {
        rules: [{ target_group_id: 'group-tortilla', effect: 'show', min_select: null, max_select: null }],
      })], { name: 'Style', is_required: false, min_select: 0 });
      const tortilla = group('group-tortilla', [choice('flour', 'Flour')], { name: 'Tortilla' });
      const plan = planReorder(
        [{
          ...ordered(KRAPOW, []),
          modifiers: [
            { group_id: 'group-style', option_id: 'bowl', name: 'Bowl', price_delta: 0 },
            { group_id: 'group-tortilla', option_id: 'flour', name: 'Flour', price_delta: 0 },
          ],
        }],
        live({ tree: tree({ [KRAPOW]: [style, tortilla] }) }),
      );
      expect(plan.dropped).toBe(1);
      const add = plan.adds[0];
      expect(add?.kind === 'item' && add.modifiers?.map((m) => m.option_id)).toEqual(['bowl']);
    });
  });

  it('leaves out a dish or combo that is gone or switched off, and puts a combo back with its contents', () => {
    const combo = (id: string, over: Partial<LiveCombo> = {}): LiveCombo => ({
      id,
      branch_id: BRANCH,
      name: `Combo ${id}`,
      image_url: null,
      total_price: '199' as unknown as number,
      is_active: true,
      combo_items: [
        { quantity: 1, menu_items: { name: 'Curry' } },
        { quantity: 2, menu_items: [{ name: 'Rice' }] },
        { quantity: 1, menu_items: null },
      ],
      ...over,
    });
    const plan = planReorder(
      [
        ordered(CURRY, []),
        ordered('dish-gone', []),
        ordered(KRAPOW, []),
        { menu_item_id: null, combo_id: 'combo-a', quantity: 2 },
        { menu_item_id: null, combo_id: 'combo-off', quantity: 1 },
        { menu_item_id: null, combo_id: 'combo-gone', quantity: 1 },
      ],
      live({
        dishes: [dish(CURRY, 'Curry'), dish(KRAPOW, 'Pad Krapow', { is_active: false })],
        combos: [combo('combo-a'), combo('combo-off', { is_active: false })],
        tree: tree({}),
      }),
    );
    expect(plan.dropped).toBe(4);
    expect(plan.adds).toEqual([
      {
        kind: 'item',
        dish: { id: CURRY, branchId: BRANCH, categoryId: 'cat-mains', name: 'Curry', price: 100, imageUrl: null },
        quantity: 1,
        notes: undefined,
        modifiers: undefined,
      },
      {
        kind: 'combo',
        combo: {
          comboId: 'combo-a',
          name: 'Combo combo-a',
          imageUrl: null,
          totalPrice: 199,
          branchId: BRANCH,
          contents: [
            { item_name: 'Curry', quantity: 1 },
            { item_name: 'Rice', quantity: 2 },
            { item_name: '', quantity: 1 },
          ],
        },
        quantity: 2,
      },
    ]);
  });
});

describe('reorderIds', () => {
  it('names each dish and combo once', () => {
    expect(
      reorderIds([
        ordered(CURRY, [['mild', 'Mild']]),
        ordered(CURRY, [['hot', 'Hot'], ['mild', 'Mild']]),
        ordered(KRAPOW, []),
        { menu_item_id: null, combo_id: 'combo-a', quantity: 1 },
        // A combo id on a dish line is not a combo line.
        { menu_item_id: KRAPOW, combo_id: 'combo-b', quantity: 1 },
      ]),
    ).toEqual({ menuIds: [CURRY, KRAPOW], comboIds: ['combo-a'] });
  });
});
