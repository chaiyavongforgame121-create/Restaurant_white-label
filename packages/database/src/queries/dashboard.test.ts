// The dashboard's two booking reads (owner request 2026-12-12: customers can book a pickup for
// later). A hand-rolled client stands in for supabase-js and records each query chain step by
// step, so what is asked of PostgREST is pinned here without a database.
import { describe, expect, it } from 'vitest';
import type { FavornomsClient } from '../client-type';
import { DASHBOARD_BOOKING_CHANNELS, loadBranchDashboard, type DashboardScope } from './dashboard';

const BRANCH = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-12-12T12:00:00Z');

type Answer = { data: unknown; error: { message: string } | null; count?: number | null };
type Call = { table: string; steps: Array<[string, ...unknown[]]> };

/** Every chain is recorded; `answerFor` picks each chain's answer once the chain is awaited. */
function fakeClient(answerFor: (call: Call) => Answer) {
  const calls: Call[] = [];
  const client = {
    from(table: string) {
      const call: Call = { table, steps: [] };
      calls.push(call);
      const builder: Record<string, unknown> = {};
      for (const step of ['select', 'eq', 'neq', 'in', 'not', 'gte', 'lte', 'order', 'limit']) {
        builder[step] = (...args: unknown[]) => {
          call.steps.push([step, ...args]);
          return builder;
        };
      }
      builder.maybeSingle = async () => {
        call.steps.push(['maybeSingle']);
        return answerFor(call);
      };
      builder.then = (resolve: (value: Answer) => unknown) => resolve(answerFor(call));
      return builder;
    },
  };
  return { client: client as unknown as FavornomsClient, calls };
}

/** Only the reads every role gets: trend, kitchen, pre-orders and bookings. */
const SCOPE: DashboardScope = {
  canViewPayments: false,
  canRefund: false,
  canManageInventory: false,
  canManageDrivers: false,
  deliveryEnabled: false,
  now: NOW,
  scheduledWithinMs: 3 * 60 * 60_000,
  scheduledDeliveryLateWindowMs: 2 * 60 * 60_000,
};

const selectOf = (call: Call) => String(call.steps.find(([s]) => s === 'select')?.[1] ?? '');
const isBookings = (call: Call) => call.table === 'orders' && selectOf(call).includes('awaiting_payment, scheduled_for');
const isPreOrders = (call: Call) =>
  call.table === 'orders' && selectOf(call) === 'id, order_number, status, held, scheduled_for, customer_name';

describe('loadBranchDashboard: bookings and pre-orders', () => {
  it('reads booked deliveries and booked pickups together, and leaves both out of the pre-order read', async () => {
    const { client, calls } = fakeClient(() => ({ data: [], error: null, count: 0 }));
    await loadBranchDashboard(client, BRANCH, SCOPE);

    const bookings = calls.find(isBookings);
    const preOrders = calls.find(isPreOrders);
    expect(bookings, 'bookings read').toBeDefined();
    expect(preOrders, 'pre-order read').toBeDefined();

    expect(DASHBOARD_BOOKING_CHANNELS).toEqual(['delivery', 'pickup']);
    // One list on both sides: whatever the bookings read takes, the pre-order read leaves out.
    expect(bookings!.steps).toContainEqual(['in', 'channel', ['delivery', 'pickup']]);
    expect(selectOf(bookings!)).toContain('channel');
    expect(preOrders!.steps).toContainEqual(['not', 'channel', 'in', '(delivery,pickup)']);
    // The old single-channel filters are gone from both.
    for (const call of [bookings!, preOrders!]) {
      expect(call.steps.some(([s, col]) => (s === 'eq' || s === 'neq') && col === 'channel')).toBe(false);
    }
  });

  it('keeps each read’s own window: bookings from the late window on, pre-orders only the next hours', async () => {
    const { client, calls } = fakeClient(() => ({ data: [], error: null, count: 0 }));
    await loadBranchDashboard(client, BRANCH, SCOPE);

    const bookings = calls.find(isBookings)!;
    expect(bookings.steps).toContainEqual(['gte', 'scheduled_for', new Date(NOW - 2 * 60 * 60_000).toISOString()]);
    expect(bookings.steps.some(([s]) => s === 'lte')).toBe(false);
    expect(bookings.steps).toContainEqual([
      'in',
      'status',
      ['pending', 'confirmed', 'preparing', 'ready', 'out_for_delivery'],
    ]);

    const preOrders = calls.find(isPreOrders)!;
    expect(preOrders.steps).toContainEqual(['gte', 'scheduled_for', new Date(NOW).toISOString()]);
    expect(preOrders.steps).toContainEqual(['lte', 'scheduled_for', new Date(NOW + 3 * 60 * 60_000).toISOString()]);
  });

  it('carries each booking’s channel, so a pickup is never worded as a delivery', async () => {
    const rows = [
      {
        id: 'p1',
        order_number: 'A-2612-000001',
        status: 'ready',
        channel: 'pickup',
        held: false,
        awaiting_payment: false,
        scheduled_for: '2026-12-12T13:00:00+00:00',
        customer_name: 'Somchai',
      },
      {
        id: 'd1',
        order_number: 'A-2612-000002',
        status: 'confirmed',
        channel: 'delivery',
        held: true,
        awaiting_payment: false,
        scheduled_for: '2026-12-12T18:00:00+00:00',
        customer_name: null,
      },
    ];
    const { client } = fakeClient((call) =>
      isBookings(call) ? { data: rows, error: null, count: 2 } : { data: [], error: null, count: 0 },
    );
    const snapshot = await loadBranchDashboard(client, BRANCH, SCOPE);

    expect(snapshot.scheduledDeliveries.total).toBe(2);
    expect(snapshot.scheduledDeliveries.rows.map((r) => [r.id, r.channel])).toEqual([
      ['p1', 'pickup'],
      ['d1', 'delivery'],
    ]);
    expect(snapshot.scheduledDeliveries.rows[0]).toMatchObject({ status: 'ready', held: false, awaiting_payment: false });
  });
});
