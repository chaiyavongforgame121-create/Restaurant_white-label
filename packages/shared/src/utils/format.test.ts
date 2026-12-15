import { describe, expect, it } from 'vitest';
import {
  DISTANCE_UNITS,
  currencySymbol,
  formatCurrency,
  formatDistance,
  formatMoney,
  kmToUnit,
  parseDistanceUnit,
  unitToKm,
} from './index';

describe('formatDistance', () => {
  it('shows the branch unit with one decimal by default', () => {
    expect(formatDistance(3.70149, 'mi')).toBe('2.3 mi');
    expect(formatDistance(3.7, 'km')).toBe('3.7 km');
  });

  it('takes the number of digits', () => {
    expect(formatDistance(8.04672, 'mi', { digits: 0 })).toBe('5 mi');
    expect(formatDistance(80.47, 'km', { digits: 0 })).toBe('80 km');
    expect(formatDistance(1.609344, 'mi', { digits: 2 })).toBe('1.00 mi');
  });

  it('prints what Intl unit style prints in en-US, without needing it', () => {
    for (const unit of DISTANCE_UNITS) {
      for (const digits of [0, 1, 2]) {
        const intl = new Intl.NumberFormat('en-US', {
          style: 'unit',
          unit: unit === 'km' ? 'kilometer' : 'mile',
          unitDisplay: 'short',
          maximumFractionDigits: digits,
          minimumFractionDigits: digits,
        });
        for (const km of [0, 0.05, 3.7, 1609.344, 1e6]) {
          expect(formatDistance(km, unit, { digits })).toBe(intl.format(kmToUnit(km, unit)));
        }
      }
    }
    expect(formatDistance(1609.344, 'mi')).toBe('1,000.0 mi');
    // A raw settings string that skipped parseDistanceUnit still reads as miles.
    expect(formatDistance(1.609344, 'miles' as never)).toBe('1.0 mi');
  });

  it('never prints NaN, Infinity or a negative distance', () => {
    expect(formatDistance(Number.NaN, 'mi')).toBe('—');
    expect(formatDistance(Number.POSITIVE_INFINITY, 'km')).toBe('—');
    expect(formatDistance(-2, 'mi')).toBe('0.0 mi');
    expect(formatDistance(-2, 'km', { digits: 0 })).toBe('0 km');
  });
});

describe('unit conversion', () => {
  it('round-trips through km in both units', () => {
    for (const unit of DISTANCE_UNITS) {
      for (const km of [0, 1, 3.7, 80.47]) {
        expect(unitToKm(kmToUnit(km, unit), unit)).toBeCloseTo(km, 10);
      }
    }
  });

  it('uses the exact mile', () => {
    expect(kmToUnit(1.609344, 'mi')).toBe(1);
    expect(unitToKm(1, 'mi')).toBe(1.609344);
    expect(kmToUnit(5, 'km')).toBe(5);
  });
});

describe('parseDistanceUnit', () => {
  it('reads km only when the value says exactly that', () => {
    expect(parseDistanceUnit('km')).toBe('km');
    expect(parseDistanceUnit('mi')).toBe('mi');
    for (const v of ['KM', null, undefined, 'miles', 3, {}]) expect(parseDistanceUnit(v)).toBe('mi');
  });
});

describe('money', () => {
  it('formatMoney is formatCurrency', () => {
    expect(formatMoney).toBe(formatCurrency);
    expect(formatMoney(-5)).toBe('-$5.00');
  });

  it('currencySymbol gives the narrow symbol', () => {
    expect(currencySymbol('USD')).toBe('$');
    expect(currencySymbol()).toBe('$');
  });
});
