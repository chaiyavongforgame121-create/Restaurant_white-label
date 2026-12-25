import { describe, expect, it } from 'vitest';
import {
  buildImportPlan,
  dropBadRules,
  findDuplicates,
  importProblems,
  mergeUnits,
  normalizeName,
  planTooLarge,
  type DraftGroup,
  type DraftItem,
  type ExtractedGroup,
  type ExtractedItem,
  type Extraction,
  type ReviewDraft,
} from './ai-import-model';

const group = (key: string, over: Partial<ExtractedGroup> = {}): ExtractedGroup => ({
  key,
  name: key.toUpperCase(),
  kind: 'options',
  required: false,
  min: 0,
  max: null,
  free_quantity: 0,
  options: [
    { key: `${key}o1`, name: 'One', price: 0, max_quantity: 1, is_default: false },
    { key: `${key}o2`, name: 'Two', price: 1, max_quantity: 1, is_default: false },
  ],
  shown_when: [],
  limits_when: [],
  ...over,
});

const sizes = (key = 's'): ExtractedGroup =>
  group(key, {
    name: 'Size',
    kind: 'size',
    required: true,
    min: 1,
    max: 1,
    options: [
      { key: `${key}o1`, name: 'Regular', price: 12.5, max_quantity: 1, is_default: true },
      { key: `${key}o2`, name: 'Large', price: 15, max_quantity: 1, is_default: false },
    ],
  });

const dish = (name: string, over: Partial<ExtractedItem> = {}): ExtractedItem => ({
  name,
  description: null,
  price: 10,
  price_confidence: 'high',
  confidence: 'high',
  calories: null,
  dietary_tags: [],
  groups: [],
  ...over,
});

const unit = (idx: number, categories: Extraction['categories'], currency: string | null = 'USD') => ({
  idx,
  result: { page_count: null, currency, notes: [], categories },
});

/** A one-category draft of these dishes, all accepted. */
const draftOf = (items: Partial<DraftItem>[], station: string | null = null): ReviewDraft => ({
  currency: 'USD',
  notes: [],
  categories: [
    {
      key: 'c1',
      name: 'Bowls',
      existingId: null,
      station,
      items: items.map((it, n) => ({
        key: `i${n + 1}`,
        accepted: true,
        name: `Dish ${n + 1}`,
        description: null,
        price: 10,
        priceConfidence: 'high',
        confidence: 'high',
        calories: null,
        dietaryTags: [],
        groups: [],
        duplicateOf: null,
        similarTo: null,
        sourceUnit: 0,
        ...it,
      })),
    },
  ],
});

describe('normalizeName', () => {
  it('drops accents, case and punctuation', () => {
    expect(normalizeName('Phở Gà – Spécial!')).toBe('pho ga special');
    expect(normalizeName('  Crème   Brûlée ')).toBe('creme brulee');
  });

  it('drops leading menu numbering but keeps numbers that are part of the name', () => {
    expect(normalizeName('12. Pad Thai')).toBe('pad thai');
    expect(normalizeName('A3) Spring Rolls')).toBe('spring rolls');
    expect(normalizeName('#5 Burger')).toBe('burger');
    expect(normalizeName('2-Piece Chicken')).toBe('2 piece chicken');
    expect(normalizeName('1.5 L Coke')).toBe('1 5 l coke');
    expect(normalizeName('7 Up')).toBe('7 up');
  });

  it('keeps the marks of scripts that spell with them, and drops an emoji with its selector', () => {
    expect(normalizeName('ข้าวผัด')).not.toBe(normalizeName('ขาวผด'));
    expect(normalizeName('ข้าวผัด กุ้ง')).toBe('ข้าวผัด กุ้ง');
    expect(normalizeName('Spicy Noodles 🌶️')).toBe('spicy noodles');
  });
});

describe('mergeUnits', () => {
  it('merges categories by normalized name, first seen order, and matches existing ones', () => {
    const draft = mergeUnits(
      [
        unit(1, [{ name: 'DRINKS', items: [dish('Cola', { price: 2 })] }]),
        unit(0, [
          { name: 'Bowls', items: [dish('Poke')] },
          { name: 'Drinks', items: [dish('Tea', { price: 3 })] },
        ]),
      ],
      [{ id: 'cat-drinks', name: 'drinks' }],
      [],
    );
    expect(draft.categories.map((c) => c.name)).toEqual(['Bowls', 'Drinks']);
    expect(draft.categories[1]!.items.map((i) => i.name)).toEqual(['Tea', 'Cola']);
    expect(draft.categories[1]!.existingId).toBe('cat-drinks');
    expect(draft.categories[0]!.existingId).toBeNull();
    expect(draft.categories[1]!.items[1]!.sourceUnit).toBe(1);
  });

  it('keeps one copy of a dish read twice, the one with more option groups', () => {
    const draft = mergeUnits(
      [
        unit(0, [{ name: 'Bowls', items: [dish('Poke Bowl', { price: 13 })] }]),
        unit(1, [{ name: 'bowls', items: [dish('poke bowl', { price: 13, groups: [group('g1')] }), dish('Poke Bowl', { price: 15 })] }]),
      ],
      [],
      [],
    );
    const items = draft.categories[0]!.items;
    expect(items).toHaveLength(2);
    expect(items[0]!.groups).toHaveLength(1);
    expect(items[0]!.sourceUnit).toBe(1);
    expect(items[1]!.price).toBe(15);
  });

  it('keeps the first currency the AI saw', () => {
    const draft = mergeUnits([unit(0, [], null), unit(1, [], 'THB'), unit(2, [], 'USD')], [], []);
    expect(draft.currency).toBe('THB');
  });
});

describe('findDuplicates', () => {
  const existing = [
    { id: 'd1', name: 'Pad Thai', price: 12 },
    { id: 'd2', name: 'Chicken Teriyaki Bowl', price: 14 },
    { id: 'd3', name: 'Pho', price: 11 },
  ];

  it('rejects an exact normalized match', () => {
    const d = findDuplicates(draftOf([{ name: '7. PAD THAI' }]), existing);
    const it0 = d.categories[0]!.items[0]!;
    expect(it0.duplicateOf?.id).toBe('d1');
    expect(it0.accepted).toBe(false);
  });

  it('badges a near name without rejecting it', () => {
    const d = findDuplicates(draftOf([{ name: 'Chicken Teriyaki Bowls' }, { name: 'Teriyaki Bowl Chicken Teriyaki Bowl' }]), existing);
    const [a, b] = d.categories[0]!.items;
    expect(a!.similarTo?.id).toBe('d2');
    expect(a!.accepted).toBe(true);
    expect(b!.similarTo?.id).toBe('d2');
  });

  it('does not fuzz short names', () => {
    const d = findDuplicates(draftOf([{ name: 'Pho Ga' }, { name: 'Phos' }]), existing);
    expect(d.categories[0]!.items.map((i) => i.similarTo)).toEqual([null, null]);
  });
});

describe('importProblems', () => {
  it('blocks a dish without a price, unless it is sold in sizes', () => {
    const p = importProblems(draftOf([{ price: null, priceConfidence: 'low' }, { price: null, groups: [sizes()] }]));
    expect(p.blocking).toEqual([{ code: 'missing_price', key: 'i1' }]);
    expect(p.attention).toBe(1);
  });

  it('ignores rejected dishes', () => {
    const p = importProblems(draftOf([{ price: null, accepted: false }, {}]));
    expect(p.blocking).toEqual([]);
    expect(p.accepted).toBe(1);
  });

  it('blocks more than 300 dishes and none at all', () => {
    expect(importProblems(draftOf(Array.from({ length: 301 }, () => ({})))).blocking).toContainEqual({ code: 'too_many' });
    expect(importProblems(draftOf([{ accepted: false }])).blocking).toContainEqual({ code: 'nothing_accepted' });
  });

  it('warns on unsure prices and a currency that is not US dollars', () => {
    const d = { ...draftOf([{ priceConfidence: 'medium' }]), currency: 'EUR' };
    const p = importProblems(d);
    expect(p.blocking).toEqual([]);
    expect(p.warnings).toEqual([{ code: 'check_price', key: 'i1' }, { code: 'currency' }]);
    expect(importProblems({ ...d, currency: '$' }).warnings).not.toContainEqual({ code: 'currency' });
  });
});

describe('buildImportPlan', () => {
  it('prices a sized dish at its smallest size, the sizes as deltas', () => {
    const plan = buildImportPlan(draftOf([{ price: null, groups: [sizes()] }]));
    expect(plan.items[0]!.price).toBe(12.5);
    expect(plan.groups[0]).toMatchObject({
      kind: 'size', selection_type: 'single', is_required: true, min_select: 1, max_select: 1, free_quantity: 0,
    });
    expect(plan.groups[0]!.options.map((o) => o.price_delta)).toEqual([0, 2.5]);
  });

  it('maps an open max to the option count, multiple; max 1 to single; required to min ≥ 1', () => {
    const plan = buildImportPlan(
      draftOf([{ groups: [group('a'), group('b', { max: 1, required: true, options: group('x').options.map((o) => ({ ...o, max_quantity: 3 })) })] }]),
    );
    expect(plan.groups[0]).toMatchObject({ selection_type: 'multiple', max_select: 2, min_select: 0, is_required: false });
    expect(plan.groups[1]).toMatchObject({ selection_type: 'single', max_select: 1, min_select: 1, is_required: true });
    expect(plan.groups[1]!.options.every((o) => o.max_quantity === 1)).toBe(true);
  });

  it('shares an identical group across dishes, and keeps groups with different rules apart', () => {
    const base = group('base', { name: 'Base' });
    const rice = (on: string) => group('rice', { name: 'Rice', shown_when: [{ group_key: 'base', option_key: on }] });
    const plan = buildImportPlan(
      draftOf([
        { groups: [group('sauce', { name: 'Sauce' })] },
        { groups: [group('sauce2', { name: 'sauce' })] },
        { groups: [base, rice('baseo1')] },
        { groups: [base, rice('baseo2')] },
      ]),
    );
    const [d1, d2, d3, d4] = plan.items;
    expect(d1!.group_keys).toEqual(d2!.group_keys);
    // Rice is the same group on both; the bases differ in which option reveals it.
    expect(d3!.group_keys[1]).toBe(d4!.group_keys[1]);
    expect(d3!.group_keys[0]).not.toBe(d4!.group_keys[0]);
    expect(plan.groups).toHaveLength(4);
    expect(plan.rules).toHaveLength(2);
  });

  it('maps show and limit rules to option and group keys', () => {
    const s = sizes();
    const toppings = group('t', {
      max: 3,
      shown_when: [{ group_key: 's', option_key: 'so2' }],
      limits_when: [{ group_key: 's', option_key: 'so1', min: null, max: 1 }],
    });
    const plan = buildImportPlan(draftOf([{ price: null, groups: [s, toppings] }]));
    const [gs, gt] = plan.items[0]!.group_keys;
    const sizeGroup = plan.groups.find((g) => g.key === gs)!;
    expect(plan.rules).toEqual([
      { option_key: sizeGroup.options[1]!.key, target_group_key: gt, effect: 'show', min_select: null, max_select: null },
      { option_key: sizeGroup.options[0]!.key, target_group_key: gt, effect: 'limit', min_select: null, max_select: 1 },
    ]);
    // Option keys are unique in the whole plan: rules name an option by its key alone.
    const keys = plan.groups.flatMap((g) => g.options.map((o) => o.key));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('leaves out rejected dishes and categories left empty, and gives dishes their category station', () => {
    const d = draftOf([{ name: 'Kept' }, { name: 'Dropped', accepted: false }], 'hot');
    d.categories.push({ key: 'c2', name: 'Empty', existingId: null, station: null, items: [{ ...d.categories[0]!.items[1]! }] });
    const plan = buildImportPlan(d);
    expect(plan.categories).toEqual([{ key: 'c1', existing_id: null, name: 'Bowls' }]);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({ name: 'Kept', station: 'hot', category_key: 'c1', price: 10 });
  });

  it('never links one group twice to a dish that has two identical ones', () => {
    const plan = buildImportPlan(draftOf([{ groups: [group('a'), group('b', { name: 'A' })] }]));
    const keys = plan.items[0]!.group_keys;
    expect(new Set(keys).size).toBe(2);
  });
});

describe('planTooLarge', () => {
  it('flags a plan past the commit caps that 300 dishes can still reach (here 200 groups)', () => {
    const own = (n: number) =>
      group('g', { options: [{ key: 'o', name: 'Extra', price: n / 100, max_quantity: 1, is_default: false }] });
    const plan = (dishes: number) =>
      buildImportPlan(draftOf(Array.from({ length: dishes }, (_, n) => ({ groups: [own(n)] }))));
    expect(planTooLarge(plan(200))).toBe(false);
    expect(planTooLarge(plan(201))).toBe(true);
  });

  it('keeps the keys of a POS draft, and one key is one group', () => {
    const items = [
      { key: 'sq:item:A', groups: [group('L1'), group('L1')] },
      { key: 'sq:item:B', groups: [group('L1'), group('L2', { name: 'L1', options: group('L1').options.map((o) => ({ ...o, key: `${o.key}b` })) })] },
      { key: 'sq:item:C', accepted: false, groups: [group('L3')] },
    ];
    const pos = buildImportPlan({ ...draftOf(items), keepKeys: true });
    expect(pos.items.map((i) => [i.key, i.group_keys])).toEqual([
      ['sq:item:A', ['L1']],
      ['sq:item:B', ['L1', 'L2']],
    ]);
    // Alike today, but Square may change one of them tomorrow.
    expect(pos.groups.map((g) => [g.key, g.options.map((o) => o.key)])).toEqual([
      ['L1', ['L1o1', 'L1o2']],
      ['L2', ['L1o1b', 'L1o2b']],
    ]);

    const ai = buildImportPlan(draftOf(items.slice(1, 2)));
    expect(ai.groups.map((g) => g.key)).toEqual(['g1', 'g2']);
    expect(ai.items[0]).not.toHaveProperty('key');
  });
});

describe('dropBadRules', () => {
  const show = (group_key: string, option_key = `${group_key}o1`) => ({ group_key, option_key });
  const shownOf = (gs: DraftGroup[]) => Object.fromEntries(gs.map((g) => [g.key, g.shown_when.map((r) => r.group_key)]));

  it('drops a rule that closes a loop', () => {
    const out = dropBadRules([group('a', { shown_when: [show('b')] }), group('b', { shown_when: [show('a')] })]);
    expect(shownOf(out)).toEqual({ a: ['b'], b: [] });
  });

  it('drops the edge that would make a chain 4 deep', () => {
    const out = dropBadRules([
      group('a'),
      group('b', { shown_when: [show('a')] }),
      group('c', { shown_when: [show('b')] }),
      group('d', { shown_when: [show('c')] }),
      group('e', { shown_when: [show('d')] }),
    ]);
    expect(shownOf(out)).toEqual({ a: [], b: ['a'], c: ['b'], d: ['c'], e: [] });
  });

  it('drops rules aimed at a size group, at their own group or at a missing option', () => {
    const out = dropBadRules([
      group('a', { shown_when: [show('a')], limits_when: [{ ...show('a'), min: null, max: 1 }] }),
      { ...sizes('s'), shown_when: [show('a')], limits_when: [{ ...show('a'), min: null, max: 1 }] },
      group('c', { shown_when: [show('a', 'nope'), show('a')] }),
    ]);
    expect(shownOf(out)).toEqual({ a: [], s: [], c: ['a'] });
    expect(out.map((g) => g.limits_when.length)).toEqual([0, 0, 0]);
  });
});
