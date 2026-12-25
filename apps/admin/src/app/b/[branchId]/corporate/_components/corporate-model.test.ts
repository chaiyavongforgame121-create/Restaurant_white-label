import { UI_LOCALES, intlLocaleFor } from '@favornoms/shared';
import { describe, expect, it } from 'vitest';
import { saveFailure, sendOf } from './corporate-client';
import {
  AUDIT_ACTIONS,
  addressText,
  auditDetail,
  balanceOf,
  dateWords,
  invoiceActions,
  monthsBack,
  parseAmount,
  parseEmails,
  paymentKey,
  reportMonths,
  sumOf,
  withDropTime,
  withoutDropTime,
  type InvoiceRow,
} from './corporate-model';

const invoice = (over: Partial<InvoiceRow> = {}) =>
  ({ branch_id: 'b1', status: 'open', total: 100.1, amount_paid: 0, ...over }) as InvoiceRow;

describe('invoices', () => {
  it('balances in cents, below zero when overpaid', () => {
    expect(balanceOf(invoice({ amount_paid: 33.4 }))).toBe(66.7);
    expect(balanceOf(invoice({ total: 0.3, amount_paid: 0.1 }))).toBe(0.2);
    expect(balanceOf(invoice({ amount_paid: 110.1 }))).toBe(-10);
    expect(sumOf([0.1, 0.2], (n) => n)).toBe(0.3);
  });

  it('asks nothing for a void invoice, and gives all of a late payment back', () => {
    expect(balanceOf(invoice({ status: 'void' }))).toBe(0);
    expect(balanceOf(invoice({ status: 'void', amount_paid: 100.1 }))).toBe(-100.1);
    expect(balanceOf(invoice({ status: 'written_off', amount_paid: 0.1 }))).toBe(100);
  });

  it('names a payment by how it was made, on the link too', () => {
    expect(paymentKey({ card_link: true, method: 'card' })).toBe('invoices.cardLink');
    expect(paymentKey({ card_link: true, method: 'cash' })).toBe('actions.method.cash');
    expect(paymentKey({ card_link: false, method: 'card' })).toBe('actions.method.card');
  });

  it('offers what corporate_admin_save would accept', () => {
    expect(invoiceActions(invoice(), 'b1')).toEqual({ here: true, record: true, void: true, writeOff: true, newLink: true });
    expect(invoiceActions(invoice({ status: 'overdue', amount_paid: 5 }), 'b1')).toMatchObject({ record: true, void: false, writeOff: true });
    expect(invoiceActions(invoice({ status: 'written_off' }), 'b1')).toMatchObject({ record: true, void: false, writeOff: false, newLink: true });
    expect(invoiceActions(invoice({ status: 'paid', amount_paid: 100.1 }), 'b1')).toMatchObject({ record: false, void: false, writeOff: false });
    expect(invoiceActions(invoice({ status: 'void' }), 'b1')).toMatchObject({ record: false, void: false, newLink: false });
    expect(invoiceActions(invoice(), 'b2')).toEqual({ here: false, record: false, void: false, writeOff: false, newLink: false });
  });
});

describe('typed values', () => {
  it('reads an amount with two decimals at most, inside its range', () => {
    expect(parseAmount(' 25.50 ', 0, 100)).toBe(25.5);
    expect(parseAmount('−12', -100, 100)).toBe(-12);
    for (const bad of ['', '1.005', '1,000', 'abc', '101', '-1', '1e2']) expect(parseAmount(bad, 0, 100)).toBeNull();
  });

  it('reads a pasted list of addresses once each', () => {
    expect(parseEmails('Ann@Acme.com\nbob@acme.com, ann@acme.com;')).toEqual({ emails: ['ann@acme.com', 'bob@acme.com'], bad: null });
    expect(parseEmails('ann@acme.com bob').bad).toBe('bob');
    expect(parseEmails(' \n')).toEqual({ emails: [], bad: null });
  });

  it('keeps six different drop times a day in order, and no empty day', () => {
    const full = { '1': ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00'] };
    expect(withDropTime({ '1': ['12:00'] }, '1', '11:30')).toEqual({ '1': ['11:30', '12:00'] });
    expect(withDropTime(full, '1', '10:00')).toEqual(full);
    expect(withDropTime(full, '1', '15:00')).toBeNull();
    expect(withoutDropTime({ '1': ['12:00'], '2': ['12:00'] }, '1', '12:00')).toEqual({ '2': ['12:00'] });
  });

  it('writes an address on one line', () => {
    expect(addressText({ line1: '1 Main St', city: 'Houston', state: 'TX', postal_code: '77002', lat: 1, lng: 2 })).toBe('1 Main St, Houston, TX 77002');
  });
});

describe('report months', () => {
  const months = monthsBack('2026-01-31', 24);
  it('counts back over the year, one entry a month', () => {
    expect(months.slice(0, 3)).toEqual(['2026-01', '2025-12', '2025-11']);
    expect(new Set(months).size).toBe(24);
  });
  it('is this month by default, in order, and a year at most', () => {
    expect(reportMonths({}, months)).toEqual({ from: '2026-01', to: '2026-01' });
    expect(reportMonths({ from: '1999-01', to: "x'" }, months)).toEqual({ from: '2026-01', to: '2026-01' });
    expect(reportMonths({ from: '2025-12', to: '2025-10' }, months)).toEqual({ from: '2025-10', to: '2025-12' });
    expect(reportMonths({ from: '2024-02', to: '2025-12' }, months)).toEqual({ from: '2025-01', to: '2025-12' });
    expect(reportMonths({ from: '2025-06' }, months)).toEqual({ from: '2025-06', to: '2025-06' });
  });
});

describe('words', () => {
  it('writes a day as it is and an instant in the branch’s time, in every language', () => {
    for (const locale of UI_LOCALES) {
      const words = dateWords(['2026-01-31', '2026-02-01T03:00:00+00:00', null], intlLocaleFor(locale), 'America/Chicago');
      expect(words['2026-01-31']).toContain('31');
      expect(words['2026-01-31']).toContain('2026');
      expect(words['2026-02-01T03:00:00+00:00']).toBe(words['2026-01-31']);
      expect(Object.keys(words)).toHaveLength(2);
    }
  });

  it('says what an audit line was about, and every action has a sentence', async () => {
    const money = (n: number) => `$${n}`;
    expect(auditDetail({ number: 'CI-000001', amount: 25, reference: '1042', method: 'check' }, money)).toBe('CI-000001 · $25 · 1042');
    expect(auditDetail({ emails: ['a@b.co', 'c@d.co'], role: 'employee' }, money)).toBe('a@b.co, c@d.co');
    expect(auditDetail({ reason: 'overdue' }, money)).toBe('');
    expect(auditDetail(null, money)).toBe('');
    const { default: en } = await import('../../../../../../messages/en/corporate.json');
    expect(Object.keys(en.activity.did).sort()).toEqual([...AUDIT_ACTIONS].sort());
  });

  it('tells a refusal from a lost connection and a lost sign-in', () => {
    expect(saveFailure({ message: 'over_balance', code: 'P0001' })).toBe('over_balance');
    expect(saveFailure({ message: 'not_open', code: 'P0001' })).toBe('stale');
    expect(saveFailure({ message: 'forbidden', code: 'P0001' })).toBe('forbidden');
    expect(saveFailure({ message: 'permission denied for function', code: '42501' })).toBe('signed_out');
    expect(saveFailure({ message: 'TypeError: Failed to fetch', code: '' })).toBe('network');
    expect(saveFailure({ message: 'something else', code: 'XX000' })).toBe('generic');
  });

  it('sends the same payment again under the same id, another one under a new id', () => {
    const first = sendOf(null, 'cheque 12, $50');
    expect(sendOf(first, 'cheque 12, $50').id).toBe(first.id);
    expect(sendOf(first, 'cheque 13, $50').id).not.toBe(first.id);
  });
});
