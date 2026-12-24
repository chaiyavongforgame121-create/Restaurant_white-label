// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --config <scratch>/deno.json supabase/functions/_shared/catering-math.test.ts
// No permissions, no network. The rows are ./catering-math.cases.ts; the web copy runs the same ones in
// packages/shared/src/utils/catering-edge.test.ts.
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
} from './catering-math.cases.ts';
import {
  cateringInstallments,
  cateringRefundSuggestion,
  cateringSettings,
  quoteTotals,
  splitRefund,
  suggestQuantity,
  tipLimit,
} from './catering-math.ts';

function same(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}\nexpected ${b}\n     got ${a}`);
}

/** A repeatable random whole number. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return (lo: number, hi: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return lo + ((t ^ (t >>> 14)) >>> 0) % (hi - lo + 1);
  };
}

Deno.test('cateringSettings: every key clamps to its default', () => {
  for (const [key, name, lo, hi] of SETTING_RANGES) {
    for (const v of [lo, hi]) same(cateringSettings({ [key]: v })[name], v, `${key} ${v}`);
    for (const v of [lo - 1, hi + 1, lo + 0.5, String(lo), null, true]) {
      same(cateringSettings({ [key]: v })[name], DEFAULT_SETTINGS[name], `${key} ${v}`);
    }
  }
  for (const c of SETTINGS_CASES) same(cateringSettings(c.settings), { ...DEFAULT_SETTINGS, ...c.expect }, c.name);
});

Deno.test('cateringSettings: the stored list is not reordered and the default list is not shared', () => {
  const stored = [{ min_days: 0, percent: 0 }, { min_days: 7, percent: 100 }];
  cateringSettings({ catering_refund_tiers: stored });
  same(stored[0]!.min_days, 0, 'stored');
  cateringSettings({}).refundTiers[0]!.percent = 1;
  same(cateringSettings({}), DEFAULT_SETTINGS, 'default');
});

Deno.test('quoteTotals', () => {
  for (const c of QUOTE_TOTALS_CASES) {
    const got = quoteTotals(c.lines, c.options);
    for (const [k, v] of Object.entries(c.expect)) same(got[k as keyof typeof got], v, `${c.name}: ${k}`);
    same([got.tax_rate, got.service_charge_percent, got.service_charge_taxed], [c.options.taxRate, c.options.serviceChargePercent, c.options.serviceChargeTaxed], c.name);
  }
});

Deno.test('quoteTotals: whole cents that add up, as private.catering_version_ok asks', () => {
  const int = seeded(7);
  const cents = (dollars: number) => {
    const c = Math.round(dollars * 100);
    same(c / 100, dollars, 'finer than a cent');
    return c;
  };
  for (let n = 0; n < 2000; n++) {
    const lines = Array.from({ length: int(1, 6) }, () => ({ line_total: int(0, 500000) / 100, quantity: 1 }));
    const t = quoteTotals(lines, {
      taxRate: int(0, 12000) / 100000,
      discount: int(0, 40000) / 100,
      deliveryFee: int(0, 5000) / 100,
      serviceChargePercent: int(0, 60) / 2,
      serviceChargeTaxed: int(0, 1) === 1,
    });
    same(cents(t.total), cents(t.subtotal) - cents(t.discount) + cents(t.service_charge) + cents(t.delivery_fee) + cents(t.tax), `run ${n}`);
  }
});

Deno.test('tipLimit is 30% of the food, half-up', () => {
  for (const [subtotal, limit] of TIP_LIMIT_CASES) same(tipLimit(subtotal), limit, `$${subtotal}`);
});

Deno.test('cateringInstallments', () => {
  for (const c of INSTALLMENT_CASES) same(cateringInstallments(c.input), c.expect, c.name);
});

Deno.test('cateringInstallments: what payments_create_schedule asks, for any total', () => {
  const int = seeded(11);
  for (let n = 0; n < 500; n++) {
    const input = {
      totalCents: int(50, 3_000_000),
      depositPercent: int(0, 100),
      balanceDays: int(0, 30),
      eventAtMs: NOW_MS + int(1, 60 * 24) * 3_600_000,
      nowMs: NOW_MS,
      cardReady: true,
      autoCard: int(0, 1) === 1,
    };
    const parts = cateringInstallments(input);
    same(parts.reduce((sum, p) => sum + Math.round(p.amount * 100), 0), input.totalCents, `sum ${JSON.stringify(input)}`);
    parts.forEach((p, k) => {
      const prev = parts[k - 1];
      if (p.seq !== k + 1 || p.amount < 0.5 || Date.parse(p.due_at) <= NOW_MS || (prev && prev.due_at > p.due_at)) {
        throw new Error(`refused by the schedule: ${JSON.stringify({ input, parts })}`);
      }
      // Only a balance after a deposit can be charged: the deposit is what saves the card.
      if (p.collect === 'auto_card' && !(input.autoCard && p.kind === 'balance' && k === 1)) throw new Error(`auto_card ${JSON.stringify(input)}`);
    });
  }
});

Deno.test('cateringRefundSuggestion', () => {
  for (const c of REFUND_SUGGESTION_CASES) same(cateringRefundSuggestion(c.input), c.expect, c.name);
});

Deno.test('splitRefund', () => {
  for (const c of SPLIT_REFUND_CASES) same(splitRefund(c.payments, c.cents), c.expect, c.name);
});

Deno.test('splitRefund: exact, and never more than a payment can give', () => {
  const int = seeded(13);
  for (let n = 0; n < 2000; n++) {
    const payments = Array.from({ length: int(1, 4) }, (_, k) => ({
      id: String(k),
      refundableCents: int(0, 3) === 0 ? int(0, 60) : int(50, 20000),
      createdAt: new Date(NOW_MS - int(0, 90) * 86_400_000).toISOString(),
    }));
    const all = payments.reduce((sum, p) => sum + p.refundableCents, 0);
    const cents = int(0, all + 100);
    const parts = splitRefund(payments, cents);
    same(parts.reduce((sum, p) => sum + p.cents, 0), Math.min(cents, all), `run ${n}`);
    same(new Set(parts.map((p) => p.id)).size, parts.length, `run ${n}: one part per payment`);
    for (const p of parts) {
      if (p.cents <= 0 || p.cents > payments.find((x) => x.id === p.id)!.refundableCents) throw new Error(`run ${n}: ${JSON.stringify({ payments, cents, parts })}`);
    }
  }
});

Deno.test('suggestQuantity', () => {
  for (const c of SUGGEST_QUANTITY_CASES) same(suggestQuantity(c.item, c.guests, c.sizeServes), c.expect, c.name);
});
