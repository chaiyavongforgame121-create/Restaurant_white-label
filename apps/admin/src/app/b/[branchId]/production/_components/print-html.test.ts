import { describe, expect, it } from 'vitest';
import { labelsHtml, packListHtml, prepSheetHtml, type PrintWords } from './print-html';
import type { ProductionLabel, ProductionLine } from './production-model';

const words: PrintWords = {
  final: 'W-FINAL',
  notFinal: 'W-NOTFINAL',
  dish: 'W-DISH',
  qty: 'W-QTY',
  dropPoint: 'W-DROP',
  noDropPoint: 'W-NODROP',
  everyone: 'W-EVERYONE',
  nOfTotal: (n, total) => `W-${n}-OF-${total}`,
  allergens: (list) => `W-ALLERGENS(${list})`,
  packedAt: (time) => `W-PACKED(${time})`,
  order: (number) => `W-ORDER(${number})`,
  station: (key) => `W-STATION(${key})`,
};

const label = (over: Partial<ProductionLabel> = {}): ProductionLabel => ({
  name: 'Ann',
  dish: 'Pad Thai',
  options: [],
  n: 1,
  total: 1,
  allergens: [],
  dropPoint: null,
  event: 'Lunch',
  round: null,
  orderNumber: null,
  ...over,
});

const meta = { title: 'Labels', packedAt: '12:00' };

describe('label sheets', () => {
  it('sets each size’s page', () => {
    expect(labelsHtml([label()], '3x2', words, meta)).toContain('@page { size: 3in 2in; margin: 0; }');
    expect(labelsHtml([label()], '4x6', words, meta)).toContain('@page { size: 4in 6in; margin: 0; }');
    expect(labelsHtml([label()], 'letter', words, meta)).toContain('@page { size: letter; margin: 0.5in 0.156in; }');
  });

  it('puts 10 labels on each Avery sheet', () => {
    const html = labelsHtml(Array.from({ length: 23 }, (_, i) => label({ n: i + 1, total: 23 })), 'letter', words, meta);
    const sheets = html.split('<div class="sheet">').slice(1);
    expect(sheets.map((s) => s.split('class="label"').length - 1)).toEqual([10, 10, 3]);
  });

  it('prints the passed words and escapes every merchant and diner text', () => {
    const html = labelsHtml(
      [label({ name: '<b>Ann</b>', dish: 'Pad "Thai"', options: ["Chef's & co"], allergens: ['peanut'], dropPoint: 'Floor <3>', orderNumber: 'A1', n: 2, total: 3 })],
      '3x2',
      words,
      { title: '<x>', packedAt: '12:00' },
    );
    expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
    expect(html).toContain('Pad &quot;Thai&quot;');
    expect(html).toContain('Chef&#39;s &amp; co');
    expect(html).toContain('Floor &lt;3&gt;');
    expect(html).toContain('<title>&lt;x&gt;</title>');
    expect(html).not.toContain('<b>Ann');
    for (const w of ['W-2-OF-3', 'W-ALLERGENS(peanut)', 'W-PACKED(12:00)', 'W-ORDER(A1)']) expect(html).toContain(w);
    expect(labelsHtml([label({ name: null })], '3x2', words, meta)).toContain('W-EVERYONE');
  });
});

describe('prep sheet and pack list', () => {
  it('prep sheet: letter page, station headings, totals and the not-final part, all escaped', () => {
    const html = prepSheetHtml(
      [{ station: 'hot', final: 2, notFinal: 1, rows: [{ key: 'k', name: '<Pad>', options: ['Spicy'], final: 2, notFinal: 1, notes: ['no <nuts>'] }] }],
      { title: 'Prep <1>', details: ['Lunch', '12:00'], final: false },
      words,
    );
    expect(html).toContain('@page { size: letter; margin: 0.5in; }');
    for (const w of ['W-STATION(hot)', 'W-DISH', 'W-QTY', 'W-NOTFINAL: 1', '&lt;Pad&gt;', 'no &lt;nuts&gt;', 'Prep &lt;1&gt;']) {
      expect(html).toContain(w);
    }
    expect(html).toContain('>3<div class="nf">');
  });

  it('pack list: a box per person, drop point headings, no drop point in words', () => {
    const l = (over: Partial<ProductionLine>) => ({ item_name: 'Pad Thai', quantity: 2, menu_item_id: 'pad', combo_contents: null, modifiers: [], notes: null, ...over }) as ProductionLine;
    const html = packListHtml(
      [
        { dropPoint: 'Floor 3', people: [{ name: 'Ann & Bo', lines: [l({ notes: '<hot>' })] }] },
        { dropPoint: null, people: [{ name: null, lines: [l({})] }] },
      ],
      { title: 'Pack', details: [], final: true },
      words,
    );
    expect(html).toContain('W-DROP: Floor 3');
    expect(html).toContain('W-NODROP');
    expect(html).toContain('W-EVERYONE');
    expect(html).toContain('Ann &amp; Bo');
    expect(html).toContain('&lt;hot&gt;');
    expect(html.split('class="box"').length - 1).toBe(2);
    expect(html).toContain('<strong>W-FINAL</strong>');
  });
});
