import { describe, expect, it } from 'vitest';
import {
  activeGroups,
  comboLineSignature,
  consolidateOrderLines,
  defaultSelections,
  dishGroups,
  distinctOptionIds,
  entryDelta,
  entryLabel,
  flattenSelections,
  lineSignature,
  MAX_LINE_QUANTITY,
  mergeIdenticalLines,
  modifierDelta,
  normalizeLineNotes,
  optionLineSignature,
  selectionProblem,
  stepOption,
  toggleOption,
  validateSelections,
  type ModifierGroup,
} from './modifiers';

const opt = (id: string, name: string, delta = 0, isDefault = false) => ({
  id,
  name,
  price_delta: delta,
  is_default: isDefault,
  is_active: true,
});

const size: ModifierGroup = {
  id: 'g-size',
  name: 'Size',
  min_select: 1,
  max_select: 1,
  is_required: true,
  selection_type: 'single',
  display_order: 0,
  options: [opt('o-reg', 'Regular', 0, true), opt('o-big', 'Large', 2.5)],
};

const extras: ModifierGroup = {
  id: 'g-extras',
  name: 'Extras',
  min_select: 0,
  max_select: 2,
  is_required: false,
  selection_type: 'multiple',
  display_order: 1,
  options: [opt('o-cheese', 'Extra cheese', 1.25), opt('o-bacon', 'Bacon', 2), opt('o-egg', 'Egg', 1.5)],
};

const groups = [size, extras];

describe('defaultSelections', () => {
  it('starts a group on its defaults', () => {
    expect(defaultSelections(groups)).toEqual({ 'g-size': ['o-reg'], 'g-extras': [] });
  });

  it('never opens a group already over its own limit', () => {
    const misconfigured: ModifierGroup = {
      ...size,
      options: [opt('a', 'A', 0, true), opt('b', 'B', 0, true), opt('c', 'C', 0, true)],
    };
    expect(defaultSelections([misconfigured])['g-size']).toEqual(['a']);
  });

  it('ignores a default that is no longer on sale', () => {
    const withRetired: ModifierGroup = {
      ...extras,
      options: [{ ...opt('o-old', 'Discontinued', 1, true), is_active: false }, opt('o-bacon', 'Bacon', 2)],
    };
    expect(defaultSelections([withRetired])['g-extras']).toEqual([]);
  });
});

describe('modifierDelta', () => {
  it('is zero with nothing picked', () => {
    expect(modifierDelta(groups, {})).toBe(0);
  });

  it('adds up what was picked, across groups', () => {
    expect(modifierDelta(groups, { 'g-size': ['o-big'], 'g-extras': ['o-cheese', 'o-bacon'] })).toBe(5.75);
  });

  it('reads a Set the same as an array', () => {
    const asSet = { 'g-size': new Set(['o-big']) };
    expect(modifierDelta(groups, asSet)).toBe(2.5);
  });

  it('ignores an option id that is not in the group', () => {
    expect(modifierDelta(groups, { 'g-size': ['o-ghost'] })).toBe(0);
  });

  it('handles a negative delta without leaving float dust', () => {
    const discounted: ModifierGroup = {
      ...extras,
      options: [opt('a', 'No sauce', -0.33), opt('b', 'No pickle', -0.33), opt('c', 'No onion', -0.33)],
    };
    expect(modifierDelta([{ ...discounted, max_select: 3 }], { 'g-extras': ['a', 'b', 'c'] })).toBe(-0.99);
  });
});

describe('validateSelections', () => {
  it('refuses a required group with nothing picked', () => {
    expect(validateSelections(groups, { 'g-size': [] })).toBe('Pick at least 1 option for Size');
  });

  it('passes once the required group is satisfied', () => {
    expect(validateSelections(groups, { 'g-size': ['o-reg'] })).toBeNull();
  });

  it('refuses more than a group allows', () => {
    expect(
      validateSelections(groups, { 'g-size': ['o-reg'], 'g-extras': ['o-cheese', 'o-bacon', 'o-egg'] }),
    ).toBe('Pick at most 2 options for Extras');
  });

  it('leaves an optional group alone when it is empty', () => {
    expect(validateSelections([extras], {})).toBeNull();
  });

  it('pluralises the minimum correctly', () => {
    const two: ModifierGroup = { ...size, min_select: 2, max_select: 3, selection_type: 'multiple' };
    expect(validateSelections([two], { 'g-size': [] })).toBe('Pick at least 2 options for Size');
  });
});

describe('flattenSelections', () => {
  it('names the group and the option, so a kitchen ticket reads on its own', () => {
    expect(flattenSelections(groups, { 'g-size': ['o-big'], 'g-extras': ['o-bacon'] })).toEqual([
      {
        group_id: 'g-size',
        group_name: 'Size',
        option_id: 'o-big',
        option_name: 'Large',
        price_delta: 2.5,
        quantity: 1,
        free_quantity: 0,
      },
      {
        group_id: 'g-extras',
        group_name: 'Extras',
        option_id: 'o-bacon',
        option_name: 'Bacon',
        price_delta: 2,
        quantity: 1,
        free_quantity: 0,
      },
    ]);
  });

  it('lists options in the merchant order, not the order they were tapped', () => {
    const out = flattenSelections([extras], { 'g-extras': ['o-bacon', 'o-cheese'] });
    expect(out.map((m) => m.option_id)).toEqual(['o-cheese', 'o-bacon']);
  });

  it('is empty when nothing is picked', () => {
    expect(flattenSelections(groups, {})).toEqual([]);
  });
});

describe('toggleOption', () => {
  it('swaps within a single-select group', () => {
    expect(toggleOption(size, { 'g-size': ['o-reg'] }, 'o-big')).toEqual(['o-big']);
  });

  it('un-picks when the same single-select option is tapped again', () => {
    expect(toggleOption(size, { 'g-size': ['o-big'] }, 'o-big')).toEqual([]);
  });

  it('accumulates in a multi-select group', () => {
    expect(toggleOption(extras, { 'g-extras': ['o-cheese'] }, 'o-bacon')).toEqual(['o-cheese', 'o-bacon']);
  });

  it('removes a picked option in a multi-select group', () => {
    expect(toggleOption(extras, { 'g-extras': ['o-cheese', 'o-bacon'] }, 'o-cheese')).toEqual(['o-bacon']);
  });

  it('refuses to exceed max_select rather than dropping an earlier pick', () => {
    const full = { 'g-extras': ['o-cheese', 'o-bacon'] };
    expect(toggleOption(extras, full, 'o-egg')).toEqual(['o-cheese', 'o-bacon']);
  });

  it('treats a multiple group capped at one as single-select', () => {
    const capped: ModifierGroup = { ...extras, selection_type: 'multiple', max_select: 1 };
    expect(toggleOption(capped, { 'g-extras': ['o-cheese'] }, 'o-bacon')).toEqual(['o-bacon']);
  });
});

describe('lineSignature', () => {
  const mods = (...ids: string[]) =>
    ids.map((id) => ({ group_id: 'g', group_name: 'G', option_id: id, option_name: id, price_delta: 0 }));

  it('matches the same item configured the same way', () => {
    expect(lineSignature('i1', mods('a', 'b'))).toBe(lineSignature('i1', mods('a', 'b')));
  });

  it('does not care what order the options were tapped in', () => {
    expect(lineSignature('i1', mods('b', 'a'))).toBe(lineSignature('i1', mods('a', 'b')));
  });

  it('separates two burgers with different options', () => {
    expect(lineSignature('i1', mods('a'))).not.toBe(lineSignature('i1', mods('b')));
  });

  it('separates the same options with a different note', () => {
    expect(lineSignature('i1', mods('a'), 'no salt')).not.toBe(lineSignature('i1', mods('a')));
  });

  it('treats a blank or whitespace note as no note', () => {
    expect(lineSignature('i1', mods('a'), '  ')).toBe(lineSignature('i1', mods('a')));
    expect(lineSignature('i1', mods('a'), null)).toBe(lineSignature('i1', mods('a')));
  });

  it('separates different items', () => {
    expect(lineSignature('i1', [])).not.toBe(lineSignature('i2', []));
  });

  it('counts a repeated option once', () => {
    expect(lineSignature('i1', mods('a', 'a'))).toBe(lineSignature('i1', mods('a')));
  });

  it('is the key place-order consolidates on, built from option ids alone', () => {
    expect(optionLineSignature('i1', ['b', 'a'], ' no salt ')).toBe(lineSignature('i1', mods('a', 'b'), 'no salt'));
    expect(optionLineSignature('i1', undefined)).toBe(lineSignature('i1', []));
  });
});

describe('normalizeLineNotes', () => {
  it('trims, and reads blank or missing as no note', () => {
    expect(normalizeLineNotes('  extra rice ')).toBe('extra rice');
    expect(normalizeLineNotes('   ')).toBeUndefined();
    expect(normalizeLineNotes('')).toBeUndefined();
    expect(normalizeLineNotes(undefined)).toBeUndefined();
    expect(normalizeLineNotes(null)).toBeUndefined();
    // Not a string: nothing a kitchen can read.
    expect(normalizeLineNotes(42)).toBeUndefined();
  });
});

describe('distinctOptionIds', () => {
  it('drops repeats and keeps the order they were first chosen in', () => {
    expect(distinctOptionIds(['b', 'a', 'b'])).toEqual(['b', 'a']);
    expect(distinctOptionIds(undefined)).toEqual([]);
  });
});

describe('comboLineSignature', () => {
  it('is the combo and its trimmed note', () => {
    expect(comboLineSignature('c1')).toBe(comboLineSignature('c1', '  '));
    expect(comboLineSignature('c1', 'no ice')).toBe(comboLineSignature('c1', ' no ice '));
    expect(comboLineSignature('c1', 'no ice')).not.toBe(comboLineSignature('c1'));
    expect(comboLineSignature('c1')).not.toBe(comboLineSignature('c2'));
  });

  it('never matches a dish line, even one with the same id', () => {
    expect(comboLineSignature('x')).not.toBe(lineSignature('x', []));
  });
});

describe('mergeIdenticalLines', () => {
  const line = (id: string, key: string, quantity: number) => ({ id, key, quantity });

  it('folds later lines into the first of their key, which keeps its place and its fields', () => {
    const merged = mergeIdenticalLines(
      [line('1', 'a', 7), line('2', 'b', 1), line('3', 'a', 1), line('4', 'a', 2)],
      (l) => l.key,
    );
    expect(merged).toEqual([line('1', 'a', 10), line('2', 'b', 1)]);
  });

  it('hands back the same array when nothing was folded', () => {
    const lines = [line('1', 'a', 1), line('2', 'b', 1)];
    expect(mergeIdenticalLines(lines, (l) => l.key)).toBe(lines);
  });
});

describe('consolidateOrderLines', () => {
  it('bills SET A added from the Happy Hour strip and from the menu as one line', () => {
    const { items } = consolidateOrderLines([
      { menu_item_id: 'set-a', quantity: 7, modifier_option_ids: ['no-egg'] },
      { menu_item_id: 'tom-yum', quantity: 1 },
      { menu_item_id: 'set-a', quantity: 1, notes: '   ', modifier_option_ids: ['no-egg'] },
    ]);
    expect(items).toEqual([
      { menu_item_id: 'set-a', quantity: 8, notes: undefined, modifier_option_ids: ['no-egg'] },
      { menu_item_id: 'tom-yum', quantity: 1, notes: undefined, modifier_option_ids: [] },
    ]);
  });

  it('keeps different options, and different notes, on lines of their own', () => {
    // The bill the owner showed: seven with No Egg and one with the default fried egg (+$2.00).
    const { items } = consolidateOrderLines([
      { menu_item_id: 'set-a', quantity: 7, modifier_option_ids: ['no-egg'] },
      { menu_item_id: 'set-a', quantity: 1, modifier_option_ids: ['runny-egg'] },
      { menu_item_id: 'set-a', quantity: 1, notes: 'extra spicy', modifier_option_ids: ['no-egg'] },
    ]);
    expect(items.map((l) => [l.quantity, l.modifier_option_ids, l.notes])).toEqual([
      [7, ['no-egg'], undefined],
      [1, ['runny-egg'], undefined],
      [1, ['no-egg'], 'extra spicy'],
    ]);
  });

  it('ignores the order options were chosen in and drops a repeated option', () => {
    const { items } = consolidateOrderLines([
      { menu_item_id: 'pad-thai', quantity: 1, modifier_option_ids: ['chicken', 'medium'] },
      { menu_item_id: 'pad-thai', quantity: 2, modifier_option_ids: ['medium', 'chicken', 'medium'] },
    ]);
    expect(items).toEqual([
      { menu_item_id: 'pad-thai', quantity: 3, notes: undefined, modifier_option_ids: ['chicken', 'medium'] },
    ]);
  });

  it('merges identical combos, keeps combos with other notes apart, and trims notes', () => {
    const { combos } = consolidateOrderLines(
      [],
      [
        { combo_id: 'lunch', quantity: 1 },
        { combo_id: 'lunch', quantity: 2, notes: '' },
        { combo_id: 'lunch', quantity: 1, notes: ' no ice ' },
        { combo_id: 'dinner', quantity: 1 },
      ],
    );
    expect(combos).toEqual([
      { combo_id: 'lunch', quantity: 3, notes: undefined },
      { combo_id: 'lunch', quantity: 1, notes: 'no ice' },
      { combo_id: 'dinner', quantity: 1, notes: undefined },
    ]);
  });

  it('never merges a combo into a dish line', () => {
    const merged = consolidateOrderLines([{ menu_item_id: 'x', quantity: 1 }], [{ combo_id: 'x', quantity: 1 }]);
    expect(merged.items).toHaveLength(1);
    expect(merged.combos).toHaveLength(1);
  });

  it('adds up past MAX_LINE_QUANTITY rather than dropping units, and leaves the refusal to place-order', () => {
    // 60 + 50 of one combo is 110 of one selection. Clamping here would bill 99 for 110 ordered;
    // place-order refuses the folded line instead (invalid_quantity), and the carts never send one.
    const { items, combos } = consolidateOrderLines(
      [
        { menu_item_id: 'set-a', quantity: 60 },
        { menu_item_id: 'set-a', quantity: 50, notes: ' ' },
      ],
      [
        { combo_id: 'lunch', quantity: 60 },
        { combo_id: 'lunch', quantity: 50 },
      ],
    );
    expect(MAX_LINE_QUANTITY).toBe(99);
    expect(items.map((l) => l.quantity)).toEqual([110]);
    expect(combos.map((c) => c.quantity)).toEqual([110]);
  });
});

// ---------- Modifiers v2: units, free picks, rules (docs/phase2/wave1-modifiers-v2.md §3, §8) ----------

const many = (o: ReturnType<typeof opt>, max_quantity: number) => ({ ...o, max_quantity });
const show = (target_group_id: string) => ({ target_group_id, effect: 'show' as const, min_select: null, max_select: null });
const limit = (target_group_id: string, max_select: number, min_select: number | null = null) => ({
  target_group_id,
  effect: 'limit' as const,
  min_select,
  max_select,
});
const group = (id: string, over: Partial<ModifierGroup> = {}): ModifierGroup => ({
  id,
  name: id,
  min_select: 0,
  max_select: 10,
  is_required: false,
  selection_type: 'multiple',
  display_order: 0,
  options: [],
  ...over,
});

const sauces = (free_quantity: number, options = [opt('ranch', 'Ranch', 0.5), opt('bbq', 'BBQ', 0.5), opt('honey', 'Honey', 0.5)]) =>
  group('g-sauce', { name: 'Sauces', free_quantity, options: options.map((o) => many(o, 3)) });

// Bowl or Burrito: Burrito reveals Tortilla (required), Bowl reveals Rice.
const style = group('g-style', {
  name: 'Style',
  selection_type: 'single',
  is_required: true,
  min_select: 1,
  max_select: 1,
  options: [
    { ...opt('bowl', 'Bowl'), rules: [show('g-rice')] },
    { ...opt('burrito', 'Burrito'), rules: [show('g-tortilla')] },
  ],
});
const tortilla = group('g-tortilla', {
  name: 'Tortilla',
  selection_type: 'single',
  is_required: true,
  min_select: 1,
  max_select: 1,
  options: [opt('flour', 'Flour'), opt('corn', 'Corn')],
});
const rice = group('g-rice', { name: 'Rice', options: [opt('white', 'White rice'), opt('brown', 'Brown rice', 0.5)] });
const bowlOrBurrito = [style, tortilla, rice];

// A size group that changes how many meats: Large 2, Small 1. Listed after Meats to show it comes first.
const meats = group('g-meats', {
  name: 'Meats',
  is_required: true,
  min_select: 1,
  max_select: 3,
  options: [opt('chicken', 'Chicken'), opt('beef', 'Beef', 1), opt('pork', 'Pork')],
});
const tray = group('g-tray', {
  name: 'Tray',
  kind: 'size',
  selection_type: 'single',
  is_required: true,
  min_select: 1,
  max_select: 1,
  options: [
    { ...opt('small', 'Small'), rules: [limit('g-meats', 1)] },
    { ...opt('large', 'Large', 10), rules: [limit('g-meats', 2)] },
  ],
});
const catering = [meats, tray];

describe('modifiers v2: price', () => {
  it('1. legacy picks price as before and keep the option name', () => {
    const toppings = group('g-top', { options: [opt('egg', 'Fried egg', 1), opt('bacon', 'Bacon', 2)] });
    const sel = { 'g-top': ['egg', 'bacon'] };
    expect(modifierDelta([toppings], sel)).toBe(3);
    expect(flattenSelections([toppings], sel).map(entryLabel)).toEqual(['Fried egg', 'Bacon']);
  });

  it('2. two fried eggs are one entry of two units', () => {
    const toppings = group('g-top', { options: [many(opt('egg', 'Fried egg', 1), 3)] });
    const [egg] = flattenSelections([toppings], { 'g-top': ['egg', 'egg'] });
    expect(egg).toMatchObject({ option_id: 'egg', price_delta: 1, quantity: 2, free_quantity: 0 });
    expect(entryDelta(egg!)).toBe(2);
    expect(entryLabel(egg!)).toBe('Fried egg ×2');
  });

  it('3. Ranch ×3 with two free charges one', () => {
    const sel = { 'g-sauce': ['ranch', 'ranch', 'ranch'] };
    expect(modifierDelta([sauces(2)], sel)).toBe(0.5);
    expect(flattenSelections([sauces(2)], sel)).toMatchObject([{ quantity: 3, free_quantity: 2 }]);
  });

  it('4. equal prices: the first by position are free', () => {
    const out = flattenSelections([sauces(2)], { 'g-sauce': ['honey', 'bbq', 'ranch'] });
    expect(out.map((m) => [m.option_id, m.free_quantity, entryDelta(m)])).toEqual([
      ['ranch', 1, 0],
      ['bbq', 1, 0],
      ['honey', 0, 0.5],
    ]);
  });

  it('5. the cheapest priced unit is the free one', () => {
    const g = sauces(1, [opt('guac', 'Guac', 2), opt('cheese', 'Cheese', 1)]);
    expect(modifierDelta([g], { 'g-sauce': ['guac', 'cheese'] })).toBe(2);
  });

  it('6. a $0 or negative option neither uses nor gets the free allowance', () => {
    const g = sauces(1, [opt('no-onion', 'No onion', -0.25), opt('ketchup', 'Ketchup', 0), opt('ranch', 'Ranch', 0.5)]);
    const sel = { 'g-sauce': ['no-onion', 'ketchup', 'ranch'] };
    expect(modifierDelta([g], sel)).toBe(-0.25);
    expect(flattenSelections([g], sel).map((m) => m.free_quantity)).toEqual([0, 0, 1]);
  });
});

describe('modifiers v2: rules', () => {
  it('7. Burrito shows the required Tortilla, and an empty Tortilla is below_min', () => {
    const sel = { 'g-style': ['burrito'] };
    expect(activeGroups(bowlOrBurrito, sel).map((g) => g.id)).toEqual(['g-style', 'g-tortilla']);
    expect(selectionProblem(bowlOrBurrito, sel)).toEqual({ group_id: 'g-tortilla', reason: 'below_min' });
    expect(validateSelections(bowlOrBurrito, sel)).toBe('Pick at least 1 option for Tortilla');
  });

  it('8. Bowl hides Tortilla: not enforced, its picks kept in state but not sent or priced', () => {
    const sel = { 'g-style': ['bowl'], 'g-tortilla': ['corn'], 'g-rice': ['brown'] };
    expect(activeGroups(bowlOrBurrito, sel).map((g) => g.id)).toEqual(['g-style', 'g-rice']);
    expect(selectionProblem(bowlOrBurrito, sel)).toBeNull();
    expect(flattenSelections(bowlOrBurrito, sel).map((m) => m.option_id)).toEqual(['bowl', 'brown']);
    expect(modifierDelta(bowlOrBurrito, sel)).toBe(0.5);
    // Back to Burrito: the corn tortilla the diner chose is still there.
    expect(flattenSelections(bowlOrBurrito, { ...sel, 'g-style': ['burrito'] }).map((m) => m.option_id)).toEqual([
      'burrito',
      'corn',
    ]);
  });

  it('9. the size group comes first and its pick sets how many meats', () => {
    const large = { 'g-tray': ['large'], 'g-meats': ['chicken', 'beef'] };
    const [first, second] = activeGroups(catering, large);
    expect(first!.id).toBe('g-tray');
    expect(second).toMatchObject({ id: 'g-meats', min_select: 1, max_select: 2 });
    expect(selectionProblem(catering, large)).toBeNull();
    const small = { ...large, 'g-tray': ['small'] };
    expect(activeGroups(catering, small)[1]!.max_select).toBe(1);
    expect(selectionProblem(catering, small)).toEqual({ group_id: 'g-meats', reason: 'above_max' });
    // Large -> Small never drops a meat by itself; the sheet says why Add is off.
    expect(validateSelections(catering, small)).toBe('Pick at most 1 option for Meats');
  });

  it('10. two limits on one group: smallest max, largest min, min clamped to max', () => {
    const target = group('g-t', { is_required: true, min_select: 1, max_select: 5, options: [opt('x', 'X')] });
    const src = group('g-s', {
      options: [
        { ...opt('a', 'A'), rules: [limit('g-t', 4, 3)] },
        { ...opt('b', 'B'), rules: [limit('g-t', 2, 1)] },
      ],
    });
    const t = activeGroups([src, target], { 'g-s': ['a', 'b'] }).find((g) => g.id === 'g-t');
    expect([t!.min_select, t!.max_select]).toEqual([2, 2]);
  });

  it('11. a rule aimed at a library group reaches the dish copy of it', () => {
    const copy = group('g-copy', { source_group_id: 'g-lib', options: [opt('x', 'X')] });
    const src = group('g-s', { options: [{ ...opt('a', 'A'), rules: [show('g-lib')] }, opt('b', 'B')] });
    expect(activeGroups([src, copy], { 'g-s': ['b'] }).map((g) => g.id)).toEqual(['g-s']);
    expect(activeGroups([src, copy], { 'g-s': ['a'] }).map((g) => g.id)).toEqual(['g-s', 'g-copy']);
  });

  it('11b. a rule aimed at a group the dish does not show is ignored', () => {
    const src = group('g-s', { options: [{ ...opt('a', 'A'), rules: [show('g-elsewhere'), limit('g-elsewhere', 1)] }] });
    expect(selectionProblem([src], { 'g-s': ['a'] })).toBeNull();
  });

  it('12. more units than max_quantity is over_max_quantity', () => {
    const toppings = group('g-top', { options: [many(opt('egg', 'Fried egg', 1), 2)] });
    expect(selectionProblem([toppings], { 'g-top': ['egg', 'egg', 'egg'] })).toEqual({
      group_id: 'g-top',
      option_id: 'egg',
      reason: 'over_max_quantity',
    });
  });

  it('12b. max_quantity reads as 1 in a single or size group', () => {
    const single = group('g-one', { selection_type: 'single', max_select: 1, options: [many(opt('a', 'A'), 5)] });
    expect(selectionProblem([single], { 'g-one': ['a', 'a'] })?.reason).toBe('over_max_quantity');
  });

  it('13. a single group with two options is above_max', () => {
    const single = group('g-one', { selection_type: 'single', max_select: 3, options: [opt('a', 'A'), opt('b', 'B')] });
    expect(selectionProblem([single], { 'g-one': ['a', 'b'] })).toEqual({ group_id: 'g-one', reason: 'above_max' });
    // A size group is one pick whatever its selection_type says, as place-order reads it.
    const sizeGroup = { ...single, kind: 'size' as const, selection_type: 'multiple' as const };
    expect(selectionProblem([sizeGroup], { 'g-one': ['a', 'b'] })).toEqual({ group_id: 'g-one', reason: 'above_max' });
  });

  it('14. a max_select of null reads as 1', () => {
    const g = group('g-n', { max_select: null as unknown as number, options: [opt('a', 'A'), opt('b', 'B')] });
    expect(selectionProblem([g], { 'g-n': ['a', 'b'] })).toEqual({ group_id: 'g-n', reason: 'above_max' });
  });

  it('15. a required group with nothing picked is below_min', () => {
    expect(selectionProblem([meats], {})).toEqual({ group_id: 'g-meats', reason: 'below_min' });
  });

  it('16. groups that reveal each other in a loop stay hidden, and the engine ends', () => {
    const a = group('g-a', { options: [{ ...opt('a1', 'A1'), rules: [show('g-b')] }] });
    const b = group('g-b', { options: [{ ...opt('b1', 'B1'), rules: [show('g-a')] }] });
    const sel = { 'g-a': ['a1'], 'g-b': ['b1'] };
    expect(activeGroups([a, b], sel)).toEqual([]);
    expect(modifierDelta([a, b], sel)).toBe(0);
  });

  it('activeGroups hands back the same group object when no limit changes it', () => {
    expect(activeGroups([extras], {})[0]).toBe(extras);
  });
});

describe('dishGroups', () => {
  const tree = { groups: { 'g-size': size, 'g-extras': extras }, links: { dish: ['g-extras', 'g-gone', 'g-size'] } };

  it('reads a dish groups from the branch tree in link order, skipping ids the tree lacks', () => {
    expect(dishGroups(tree, 'dish')).toEqual([extras, size]);
    expect(dishGroups(tree, 'other')).toEqual([]);
  });

  it('is empty when the tree could not be read', () => {
    expect(dishGroups(null, 'dish')).toEqual([]);
  });
});

describe('stepOption', () => {
  const g = group('g-sauce', { max_select: 4, options: [many(opt('ranch', 'Ranch'), 3), opt('bbq', 'BBQ')] });

  it('adds one unit at a time up to the option max_quantity', () => {
    expect(stepOption(g, { 'g-sauce': ['ranch'] }, 'ranch', 1)).toEqual(['ranch', 'ranch']);
    const three = { 'g-sauce': ['ranch', 'ranch', 'ranch'] };
    expect(stepOption(g, three, 'ranch', 1)).toEqual(['ranch', 'ranch', 'ranch']);
  });

  it('stops at the group max, counting units', () => {
    const full = { 'g-sauce': ['ranch', 'ranch', 'bbq', 'ranch'] };
    expect(stepOption({ ...g, options: [many(opt('ranch', 'Ranch'), 5), opt('bbq', 'BBQ')] }, full, 'ranch', 1)).toEqual(
      full['g-sauce'],
    );
  });

  it('takes one unit away, and does nothing for an option not picked', () => {
    expect(stepOption(g, { 'g-sauce': ['ranch', 'bbq', 'ranch'] }, 'ranch', -1)).toEqual(['ranch', 'bbq']);
    expect(stepOption(g, { 'g-sauce': ['bbq'] }, 'ranch', -1)).toEqual(['bbq']);
  });

  it('ignores an option the group does not offer', () => {
    expect(stepOption(g, {}, 'ghost', 1)).toEqual([]);
  });

  it('toggleOption un-picks every unit of an option', () => {
    expect(toggleOption(g, { 'g-sauce': ['ranch', 'bbq', 'ranch'] }, 'ranch')).toEqual(['bbq']);
  });

  it('toggleOption un-picks one meat after Large -> Small, keeping the other', () => {
    const small = { 'g-tray': ['small'], 'g-meats': ['chicken', 'beef'] };
    const capped = activeGroups(catering, small).find((x) => x.id === 'g-meats')!;
    expect(capped.max_select).toBe(1);
    expect(toggleOption(capped, small, 'chicken')).toEqual(['beef']);
  });
});

describe('entries and keys with units', () => {
  const m = (option_id: string, quantity?: number) => ({ option_id, quantity });

  it('entryDelta is the unit delta times the units that are not free; absent fields read as 1 and 0', () => {
    expect(entryDelta({ price_delta: 0.5 })).toBe(0.5);
    expect(entryDelta({ price_delta: 0.5, quantity: 3, free_quantity: 2 })).toBe(0.5);
    expect(entryDelta({ price_delta: -0.25, quantity: 2 })).toBe(-0.5);
  });

  it('entryLabel adds the count only past one', () => {
    expect(entryLabel({ option_name: 'Ranch' })).toBe('Ranch');
    expect(entryLabel({ option_name: 'Ranch', quantity: 1 })).toBe('Ranch');
    expect(entryLabel({ option_name: 'Ranch', quantity: 3 })).toBe('Ranch ×3');
  });

  it('lineSignature is unchanged for one unit and differs for two', () => {
    expect(lineSignature('i1', [m('a', 1), m('b')])).toBe(optionLineSignature('i1', ['a', 'b']));
    expect(lineSignature('i1', [m('a', 2)])).toBe('i1|a*2|');
    expect(lineSignature('i1', [m('a', 2)])).not.toBe(lineSignature('i1', [m('a', 1)]));
  });

  it('17. egg by ids and egg by selections fold into one line; two eggs stay apart', () => {
    const { items } = consolidateOrderLines([
      { menu_item_id: 'set-a', quantity: 1, modifier_option_ids: ['egg'] },
      { menu_item_id: 'set-a', quantity: 2, modifier_selections: [{ option_id: 'egg', quantity: 1 }] },
      { menu_item_id: 'set-a', quantity: 1, modifier_option_ids: ['egg'], modifier_selections: [{ option_id: 'egg', quantity: 2 }] },
    ]);
    expect(items).toEqual([
      { menu_item_id: 'set-a', quantity: 3, notes: undefined, modifier_option_ids: ['egg'] },
      {
        menu_item_id: 'set-a',
        quantity: 1,
        notes: undefined,
        modifier_option_ids: ['egg'],
        modifier_selections: [{ option_id: 'egg', quantity: 2 }],
      },
    ]);
  });

  it('sends a line given selections with both fields, a repeated option kept once', () => {
    const { items } = consolidateOrderLines([
      {
        menu_item_id: 'wings',
        quantity: 1,
        modifier_selections: [
          { option_id: 'ranch', quantity: 3 },
          { option_id: 'bbq', quantity: 1 },
          { option_id: 'ranch', quantity: 1 },
        ],
      },
      { menu_item_id: 'plain', quantity: 1, modifier_option_ids: ['x'], modifier_selections: [] },
    ]);
    expect(items[0]).toMatchObject({
      modifier_option_ids: ['ranch', 'bbq'],
      modifier_selections: [
        { option_id: 'ranch', quantity: 3 },
        { option_id: 'bbq', quantity: 1 },
      ],
    });
    // Selections present, even empty, win over the ids.
    expect(items[1]).toMatchObject({ modifier_option_ids: [], modifier_selections: [] });
  });
});
