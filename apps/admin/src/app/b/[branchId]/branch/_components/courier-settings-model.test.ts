import { readFileSync } from 'node:fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { UI_LOCALES } from '@favornoms/shared';
import { DialogProvider } from '@favornoms/ui';
import { courierCustomerFee, courierSettings } from '../../../../../../../../supabase/functions/_shared/courier-core';
import { CourierCard, type CourierCardProps } from './courier-card';
import { CourierConnectForm } from './courier-connect-sheet';
import {
  ACCOUNT_FIELDS,
  COURIER_MODES,
  type CourierConnection,
  DEMO_RESTAURANT_ID,
  accountRefusal,
  accountRows,
  callCourierAction,
  canSave,
  courierValues,
  feeExample,
  formOf,
  pickupPhone,
  valuesOf,
  webhookAddress,
} from './courier-settings-model';

vi.stubGlobal('React', React);
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke } }) }));
beforeAll(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'pk');
});

const edge = (file: string) => readFileSync(new URL(`../../../../../../../../supabase/functions/${file}`, import.meta.url), 'utf8');

/** Settings, right and wrong in the ways a jsonb value can be. */
const RAW: Record<string, unknown>[] = [
  {},
  { courier_mode: 'own_first', courier_fallback_min: 12.6, courier_fee_adjust: -1.005, courier_fee_cap: 0, courier_provider: 'nash', courier_pickup_phone: '+15551234567', courier_pickup_notes: '  Back door  ' },
  { courier_mode: 'weird', courier_fallback_min: '45', courier_fee_adjust: '-25', courier_fee_cap: '120.5', courier_provider: 'toast', courier_pickup_phone: '555 1234', courier_pickup_notes: '🍜'.repeat(250) },
  { courier_mode: 'courier_only', courier_fallback_min: -3, courier_fee_adjust: 1.255, courier_fee_cap: null, courier_provider: 'doordash_drive', courier_pickup_phone: 5, courier_pickup_notes: '   ' },
  { courier_mode: 3, courier_fallback_min: 'soon', courier_fee_adjust: NaN, courier_fee_cap: 'x', courier_provider: null, courier_pickup_notes: 7 },
];

describe('courier settings', () => {
  it('read as the courier functions read them, before and after a save', () => {
    for (const raw of RAW) {
      const values = courierValues(raw);
      const server = courierSettings(raw);
      expect(values).toEqual({
        courier_mode: server.mode,
        courier_fallback_min: server.fallbackMin,
        courier_fee_adjust: server.adjustCents / 100,
        courier_fee_cap: server.capCents === null ? null : server.capCents / 100,
        courier_provider: server.provider,
        courier_pickup_phone: server.pickupPhone,
        courier_pickup_notes: server.pickupNotes,
      });
      expect(courierSettings(values)).toEqual(server);
      // An untouched card has nothing to save.
      expect(valuesOf(formOf(values), values)).toEqual(values);
    }
  });

  it('keep a typed amount within its limits, and the last one for text that is no amount', () => {
    const kept = courierValues({ courier_fee_adjust: 2, courier_fee_cap: 15 });
    const typed = (adjust: string, cap: string) => {
      const v = valuesOf({ ...formOf(kept), adjust, cap }, kept);
      return [v.courier_fee_adjust, v.courier_fee_cap];
    };
    expect(typed('-2.50', '8,5')).toEqual([-2.5, 8.5]);
    expect(typed('-99', '500')).toEqual([-20, 100]);
    expect(typed('', '')).toEqual([0, null]);
    expect(typed('two', 'none')).toEqual([2, 15]);
  });

  it('need a phone with a country code for every mode but off', () => {
    const form = formOf(courierValues({}));
    for (const mode of COURIER_MODES) {
      expect(canSave({ ...form, mode })).toBe(mode === 'off');
      expect(canSave({ ...form, mode, phone: '555 123 4567' })).toBe(mode === 'off');
      expect(canSave({ ...form, mode, phone: '+1 (555) 123-4567' })).toBe(true);
    }
    expect(pickupPhone('+1 (555) 123–4567')).toBe('+15551234567');
    expect(pickupPhone('+1 555 123 4567 ext 9')).toBeNull();
    expect(valuesOf({ ...form, phone: ' +66 81 234 5678 ' }, courierValues({})).courier_pickup_phone).toBe('+66812345678');
  });
});

describe('the example fee', () => {
  it('is what the customer would be charged for a $9.75 courier', () => {
    for (const adjust of [-20, -2.5, 0, 1.25, 20]) {
      for (const cap of [null, 0, 5, 9.75, 100]) {
        const { price, customer, store } = feeExample({ courier_fee_adjust: adjust, courier_fee_cap: cap });
        expect(price).toBe(975);
        expect(customer).toBe(courierCustomerFee(975, Math.round(adjust * 100), cap === null ? null : Math.round(cap * 100)));
        expect(customer + store).toBe(price);
      }
    }
    expect(feeExample({ courier_fee_adjust: -2.5, courier_fee_cap: 5 })).toEqual({ price: 975, customer: 500, store: 475 });
    expect(feeExample({ courier_fee_adjust: 1.25, courier_fee_cap: null })).toEqual({ price: 975, customer: 1100, store: -125 });
  });
});

const conn = (over: Partial<CourierConnection> = {}): CourierConnection => ({
  id: 'c1', provider: 'uber_direct', environment: 'production', status: 'active', label: 'Uber Direct · …4f2a',
  has_webhook: false, last_tested_at: '2026-12-25T10:00:00Z', last_error: null, ...over,
});

describe('courier accounts', () => {
  const kinds = (connections: CourierConnection[], who: Partial<Parameters<typeof accountRows>[1]> = {}) =>
    accountRows(connections, { restaurantId: DEMO_RESTAURANT_ID, platformAdmin: true, doordashDemo: true, ...who })
      .map((r) => `${r.kind}@${r.provider}:${r.environment}${r.connection ? '*' : ''}`);

  it('offer the demo accounts to platform admins only, and the test courier only at the demo restaurant', () => {
    const own = ['uber_direct@uber_direct:production', 'nash@nash:production'];
    expect(kinds([], { platformAdmin: false })).toEqual(own);
    expect(kinds([], { restaurantId: 'other', doordashDemo: false })).toEqual(own);
    expect(kinds([])).toEqual([...own, 'doordash_drive@doordash_drive:sandbox', 'stub@uber_direct:stub']);
  });

  it('never offer the test courier in the place of a connected account', () => {
    expect(kinds([conn()], { doordashDemo: false })).toEqual(['uber_direct@uber_direct:production*', 'nash@nash:production', 'stub@nash:stub']);
    expect(kinds([conn(), conn({ id: 'c2', provider: 'nash' })], { doordashDemo: false })).toHaveLength(2);
    expect(kinds([conn({ environment: 'stub' })], { doordashDemo: false, platformAdmin: false }))
      .toEqual(['stub@uber_direct:stub*', 'nash@nash:production']);
  });

  it('match courier-action: the fields it asks for, the address it gives, the restaurant it allows', () => {
    const source = edge('courier-action/index.ts');
    const names = (kind: 'uber_direct' | 'nash', required: boolean) =>
      ACCOUNT_FIELDS[kind].filter((f) => f.required === required).map((f) => `'${f.name}'`).join(', ');
    for (const kind of ['uber_direct', 'nash'] as const) {
      expect(source).toContain(`${kind}: { needed: [${names(kind, true)}], optional: [${names(kind, false)}] }`);
    }
    expect(source).toContain('/functions/v1/courier-webhook/${conn.provider}?c=${conn.id}&forceFunctionRegion=us-east-1`');
    expect(webhookAddress(conn())).toBe('https://x.supabase.co/functions/v1/courier-webhook/uber_direct?c=c1&forceFunctionRegion=us-east-1');
    expect(webhookAddress(conn({ environment: 'stub' }))).toBeNull();
    expect(edge('_shared/courier-adapters.ts')).toContain(DEMO_RESTAURANT_ID);
  });
});

describe('callCourierAction', () => {
  it('asks the near region, gives the refusal as its code, and logs no key', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = { action: 'connect', creds: { client_secret: 'top-secret' } };
    invoke.mockResolvedValueOnce({ data: { ok: true }, error: null });
    expect(await callCourierAction(body)).toEqual({ data: { ok: true }, error: null });
    expect(invoke).toHaveBeenCalledWith('courier-action?forceFunctionRegion=us-east-1', { body });
    const refused = async (context: unknown) => {
      invoke.mockResolvedValueOnce({ data: null, error: { context } });
      return (await callCourierAction(body)).error;
    };
    expect(await refused(new Response('{"error":"credentials_rejected"}', { status: 422 }))).toBe('credentials_rejected');
    expect(await refused(new Response('<html>', { status: 546 }))).toBe('generic');
    expect(await refused(new TypeError('Failed to fetch'))).toBe('network');
    expect(JSON.stringify(log.mock.calls)).not.toContain('top-secret');
    log.mockRestore();
  });
});

describe('the Outside couriers card', async () => {
  const NAMES = ['couriers', 'branchOps', 'common', 'errors', 'catering', 'mealPlans'] as const;
  const messages = Object.fromEntries(
    await Promise.all(UI_LOCALES.map(async (l) => [
      l,
      Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, (await import(`../../../../../../messages/${l}/${n}.json`)).default] as const))),
    ] as const)),
  );
  /** A missing key or placeholder throws. */
  const render = (node: React.ReactNode, locale: string = 'en') =>
    renderToStaticMarkup(
      React.createElement(
        NextIntlClientProvider,
        { locale, timeZone: 'UTC', messages: messages[locale], onError: (e: Error) => { throw e; } } as never,
        React.createElement(DialogProvider, null, node),
      ),
    );
  const card = (over: Partial<CourierCardProps> = {}) =>
    React.createElement(CourierCard, {
      branchId: 'b1', settings: {}, restaurantId: DEMO_RESTAURANT_ID, restaurantName: 'Demo', entitled: true, deliveryOn: true,
      connections: [], canConnect: true, platformAdmin: true, doordashDemo: true, nowMs: Date.parse('2026-12-25T12:00:00Z'), ...over,
    });
  const buttons = (html: string) =>
    [...html.matchAll(/<button([^>]*)>(?:<[^>]*>)*([^<]*)/g)].map(([, attrs, text]) => ({ text, disabled: / disabled=/.test(attrs!) }));
  const working = [conn(), conn({ id: 'c2', provider: 'nash', status: 'failing', label: null, last_error: '401 {"raw":"provider text"}' })];

  it('renders in every language with every word there', () => {
    for (const locale of UI_LOCALES) {
      for (const over of [
        ...COURIER_MODES.map((courier_mode) => ({ settings: { courier_mode, courier_fee_adjust: 1 }, connections: working })),
        { settings: { courier_mode: 'courier_only' }, canConnect: false },
        { connections: null },
        { entitled: false },
      ]) {
        expect(render(card(over), locale)).not.toContain('undefined');
      }
      for (const row of accountRows(working, { restaurantId: DEMO_RESTAURANT_ID, platformAdmin: true, doordashDemo: true })) {
        for (const connection of [row.connection, null]) {
          render(
            React.createElement(CourierConnectForm, {
              account: { ...row, connection }, name: 'Uber Direct', restaurantId: 'r1', busy: false, setBusy: () => {}, onConnected: () => {},
            }),
            locale,
          );
        }
      }
    }
  });

  it('is a locked line without the feature, and nothing without delivery', () => {
    const locked = render(card({ entitled: false }));
    expect(locked).toContain('aren’t on for this restaurant');
    expect(buttons(locked)).toEqual([]);
    expect(render(card({ deliveryOn: false }))).not.toContain('Outside couriers');
  });

  it('cannot be saved without a phone unless couriers are off, and shows the fee only where the customer pays it', () => {
    const save = (settings: Record<string, unknown>) => buttons(render(card({ settings }))).find((b) => b.text === 'Save')!.disabled;
    expect(save({})).toBe(false);
    expect(save({ courier_mode: 'manual' })).toBe(true);
    expect(save({ courier_mode: 'manual', courier_pickup_phone: '+15551234567' })).toBe(false);
    const example = (settings: Record<string, unknown>) => /Courier price[^<]*/.exec(render(card({ settings })))?.[0];
    expect(example({ courier_mode: 'courier_only', courier_fee_adjust: -2.5 })).toBe('Courier price $9.75 → customer pays $7.25, you pay $2.50.');
    expect(example({ courier_mode: 'courier_only', courier_fee_adjust: 1 })).toBe('Courier price $9.75 → customer pays $10.75, you keep $1.00.');
    expect(example({ courier_mode: 'own_first' })).toBeUndefined();
  });

  it('lists the accounts, with no button for anyone but the owner and never the provider’s own error text', () => {
    const owner = render(card({ connections: working, platformAdmin: false }));
    expect(owner).toContain('Uber Direct · …4f2a');
    expect(owner).toContain('Connected · tested 2 hours ago');
    expect(owner).toContain('Not working: Nash did not accept these details.');
    expect(owner).not.toContain('provider text');
    expect(owner).toContain('courier-webhook/uber_direct?c=c1');
    expect(buttons(owner).map((b) => b.text)).toEqual(['Save', 'Test again', 'Change details', 'Disconnect', 'Copy', 'Test again', 'Change details', 'Disconnect']);
    const staff = render(card({ connections: working, canConnect: false, platformAdmin: false }));
    expect(staff).toContain('Only the restaurant owner can change courier accounts.');
    expect(staff).not.toContain('courier-webhook');
    expect(buttons(staff).map((b) => b.text)).toEqual(['Save']);
  });

  it('says of a demo account what is wrong on the server, not that its details are', () => {
    expect(accountRefusal('stub', 'credentials_rejected')).toBe('demo_off');
    expect(accountRefusal('doordash_drive', 'not_authorized')).toBe('demo_off');
    expect(accountRefusal('doordash_drive', 'courier_jobs_active')).toBe('courier_jobs_active');
    expect(accountRefusal('uber_direct', 'credentials_rejected')).toBe('credentials_rejected');
    const html = render(card({ connections: [conn({ environment: 'stub', status: 'failing', last_error: 'the test courier is off' })] }));
    expect(html).toContain('Not working: This test account is off or not set up on the server.');
    expect(html).not.toContain('did not accept these details');
  });

  it('gives the DoorDash address to platform admins only, key set or not, with no hint about a button it lacks', () => {
    for (const has_webhook of [true, false]) {
      const connections = [conn({ provider: 'doordash_drive', environment: 'sandbox', has_webhook })];
      const admin = render(card({ connections }));
      expect(admin).toContain('courier-webhook/doordash_drive?c=c1');
      expect(admin).not.toContain('Change details');
      expect(render(card({ connections, platformAdmin: false }))).not.toContain('courier-webhook');
    }
    expect(render(card({ connections: [conn({ has_webhook: true })] }))).not.toContain('courier-webhook');
  });

  it('asks for keys in password fields, for the terms, and shows nothing that was typed before', () => {
    const form = (connection: CourierConnection | null) => render(React.createElement(CourierConnectForm, {
      account: { kind: 'uber_direct', provider: 'uber_direct', environment: 'production', connection },
      name: 'Uber Direct', restaurantId: 'r1', busy: false, setBusy: () => {}, onConnected: () => {},
    }));
    for (const html of [form(null), form(conn())]) {
      const input = (name: string) => new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)![0];
      for (const name of ['client_secret', 'webhook_secret']) expect(input(name)).toContain('type="password"');
      for (const name of ['customer_id', 'client_id', 'client_secret', 'terms']) expect(input(name)).toContain('required=""');
      for (const f of ACCOUNT_FIELDS.uber_direct) expect(input(f.name)).not.toContain('value=');
    }
    expect(form(null)).not.toContain('courier-webhook');
    expect(form(conn())).toContain('courier-webhook/uber_direct?c=c1');
  });
});
