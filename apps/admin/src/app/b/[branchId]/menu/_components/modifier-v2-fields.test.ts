import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import {
  draftRule,
  GroupV2Fields,
  revealedBy,
  ruleErrorKey,
  ruleTarget,
  ruleTargets,
  takesQuantity,
  unsatisfiable,
  type RuleGroup,
} from './modifier-v2-fields';

const messages = (locale: string, ns: string) =>
  JSON.parse(readFileSync(path.resolve(__dirname, `../../../../../../messages/${locale}/${ns}.json`), 'utf8'));

describe('ruleErrorKey', () => {
  it('maps the guard trigger’s refusals to their sentences', () => {
    expect(ruleErrorKey({ code: '23514', message: 'modifier_rule_cycle' })).toBe('ruleCycle');
    expect(ruleErrorKey({ code: '23514', message: 'modifier_rule_depth' })).toBe('ruleDepth');
    expect(ruleErrorKey({ code: '23514', message: 'modifier_rule_scope' })).toBe('ruleScope');
    expect(ruleErrorKey({ code: '23514', message: 'modifier_rule_branch_mismatch' })).toBe('ruleScope');
    expect(ruleErrorKey({ code: '23514', message: 'modifier_rule_self' })).toBe('ruleScope');
    expect(ruleErrorKey('modifier_rule_cycle')).toBe('ruleCycle');
  });

  it('leaves every other failure to the page’s own error text', () => {
    expect(ruleErrorKey({ code: '23505', message: 'duplicate key value violates unique constraint' })).toBeNull();
    expect(ruleErrorKey({ code: '42501', message: 'new row violates row-level security policy' })).toBeNull();
    expect(ruleErrorKey(new TypeError('Failed to fetch'))).toBeNull();
    expect(ruleErrorKey(null)).toBeNull();
  });
});

describe('unsatisfiable', () => {
  const multiple = { is_required: true, min_select: 2, max_select: 3, selection_type: 'multiple', kind: 'options' };
  const on = (max_quantity = 1) => ({ is_active: true, max_quantity });
  const off = { is_active: false, max_quantity: 5 };

  it('flags a required group whose active options cannot reach its minimum', () => {
    expect(unsatisfiable(multiple, [on(), off])).toBe(true);
    expect(unsatisfiable(multiple, [])).toBe(true);
    expect(unsatisfiable(multiple, [on(), on()])).toBe(false);
    // Max each counts in a multiple group: one option taken twice is enough.
    expect(unsatisfiable(multiple, [on(2)])).toBe(false);
  });

  it('reads max each as 1 in a single or size group, and a single group as one pick', () => {
    expect(unsatisfiable({ ...multiple, selection_type: 'single' }, [on(5)])).toBe(true);
    expect(unsatisfiable({ ...multiple, selection_type: 'single' }, [on(), on(), on()])).toBe(true);
    expect(unsatisfiable({ ...multiple, kind: 'size', selection_type: 'single', min_select: 1, max_select: 1 }, [on()])).toBe(false);
    expect(unsatisfiable({ ...multiple, kind: 'size', selection_type: 'single', min_select: 1, max_select: 1 }, [off])).toBe(true);
  });

  it('flags a minimum above the group’s own maximum, and never an optional group', () => {
    expect(unsatisfiable({ ...multiple, min_select: 3, max_select: 2 }, [on(), on(), on()])).toBe(true);
    expect(unsatisfiable({ ...multiple, max_select: null }, [on(), on()])).toBe(true);
    expect(unsatisfiable({ ...multiple, is_required: false }, [])).toBe(false);
    // Required with no minimum is never enforced (E5).
    expect(unsatisfiable({ ...multiple, min_select: 0 }, [])).toBe(false);
  });
});

describe('takesQuantity', () => {
  it('asks for max each in a multiple group only, never in a size group', () => {
    expect(takesQuantity({ selection_type: 'multiple', kind: 'options' })).toBe(true);
    expect(takesQuantity({ selection_type: 'multiple' })).toBe(true);
    expect(takesQuantity({ selection_type: 'single', kind: 'options' })).toBe(false);
    expect(takesQuantity({ selection_type: 'multiple', kind: 'size' })).toBe(false);
  });
});

describe('rule targets', () => {
  const groups: RuleGroup[] = [
    { id: 'size', name: 'Size', is_required: true, kind: 'size' },
    { id: 'base', name: 'Bowl or burrito', is_required: true, kind: 'options' },
    { id: 'tortilla-copy', name: 'Tortilla', is_required: true, kind: 'options', source_group_id: 'tortilla' },
    { id: 'meats', name: 'Meats', is_required: false },
  ];

  it('offers every group but the option’s own and the size groups', () => {
    expect(ruleTargets(groups, 'base').map((g) => g.id)).toEqual(['tortilla-copy', 'meats']);
  });

  it('names a rule’s target by its id or by the library group a dish copy came from', () => {
    expect(ruleTarget(groups, 'meats')?.name).toBe('Meats');
    expect(ruleTarget(groups, 'tortilla')?.name).toBe('Tortilla');
    expect(ruleTarget(groups, 'gone')).toBeUndefined();
  });

  it('lists the active options whose pick shows a group, the copy’s source included', () => {
    const show = (target: string) => [{ target_group_id: target, effect: 'show' as const, min_select: null, max_select: null }];
    const options = [
      { name: ' Burrito ', is_active: true, rules: show('tortilla') },
      { name: 'Wrap', is_active: false, rules: show('tortilla') },
      { name: 'Taco', is_active: true, rules: show('tortilla-copy') },
      { name: 'Large', is_active: true, rules: [{ target_group_id: 'tortilla', effect: 'limit' as const, min_select: null, max_select: 2 }] },
      { name: 'Bowl', is_active: true, rules: null },
    ];
    expect(revealedBy({ id: 'tortilla-copy', source_group_id: 'tortilla' }, options)).toEqual(['Burrito', 'Taco']);
    expect(revealedBy({ id: 'meats' }, options)).toEqual([]);
  });

  it('builds only rules the table takes', () => {
    const meats = groups[3]!;
    const required = groups[1]!;
    expect(draftRule('show', meats, '', '')).toEqual({ target_group_id: 'meats', effect: 'show', min_select: null, max_select: null });
    expect(draftRule('limit', meats, '1', '2')).toEqual({ target_group_id: 'meats', effect: 'limit', min_select: null, max_select: 2 });
    expect(draftRule('limit', required, '1', '2')).toEqual({ target_group_id: 'base', effect: 'limit', min_select: 1, max_select: 2 });
    expect(draftRule('limit', required, '', '2')).toMatchObject({ min_select: null });
    for (const [min, max] of [['', ''], ['', '0'], ['', '100'], ['', '1.5'], ['3', '2'], ['-1', '2']]) {
      expect(draftRule('limit', required, min!, max!), `${min}..${max}`).toBeNull();
    }
    expect(draftRule('show', undefined, '', '')).toBeNull();
  });
});

describe('GroupV2Fields', () => {
  const render = (group: { kind?: string; selection_type: string; free_quantity?: number }) =>
    renderToStaticMarkup(
      createElement(NextIntlClientProvider, {
        locale: 'en',
        messages: { menuExtras: messages('en', 'menuExtras') },
        timeZone: 'UTC',
        children: createElement(GroupV2Fields, { group, onChange: () => undefined }),
      }),
    );

  it('shows free picks for a multiple group only', () => {
    expect(render({ selection_type: 'multiple', free_quantity: 2 })).toContain('Free picks');
    expect(render({ selection_type: 'single' })).not.toContain('Free picks');
    expect(render({ kind: 'size', selection_type: 'single' })).toContain('checked');
  });
});

describe('messages', () => {
  const leaves = (node: unknown, prefix = ''): Map<string, string> => {
    const out = new Map<string, string>();
    if (typeof node === 'string') out.set(prefix, node);
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        for (const [key, value] of leaves(v, prefix ? `${prefix}.${k}` : k)) out.set(key, value);
      }
    }
    return out;
  };
  /** The {placeholders} a message takes, plural branches' text left out. */
  const placeholders = (message: string) =>
    [...new Set([...message.matchAll(/\{(\w+)(?=[,}])/g)].map((m) => m[1]))].sort().join(' ');

  const sections = (locale: string) => ({
    v2: messages(locale, 'menuExtras').modifiers.v2,
    nutrition: messages(locale, 'menu').nutrition,
    favoritesBadge: messages(locale, 'menu').card.favoritesBadge,
  });

  it('has the v2, nutrition and favorites keys in every locale, with the same placeholders', () => {
    const en = leaves(sections('en'));
    expect(en.get('v2.hiddenUntil')).toContain('{options}');
    expect(en.get('nutrition.servingSize')).toBeTypeOf('string');
    expect(en.get('favoritesBadge')).toContain('{count, plural');
    for (const locale of ['es', 'th', 'vi']) {
      const other = leaves(sections(locale));
      expect([...other.keys()].sort(), locale).toEqual([...en.keys()].sort());
      for (const [key, value] of en) {
        expect(placeholders(other.get(key) ?? ''), `${locale} ${key}`).toBe(placeholders(value));
      }
    }
  });
});
