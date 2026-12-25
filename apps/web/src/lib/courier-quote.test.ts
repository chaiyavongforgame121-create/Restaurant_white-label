import { describe, expect, it, vi } from 'vitest';
import { resolveTenantBySlug } from '@favornoms/database/queries';
import { courierProviderKey, quoteCourier } from './courier-quote';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke } }) }));

const TO = { line1: '1 Main St, Apt 2', lat: 40.7, lng: -73.9, city: 'New York', state: 'NY', postal_code: '10001' };

describe('quoteCourier', () => {
  it('asks courier-quote beside the database, for the address and time the order will carry', async () => {
    const quote = { courier_quote_id: 'q', provider: 'nash', delivery_fee: 8.4, eta_min: null, expires_at: '2027-01-05T18:00:00Z' };
    invoke.mockResolvedValueOnce({ data: quote, error: null });
    expect(await quoteCourier('b', TO, '2027-01-05T18:00:00Z')).toEqual({ data: quote, error: null });
    expect(invoke).toHaveBeenCalledWith('courier-quote?forceFunctionRegion=us-east-1', {
      body: {
        branch_id: 'b', lat: 40.7, lng: -73.9, address_line: '1 Main St, Apt 2',
        city: 'New York', state: 'NY', postal_code: '10001', scheduled_for: '2027-01-05T18:00:00Z',
      },
    });
  });

  it.each([
    [new Response('{"error":"courier_unavailable"}', { status: 409 }), 'courier_unavailable'],
    [new Response('{"error":"feature_not_entitled","feature":"courier_delivery"}', { status: 403 }), 'feature_not_entitled'],
    // The gateway's own refusal has no error code.
    [new Response('{"message":"Invalid JWT"}', { status: 401 }), 'generic'],
    [new Response('Bad gateway', { status: 502 }), 'generic'],
    [new TypeError('Failed to fetch'), 'network'],
  ])('a refusal is a code: %s', async (context, code) => {
    invoke.mockResolvedValueOnce({ data: null, error: { context } });
    expect(await quoteCourier('b', TO)).toEqual({ data: null, error: code });
  });

  it('names a company the diner knows, and a partner for the rest', () => {
    expect(['uber_direct', 'doordash_drive', 'nash', null].map(courierProviderKey)).toEqual([
      'provider.uber_direct', 'provider.doordash_drive', 'provider.partner', 'provider.partner',
    ]);
  });
});

describe('branch.settings.courierMode, which decides who is asked', () => {
  it.each([
    ['courier_only', 'courier_only'], ['own_first', 'own_first'], ['manual', 'manual'], ['off', 'off'],
    [undefined, undefined], [null, undefined], ['COURIER_ONLY', undefined], [true, undefined],
  ])('settings.courier_mode %s reads as %s', async (courier_mode, expected) => {
    const rows: Record<string, object> = {
      restaurants: { id: 'r', slug: 'x', name: 'X' },
      branches: { id: 'b', restaurant_id: 'r', slug: 'y', name: 'Y', settings: { courier_mode } },
    };
    const from = (table: string) => {
      const q = {
        select: () => q, eq: () => q, order: () => q,
        limit: async () => ({ data: [] }), maybeSingle: async () => ({ data: rows[table], error: null }),
      };
      return q;
    };
    const tenant = await resolveTenantBySlug({ from } as never, 'x', 'y');
    expect(tenant!.branch.settings.courierMode).toBe(expected);
  });
});
