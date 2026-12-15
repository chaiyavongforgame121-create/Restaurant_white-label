// Distance and currency display shared by every app. Money itself is formatCurrency (aliased
// formatMoney in ./index); this file must not import ./index, which re-exports it.
// supabase/functions/_shared/format.ts is the Deno twin, pinned by format-edge.test.ts.
import { kmToMi, miToKm } from './delivery-settings';

export type DistanceUnit = 'mi' | 'km';
export const DISTANCE_UNITS: readonly DistanceUnit[] = ['mi', 'km'];

/** 'km' only when the value says so; anything else is the US default. */
export function parseDistanceUnit(value: unknown): DistanceUnit {
  return value === 'km' ? 'km' : 'mi';
}

/** km → the unit's number. */
export function kmToUnit(km: number, unit: DistanceUnit): number {
  return unit === 'km' ? km : kmToMi(km);
}

/** the unit's number → km. */
export function unitToKm(value: number, unit: DistanceUnit): number {
  return unit === 'km' ? value : miToKm(value);
}

const distanceFormatters = new Map<number, Intl.NumberFormat>();
/**
 * "2.3 mi" / "3.7 km". en-US in every language, like money (localeToBcp47). digits default 1.
 * Non-finite → "—"; negative → 0.
 */
export function formatDistance(
  km: number,
  unit: DistanceUnit,
  opts: { digits?: number } = {},
): string {
  if (!Number.isFinite(km)) return '—';
  const digits = opts.digits ?? 1;
  let f = distanceFormatters.get(digits);
  if (!f) {
    // Same text as Intl style 'unit' (en-US short), which Safari < 14.1 (still served by Next 15) throws on.
    f = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: digits,
      minimumFractionDigits: digits,
    });
    distanceFormatters.set(digits, f);
  }
  return `${f.format(kmToUnit(Math.max(0, km), unit))} ${unit === 'km' ? 'km' : 'mi'}`;
}

const currencySymbols = new Map<string, string>();
/** "$" for USD. For labels such as "Base fee ($)". */
export function currencySymbol(currency = 'USD'): string {
  let s = currencySymbols.get(currency);
  if (s === undefined) {
    s =
      new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
        .formatToParts(0)
        .find((p) => p.type === 'currency')?.value ?? currency;
    currencySymbols.set(currency, s);
  }
  return s;
}
