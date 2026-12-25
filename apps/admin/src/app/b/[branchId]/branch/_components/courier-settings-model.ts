// Outside couriers in Branch settings (docs/phase2/wave5-couriers-pos.md §2.1, §3.1): the settings as the server
// reads them, the example fee, the accounts to list, and the calls to the courier-action function.

import { useTranslations } from 'next-intl';
import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY, getSupabaseEnv } from '@favornoms/database/env';

export type CourierProvider = 'uber_direct' | 'nash' | 'doordash_drive';

export const COURIER_MODES = ['off', 'own_first', 'courier_only', 'manual'] as const;
export type CourierMode = (typeof COURIER_MODES)[number];
export const COURIER_CHOICES = ['cheapest', 'uber_direct', 'nash', 'doordash_drive'] as const;
export const MAX_FALLBACK_MIN = 30;

// ---------------------------------------------------------------------------------------------
// Settings. A copy of courierSettings and courierCustomerFee in supabase/functions/_shared/courier-core.ts, which
// app code cannot import; the test holds the two together.

/** The settings under the keys they are saved with. */
export type CourierValues = {
  courier_mode: CourierMode;
  courier_fallback_min: number;
  courier_fee_adjust: number;
  courier_fee_cap: number | null;
  courier_provider: (typeof COURIER_CHOICES)[number];
  courier_pickup_phone: string | null;
  courier_pickup_notes: string | null;
};

const E164 = /^\+[1-9][0-9]{7,14}$/;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
/** Half away from zero, never -0. */
const toCents = (dollars: number) => (dollars < 0 ? -Math.round(-dollars * 100) : Math.round(dollars * 100)) + 0;
const withinCents = (dollars: number, min: number, max: number) => toCents(clamp(dollars, min, max)) / 100;

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  return typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v.trim()) ? Number(v) : null;
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.find((one) => one === v) ?? fallback;

const notesOf = (text: string) => Array.from(text.trim()).slice(0, 200).join('') || null;

export function courierValues(settings: Record<string, unknown> | null | undefined): CourierValues {
  const s = settings ?? {};
  const cap = num(s.courier_fee_cap);
  const phone = s.courier_pickup_phone;
  return {
    courier_mode: oneOf(s.courier_mode, COURIER_MODES, 'off'),
    courier_fallback_min: clamp(Math.round(num(s.courier_fallback_min) ?? 5), 0, MAX_FALLBACK_MIN),
    courier_fee_adjust: withinCents(num(s.courier_fee_adjust) ?? 0, -20, 20),
    courier_fee_cap: cap === null ? null : withinCents(cap, 0, 100),
    courier_provider: oneOf(s.courier_provider, COURIER_CHOICES, 'cheapest'),
    courier_pickup_phone: typeof phone === 'string' && E164.test(phone) ? phone : null,
    courier_pickup_notes: typeof s.courier_pickup_notes === 'string' ? notesOf(s.courier_pickup_notes) : null,
  };
}

/** What the card's fields hold: the same settings, with whatever has been typed so far. */
export interface CourierForm {
  mode: CourierMode;
  fallbackMin: number;
  adjust: string;
  cap: string;
  provider: CourierValues['courier_provider'];
  phone: string;
  notes: string;
}

export const formOf = (v: CourierValues): CourierForm => ({
  mode: v.courier_mode,
  fallbackMin: v.courier_fallback_min,
  adjust: String(v.courier_fee_adjust),
  cap: v.courier_fee_cap === null ? '' : String(v.courier_fee_cap),
  provider: v.courier_provider,
  phone: v.courier_pickup_phone ?? '',
  notes: v.courier_pickup_notes ?? '',
});

/** The typed phone as couriers need it, or null: "+1 (555) 123-4567" is one, a number without a country code is not. */
export function pickupPhone(text: string): string | null {
  const phone = text.replace(/[\s().\u2010-\u2015-]/g, '');
  return E164.test(phone) ? phone : null;
}

/** The providers will not send a courier without a phone to call. */
export const canSave = (form: CourierForm) => form.mode === 'off' || pickupPhone(form.phone) !== null;

function typedMoney<T extends number | null>(text: string, min: number, max: number, empty: T, was: T): number | T {
  if (text.trim() === '') return empty;
  const n = Number(text.trim().replace(',', '.'));
  return Number.isFinite(n) ? withinCents(n, min, max) : was;
}

/** The fields as they would be saved: a number out of range at its limit, and `was` for text that is no value. */
export const valuesOf = (form: CourierForm, was: CourierValues): CourierValues => ({
  courier_mode: form.mode,
  courier_fallback_min: form.fallbackMin,
  courier_fee_adjust: typedMoney(form.adjust, -20, 20, 0, was.courier_fee_adjust),
  courier_fee_cap: typedMoney(form.cap, 0, 100, null, was.courier_fee_cap),
  courier_provider: form.provider,
  courier_pickup_phone: form.phone.trim() === '' ? null : (pickupPhone(form.phone) ?? was.courier_pickup_phone),
  courier_pickup_notes: notesOf(form.notes),
});

const SAMPLE_CENTS = 975;

/** Who pays what for a sample courier, in cents. `store` is negative when the store keeps the difference. */
export function feeExample(v: Pick<CourierValues, 'courier_fee_adjust' | 'courier_fee_cap'>) {
  const fee = Math.max(0, SAMPLE_CENTS + toCents(v.courier_fee_adjust));
  const customer = v.courier_fee_cap === null ? fee : Math.min(fee, toCents(v.courier_fee_cap));
  return { price: SAMPLE_CENTS, customer, store: SAMPLE_CENTS - customer };
}

// ---------------------------------------------------------------------------------------------
// Accounts

/** What the page reads of public.courier_connections. No secret is in that table. */
export const COURIER_CONNECTION_SELECT = 'id, provider, environment, status, label, has_webhook, last_tested_at, last_error';

export interface CourierConnection {
  id: string;
  provider: CourierProvider;
  environment: 'production' | 'sandbox' | 'stub';
  status: 'active' | 'failing';
  label: string | null;
  has_webhook: boolean;
  last_tested_at: string;
  last_error: string | null;
}

/** An account's name under couriers.provider, and which details it asks for. */
export type AccountKind = CourierProvider | 'stub';

export interface AccountRow {
  kind: AccountKind;
  provider: CourierProvider;
  environment: CourierConnection['environment'];
  connection: CourierConnection | null;
}

/** The one restaurant whose couriers may be simulated (stubAllowed in _shared/courier-adapters.ts). */
export const DEMO_RESTAURANT_ID = '33333333-3333-3333-3333-333333333333';

/**
 * One row per provider. The two demo accounts are offered to platform admins only, and the test courier takes an
 * empty provider's place, since a restaurant has one account per provider.
 */
export function accountRows(
  connections: readonly CourierConnection[],
  who: { restaurantId: string; platformAdmin: boolean; doordashDemo: boolean },
): AccountRow[] {
  const rows = (['uber_direct', 'nash', 'doordash_drive'] as const)
    .map((provider): AccountRow => {
      const connection = connections.find((c) => c.provider === provider) ?? null;
      const environment = connection?.environment ?? (provider === 'doordash_drive' ? 'sandbox' : 'production');
      return { kind: environment === 'stub' ? 'stub' : provider, provider, environment, connection };
    })
    .filter((row) => row.provider !== 'doordash_drive' || row.connection || (who.platformAdmin && who.doordashDemo));
  const free = rows.find((row) => !row.connection && row.provider !== 'doordash_drive');
  if (who.platformAdmin && who.restaurantId === DEMO_RESTAURANT_ID && free && !rows.some((row) => row.kind === 'stub')) {
    rows.push({ kind: 'stub', provider: free.provider, environment: 'stub', connection: null });
  }
  return rows;
}

interface AccountField {
  /** Its name in courier-action's `creds`. */
  name: string;
  label: 'customerId' | 'clientId' | 'clientSecret' | 'apiKey' | 'orgId' | 'webhookSecret';
  secret: boolean;
  required: boolean;
}

export const ACCOUNT_FIELDS: Record<AccountKind, readonly AccountField[]> = {
  uber_direct: [
    { name: 'customer_id', label: 'customerId', secret: false, required: true },
    { name: 'client_id', label: 'clientId', secret: false, required: true },
    { name: 'client_secret', label: 'clientSecret', secret: true, required: true },
    { name: 'webhook_secret', label: 'webhookSecret', secret: true, required: false },
  ],
  nash: [
    { name: 'api_key', label: 'apiKey', secret: true, required: true },
    { name: 'org_id', label: 'orgId', secret: false, required: false },
    { name: 'webhook_secret', label: 'webhookSecret', secret: true, required: false },
  ],
  doordash_drive: [],
  stub: [],
};

/** The demo accounts have no details to check: a refused one is off, or lacks its keys, on the server. */
export const accountRefusal = (kind: AccountKind, code: string): string =>
  ACCOUNT_FIELDS[kind].length === 0 && (code === 'credentials_rejected' || code === 'not_authorized') ? 'demo_off' : code;

/** Where the provider sends its news, as courier-action's webhookUrl. The test courier sends none. */
export const webhookAddress = (c: Pick<CourierConnection, 'id' | 'provider' | 'environment'>): string | null =>
  c.environment === 'stub'
    ? null
    : `${getSupabaseEnv().url}/functions/v1/courier-webhook/${c.provider}?c=${c.id}&${FUNCTION_REGION_QUERY}`;

// ---------------------------------------------------------------------------------------------
// courier-action

/** Asks the courier-action function. `error` is its code, or 'network' when the request never got there. */
export async function callCourierAction<T = Record<string, unknown>>(
  body: { action: string } & Record<string, unknown>,
): Promise<{ data: T; error: null } | { data: null; error: string }> {
  const { data, error } = await getBrowserClient().functions.invoke(`courier-action?${FUNCTION_REGION_QUERY}`, { body });
  if (!error) return { data: data as T, error: null };
  const res = (error as { context?: Response }).context;
  const answered = !!res && typeof res.json === 'function';
  const refusal = answered ? ((await res.json().catch(() => null)) as { error?: string } | null) : null;
  // The action alone: a connect request holds the merchant's keys.
  console.error('[couriers]', body.action, 'failed', res?.status, refusal?.error ?? error);
  return { data: null, error: refusal?.error ?? (answered ? 'generic' : 'network') };
}

/** Refusals with their own sentence under couriers.errors. */
const WORDED = [
  'credentials_rejected', 'provider_unreachable', 'owner_only', 'phone_required', 'no_connection', 'courier_unavailable',
  'rider_assigned', 'courier_active', 'courier_jobs_active', 'delivery_closed', 'courier_picked_up', 'worker_not_configured',
  'demo_off',
] as const;

/** What a courier-action refusal means, in the reader's language. */
export function useCourierError() {
  const t = useTranslations('couriers');
  const tErrors = useTranslations('errors');
  return (code: string, provider: string): string => {
    if (code === 'network') return tErrors('network');
    if (code === 'not_authorized') return tErrors('permissionDenied');
    if (code === 'feature_not_entitled') return t('card.locked');
    const worded = WORDED.find((one) => one === code);
    return worded ? t(`errors.${worded}`, { provider }) : tErrors('generic');
  };
}
