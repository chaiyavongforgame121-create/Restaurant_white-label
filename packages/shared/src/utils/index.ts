import type { Locale, LocalizedText } from '../types';
import { unitPrice4 } from './money';

export function cn(...inputs: Array<string | undefined | null | false>): string {
  return inputs.filter(Boolean).join(' ');
}

const currencyFormatters = new Map<string, Intl.NumberFormat>();
export function formatCurrency(amount: number, currency = 'USD', locale: Locale = 'en'): string {
  const key = `${locale}:${currency}`;
  let f = currencyFormatters.get(key);
  if (!f) {
    f = new Intl.NumberFormat(localeToBcp47(locale), {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    });
    currencyFormatters.set(key, f);
  }
  return f.format(amount);
}
/** The canonical money name for new code; formatCurrency stays for its existing callers. */
export { formatCurrency as formatMoney };

const unitPriceFormatters = new Map<string, Intl.NumberFormat>();
/**
 * A UNIT price for display: at least the currency's own decimals (two for USD), up to four when
 * the price has them. A percent happy hour makes $7.995 out of $15.99, and showing it as $8.00
 * next to a $55.97 line for seven of them is a bill that does not add up. Line totals, subtotals
 * and everything else that is money keep formatCurrency. See money.ts.
 */
export function formatUnitPrice(amount: number, currency = 'USD', locale: Locale = 'en'): string {
  const key = `${locale}:${currency}`;
  let f = unitPriceFormatters.get(key);
  if (!f) {
    const bcp47 = localeToBcp47(locale);
    const minimumFractionDigits =
      new Intl.NumberFormat(bcp47, { style: 'currency', currency }).resolvedOptions()
        .minimumFractionDigits ?? 2;
    f = new Intl.NumberFormat(bcp47, {
      style: 'currency',
      currency,
      minimumFractionDigits,
      maximumFractionDigits: Math.max(minimumFractionDigits, 4),
    });
    unitPriceFormatters.set(key, f);
  }
  return f.format(unitPrice4(amount));
}

export function localeToBcp47(_locale: Locale): string {
  return 'en-US';
}

export function pickLocalized(
  base: string,
  translations: LocalizedText | undefined,
  locale: Locale,
): string {
  if (!translations) return base;
  return translations[locale] ?? base;
}

export function distanceKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

export function distanceMiles(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  return distanceKm(a, b) * 0.621371;
}

export function formatRelativeTime(date: string | Date, locale: Locale = 'en'): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  const diffMin = Math.round((d.getTime() - Date.now()) / 60000);
  const rtf = new Intl.RelativeTimeFormat(localeToBcp47(locale), { numeric: 'auto' });
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, 'minute');
  const diffHr = Math.round(diffMin / 60);
  if (Math.abs(diffHr) < 24) return rtf.format(diffHr, 'hour');
  return rtf.format(Math.round(diffHr / 24), 'day');
}

export function generateOrderNumber(branchPrefix = 'A'): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const seq = String(Math.floor(Math.random() * 999999)).padStart(6, '0');
  return `${branchPrefix}-${yymm}-${seq}`;
}

// US sales tax computation. Pass the rate as a decimal (e.g. 0.0875 for 8.75%).
export function computeSalesTax(subtotal: number, taxRate: number): number {
  return Math.round(subtotal * taxRate * 100) / 100;
}

export * from './delivery-settings';
export * from './safe-next';
export * from './storefront';
export * from './platform-settings';
export * from './pricing';
export * from './money';
export * from './order-lines';
export * from './tip-settings';
export * from './entitlements';
export * from './customer-sort';
export * from './driver-earnings';
export * from './schedule-windows';
export * from './modifiers';
export * from './phone';
export * from './zoned-time';
export * from './install-platform';
export * from './kitchen-lead';
export * from './asap-delivery';
export * from './format';
export * from './group-money';
export * from './signage';
export * from './group-order';
export * from './catering';
export * from './meal-plan';
export * from './corporate';
