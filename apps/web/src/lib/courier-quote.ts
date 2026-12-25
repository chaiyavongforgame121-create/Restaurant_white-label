// What an outside courier charges for one address, at a branch that delivers only with couriers
// (settings.courierMode 'courier_only', docs/phase2/wave5-couriers-pos.md §3.5). It takes the place of
// quoteDelivery there. A refusal comes back as a code, never thrown.

import { FUNCTION_REGION_QUERY } from '@favornoms/database/env';
import { getBrowserClient } from '@favornoms/database/client';

export interface CourierQuote {
  courier_quote_id: string;
  provider: 'uber_direct' | 'nash' | 'doordash_drive';
  /** Dollars. */
  delivery_fee: number;
  /** Minutes from now, or from the pickup time of a booked order. Null when the courier gives none. */
  eta_min: number | null;
  expires_at: string;
}

/**
 * courier_unavailable: no courier takes this trip. feature_not_entitled: this branch is not on couriers
 * after all, and its own fee (quoteDelivery) is what place-order charges. Anything else (rate_limited,
 * network, generic): no price for now.
 */
export type CourierQuoteResult = { data: CourierQuote; error: null } | { data: null; error: string };

/** Where the order goes. Everything exactly as its delivery_address will say it: place-order finds the quote by line1 and the pin. */
export interface CourierDropoff {
  line1: string;
  lat: number;
  lng: number;
  /** The real couriers cannot place a street without these. */
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
}

export async function quoteCourier(branchId: string, to: CourierDropoff, scheduledFor?: string | null): Promise<CourierQuoteResult> {
  const { data, error } = await getBrowserClient().functions.invoke(`courier-quote?${FUNCTION_REGION_QUERY}`, {
    body: {
      branch_id: branchId,
      lat: to.lat,
      lng: to.lng,
      address_line: to.line1,
      city: to.city,
      state: to.state,
      postal_code: to.postal_code,
      scheduled_for: scheduledFor,
    },
  });
  if (!error) return { data: data as CourierQuote, error: null };
  const res = (error as { context?: Response }).context;
  // A request that never got there has no response.
  if (typeof res?.json !== 'function') return { data: null, error: 'network' };
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return { data: null, error: typeof body?.error === 'string' ? body.error : 'generic' };
}

/** The `courier` text that names a courier company to the diner. Nash sends a partner of its own. */
export const courierProviderKey = (provider: string | null | undefined) =>
  provider === 'uber_direct' || provider === 'doordash_drive' ? (`provider.${provider}` as const) : 'provider.partner';
