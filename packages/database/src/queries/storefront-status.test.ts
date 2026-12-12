// getStorefrontStatus's reading of storefront_status: the pickup-hours keys (20261212170000) and
// how a database that predates them reads. A hand-rolled client stands in for supabase-js.
import { describe, expect, it } from 'vitest';
import type { FavornomsClient } from '../client-type';
import { getStorefrontStatus } from './billing';

const BRANCH = '11111111-1111-4111-8111-111111111111';

/** Answers storefront_status with `data` (or an error), counting the calls. */
function statusClient(data: unknown, error: { message: string } | null = null) {
  let calls = 0;
  const client = {
    rpc: async (fn: string) => {
      calls += 1;
      if (fn !== 'storefront_status') return { data: null, error: { message: 'unexpected rpc ' + fn } };
      return { data, error };
    },
  };
  return { client: client as unknown as FavornomsClient, calls: () => calls };
}

/** A storefront_status answer from before pickup hours: no pickup keys at all. */
const OLD_ANSWER = {
  entitled: true,
  delivery: true,
  delivery_entitled: true,
  delivery_available: true,
  delivery_hours_on: false,
  delivery_open_now: true,
  delivery_mode: 'platform',
  delivery_windows: [],
  card_payment: false,
  card_ready: false,
  timezone: 'America/Chicago',
  opening_hours: [{ day_of_week: 1, opens_at: '09:00', closes_at: '17:30' }],
  scheduling_enabled: true,
  schedule_min_lead_min: 15,
  schedule_max_days: 7,
  schedule_slot_minutes: 30,
};

const PICKUP_WINDOWS = [
  { day_of_week: 1, opens_at: '07:00', closes_at: '08:30' },
  { day_of_week: 5, opens_at: '22:00', closes_at: '01:00' },
];

describe('getStorefrontStatus: pickup hours', () => {
  it('reads the pickup keys as sent', async () => {
    const { client } = statusClient({
      ...OLD_ANSWER,
      pickup_hours_on: true,
      pickup_windows: PICKUP_WINDOWS,
      pickup_open_now: true,
    });
    const status = await getStorefrontStatus(client, BRANCH);
    expect(status).toMatchObject({
      known: true,
      pickup_hours_on: true,
      pickup_windows: PICKUP_WINDOWS,
      pickup_open_now: true,
    });
  });

  it('pickup hours off with no windows: off, empty, and pickup_open_now as the server judged it', async () => {
    const { client } = statusClient({
      ...OLD_ANSWER,
      pickup_hours_on: false,
      pickup_windows: [],
      pickup_open_now: false,
    });
    const status = await getStorefrontStatus(client, BRANCH);
    expect(status.pickup_hours_on).toBe(false);
    expect(status.pickup_windows).toEqual([]);
    expect(status.pickup_open_now).toBe(false);
  });

  it('an older database: pickup hours off, no windows, and pickup_open_now left out (not false)', async () => {
    const { client } = statusClient(OLD_ANSWER);
    const status = await getStorefrontStatus(client, BRANCH);
    expect(status.known).toBe(true);
    expect(status.pickup_hours_on).toBe(false);
    expect(status.pickup_windows).toEqual([]);
    // false would read as "closed for pickup now" on every branch of that database.
    expect('pickup_open_now' in status).toBe(false);
    // Delivery reads exactly as before.
    expect(status).toMatchObject({ delivery: true, delivery_hours_on: false, delivery_open_now: true });
  });

  it('reads only true as on, and only an array as windows', async () => {
    for (const value of ['true', 1, null, 'on']) {
      const { client } = statusClient({
        ...OLD_ANSWER,
        pickup_hours_on: value,
        pickup_windows: 'nope',
        pickup_open_now: value,
      });
      const status = await getStorefrontStatus(client, BRANCH);
      expect(status.pickup_hours_on).toBe(false);
      expect(status.pickup_windows).toEqual([]);
      expect(status.pickup_open_now).toBe(false);
    }
  });

  it('a status that could not be read: unknown, with pickup closed like every other flag', async () => {
    const { client, calls } = statusClient(null, { message: 'cold database' });
    const status = await getStorefrontStatus(client, BRANCH);
    expect(calls()).toBe(2);
    expect(status).toMatchObject({
      known: false,
      entitled: true,
      pickup_hours_on: false,
      pickup_windows: [],
      pickup_open_now: false,
    });
  });

  it('no branch: denied, with pickup closed', async () => {
    const { client, calls } = statusClient(OLD_ANSWER);
    const status = await getStorefrontStatus(client, '');
    expect(calls()).toBe(0);
    expect(status).toMatchObject({ known: true, entitled: false, pickup_hours_on: false, pickup_open_now: false });
  });
});
