// An order a company pays for (docs/phase2/wave5-corporate.md §11.2): what the page says of it, and that
// the card box asks for the diner's part only. And one an outside courier brings
// (docs/phase2/wave5-couriers-pos.md §3.6).

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor } from '@/i18n/messages';
import { OrderTracking } from './order-tracking';

const mocks = vi.hoisted(() => ({
  map: vi.fn(),
  selects: [] as string[],
  refetch: (() => undefined) as () => void,
  change: (() => undefined) as (payload: object, table: string) => void,
}));
const row = () => {
  const q = { select: (columns: string) => (mocks.selects.push(columns), q), eq: () => q, order: async () => ({ data: [] }), maybeSingle: async () => ({ data: null, error: null }) };
  return q;
};
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/r/x/y/orders/A-1' }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ from: row }) }));
vi.mock('@favornoms/database/realtime', () => ({ 
  useRealtime: (o: { channel: string; onChange: typeof mocks.change; refetch: () => void }) => {
    if (o.channel === 'order:o') Object.assign(mocks, { change: o.onChange, refetch: o.refetch });
    return { healthy: true };
  },
}));
vi.mock('@favornoms/maps', () => ({
  hasMapboxToken: () => true, fixAgeSeconds: () => null, isFixStale: () => false, fetchRoute: async () => null,
  DeliveryMap: ({ driver }: { driver: unknown }) => { mocks.map(driver); return <p>map</p>; },
}));
vi.mock('./delivery-chat', () => ({ DeliveryChat: () => null }));
vi.mock('./order-actions', () => ({ OrderActions: () => null }));
vi.mock('./order-card-payment', () => ({ OrderCardPayment: ({ total }: { total: number }) => <p>card {total.toFixed(2)}</p> }));

let root: Root;
const show = async (order: object) => {
  await act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={messagesFor('en')} onError={(e) => { throw e; }}>
        <OrderTracking
          branchId="b"
          branchLocation={{ lat: 39.4, lng: -119.7 }}
          initialOrder={{
            id: 'o', order_number: 'A-1', status: 'confirmed', channel: 'pickup', total: 25.6, created_at: '2027-01-05T18:00:00Z',
            order_items: [{ item_name: 'Pad Thai', quantity: 2 }], payments: [{ method: 'card', status: 'completed' }], deliveries: [], ...order,
          }}
        />
      </NextIntlClientProvider>,
    ),
  );
  return document.body.textContent!;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('an order billed to a company', () => {
  it('says what the company paid, and leaves the rest to the card', async () => {
    const text = await show({ corporate_amount: '15.00' });
    expect(text).toContain('$25.60Paid by your company $15.00');
    expect(text).toContain('card 10.60');
  });

  it('says nothing of a company once cancelled, when it is no longer billed', async () => {
    expect(await show({ corporate_amount: 15, status: 'cancelled' })).not.toContain('Paid by your company');
  });

  // orders_corporate_release voids the invoice row, but not of a shared order whose food was under way.
  it.each([['voided', false], ['completed', true]])('refunded with the company part %s: says it is paid: %s', async (status, billed) => {
    const text = await show({ corporate_amount: 15, status: 'refunded', payments: [{ method: 'card', status: 'refunded' }, { method: 'invoice', status }] });
    expect(text.includes('Paid by your company')).toBe(billed);
  });

  it.each([{}, { corporate_amount: 0 }])('changes nothing on any other order: %o', async (order) => {
    const text = await show(order);
    expect(text).not.toContain('company');
    expect(text).toContain('card 25.60');
  });
});

describe('a delivery', () => {
  const ride = { id: 'd', status: 'assigned', driver_id: null, distance_km: 2, estimated_duration_min: 20, driver_lat: 39.5, driver_lng: -119.8 };
  const uber = { ...ride, courier_provider: 'uber_direct', courier_name: 'Alex', courier_vehicle: 'Prius', courier_tracking_url: 'https://track.example/1', courier_ref: 'A1B2' };
  const deliver = (d: object) => show({ channel: 'delivery', deliveries: [d] });

  it('by a courier has its own card and pin, and none of the rider’s chat or call', async () => {
    const text = await deliver(uber);
    // One beside the map (tablet), one under the steps (phone); CSS shows one.
    expect(text.match(/Delivered by UberAlex · PriusSupport reference A1B2/g)).toHaveLength(2);
    expect(mocks.map).toHaveBeenLastCalledWith({ lat: 39.5, lng: -119.8 });
    expect(text).not.toMatch(/Call|heading to the restaurant/);
    expect(document.querySelectorAll('button')).toHaveLength(1);
  });

  it('by a courier still to be found has the card and no map', async () => {
    const text = await deliver({ ...ride, status: 'dispatching', courier_provider: 'uber_direct' });
    expect(text.match(/Finding a courier for your order/g)).toHaveLength(1);
    expect(text).not.toContain('map');
  });

  it('follows the courier live, and gives the rider’s card back when the store takes it over', async () => {
    await deliver({ ...ride, status: 'pending' });
    expect(document.body.textContent).not.toContain('Delivered by');
    await act(async () => mocks.change({ new: { ...uber, courier_job_id: 'j' } }, 'deliveries'));
    expect(document.body.textContent).toContain('Alex · Prius');
    await act(async () => mocks.change({ new: { ...ride, driver_id: 'r', accepted_at: '2027-01-05T18:00:00Z', courier_provider: null, courier_name: null } }, 'deliveries'));
    expect(document.body.textContent).not.toContain('Alex');
    expect(document.body.textContent).toContain('Call');
  });

  it('is re-read with the courier’s columns', async () => {
    await deliver(uber);
    await act(async () => mocks.refetch());
    expect(mocks.selects.at(-1)).toMatch(/batch_seq, courier_provider, courier_fleet, courier_name, courier_vehicle, courier_tracking_url, courier_ref, pod_photo_url\)$/);
  });

  it('by the store’s rider is as before: a card once accepted, nothing of couriers', async () => {
    expect(await deliver({ ...ride, driver_id: 'r' })).not.toMatch(/map|Call|Delivered by/);
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    const text = await deliver({ ...ride, driver_id: 'r', accepted_at: '2027-01-05T18:00:00Z' });
    expect(text).toMatch(/map.*Call/);
    expect(text).not.toContain('Delivered by');
  });
});
