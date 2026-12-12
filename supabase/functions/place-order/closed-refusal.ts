// The open check place-order asks before the insert, and what it answers when that check refuses
// an order, with no I/O, so it can be unit-tested (./closed-refusal.test.ts, run with `deno test`).
//
// The database says only yes or no. The diner needs to know why: "the restaurant is closed" sends
// them to read opening hours, which is wrong for a delivery at a branch whose delivery has its own
// hours ("Set delivery hours", v11.11), or a pickup at a branch whose pickup has its own hours ("Set
// pickup hours", v11.14), since those may lie before opening or after closing. Those cases get a
// code of their own: delivery_not_available_at_that_time (the one tg_enforce_delivery_hours raises
// at insert, which the checkout and the till already explain) and pickup_not_available_at_that_time.
//
// A pickup rung up at the till (counter, POS) is asked opening hours alone (is_branch_open), never
// the pickup hours: the customer is standing at the counter while the shop is open, and pickup
// hours are the diner's ordering times. tg_enforce_scheduled_time judges a till pickup the same way
// since 20261212170000_pickup_hours, so a booking cannot pass here and die at insert.
//
// Imports nothing on purpose. When deploying through the Management API / MCP rather than the CLI,
// pass this file with index.ts.

export type ClosedRefusalCode =
  | 'branch_closed'
  | 'branch_closed_at_scheduled_time'
  | 'delivery_not_available_at_that_time'
  | 'pickup_not_available_at_that_time';

function flag(settings: unknown, key: string): boolean {
  if (settings === null || typeof settings !== 'object') return false;
  const value = (settings as Record<string, unknown>)[key];
  // settings->>'key' = 'true' in SQL: a JSON true or the string "true", nothing else.
  return value === true || value === 'true';
}

/** "Set delivery hours" (settings.delivery_hours_enabled), as is_branch_open_for reads it. */
export function deliveryHoursEnabled(settings: unknown): boolean {
  return flag(settings, 'delivery_hours_enabled');
}

/** "Set pickup hours" (settings.pickup_hours_enabled), as is_branch_open_for and
 *  is_pickup_available read it (settings->>'pickup_hours_enabled' = 'true'). */
export function pickupHoursEnabled(settings: unknown): boolean {
  return flag(settings, 'pickup_hours_enabled');
}

/** The sources rung up by staff at the till, as tg_enforce_scheduled_time's
 *  `coalesce(new.source, 'web') in ('counter', 'pos')` (and STAFF_SOURCES in ./order-timing.ts). */
const TILL_SOURCES: readonly string[] = ['counter', 'pos'];

/** A pickup rung up at the till (counter, POS): judged by opening hours alone, whatever the
 *  branch's pickup hours say. Every other order is judged per channel. A source that is not
 *  'web' is only believed once the caller is known to be staff at the branch, which index.ts
 *  checks right after the open check (403 not_staff_at_branch otherwise), so claiming it gains a
 *  diner nothing. */
export function tillPickup(input: { channel: string; source?: string }): boolean {
  return input.channel === 'pickup' && TILL_SOURCES.includes(input.source ?? 'web');
}

/** Which function the open check asks: public.is_branch_open(p_branch_id, p_at) for a till pickup,
 *  public.is_branch_open_for(p_branch_id, p_channel, p_at) for everything else. */
export function openCheckRpc(input: { channel: string; source?: string }): 'is_branch_open' | 'is_branch_open_for' {
  return tillPickup(input) ? 'is_branch_open' : 'is_branch_open_for';
}

export interface ClosedRefusalInput {
  channel: string;
  /** 'web', 'counter' or 'pos' as sent (missing reads as 'web'). */
  source?: string;
  /** The order names a time (scheduled_for). */
  scheduled: boolean;
  /** The branch row read with the order, or null when it could not be read. */
  branch: { is_active?: unknown; settings?: unknown } | null;
  /** A branch_closures row covers the order's time. */
  closureCovers: boolean;
}

/** A delivery at a branch whose delivery hours are on, or a diner's pickup at a branch whose pickup
 *  hours are on, which is otherwise taking orders (active, not paused, no closure), was refused for
 *  that channel's own hours alone: delivery_not_available_at_that_time /
 *  pickup_not_available_at_that_time, ASAP or booked. Anything else keeps branch_closed, or
 *  branch_closed_at_scheduled_time for a booked order. A paused or closed branch is "closed" for
 *  every channel, so it wins over a channel's hours; a till pickup was asked opening hours, so its
 *  refusal is "closed" too. */
export function closedRefusalCode(input: ClosedRefusalInput): ClosedRefusalCode {
  const { channel, source, scheduled, branch, closureCovers } = input;
  const settings = branch?.settings;
  const takingOrders = branch != null &&
    branch.is_active === true &&
    !flag(settings, 'orders_paused') &&
    !closureCovers;
  if (channel === 'delivery' && takingOrders && deliveryHoursEnabled(settings)) {
    return 'delivery_not_available_at_that_time';
  }
  if (channel === 'pickup' && takingOrders && pickupHoursEnabled(settings) && !tillPickup({ channel, source })) {
    return 'pickup_not_available_at_that_time';
  }
  return scheduled ? 'branch_closed_at_scheduled_time' : 'branch_closed';
}
