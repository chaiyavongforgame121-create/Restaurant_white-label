import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { UI_LOCALES, type UiLocale } from '@favornoms/shared';
import { messagesFor } from '@/i18n/messages';
import type { CateringQuote } from './catering-model';
import { CateringQuoteView } from './catering-quote-view';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: vi.fn() }));

const suggestion = { percent: 100, deduction_percent: 0, deposit_paid_cents: 19864, other_paid_cents: 0 };
const page = (over: Partial<CateringQuote>, locale: UiLocale = 'en') => {
  const quote = {
    id: 'q', status: 'cancelled', board_status: 'cancelled', event_name: 'Office lunch', event_at: '2027-01-21T17:00:00Z', ready_at: '2027-01-21T16:00:00Z',
    guests: 40, channel: 'pickup', event_address: null, onsite_contact_name: null, onsite_contact_phone: null, customer_notes: null, equipment: null,
    current_version: 1, accepted_version: 1, expires_at: null, tip_amount: 0, cancel_reason: null, refund_suggestion: null, version: null, versions: [],
    order: { id: 'o', order_number: 'A-1', status: 'cancelled' }, installments: [], policy: null, settings: null,
    card_ready: true, saved_cards: false, cash_allowed: true, timezone: 'America/Chicago', ...over,
  } as CateringQuote;
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messagesFor(locale)} onError={(e) => { throw e; }}>
      <CateringQuoteView base="/r/x/y" quote={quote} restaurant={{ name: 'X', address: '1 Main St', logoUrl: null }} companies={[]} />
    </NextIntlClientProvider>,
  );
  return ['$66.21 was refunded', 'Estimated refund $198.64', 'has settled this refund'].filter((text) => html.includes(text));
};
const [sent, estimate, settled] = ['$66.21 was refunded', 'Estimated refund $198.64', 'has settled this refund'];

describe('the refund of a cancelled event', () => {
  it('shows the card refund made when staff cancelled it from the Orders screen', () => {
    expect(page({ refunded_cents: 6621, refund_open: false })).toEqual([sent]);
    // The kitchen had the order: it alone was cancelled, and the quote is still accepted.
    expect(page({ status: 'accepted', refunded_cents: 6621, refund_open: false })).toEqual([sent]);
  });

  it('beside what is still to be settled in cash, and once it is settled', () => {
    expect(page({ refunded_cents: 6621, refund_open: true, refund_suggestion: suggestion })).toEqual([sent, estimate]);
    expect(page({ refunded_cents: 6621, refund_open: false, refund_suggestion: { ...suggestion, done_at: '2027-01-02T00:00:00Z' } })).toEqual([sent, settled]);
  });

  it('drops the estimate once the cards got all of it back', () => {
    expect(page({ refunded_cents: 6621, refund_open: false, refund_suggestion: suggestion })).toEqual([sent]);
  });

  it('says nothing about a partial refund while the event is on, nor before the database sends the figure', () => {
    expect(page({ status: 'accepted', board_status: 'deposit_paid', order: { id: 'o', order_number: 'A-1', status: 'confirmed' }, refunded_cents: 6621, refund_open: false })).toEqual([]);
    expect(page({ refund_suggestion: suggestion })).toEqual([estimate]);
  });

  it.each(UI_LOCALES)('has the words in %s', (locale) => {
    expect(() => page({ refunded_cents: 6621 }, locale)).not.toThrow();
  });
});
