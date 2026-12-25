// @vitest-environment jsdom
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { UI_LOCALES } from '@favornoms/shared';
import { DialogProvider } from '@favornoms/ui';
import { linkFromKey, squareToExtraction } from '../../../../../../../../supabase/functions/_shared/pos-core';
import { STUB_LOCATION, stubAdapter } from '../../../../../../../../supabase/functions/_shared/pos-stub';
import { buildImportPlan, importProblems, planTooLarge } from '../../menu/import/_components/ai-import-model';
import { AiImportReview } from '../../menu/import/_components/ai-import-review';
import {
  JOB_KINDS,
  JOB_REASONS,
  POS_ERRORS,
  posErrorKey,
  posExtractionToDraft,
  posStatusView,
  type PosExtraction,
  type PosGroup,
  type PosItem,
  type PosStatus,
} from './pos-model';
import { PosView } from './pos-view';

// vitest compiles JSX to React.createElement, and the shared meal-plans-view has no React import.
vi.stubGlobal('React', React);
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {}, replace: () => {} }) }));
/** pos-connect and import_menu_batch, as each test below has them answer. */
const server = vi.hoisted(() => ({ invoke: vi.fn(), rpc: vi.fn() }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke: server.invoke }, rpc: server.rpc }) }));
vi.mock('@favornoms/database/queries', () => ({
  listCategories: async () => [], listKitchenStations: async () => [], listMenuItems: async () => [],
}));

const group = (over: Partial<PosGroup> = {}): PosGroup => ({
  key: 'sq:list:L1', name: 'Add-ons', kind: 'options', required: false, min: 0, max: null,
  options: [
    { key: 'sq:mod:M1', name: 'Egg', price_delta: 2, max_quantity: 1, is_default: false },
    { key: 'sq:mod:M2', name: 'Rice', price_delta: 1.5, max_quantity: 1, is_default: true },
  ],
  ...over,
});
const size = (item: string): PosGroup => ({
  key: `sq:size:${item}`, name: 'Size', kind: 'size', required: true, min: 1, max: 1,
  options: [
    { key: `sq:var:${item}S`, name: 'Small', price_delta: 0, max_quantity: 1, is_default: false },
    { key: `sq:var:${item}L`, name: 'Large', price_delta: 0.2, max_quantity: 1, is_default: false },
  ],
});
const dish = (id: string, over: Partial<PosItem> = {}): PosItem => ({
  key: `sq:item:${id}`, name: `Dish ${id}`, description: null, price: 10.1, groups: [], ...over,
});
const menu = (items: PosItem[], name = 'Mains'): PosExtraction => ({ currency: 'USD', categories: [{ key: 'sq:cat:C1', name, items }] });

describe('posExtractionToDraft', () => {
  it('keeps the keys and finds the category and the dishes that are on the menu already', () => {
    const draft = posExtractionToDraft(
      menu([dish('A', { name: 'Pad Thai' }), dish('B', { name: 'Green Curry' })], ' MAINS '),
      [{ id: 'cat1', name: 'Mains' }],
      [{ id: 'm1', name: 'pad thai', price: 9 }],
    );
    expect(draft.keepKeys).toBe(true);
    expect(draft.categories[0]).toMatchObject({ key: 'sq:cat:C1', existingId: 'cat1' });
    expect(draft.categories[0]!.items.map((i) => [i.key, i.accepted, i.duplicateOf?.id ?? null])).toEqual([
      ['sq:item:A', false, 'm1'],
      ['sq:item:B', true, null],
    ]);
  });

  it('shows a size at its whole price and an option at its extra charge', () => {
    const [it0] = posExtractionToDraft(menu([dish('A', { groups: [size('A'), group()] })]), [], []).categories[0]!.items;
    expect(it0!.groups.map((g) => g.options.map((o) => o.price))).toEqual([[10.1, 10.3], [2, 1.5]]);
  });

  it('counts units when a list has no maximum', () => {
    const many = group({ options: group().options.map((o) => ({ ...o, max_quantity: 3 })) });
    const maxOf = (g: PosGroup) => posExtractionToDraft(menu([dish('A', { groups: [g] })]), [], []).categories[0]!.items[0]!.groups[0]!.max;
    expect([maxOf(group()), maxOf(many), maxOf(group({ max: 1 }))]).toEqual([null, 6, 1]);
  });

  it('asks for the price of a dish that Square prices at the till', () => {
    const draft = posExtractionToDraft(menu([dish('A', { price: null })]), [], []);
    expect(importProblems(draft).blocking).toEqual([{ code: 'missing_price', key: 'sq:item:A' }]);
  });

  it('accepts no more of a big menu than one import takes', () => {
    const accepted = (items: PosItem[]) => {
      const draft = posExtractionToDraft(menu(items), [], [{ id: 'm0', name: 'Dish 0', price: 1 }]);
      expect(importProblems(draft).blocking).toEqual([]);
      expect(planTooLarge(buildImportPlan(draft))).toBe(false);
      return importProblems(draft).accepted;
    };
    const dishes = (n: number, groups: (id: string) => PosGroup[]) => Array.from({ length: n }, (_, i) => dish(`${i}`, { groups: groups(`${i}`) }));
    // Dish 0 is on the menu already and takes no place.
    expect(accepted(dishes(320, () => [group()]))).toBe(300);
    // Every dish in sizes brings a group of its own.
    expect(accepted(dishes(320, (id) => [size(id)]))).toBe(200);
    expect(accepted(dishes(20, (id) => [size(id), group()]))).toBe(19);
  });

  it('turns the demo catalog into a plan whose rows can all be linked', async () => {
    const { objects } = await stubAdapter(() => 0, 'https://x.test').listCatalog();
    const extraction = squareToExtraction(objects, STUB_LOCATION);
    const plan = buildImportPlan(posExtractionToDraft(extraction, [], []));

    expect(plan.items).toHaveLength(8);
    const keys = [plan.categories, plan.groups, plan.groups.flatMap((g) => g.options), plan.items].map((l) => l.map((x) => x.key!));
    for (const list of keys) expect(new Set(list).size).toBe(list.length);
    expect(keys.flat().every((k) => k.length <= 64)).toBe(true);
    // Only a size group stands for nothing in Square.
    expect(keys.flat().filter((k) => !linkFromKey(k))).toEqual(plan.groups.filter((g) => g.kind === 'size').map((g) => g.key));

    // Every sized dish has its own sizes; one list is one group, whoever has it.
    expect(plan.groups.filter((g) => g.kind === 'size')).toHaveLength(2);
    const lists = plan.groups.filter((g) => g.kind === 'options');
    expect(lists).toHaveLength(1);
    expect(plan.items.filter((i) => i.group_keys.includes(lists[0]!.key))).toHaveLength(3);

    // The prices are Square's, through the review and back.
    const square = extraction.categories.flatMap((c) => c.items);
    expect(plan.items.map((i) => i.price)).toEqual(square.map((i) => i.price));
    const deltas = (gs: { key: string; options: { price_delta: number }[] }[]) =>
      Object.fromEntries(gs.map((g) => [g.key, g.options.map((o) => o.price_delta)]));
    expect(deltas(plan.groups)).toEqual(deltas(square.flatMap((i) => i.groups)));
  });
});

const when = (iso: string) => `at ${iso}`;
const row = (config: Record<string, unknown>, last_error: string | null = null) => ({ config, last_error, last_synced_at: null });

describe('posStatusView', () => {
  it('reads a trip to Square that is not over as not connected', () => {
    expect(posStatusView(null, [], 0, when).status).toBe('none');
    expect(posStatusView(row({ status: 'pending' }), [], 0, when).status).toBe('none');
  });

  it('gives the browser what it shows and none of the secrets', () => {
    const view = posStatusView(
      {
        config: {
          status: 'active', environment: 'stub', merchant_name: 'Shop', location_name: 'Main St', unlinked_count: 2,
          order_access: true, order_push: true, ticket_hash: 'SECRET', state_hash: 'SECRET', connected_by: 'SECRET',
        },
        last_error: null,
        last_synced_at: '2026-12-25T10:00:00Z',
      },
      [],
      5,
      when,
    );
    expect(view).toEqual({
      status: 'active', test: true, merchant: 'Shop', location: 'Main St', linked: 5, newItems: 2, orderPush: true, orderAccess: true,
      lastSync: 'at 2026-12-25T10:00:00Z', problem: null, jobs: [],
    });
  });

  it('words what went wrong, and keeps messages for the logs to itself', () => {
    const problem = (status: string, error: string | null) => posStatusView(row({ status }, error), [], 0, when).problem;
    expect(problem('error', 'token_revoked')).toBe('token_revoked');
    expect(problem('active', 'square_unreachable')).toBe('square_unreachable');
    expect(problem('active', 'square_refused: 400 BAD')).toBe('square_refused');
    expect(problem('active', 'duplicate key value')).toBe('sync_failed');
    expect(problem('active', null)).toBeNull();

    const job = (kind: string, last_error: string | null) => ({ id: 'j', kind, last_error, finished_at: null });
    const jobs = [job('pos_order_push', 'square_refused: 400 BAD'), job('pos_reconcile', 'duplicate key value'), job('menu_sync', null)];
    expect(posStatusView(row({ status: 'active' }), jobs, 0, when).jobs).toEqual([
      { id: 'j', kind: 'pos_order_push', at: null, reason: 'square_refused', detail: '400 BAD' },
      { id: 'j', kind: 'pos_reconcile', at: null, reason: 'other', detail: null },
    ]);
  });

  it('knows every refusal of pos-connect that has a sentence', () => {
    expect(posErrorKey('square_unreachable')).toBe('try_again');
    expect(posErrorKey('not_connected')).toBe('stale');
    expect(posErrorKey('order_access_missing')).toBe('order_access_missing');
    expect(posErrorKey('internal')).toBeNull();
  });
});

const NAMES = ['pos', 'menuImport', 'menu', 'common', 'errors', 'catering'] as const;
const messages = Object.fromEntries(
  await Promise.all(UI_LOCALES.map(async (l) => [
    l,
    Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, (await import(`../../../../../../messages/${l}/${n}.json`)).default] as const))),
  ] as const)),
);

/** A missing key or placeholder throws. */
const page = (node: React.ReactNode, locale: string = 'en') =>
  React.createElement(
    NextIntlClientProvider,
    { locale, timeZone: 'UTC', messages: messages[locale], onError: (e: Error) => { throw e; } } as never,
    React.createElement(DialogProvider, null, node),
  );
const render = (node: React.ReactNode, locale?: string) => renderToStaticMarkup(page(node, locale));

const status = (over: Partial<PosStatus> = {}): PosStatus => ({
  status: 'active', test: false, merchant: 'Shop', location: 'Main St', linked: 5, newItems: 2, orderPush: false, orderAccess: false,
  lastSync: 'Dec 25', problem: null, jobs: [], ...over,
});
const view = (over: Partial<React.ComponentProps<typeof PosView>> = {}) =>
  React.createElement(PosView, {
    branchId: 'b1', switchedOn: true, pos: status(), canImport: true, canTest: false, currency: 'USD', connected: null, failed: null, ...over,
  });

describe('the POS page', () => {
  it('renders every state in every language with every word there', () => {
    const jobs = JOB_REASONS.map((reason, i) => ({ id: reason, kind: JOB_KINDS[i % JOB_KINDS.length]!, at: 'Dec 25', reason, detail: null }));
    for (const locale of UI_LOCALES) {
      for (const node of [
        view({ pos: null }),
        view({ pos: status({ status: 'none' }), canTest: true, failed: 'oauth_denied' }),
        view({ pos: status({ status: 'needs_location', location: null }) }),
        view({ pos: status({ status: 'needs_location', location: null }), connected: 'ticket' }),
        view({ pos: status({ status: 'error', problem: 'token_revoked', test: true, jobs }) }),
        view({ pos: status({ jobs, lastSync: null }), connected: '1', canImport: false }),
        ...POS_ERRORS.map((problem) => view({ pos: status({ problem }) })),
      ]) {
        expect(render(node, locale)).not.toContain('undefined');
      }
    }
  });

  it('offers nothing of Square but the way out while the switch is off', () => {
    const off = render(view({ switchedOn: false }));
    expect(off).toContain('Disconnect Square');
    expect(off).not.toContain('Sync now');
    expect(off).not.toContain('Import menu');
    expect(render(view({ switchedOn: false, pos: status({ status: 'none' }) }))).not.toContain('Connect Square');
  });

  it('imports only for someone who can edit the menu, and tests only where the test account opens', () => {
    expect(render(view())).toContain('Import menu from Square');
    expect(render(view({ canImport: false }))).not.toContain('Import menu from Square');
    expect(render(view({ pos: status({ status: 'none' }) }))).not.toContain('test account');
    expect(render(view({ pos: status({ status: 'none' }), canTest: true }))).toContain('Connect the test account');
  });

  it('reviews a POS menu without the words and buttons of the AI', () => {
    const draft = posExtractionToDraft(menu([dish('A', { groups: [size('A'), group()] })]), [], []);
    for (const locale of UI_LOCALES) {
      const html = (source: 'ai' | 'pos') =>
        render(React.createElement(AiImportReview, {
          source, draft, onChange: () => {}, categories: [], stations: [], currency: 'USD', busy: null, error: null, onSubmit: () => {}, onDiscard: () => {},
        }), locale);
      const { pos, menuImport } = messages[locale] as { pos: { import: Record<string, string> }; menuImport: { review: Record<string, string> } };
      for (const text of [pos.import.banner!, pos.import.allergens!]) {
        expect(html('pos')).toContain(text);
        expect(html('ai')).not.toContain(text);
      }
      for (const text of [menuImport.review.rejectUnsure!, menuImport.review.source!]) {
        expect(html('pos')).not.toContain(text);
        expect(html('ai')).toContain(text);
      }
    }
  });
});

describe('pressing the buttons', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }));
  const refusal = (error: string) => ({ data: null, error: { context: new Response(JSON.stringify({ error }), { status: 409 }) } });
  /** What each action of pos-connect answers, in turn. */
  const answers = (by: Record<string, unknown[]>) =>
    server.invoke.mockReset().mockImplementation(async (_url: string, { body }: { body: { action: string } }) => by[body.action]!.shift());
  const sent = (action: string) => server.invoke.mock.calls.map(([, o]) => o.body).filter((b) => b.action === action);

  const mount = async (node: React.ReactNode) => {
    const host = document.body.appendChild(document.createElement('div'));
    await React.act(async () => createRoot(host).render(page(node)));
    const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);
    const press = (label: string) => React.act(async () => button(label)!.click());
    return { host, button, press };
  };

  it('keeps the links of an import until they are saved', async () => {
    const maps = { categories: {}, groups: {}, options: {}, items: { 'sq:item:A': 'row-a' } };
    server.rpc.mockReset().mockResolvedValue({ data: { job_id: 'job', items: 1, groups: 0, categories: 1, options: 0, rules: 0, maps }, error: null });
    answers({ import: [{ data: { job_id: 'job', extraction: menu([dish('A')]) }, error: null }], link: [refusal('internal'), { data: { ok: true }, error: null }] });
    const { host, button, press } = await mount(view());

    await press('Import menu from Square');
    await press('Add 1 dish');
    expect(server.rpc.mock.calls[0]![1]).toMatchObject({ p_job_id: 'job', p_publish: false, p_plan: { items: [{ key: 'sq:item:A' }] } });
    expect(host.textContent).toContain('don’t follow Square yet');
    // Another import now would drop them.
    expect(button('Import menu from Square')!.disabled).toBe(true);

    await press('Retry');
    expect(sent('link')).toEqual([1, 2].map(() => ({ action: 'link', branch_id: 'b1', job_id: 'job', maps })));
    expect(host.textContent).toContain('Open menu');
    expect(button('Import menu from Square')!.disabled).toBe(false);
  });

  it('offers to connect again when Square has to allow orders first, for that alone would keep the links', async () => {
    answers({ set_push: [refusal('order_access_missing')] });
    const { host, button } = await mount(view());
    expect(button('Connect again')).toBeUndefined();
    const push = [...host.querySelectorAll('input')].at(-1)!;
    await React.act(async () => push.click());
    expect(push.checked).toBe(false);
    expect(host.querySelector('[role=alert]')!.textContent).toContain('Connect Square again');
    expect(button('Connect again')).toBeDefined();
  });
});
