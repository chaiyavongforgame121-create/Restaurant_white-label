import { describe, expect, it } from 'vitest';
import {
  buildRequest,
  checkUrl,
  chunkText,
  costUsd,
  htmlToText,
  isPrivateIp,
  jwtSub,
  MENU_SCHEMA,
  MODEL,
  outcomeOf,
  parseStartSource,
  pdfFollowUps,
  pdfSplit,
  readAnthropicMessage,
  startUnits,
  unitContent,
  usageOf,
  validateExtraction,
} from '../../../../supabase/functions/import-menu/extract';

/**
 * The pure half of the import-menu edge function (docs/phase2/wave2-ai-import-signage.md §3.5,
 * §3.6, §10), pinned from here because a Deno function cannot run under this app's test runner but
 * supabase/functions/import-menu/extract.ts imports nothing.
 *
 * What is at stake: what the AI's answer may put in front of the merchant (and later into
 * import_menu_batch), what each call costs us, and that the server never fetches a private address.
 */

const BRANCH = '44444444-4444-4444-8444-444444444441';
const JOB = '55555555-5555-4555-8555-555555555551';
const FOLDER = `imports/${BRANCH}/${JOB}`;

function option(key: string, name: string, price = 0, extra: Record<string, unknown> = {}) {
  return { key, name, price, max_quantity: 1, is_default: false, ...extra };
}

function group(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    name: `Group ${key}`,
    kind: 'options',
    required: false,
    min: 0,
    max: null,
    free_quantity: 0,
    options: [option('o1', 'One'), option('o2', 'Two', 1.5)],
    shown_when: [],
    limits_when: [],
    ...extra,
  };
}

function dish(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    description: null,
    price: 12.5,
    price_confidence: 'high',
    confidence: 'high',
    calories: null,
    dietary_tags: [],
    groups: [],
    ...extra,
  };
}

function menu(items: unknown[], extra: Record<string, unknown> = {}) {
  return { page_count: null, currency: 'USD', notes: [], categories: [{ name: 'Bowls', items }], ...extra };
}

function firstItem(raw: unknown) {
  const v = validateExtraction(raw);
  if (!v.ok) throw new Error('expected ok');
  const item = v.value.categories[0]?.items[0];
  if (!item) throw new Error('expected an item');
  return item;
}

describe('validateExtraction', () => {
  it('passes a valid sample through unchanged', () => {
    const raw = menu([
      dish('Poke Bowl', {
        description: 'Tuna, rice, seaweed',
        calories: 640,
        dietary_tags: ['spicy'],
        groups: [
          group('g1', {
            name: 'Size', kind: 'size', required: true, min: 1, max: 1,
            options: [option('o1', 'Regular', 13.5), option('o2', 'Large', 16)],
          }),
          group('g2', {
            name: 'Rice',
            options: [option('o3', 'White'), option('o4', 'Brown', 1.5)],
            shown_when: [{ group_key: 'g1', option_key: 'o2' }],
          }),
        ],
        price: null,
      }),
    ], { notes: ['Prices include tax'] });
    const v = validateExtraction(raw);
    expect(v).toEqual({ ok: true, value: raw });
  });

  it('refuses anything that is not a menu object', () => {
    expect(validateExtraction(null).ok).toBe(false);
    expect(validateExtraction('{}').ok).toBe(false);
    expect(validateExtraction({ categories: 'x' }).ok).toBe(false);
  });

  it('drops a nameless dish and a category left empty', () => {
    const v = validateExtraction({
      ...menu([dish('  '), dish('Pad Thai')]),
      categories: [
        { name: 'Noodles', items: [dish('  '), dish('Pad Thai')] },
        { name: 'Empty', items: [dish('')] },
        { name: '', items: [dish('Orphan')] },
      ],
    });
    expect(v.ok && v.value.categories.map((c) => [c.name, c.items.map((i) => i.name)])).toEqual([
      ['Noodles', ['Pad Thai']],
    ]);
  });

  it('a price of 12000 becomes null with low confidence; prices round to cents', () => {
    expect(firstItem(menu([dish('Lobster', { price: 12000 })]))).toMatchObject({ price: null, price_confidence: 'low' });
    expect(firstItem(menu([dish('Neg', { price: -1 })]))).toMatchObject({ price: null, price_confidence: 'low' });
    expect(firstItem(menu([dish('Tea', { price: 2.499 })]))).toMatchObject({ price: 2.5, price_confidence: 'high' });
    expect(firstItem(menu([dish('Soup', { price: '9' })]))).toMatchObject({ price: null, price_confidence: 'low' });
  });

  it('clamps calories and keeps only the four dietary tags', () => {
    expect(firstItem(menu([dish('A', { calories: 9000, dietary_tags: ['vegan', 'nuts', 'vegan'] })])))
      .toMatchObject({ calories: null, dietary_tags: ['vegan'] });
  });

  it('forces a size group to the v2 size shape', () => {
    const item = firstItem(menu([dish('Bowl', {
      groups: [group('g1', {
        kind: 'size', required: false, min: 0, max: 3, free_quantity: 2,
        options: [option('o1', 'S', 10, { max_quantity: 4 }), option('o2', 'L', 12000)],
      })],
    })]));
    expect(item.groups[0]).toMatchObject({
      kind: 'size', required: true, min: 1, max: 1, free_quantity: 0,
      options: [{ price: 10, max_quantity: 1 }, { price: 9999.99, max_quantity: 1 }],
    });
  });

  it('a size group with one option becomes an options group', () => {
    const item = firstItem(menu([dish('Bowl', {
      groups: [group('g1', { kind: 'size', options: [option('o1', 'Only', 10)] })],
    })]));
    expect(item.groups[0]?.kind).toBe('options');
  });

  it('fixes max < min and clamps ranges; single choice allows one of each', () => {
    const item = firstItem(menu([dish('Bowl', {
      groups: [
        group('g1', { min: 3, max: 2 }),
        group('g2', { min: 40, max: 0, free_quantity: 500 }),
        group('g3', { max: 1, options: [option('o1', 'A', 0, { max_quantity: 5 }), option('o2', 'B', 5000)] }),
      ],
    })]));
    expect(item.groups.map((g) => [g.min, g.max, g.free_quantity])).toEqual([[3, 3, 0], [20, 20, 99], [0, 1, 0]]);
    expect(item.groups[2]?.options.map((o) => [o.price, o.max_quantity])).toEqual([[0, 1], [1000, 1]]);
  });

  it('renames duplicate keys within a dish and keeps rules pointing at the right option', () => {
    const item = firstItem(menu([dish('Bowl', {
      groups: [
        group('g1', { options: [option('o1', 'Bowl'), option('o1', 'Plate')] }),
        group('g1', { options: [option('o1', 'Rice')], shown_when: [{ group_key: 'g1', option_key: 'o1' }] }),
      ],
    })]));
    expect(item.groups.map((g) => g.key)).toEqual(['g1', 'g1b']);
    expect(item.groups.flatMap((g) => g.options.map((o) => o.key))).toEqual(['o1', 'o1b', 'o1c']);
    // "g1" names the first group with that key; its "o1" is Bowl.
    expect(item.groups[1]?.shown_when).toEqual([{ group_key: 'g1', option_key: 'o1' }]);
  });

  it('drops rules to a missing key or to their own group, and clamps limit rules', () => {
    const item = firstItem(menu([dish('Bowl', {
      groups: [
        group('g1', { kind: 'size', options: [option('o1', 'S', 10), option('o2', 'L', 12)] }),
        group('g2', {
          shown_when: [
            { group_key: 'g9', option_key: 'o1' },
            { group_key: 'g1', option_key: 'o9' },
            { group_key: 'g2', option_key: 'o1' },
            { group_key: 'g1', option_key: 'o1' },
          ],
          limits_when: [
            { group_key: 'g1', option_key: 'o2', min: 30, max: 50 },
            { group_key: 'g2', option_key: 'o1', min: null, max: 2 },
          ],
        }),
      ],
    })]));
    expect(item.groups[1]?.shown_when).toEqual([{ group_key: 'g1', option_key: 'o1' }]);
    expect(item.groups[1]?.limits_when).toEqual([{ group_key: 'g1', option_key: 'o2', min: 20, max: 20 }]);
  });

  it('cuts at 300 dishes, 12 groups, 40 options and 10 notes', () => {
    const many = Array.from({ length: 301 }, (_, i) => dish(`Dish ${i}`));
    const v = validateExtraction({
      ...menu([]),
      notes: Array.from({ length: 12 }, (_, i) => `note ${i}`),
      categories: [{ name: 'A', items: many.slice(0, 200) }, { name: 'B', items: many.slice(200) }],
    });
    expect(v.ok && v.value.categories.reduce((n, c) => n + c.items.length, 0)).toBe(300);
    expect(v.ok && v.value.notes.length).toBe(10);
    const item = firstItem(menu([dish('Big', {
      groups: Array.from({ length: 13 }, (_, i) => group(`g${i}`, {
        options: Array.from({ length: 41 }, (_, j) => option(`o${j}`, `Opt ${j}`)),
      })),
    })]));
    expect(item.groups).toHaveLength(12);
    expect(item.groups[0]?.options).toHaveLength(40);
  });

  it('trims names to 120 code points without splitting an emoji', () => {
    const item = firstItem(menu([dish(`${'a'.repeat(119)}🍜🍜`, { description: '   ' })]));
    expect(Array.from(item.name)).toHaveLength(120);
    expect(item.name.endsWith('🍜')).toBe(true);
    expect(item.description).toBeNull();
  });
});

describe('readAnthropicMessage and outcomeOf', () => {
  const json = JSON.stringify(menu([dish('Pad Thai')]));

  it('reads the text block after a thinking block', () => {
    const body = {
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: json }],
    };
    expect(readAnthropicMessage(body)).toEqual({ kind: 'ok', json: JSON.parse(json) });
    expect(outcomeOf(200, body)).toMatchObject({ status: 'done', result: { categories: [{ name: 'Bowls' }] } });
  });

  it('refusal, max_tokens and non-JSON text', () => {
    expect(readAnthropicMessage({ stop_reason: 'refusal', content: [] })).toEqual({ kind: 'refusal' });
    expect(readAnthropicMessage({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"a"' }] }))
      .toEqual({ kind: 'truncated' });
    expect(readAnthropicMessage({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Here is the menu' }] }))
      .toEqual({ kind: 'bad' });
    expect(readAnthropicMessage({ stop_reason: 'end_turn', content: [] })).toEqual({ kind: 'bad' });
  });

  it('maps every answer to the unit error codes of §3.5', () => {
    expect(outcomeOf(null, null)).toEqual({ status: 'failed', error: 'ai_unavailable', retryable: true });
    expect(outcomeOf(529, {})).toEqual({ status: 'failed', error: 'ai_unavailable', retryable: true });
    expect(outcomeOf(429, {})).toEqual({ status: 'failed', error: 'ai_unavailable', retryable: true });
    expect(outcomeOf(400, {})).toEqual({ status: 'failed', error: 'source_unreadable', retryable: false });
    expect(outcomeOf(401, {})).toEqual({ status: 'failed', error: 'ai_unavailable', retryable: false });
    expect(outcomeOf(200, { stop_reason: 'refusal' })).toEqual({ status: 'failed', error: 'ai_refused', retryable: false });
    expect(outcomeOf(200, { stop_reason: 'max_tokens' })).toEqual({ status: 'failed', error: 'unit_truncated', retryable: false });
    expect(outcomeOf(200, null)).toEqual({ status: 'failed', error: 'invalid_ai_output', retryable: true });
    expect(outcomeOf(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: '[]' }] }))
      .toEqual({ status: 'failed', error: 'invalid_ai_output', retryable: true });
  });
});

describe('costUsd and usageOf', () => {
  it('50K in / 5K out on Haiku 5.5 is $0.0075', () => {
    expect(costUsd('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 5_000 })).toBe(0.0075);
  });

  it('a prompt over 100K (cache tokens count) uses the higher card', () => {
    expect(costUsd('claude-haiku-5-5', {
      input_tokens: 100_000, cache_creation_input_tokens: 30_000, cache_read_input_tokens: 20_000, output_tokens: 2_000,
    })).toBe(0.08); // (150K × 0.50 + 2K × 2.50) / 1e6
  });

  it('an unknown model costs null', () => {
    expect(costUsd('claude-haiku-4-5', { input_tokens: 1, output_tokens: 1 })).toBeNull();
  });

  it('usageOf stores prompt tokens as billed, or null without usage', () => {
    expect(usageOf({ usage: { input_tokens: 3000, cache_read_input_tokens: 1000, output_tokens: 6000 } }))
      .toEqual({ input_tokens: 4000, output_tokens: 6000, cost_usd: 0.0034 });
    expect(usageOf({ type: 'error' })).toBeNull();
  });
});

describe('the Anthropic request', () => {
  it('current Haiku, structured output, no forced tool, sampling, prefill or thinking field', () => {
    const req = buildRequest([{ type: 'text', text: 'x' }]);
    expect(MODEL).toBe('claude-haiku-5-5');
    expect(req).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 12000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: MENU_SCHEMA } },
    });
    for (const k of ['temperature', 'top_p', 'top_k', 'tool_choice', 'tools', 'thinking']) expect(req).not.toHaveProperty(k);
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0]?.role).toBe('user');
  });

  it('MENU_SCHEMA: additionalProperties false and every property required on every object, no $ref', () => {
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}[${i}]`));
      if (!node || typeof node !== 'object') return;
      const o = node as Record<string, unknown>;
      expect(o, path).not.toHaveProperty('$ref');
      expect(o, path).not.toHaveProperty('$defs');
      if (o.type === 'object') {
        expect(o.additionalProperties, path).toBe(false);
        expect([...(o.required as string[])].sort(), path).toEqual(Object.keys(o.properties as object).sort());
      }
      if ('enum' in o) expect(o.type, path).toBe('string');
      for (const [k, v] of Object.entries(o)) walk(v, `${path}.${k}`);
    };
    walk(MENU_SCHEMA, 'schema');
  });

  it('content blocks per unit kind end with the unit instruction', () => {
    expect(unitContent({ kind: 'image', path: 'p' }, 'https://x/p.jpg', 'photos')).toEqual([
      { type: 'image', source: { type: 'url', url: 'https://x/p.jpg' } },
      { type: 'text', text: 'Read this photo.' },
    ]);
    const pdf = unitContent({ kind: 'pdf', path: 'p', from: 3, to: 4 }, 'https://x/m.pdf', 'pdf');
    expect(pdf[0]).toEqual({ type: 'document', source: { type: 'url', url: 'https://x/m.pdf' } });
    expect(JSON.stringify(pdf[1])).toContain('pages 3 to 4');
    const rows = unitContent({ kind: 'text', text: 'a,b\n1,2', label: 'Rows 1–150' }, null, 'rows');
    expect(rows).toEqual([
      { type: 'text', text: 'a,b\n1,2' },
      { type: 'text', text: 'This is part of a spreadsheet (Rows 1–150); the first line is its header.' },
    ]);
    expect(JSON.stringify(unitContent({ kind: 'text', text: 't', label: 'myrestaurant.com' }, null, 'url')))
      .toContain("restaurant's website myrestaurant.com");
  });
});

describe('checkUrl and isPrivateIp', () => {
  it('only public http(s) on the default ports, no credentials', () => {
    expect(checkUrl('https://myrestaurant.com/menu')?.href).toBe('https://myrestaurant.com/menu');
    expect(checkUrl('http://myrestaurant.com:80/')).not.toBeNull();
    expect(checkUrl('ftp://myrestaurant.com/menu')).toBeNull();
    expect(checkUrl('file:///etc/passwd')).toBeNull();
    expect(checkUrl('https://user:pw@myrestaurant.com/')).toBeNull();
    expect(checkUrl('https://myrestaurant.com:8080/')).toBeNull();
    expect(checkUrl('/menu')).toBeNull();
    expect(checkUrl(42)).toBeNull();
  });

  it('private addresses, local names and marketplaces are refused', () => {
    for (const url of [
      'http://10.0.0.1/', 'http://172.20.1.1/', 'http://169.254.169.254/latest/meta-data', 'http://127.0.0.1/',
      'http://2130706433/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fd00::1]/', 'http://[fe80::1]/',
      'http://localhost/', 'http://localhost./', 'http://printer.local/', 'http://db.internal/', 'http://app.localhost/',
      'http://intranet/', 'https://www.doordash.com/store/1', 'https://order.ubereats.com/x', 'https://yelp.com/biz/x',
      'https://maps.app.goo.gl/abc',
    ]) {
      expect(checkUrl(url), url).toBeNull();
    }
    expect(checkUrl('http://8.8.8.8/')).not.toBeNull();
    expect(checkUrl('https://notdoordash.com/')).not.toBeNull();
  });

  it('isPrivateIp covers the §3.6 ranges in v4 and v6 forms', () => {
    for (const ip of [
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
      '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', '[::1]', 'fc00::1', 'fdff::1',
      'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.1.2.3', '64:ff9b::10.0.0.1', 'not-an-ip',
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });
});

describe('htmlToText and chunkText', () => {
  it('removes scripts and styles, keeps JSON-LD, decodes entities, separates table cells', () => {
    const html = `<html><head><title>T</title><style>.a{color:red}</style>
      <script>var secret = 1;</script>
      <script type="application/ld+json">{ "@type": "Menu",  "name": "Dinner" }</script></head>
      <body><h1>Our&nbsp;Menu</h1><p>Fish &amp; Chips &#8211; &#x24;12</p>
      <table><tr><td>Pad Thai</td><td>$11</td></tr><tr><th>Tea</th><td>$2</td></tr></table>
      <!-- hidden --><noscript>Enable JS</noscript></body></html>`;
    const text = htmlToText(html);
    expect(text).not.toMatch(/secret|color:red|hidden|Enable JS|<|>/);
    expect(text).toContain('Our Menu');
    expect(text).toContain('Fish & Chips – $12');
    expect(text).toContain('Pad Thai | $11');
    expect(text).toContain('Tea | $2');
    expect(text).toContain('{"@type":"Menu","name":"Dinner"}');
  });

  it('splits on lines and no chunk is over the limit', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}:${'x'.repeat(i % 7)}`);
    const chunks = chunkText(lines.join('\n'), 60);
    expect(chunks.every((c) => c.length <= 60)).toBe(true);
    expect(chunks.join('\n')).toBe(lines.join('\n'));
    const long = chunkText(`short\n${'y'.repeat(130)}`, 50);
    expect(long).toEqual(['short', 'y'.repeat(50), 'y'.repeat(50), 'y'.repeat(30)]);
    expect(chunkText('a😀b', 2)).toEqual(['a', '😀', 'b']);
    expect(chunkText('\n \n', 10)).toEqual([]);
  });
});

describe('jwtSub', () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const USER = '66666666-6666-4666-8666-666666666666';

  it('reads the sub of a token, with or without the Bearer prefix', () => {
    const token = `${b64({ alg: 'HS256' })}.${b64({ sub: USER, role: 'authenticated', name: 'Ånne ร้าน' })}.sig`;
    expect(jwtSub(token)).toBe(USER);
    expect(jwtSub(`Bearer ${token}`)).toBe(USER);
  });

  it('null for junk or a sub that is not a user id', () => {
    expect(jwtSub('nope')).toBeNull();
    expect(jwtSub('a.!!!.c')).toBeNull();
    expect(jwtSub(`${b64({})}.${b64({ sub: 'anon' })}.s`)).toBeNull();
  });
});

describe('start body and units', () => {
  it('photos: 1 to 10 distinct files in the job folder', () => {
    expect(parseStartSource({ kind: 'photos', paths: [`${FOLDER}/0.jpg`, `${FOLDER}/1.jpg`] }, BRANCH, JOB))
      .toEqual({ ok: true, source: { kind: 'photos', paths: [`${FOLDER}/0.jpg`, `${FOLDER}/1.jpg`] } });
    expect(parseStartSource({ kind: 'photos', paths: [] }, BRANCH, JOB)).toEqual({ ok: false, error: 'invalid_body' });
    expect(parseStartSource({ kind: 'photos', paths: Array.from({ length: 11 }, (_, i) => `${FOLDER}/${i}.jpg`) }, BRANCH, JOB))
      .toEqual({ ok: false, error: 'too_many_files' });
    for (const bad of [
      `imports/${BRANCH}/${'5'.repeat(8)}-5555-4555-8555-555555555552/0.jpg`,
      `${FOLDER}/../0.jpg`,
      `${FOLDER}/a/0.jpg`,
      `menu/${BRANCH}/${JOB}/0.jpg`,
      `${FOLDER}/0.exe`,
    ]) {
      expect(parseStartSource({ kind: 'photos', paths: [bad] }, BRANCH, JOB), bad).toEqual({ ok: false, error: 'bad_paths' });
    }
    expect(parseStartSource({ kind: 'photos', paths: [`${FOLDER}/0.jpg`, `${FOLDER}/0.jpg`] }, BRANCH, JOB))
      .toEqual({ ok: false, error: 'bad_paths' });
  });

  it('pdf: one file; unit 0 reads pages 1–2', () => {
    const parsed = parseStartSource({ kind: 'pdf', path: `${FOLDER}/menu.pdf` }, BRANCH, JOB);
    expect(parsed.ok && parsed.source.kind === 'pdf' && startUnits(parsed.source))
      .toEqual([{ kind: 'pdf', path: `${FOLDER}/menu.pdf`, from: 1, to: 2 }]);
    expect(parseStartSource({ kind: 'pdf', path: `${FOLDER}/menu.jpg` }, BRANCH, JOB)).toEqual({ ok: false, error: 'bad_paths' });
  });

  it('rows: labelled units, 2,000 rows and 400 KB at most', () => {
    const chunk = (n: number, from: number) =>
      ['name,price', ...Array.from({ length: n }, (_, i) => `Dish ${from + i},9`)].join('\n');
    const parsed = parseStartSource({ kind: 'rows', chunks: [chunk(150, 1), chunk(20, 151)] }, BRANCH, JOB);
    expect(parsed.ok && parsed.source.kind === 'rows' && startUnits(parsed.source).map((u) => u.kind === 'text' && u.label))
      .toEqual(['Rows 1–150', 'Rows 151–170']);
    expect(parseStartSource({ kind: 'rows', chunks: Array.from({ length: 14 }, () => chunk(150, 1)) }, BRANCH, JOB))
      .toEqual({ ok: false, error: 'too_many_rows' });
    expect(parseStartSource({ kind: 'rows', chunks: ['a,b\n' + 'x'.repeat(410 * 1024)] }, BRANCH, JOB))
      .toEqual({ ok: false, error: 'file_too_large' });
    expect(parseStartSource({ kind: 'rows', chunks: ['  '] }, BRANCH, JOB)).toEqual({ ok: false, error: 'invalid_body' });
  });

  it('url: the merchant confirms it is their own site; marketplaces refused', () => {
    expect(parseStartSource({ kind: 'url', url: 'https://myrestaurant.com/menu' }, BRANCH, JOB))
      .toEqual({ ok: false, error: 'own_site_required' });
    expect(parseStartSource({ kind: 'url', url: 'https://www.doordash.com/x', own_site: true }, BRANCH, JOB))
      .toEqual({ ok: false, error: 'url_not_allowed' });
    const ok = parseStartSource({ kind: 'url', url: 'https://myrestaurant.com/menu', own_site: true }, BRANCH, JOB);
    expect(ok.ok && ok.source.kind === 'url' && ok.source.url.hostname).toBe('myrestaurant.com');
    expect(parseStartSource({ kind: 'fax' }, BRANCH, JOB)).toEqual({ ok: false, error: 'invalid_body' });
  });
});

describe('PDF units', () => {
  const pdf = (from: number, to: number) => ({ kind: 'pdf' as const, path: `${FOLDER}/menu.pdf`, from, to });

  it('page 1 reports 7 pages: units for pages 3–4, 5–6 and 7', () => {
    expect(pdfFollowUps([{ idx: 0, source: pdf(1, 2) }], 7)).toEqual([
      { idx: 1, source: pdf(3, 4) },
      { idx: 2, source: pdf(5, 6) },
      { idx: 3, source: pdf(7, 7) },
    ]);
  });

  it('stops at page 24, adds nothing already covered, and never passes unit 29', () => {
    expect(pdfFollowUps([{ idx: 0, source: pdf(1, 2) }], 100)).toHaveLength(11);
    expect(pdfFollowUps([{ idx: 0, source: pdf(1, 2) }, { idx: 1, source: pdf(3, 4) }], 4)).toEqual([]);
    expect(pdfFollowUps([{ idx: 27, source: pdf(1, 2) }], 24).map((u) => u.idx)).toEqual([28, 29]);
  });

  it('a truncated unit 0 splits into pages 1 and 2; page 1 then plans pages 3 on', () => {
    const split = pdfSplit([{ idx: 0, source: pdf(1, 2) }], pdf(1, 2));
    expect(split).toEqual([{ idx: 1, source: pdf(1, 1) }, { idx: 2, source: pdf(2, 2) }]);
    expect(pdfFollowUps([{ idx: 0, source: pdf(1, 2) }, ...split], 4)).toEqual([{ idx: 3, source: pdf(3, 4) }]);
    expect(pdfSplit([{ idx: 0, source: pdf(1, 1) }], pdf(1, 1))).toEqual([]);
    expect(pdfSplit([{ idx: 28, source: pdf(1, 2) }], pdf(1, 2))).toEqual([]);
  });
});
