import { describe, expect, it } from 'vitest';
import { formatDistance, formatMoney, parseDistanceUnit, type DistanceUnit } from './index';
import * as edge from '../../../../supabase/functions/_shared/format';

// notify-worker formats distances and money through this Deno twin; a drift would print a driver's
// offer one way in the push and another in the app.

describe('supabase/functions/_shared/format.ts mirrors the shared formatters', () => {
  it('formatDistance', () => {
    const units: DistanceUnit[] = ['mi', 'km'];
    const kms = [0, 0.04, 1, 1.609344, 3.70149, 8.04672, 80.47, 1234.5, -3, Number.NaN, Infinity];
    for (const unit of units) {
      for (const km of kms) {
        expect(edge.formatDistance(km, unit)).toBe(formatDistance(km, unit));
        for (const digits of [0, 1, 2]) {
          expect(edge.formatDistance(km, unit, { digits })).toBe(formatDistance(km, unit, { digits }));
        }
      }
    }
  });

  it('formatMoney', () => {
    for (const amount of [0, 0.5, 1234.5, -5, 12.345, 1e6]) {
      expect(edge.formatMoney(amount)).toBe(formatMoney(amount));
    }
  });

  it('parseDistanceUnit', () => {
    for (const v of ['km', 'mi', 'KM', 'miles', null, undefined, 1]) {
      expect(edge.parseDistanceUnit(v)).toBe(parseDistanceUnit(v));
    }
  });
});
