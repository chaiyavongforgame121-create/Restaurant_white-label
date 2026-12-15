// Distance and money display for edge functions (notify-worker's messages).
//
// A hand mirror of packages/shared/src/utils/format.ts and formatCurrency, which a Deno function
// cannot import. packages/shared/src/utils/format-edge.test.ts holds this file to their answers,
// so a change to either side fails there until the other follows.
//
// Imports nothing, so the shared package's test runner can load it without a Deno runtime.
// Through the Management API / MCP, deploy it as `_shared/format.ts` next to `<fn>/index.ts`.

export type DistanceUnit = 'mi' | 'km';

const KM_PER_MILE = 1.609344;

/** 'km' only when the value says so; anything else is the US default. */
export function parseDistanceUnit(value: unknown): DistanceUnit {
  return value === 'km' ? 'km' : 'mi';
}

const distanceFormatters = new Map<number, Intl.NumberFormat>();
/** "2.3 mi" / "3.7 km", en-US in every language. digits default 1. Non-finite → "—"; negative → 0. */
export function formatDistance(
  km: number,
  unit: DistanceUnit,
  opts: { digits?: number } = {},
): string {
  if (!Number.isFinite(km)) return '—';
  const digits = opts.digits ?? 1;
  let f = distanceFormatters.get(digits);
  if (!f) {
    // Decimal + abbreviation, as in the shared copy (Intl style 'unit' throws on Safari < 14.1).
    f = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: digits,
      minimumFractionDigits: digits,
    });
    distanceFormatters.set(digits, f);
  }
  const clamped = Math.max(0, km);
  return `${f.format(unit === 'km' ? clamped : clamped / KM_PER_MILE)} ${unit === 'km' ? 'km' : 'mi'}`;
}

const moneyFormatters = new Map<string, Intl.NumberFormat>();
/** "$1,234.50", "-$5.00": the same options as formatCurrency in packages/shared. */
export function formatMoney(amount: number, currency = 'USD'): string {
  let f = moneyFormatters.get(currency);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 });
    moneyFormatters.set(currency, f);
  }
  return f.format(amount);
}
