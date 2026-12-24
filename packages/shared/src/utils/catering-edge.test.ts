import { describe, expect, it } from 'vitest';
import * as edge from '../../../../supabase/functions/_shared/catering-math';
import {
  DEFAULT_SETTINGS,
  INSTALLMENT_CASES,
  NOW_MS,
  QUOTE_TOTALS_CASES,
  REFUND_SUGGESTION_CASES,
  SETTING_RANGES,
  SETTINGS_CASES,
  SPLIT_REFUND_CASES,
  SUGGEST_QUANTITY_CASES,
  TIP_LIMIT_CASES,
} from '../../../../supabase/functions/_shared/catering-math.cases';
import { RATE_OF_CENTS_CASES } from '../../../../supabase/functions/_shared/order-pricing.cases';
import * as policy from '../../../../supabase/functions/_shared/payment-policy';
import * as web from './catering';

// catering.ts is a hand copy of the edge file (a Deno function cannot import this package). Every row goes
// through both, so the storefront's estimate and the quote the server stores are the same to the cent.
const COPIES = [['edge', edge], ['web', web]] as const;

function seeded(seed: number) {
  let a = seed >>> 0;
  return (lo: number, hi: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return lo + (((t ^ (t >>> 14)) >>> 0) % (hi - lo + 1));
  };
}

describe.each(COPIES)('the shared rows: %s', (_, m) => {
  it('settings', () => {
    for (const c of SETTINGS_CASES) expect(m.cateringSettings(c.settings), c.name).toEqual({ ...DEFAULT_SETTINGS, ...c.expect });
    for (const [key, name, lo, hi] of SETTING_RANGES) {
      for (const v of [lo, hi]) expect(m.cateringSettings({ [key]: v })[name], `${key} ${v}`).toBe(v);
      for (const v of [lo - 1, hi + 1, lo + 0.5, String(lo)]) {
        expect(m.cateringSettings({ [key]: v })[name], `${key} ${v}`).toBe(DEFAULT_SETTINGS[name]);
      }
    }
  });

  it.each(QUOTE_TOTALS_CASES)('totals: $name', (c) => {
    expect(m.quoteTotals(c.lines, c.options)).toEqual({
      ...c.expect,
      tax_rate: c.options.taxRate,
      service_charge_percent: c.options.serviceChargePercent,
      service_charge_taxed: c.options.serviceChargeTaxed,
    });
  });

  it('a rate of whole cents, through the tax', () => {
    for (const [cents, rate, want] of RATE_OF_CENTS_CASES) {
      const t = m.quoteTotals([{ line_total: cents / 100, quantity: 1 }], {
        taxRate: rate, discount: 0, deliveryFee: 0, serviceChargePercent: 0, serviceChargeTaxed: true,
      });
      expect(t.tax, `${cents} x ${rate}`).toBe(want / 100);
    }
  });

  it('tip limit', () => {
    for (const [subtotal, limit] of TIP_LIMIT_CASES) expect(m.tipLimit(subtotal), `$${subtotal}`).toBe(limit);
  });

  it.each(INSTALLMENT_CASES)('installments: $name', (c) => {
    expect(m.cateringInstallments(c.input)).toEqual(c.expect);
  });

  it.each(REFUND_SUGGESTION_CASES)('refund: $name', (c) => {
    expect(m.cateringRefundSuggestion(c.input)).toBe(c.expect);
  });

  it.each(SPLIT_REFUND_CASES)('split refund: $name', (c) => {
    expect(m.splitRefund(c.payments, c.cents)).toEqual(c.expect);
  });

  it.each(SUGGEST_QUANTITY_CASES)('quantity: $name', (c) => {
    expect(m.suggestQuantity(c.item, c.guests, c.sizeServes)).toBe(c.expect);
  });
});

describe('the copies agree beyond the rows', () => {
  it('totals and payment plans', () => {
    const int = seeded(17);
    for (let n = 0; n < 2000; n++) {
      const lines = Array.from({ length: int(1, 5) }, () => ({ line_total: int(0, 300000) / 100, quantity: int(1, 40), serves: int(0, 1) ? int(1, 30) : null }));
      const o = {
        taxRate: int(0, 12000) / 100000,
        discount: int(0, 20000) / 100,
        deliveryFee: int(0, 5000) / 100,
        serviceChargePercent: int(0, 60) / 2,
        serviceChargeTaxed: int(0, 1) === 1,
      };
      const totals = web.quoteTotals(lines, o);
      expect(totals).toEqual(edge.quoteTotals(lines, o));
      const plan = {
        totalCents: Math.round(totals.total * 100),
        depositPercent: int(0, 100),
        balanceDays: int(0, 30),
        eventAtMs: NOW_MS + int(1, 40 * 24) * 3_600_000,
        nowMs: NOW_MS,
        cardReady: int(0, 9) > 0,
        autoCard: int(0, 1) === 1,
      };
      expect(web.cateringInstallments(plan)).toEqual(edge.cateringInstallments(plan));
    }
  });

  it('refundPercentFor, and what a cancel refuses', () => {
    const tiers = web.cateringSettings({}).refundTiers;
    for (const days of [30, 7, 6.99, 3, 2.99, 0, -0.01]) {
      const event = NOW_MS + days * 86_400_000;
      expect(web.refundPercentFor(tiers, event, NOW_MS), String(days)).toBe(policy.refundPercentFor(tiers, event, NOW_MS));
    }
    expect(web.refundPercentFor(tiers, NOW_MS + 5 * 86_400_000, NOW_MS)).toBe(50);
    expect(web.refundPercentFor([...tiers].reverse(), Number.NaN, NOW_MS)).toBe(0);
    for (const bad of [{ percent: 101 }, { deductionPercent: Number.NaN }, { depositPaidCents: 10.5 }, { depositPaidCents: -1 }]) {
      const input = { percent: 50, deductionPercent: 0, depositPaidCents: 1000, otherPaidCents: 0, ...bad };
      expect(() => web.cateringRefundSuggestion(input), JSON.stringify(bad)).toThrow(RangeError);
      expect(() => edge.cateringRefundSuggestion(input), JSON.stringify(bad)).toThrow(RangeError);
    }
  });
});
