// What the plan page is allowed to SAY, as opposed to what it works out.
//
// Each case here is a sentence a merchant read on screen that was not true, so the test is
// written as "the page must not claim X" rather than as an assertion about a return value.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { discountReasonMessage } from '@favornoms/shared';
import {
  cardMayBeCharged,
  cardStepError,
  cardStepErrorMessage,
  codeNeedsApplying,
  discountAfterTyping,
  filedAsConfirmed,
  filedFacts,
  filedRequest,
  payOnceView,
  portalErrorMessage,
  quotedFigures,
  readQuoteChange,
  refusedCodeReason,
  requestErrorMessage,
  showsFiledRequest,
  type FiledRequest,
} from './plan-copy';
import { selectionKey, submittableCode, type AppliedDiscount } from './plan-model';

const LOCALES = ['en', 'th', 'es', 'vi'] as const;

/** The shipped message file, read from disk so the test cannot drift from what is deployed. */
const messages = (locale: string, file: string): Record<string, unknown> =>
  JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '../../../../../../../messages', locale, `${file}.json`),
      'utf8',
    ),
  ) as Record<string, unknown>;

const BRANCH = 'a43b1f08-0000-4000-8000-000000000001';
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';

// The row request_package_change writes for a trialing tenant converting to the FavorNoms Plan
// with its one branch: the $199 first-time setup, priced against what was PAID — nothing, on a
// trial — and $49 a month (docs/PACKAGING-2026-10-24.md §1).
const ROW = {
  id: 'req-1',
  plan_code: 'base',
  branch_seats: 1,
  one_time_total: 199,
  discount_code: null,
  discount_amount: 0,
  monthly_total: 49,
  created_at: '2026-10-24T08:00:00Z',
};

const selection = { planCode: 'base', branchSeats: 1 };

// --- the monthly discount on a filed request -----------------------------------

describe('a filed request says what it takes off the monthly bill', () => {
  it('reads the monthly discount, its months and whether the server activated it', () => {
    const filed = filedRequest({
      ...ROW,
      monthly_total: 0,
      monthly_discount: 49,
      monthly_discount_months: 3,
      auto_approved: true,
    })!;
    expect(filed).toMatchObject({ monthlyTotal: 0, monthlyDiscount: 49, monthlyDiscountMonths: 3, autoApproved: true });
  });

  it('reads a row from before monthly discounts as nothing off and not activated', () => {
    expect(filedRequest(ROW)).toMatchObject({
      monthlyTotal: 49,
      monthlyDiscount: 0,
      monthlyDiscountMonths: null,
      autoApproved: false,
    });
  });

  it('keeps no month count without a discount, and none that is not a whole month', () => {
    expect(filedRequest({ ...ROW, monthly_discount: 0, monthly_discount_months: 3 })!.monthlyDiscountMonths).toBeNull();
    expect(filedRequest({ ...ROW, monthly_discount: 10, monthly_discount_months: 1.5 })!.monthlyDiscountMonths).toBeNull();
    expect(filedRequest({ ...ROW, monthly_discount: 10, monthly_discount_months: null })!.monthlyDiscountMonths).toBeNull();
  });
});

// --- the Pay-once box after a request is filed -------------------------------

describe('the Pay-once box never says "already paid" for money nobody has taken', () => {
  it('shows the filed request’s own total while it waits, whatever the page would quote', () => {
    // Bought means paid: the request's charges are pending, so the ledger still owes the
    // $199 and the page's own quote has lines. The box repeats the request, not the quote.
    const filed = filedRequest(ROW);
    const view = payOnceView({
      filed,
      showingFiled: showsFiledRequest(selection, filed, null),
      quoteLines: 1,
    });
    expect(view).toEqual({ kind: 'filed', list: 199, discount: 0, code: null, total: 199 });
  });

  it('shows it even when the ledger has hidden every line', () => {
    // The state the live trialing tenants were left in while pending charges still counted
    // as bought: no lines, and the box said "Nothing. Everything … is already paid for."
    const filed = filedRequest(ROW);
    expect(payOnceView({ filed, showingFiled: true, quoteLines: 0 }).kind).toBe('filed');
  });

  it('shows the list price, the code and what is left when the request carried a discount', () => {
    const filed = filedRequest({
      ...ROW,
      one_time_total: 149,
      discount_code: 'welcome50',
      discount_amount: 50,
    });
    expect(payOnceView({ filed, showingFiled: true, quoteLines: 1 })).toEqual({
      kind: 'filed',
      list: 199,
      discount: 50,
      code: 'WELCOME50',
      total: 149,
    });
  });

  it('keeps "nothing" for a merchant who really owes nothing once', () => {
    expect(payOnceView({ filed: null, showingFiled: false, quoteLines: 0 })).toEqual({
      kind: 'nothing',
    });
    // A renewal of branches already paid for: $0 once, priced against what was paid.
    const filed = filedRequest({ ...ROW, one_time_total: 0 });
    expect(payOnceView({ filed, showingFiled: true, quoteLines: 0 })).toEqual({ kind: 'nothing' });
  });

  it('quotes a DIFFERENT selection afresh: sending it replaces the waiting request', () => {
    // request_package_change withdraws the waiting request before pricing the new one, so
    // the page's quote is what the replacement will cost.
    const filed = filedRequest(ROW);
    const other = { ...selection, branchSeats: 2 };
    expect(showsFiledRequest(other, filed, null)).toBe(false);
    expect(payOnceView({ filed, showingFiled: false, quoteLines: 3 })).toEqual({ kind: 'quote' });
  });

  it('does not mistake a refusal for a filed request', () => {
    // request_package_change answers a refused code with {ok:false, error:…} rather than
    // raising; read as a request row that is a row with no id and no plan. Showing it as
    // "waiting for the FavorNoms team" would tell the merchant a request exists that does not.
    const refusal = { id: '', plan_code: '', branch_seats: 1 };
    expect(filedRequest(refusal)).toBeNull();
  });

  it('carries the rail the request is paid on, and reads anything unknown as manual', () => {
    // A card request waits for the merchant's card, never for the team (who cannot approve it).
    expect(filedRequest({ ...ROW, rail: 'stripe' })?.rail).toBe('stripe');
    expect(filedRequest({ ...ROW, rail: 'manual' })?.rail).toBe('manual');
    // A row from before card billing has no rail: it was a request for the team.
    expect(filedRequest(ROW)?.rail).toBe('manual');
    expect(filedRequest({ ...ROW, rail: 'paypal' })?.rail).toBe('manual');
    expect(filedRequest({ ...ROW, rail: null })?.rail).toBe('manual');
  });

  it('never invents a negative or a stray total from a malformed row', () => {
    const filed = filedRequest({ ...ROW, one_time_total: -5, discount_amount: Number.NaN });
    expect(filed?.oneTimeTotal).toBe(0);
    expect(filed?.discountAmount).toBe(0);
    expect(filedRequest({ ...ROW, plan_code: '' })).toBeNull();
    expect(filedRequest(null)).toBeNull();
  });
});

describe('the request on screen is the request that was sent', () => {
  const filed = filedRequest({ ...ROW, discount_code: 'WELCOME50', discount_amount: 50 });

  it('is the same request with the same selection, with or without its code re-applied', () => {
    expect(showsFiledRequest(selection, filed, null)).toBe(true);
    expect(showsFiledRequest(selection, filed, 'welcome50')).toBe(true);
  });

  it('is a new request once a code it does not carry is applied', () => {
    // A merchant who forgot their code types it in: the button must offer to replace the
    // waiting request instead of staying on "Request pending".
    expect(showsFiledRequest(selection, filed, 'SAVE99')).toBe(false);
    const noCode = filedRequest(ROW);
    expect(showsFiledRequest(selection, noCode, 'WELCOME50')).toBe(false);
  });

  it('is the same request whatever delivery list a stored row still carries', () => {
    // billing_requests keeps delivery_branch_ids (a row from before 2026-10-24 names branches,
    // a new one is []). The page sends none, so reading it back would make the request it just
    // filed look like a different one and offer to replace it.
    const stored = { ...ROW, branch_seats: 2, delivery_branch_ids: [OTHER, BRANCH] };
    const fromStore = filedRequest(stored);
    expect(fromStore?.selection).toEqual({ planCode: 'base', branchSeats: 2 });
    expect(showsFiledRequest({ planCode: 'base', branchSeats: 2 }, fromStore, null)).toBe(true);
  });
});

describe('the waiting request is summarised in its own figures', () => {
  it('repeats the stored branches and monthly total — "2 branches — $98 every month"', () => {
    const filed = filedRequest({ ...ROW, branch_seats: 2, monthly_total: 98 }) as FiledRequest;
    expect(filedFacts(filed)).toEqual({ branches: 2, monthlyTotal: 98 });
  });
});

// --- the discount code -------------------------------------------------------

const two = { planCode: 'base', branchSeats: 2 };
const three = { planCode: 'base', branchSeats: 3 };
const quote = (code: string, key: string): AppliedDiscount => ({
  code,
  label: 'Launch offer',
  amountOff: 50,
  netTotal: 238,
  key,
});

describe('a typed discount code is never dropped in silence', () => {
  it('blocks the request when the merchant typed a code and never pressed Apply', () => {
    expect(codeNeedsApplying('WELCOME50', submittableCode(two, null))).toBe(true);
  });

  it('blocks it when the quote belongs to another selection', () => {
    const applied = quote('WELCOME50', selectionKey(three));
    expect(submittableCode(two, applied)).toBeNull();
    expect(codeNeedsApplying('WELCOME50', submittableCode(two, applied))).toBe(true);
  });

  it('lets an applied code through', () => {
    const applied = quote('WELCOME50', selectionKey(two));
    expect(codeNeedsApplying('WELCOME50', submittableCode(two, applied))).toBe(false);
  });

  it('lets an empty box through — most merchants have no code', () => {
    expect(codeNeedsApplying('', null)).toBe(false);
    expect(codeNeedsApplying('   ', null)).toBe(false);
  });
});

describe('the code in the box is the code that is applied', () => {
  const applied = quote('WELCOME50', selectionKey(two));

  it('drops the quote once the typed code no longer matches it', () => {
    // Applying WELCOME50 and then typing SAVE99 over it used to leave WELCOME50 discounting
    // the total and going out with the request.
    expect(discountAfterTyping(applied, 'SAVE99')).toBeNull();
    expect(discountAfterTyping(applied, 'WELCOME5')).toBeNull();
    expect(discountAfterTyping(applied, '')).toBeNull();
  });

  it('keeps it while the box still holds that code, however it was typed', () => {
    expect(discountAfterTyping(applied, 'WELCOME50')).toBe(applied);
    expect(discountAfterTyping(applied, ' welcome50 ')).toBe(applied);
  });

  it('is a no-op when nothing was applied', () => {
    expect(discountAfterTyping(null, 'SAVE99')).toBeNull();
  });
});

// --- a refused request -------------------------------------------------------

describe('a refused request says why in the shared words', () => {
  // A stand-in translator: it only has to prove WHICH key the page reached for.
  const t = (key: string) => `[${key}]`;

  it('routes every discount refusal through discountReasonMessage, never its own copy', () => {
    for (const locale of LOCALES) {
      for (const reason of ['invalid_code', 'code_expired', 'rate_limited']) {
        expect(requestErrorMessage(`discount_invalid:${reason}`, t, locale)).toBe(
          discountReasonMessage(reason, locale),
        );
      }
    }
  });

  it('treats the guessing limit as a discount refusal however the server words it', () => {
    // request_package_change and validate_billing_discount share one budget of failed code
    // checks; the refusal is about the code, not about the package.
    for (const raw of ['rate_limited:discount', 'rate_limited']) {
      expect(requestErrorMessage(raw, t, 'th')).toBe(discountReasonMessage('rate_limited', 'th'));
    }
  });

  it('keeps its own sentences for everything that is not a code', () => {
    expect(requestErrorMessage('forbidden', t, 'en')).toBe('[errors.forbidden]');
    expect(requestErrorMessage('unknown_plan:gold', t, 'en')).toBe('[errors.planUnavailable]');
    expect(requestErrorMessage(undefined, t, 'en')).toBe('[errors.sendFailed]');
    expect(requestErrorMessage('something odd', t, 'en')).toBe('[errors.sendFailed]');
  });

  it('never calls a price that moved a failed send', () => {
    expect(requestErrorMessage('quote_changed', t, 'en')).toBe('[quoteChanged.notSent]');
  });
});

describe('a code the server refused on submit is dropped from the page', () => {
  it('reads the reason the code was refused with, and nothing else', () => {
    expect(refusedCodeReason('discount_invalid:code_expired')).toBe('code_expired');
    expect(refusedCodeReason('Error: discount_invalid:rate_limited')).toBe('rate_limited');
    // A code with a monthly part, typed by a restaurant the card bills (20261212100000).
    expect(refusedCodeReason('discount_invalid:monthly_needs_invoice')).toBe('monthly_needs_invoice');
    expect(refusedCodeReason('forbidden')).toBeNull();
    expect(refusedCodeReason('quote_changed')).toBeNull();
    expect(refusedCodeReason('stripe_billing_failed:internal_error')).toBeNull();
  });
});

// --- the price the merchant confirmed ------------------------------------------

describe('no request is paid for at figures the merchant did not see (D1)', () => {
  it('compares what was filed with what was confirmed, to the cent', () => {
    const filed = filedRequest({ ...ROW, one_time_total: 99.5, discount_code: 'TEST50', discount_amount: 99.5 })!;
    expect(filedAsConfirmed({ oneTime: 99.5, monthly: 49 }, filed)).toBe(true);
    // The operator cut TEST50 from 50% to 10% between the dialog and the click.
    const repriced = filedRequest({ ...ROW, one_time_total: 179.1, discount_code: 'TEST50', discount_amount: 19.9 })!;
    expect(filedAsConfirmed({ oneTime: 99.5, monthly: 49 }, repriced)).toBe(false);
    // The monthly figure counts as well.
    expect(filedAsConfirmed({ oneTime: 199, monthly: 49 }, filedRequest({ ...ROW, monthly_total: 98 })!)).toBe(false);
  });

  it('compares the NET monthly figure, and skips it when the page could not work it out', () => {
    // FREE3: $199 off the setup and the whole $49 off each month for 3 months. The row's
    // monthly_total is net since 20261212100000.
    const free = filedRequest({
      ...ROW,
      one_time_total: 0,
      discount_code: 'FREE3',
      discount_amount: 199,
      monthly_total: 0,
      monthly_discount: 49,
      monthly_discount_months: 3,
    })!;
    expect(filedAsConfirmed({ oneTime: 0, monthly: 0 }, free)).toBe(true);
    // Comparing the list price with the net one would refuse every discounted request.
    expect(filedAsConfirmed({ oneTime: 0, monthly: 49 }, free)).toBe(false);
    // A running discount on a package it was not priced on: the server's figure is the only one.
    expect(filedAsConfirmed({ oneTime: 0, monthly: null }, free)).toBe(true);
    expect(filedAsConfirmed({ oneTime: 89, monthly: null }, free)).toBe(false);
  });

  it('does not read floating-point noise as a new price', () => {
    expect(filedAsConfirmed({ oneTime: 0.1 + 0.2, monthly: 49 }, { oneTimeTotal: 0.3, monthlyTotal: 49 })).toBe(
      true,
    );
  });

  it('recognises quote_changed however it arrives, and reads the new figures when they come with it', () => {
    expect(readQuoteChange(new Error('quote_changed'))).toEqual({ oneTime: null, monthly: null });
    expect(readQuoteChange(new Error('quote_changed:179.10:49'))).toEqual({ oneTime: 179.1, monthly: 49 });
    const withFields = Object.assign(new Error('quote_changed'), { oneTimeTotal: 179.1, monthlyTotal: 49 });
    expect(readQuoteChange(withFields)).toEqual({ oneTime: 179.1, monthly: 49 });
    expect(
      readQuoteChange({ ok: false, error: 'quote_changed', one_time_total: '179.10', monthly_total: '49.00' }),
    ).toEqual({ oneTime: 179.1, monthly: 49 });
  });

  it('is not fooled by any other failure', () => {
    expect(readQuoteChange(new Error('discount_invalid:code_expired'))).toBeNull();
    expect(readQuoteChange(new Error('payment_in_progress'))).toBeNull();
    expect(readQuoteChange(null)).toBeNull();
    expect(readQuoteChange('forbidden')).toBeNull();
  });

  it('only quotes new figures when it has both of them', () => {
    expect(quotedFigures({ oneTime: 179.1, monthly: 49 })).toEqual({ oneTime: 179.1, monthly: 49 });
    expect(quotedFigures({ oneTime: 179.1, monthly: null })).toBeNull();
    expect(quotedFigures({ oneTime: null, monthly: null })).toBeNull();
  });

  it('has the words for a price that moved, with both figures, in every language', () => {
    for (const locale of LOCALES) {
      const plan = (messages(locale, 'settings').plan as Record<string, unknown>).quoteChanged as Record<
        string,
        string
      >;
      for (const key of ['title', 'confirm', 'notSent']) {
        expect(plan[key], `${locale}.quoteChanged.${key}`).toBeTruthy();
      }
      for (const key of ['body', 'filed']) {
        expect(plan[key], `${locale}.quoteChanged.${key}`).toContain('{once}');
        expect(plan[key], `${locale}.quoteChanged.${key}`).toContain('{monthly}');
      }
    }
  });
});

describe('a card step that failed never says the request was not sent', () => {
  // callStripeBilling throws `stripe_billing_failed:<code>` AFTER request_package_change filed the
  // request. "Could not send your request" would send the merchant to file it again.
  const t = (key: string) => `[${key}]`;

  it('says the payment could not be started, and that nothing was charged', () => {
    for (const code of ['stripe_error', '502', '500', 'unexpected_answer', 'write_failed', 'internal_error']) {
      const message = requestErrorMessage(`stripe_billing_failed:${code}`, t, 'en');
      expect(message, code).toBe('[stripe.errors.startFailed]');
      expect(message).not.toBe('[errors.sendFailed]');
    }
  });

  it('says so when the request is no longer there to pay', () => {
    for (const code of ['request_not_pending', 'request_not_found', 'not_found']) {
      expect(requestErrorMessage(`stripe_billing_failed:${code}`, t, 'en'), code).toBe(
        '[stripe.errors.requestGone]',
      );
    }
    // The prefix must be the code, not a word that happens to contain it.
    expect(requestErrorMessage('stripe_billing_failed:not_foundry', t, 'en')).toBe('[stripe.errors.startFailed]');
  });

  it('never says "nothing was charged" after the card on file was charged', () => {
    // stripe-billing charged the change and then could not apply it (settleChange): the merchant
    // must not be sent to pay a second time.
    expect(requestErrorMessage('stripe_billing_failed:charged_not_applied', t, 'en')).toBe(
      '[stripe.errors.chargedNotApplied]',
    );
    expect(requestErrorMessage('stripe_billing_failed:charged_refunded', t, 'en')).toBe(
      '[stripe.errors.chargedRefunded]',
    );
  });

  it('never says the card was charged for a change put back with nothing charged (edge-rr-4)', () => {
    expect(requestErrorMessage('stripe_billing_failed:change_not_applied', t, 'en')).toBe(
      '[stripe.errors.changeNotApplied]',
    );
    // What an edge from before change_not_applied sent in the same case: only ever with nothing paid.
    expect(requestErrorMessage('stripe_billing_failed:settle_failed', t, 'en')).toBe(
      '[stripe.errors.changeNotApplied]',
    );
  });

  it('sends a merchant whose card billing is out of step to a person, not to retry', () => {
    for (const code of [
      'no_subscription',
      'subscription_mismatch',
      'subscription_not_active',
      'subscription_unexpected_items',
      'customer_mismatch',
      'branch_not_in_restaurant',
      'cannot_bill',
      'admin_url_not_configured',
    ]) {
      expect(requestErrorMessage(`stripe_billing_failed:${code}`, t, 'en'), code).toBe('[stripe.errors.needsTeam]');
    }
  });

  it('keeps the sign-in and permission sentences for the card step too', () => {
    expect(requestErrorMessage('not_signed_in', t, 'en')).toBe('[errors.signedOut]');
    expect(requestErrorMessage('stripe_billing_failed:auth_required', t, 'en')).toBe('[errors.signedOut]');
    expect(requestErrorMessage('stripe_billing_failed:invalid_token', t, 'en')).toBe('[errors.signedOut]');
    expect(requestErrorMessage('stripe_billing_failed:forbidden', t, 'en')).toBe('[errors.forbidden]');
    expect(requestErrorMessage('stripe_billing_failed:other_restaurant', t, 'en')).toBe('[errors.forbidden]');
  });

  it('reads a switched-off function as the manual rail, in the shared words', () => {
    // Only reachable if the dormant answer ever arrived as an error: the request stays for the team.
    expect(requestErrorMessage('stripe_billing_failed:stripe_not_configured', t, 'en')).toBe(
      requestErrorMessage('stripe_not_configured', t, 'en'),
    );
    expect(requestErrorMessage('stripe_not_configured', t, 'en')).not.toMatch(/^\[/);
  });

  it('says a change held on Stripe’s invoice page must be finished before another is sent', () => {
    // request_package_change's own refusal (§9.3), however PostgREST words it.
    expect(requestErrorMessage('payment_in_progress', t, 'en')).toBe('[stripe.errors.paymentInProgress]');
    expect(requestErrorMessage('ERROR: payment_in_progress', t, 'en')).toBe('[stripe.errors.paymentInProgress]');
  });

  it('says a card step answered payment_in_progress is busy, to be tried again in a moment (edge-rr-3)', () => {
    // From `start` the word means another call is taking the same payment right now (Stripe's
    // idempotency key in use), not the invoice lock.
    expect(requestErrorMessage('stripe_billing_failed:payment_in_progress', t, 'en')).toBe('[stripe.errors.busy]');
    expect(requestErrorMessage('stripe_billing_failed:payment_in_progress', t, 'en', true)).toBe(
      '[stripe.errors.busy]',
    );
  });
});

describe('every code stripe-billing answers says what happened to the money (UIM-1, UIM-2)', () => {
  const FIRST_PURCHASE = false; // through Checkout: nothing is charged until Stripe's page
  const CARD_ON_FILE = true; // on the card rail: `start` charges the card directly
  const both = (raw: string) => [cardStepError(raw, FIRST_PURCHASE), cardStepError(raw, CARD_ON_FILE)];
  const code = (c: string) => `stripe_billing_failed:${c}`;

  it('says the card was charged when it was, on either rail', () => {
    expect(both(code('charged_refunded'))).toEqual(['chargedRefunded', 'chargedRefunded']);
    expect(both(code('charged_not_applied'))).toEqual(['chargedNotApplied', 'chargedNotApplied']);
    expect(cardMayBeCharged('chargedRefunded')).toBe(true);
    expect(cardMayBeCharged('chargedNotApplied')).toBe(true);
  });

  it('says a change Stripe took and our records refused was put back with nothing charged (edge-rr-4)', () => {
    expect(both(code('change_not_applied'))).toEqual(['changeNotApplied', 'changeNotApplied']);
    // The bare settle reasons an older edge sent in that case, with nothing paid.
    for (const c of ['settle_failed', 'invalid_arguments', 'not_settled']) {
      expect(both(code(c)), c).toEqual(['changeNotApplied', 'changeNotApplied']);
    }
    expect(cardMayBeCharged('changeNotApplied')).toBe(false);
    // A request that is gone is still said to be gone, not "not applied".
    expect(both(code('request_not_pending'))).toEqual(['requestGone', 'requestGone']);
  });

  it('never claims "nothing was charged" for a card-on-file failure that does not say (UIM-1)', () => {
    for (const c of ['internal_error', 'write_failed', 'stripe_error', '500', '502', '504', 'unexpected_answer', 'no_url', 'something_new']) {
      expect(cardStepError(code(c), CARD_ON_FILE), c).toBe('resultUnknown');
    }
    // A dropped connection throws no code at all.
    expect(cardStepError('Failed to fetch', CARD_ON_FILE)).toBe('resultUnknown');
    expect(cardStepError('', CARD_ON_FILE)).toBe('resultUnknown');
    expect(cardMayBeCharged('resultUnknown')).toBe(true);
  });

  it('says nothing was charged by a first purchase that never reached Checkout', () => {
    for (const c of ['internal_error', 'write_failed', 'stripe_error', '500', 'unexpected_answer', 'something_new']) {
      expect(cardStepError(code(c), FIRST_PURCHASE), c).toBe('startFailed');
    }
    expect(cardStepError('Failed to fetch', FIRST_PURCHASE)).toBe('startFailed');
    expect(cardMayBeCharged('startFailed')).toBe(false);
  });

  it('knows the refusals made before any charge, on either rail', () => {
    expect(both(code('request_not_pending'))).toEqual(['requestGone', 'requestGone']);
    // Another call is taking the same payment right now (§10.6): busy, try again in a moment.
    expect(both(code('payment_in_progress'))).toEqual(['busy', 'busy']);
    expect(cardMayBeCharged('busy')).toBe(false);
    expect(both(code('plan_limit_exceeded'))).toEqual(['planLimit', 'planLimit']);
    // cannot_bill's detail, should the client ever pass it on.
    expect(both(code('cannot_bill:plan_limit_exceeded'))).toEqual(['planLimit', 'planLimit']);
    for (const c of ['subscription_not_active', 'cannot_bill', 'admin_url_not_configured', 'branch_not_in_restaurant', 'no_subscription']) {
      expect(both(code(c)), c).toEqual(['needsTeam', 'needsTeam']);
    }
    for (const c of ['bad_request', 'read_failed']) {
      expect(both(code(c)), c).toEqual(['startFailed', 'startFailed']);
    }
    expect(both(code('forbidden'))).toEqual(['forbidden', 'forbidden']);
    expect(both(code('auth_required'))).toEqual(['signedOut', 'signedOut']);
    expect(both('not_signed_in')).toEqual(['signedOut', 'signedOut']);
  });

  it('tells a card restaurant card payments are paused, and a first purchase that it went to the team', () => {
    expect(both(code('stripe_not_configured'))).toEqual(['dormant', 'cardPaused']);
  });

  it('sends a change Stripe cannot account for to a person, without offering to pay again', () => {
    // §9.4: sent before, and what it did cannot be told; this call charged nothing more.
    expect(both(code('change_conflict'))).toEqual(['changeConflict', 'changeConflict']);
    expect(cardMayBeCharged('changeConflict')).toBe(true);
  });

  it('says a change whose invoice expired was cancelled, with nothing charged', () => {
    expect(both(code('payment_expired'))).toEqual(['paymentExpired', 'paymentExpired']);
    expect(cardMayBeCharged('paymentExpired')).toBe(false);
  });

  it('reaches a real sentence for every kind', () => {
    const t = (key: string) => `[${key}]`;
    for (const kind of [
      'chargedRefunded',
      'chargedNotApplied',
      'changeNotApplied',
      'changeConflict',
      'resultUnknown',
      'requestGone',
      'busy',
      'paymentExpired',
      'planLimit',
      'needsTeam',
      'cardPaused',
      'startFailed',
    ] as const) {
      expect(cardStepErrorMessage(kind, t, 'en')).toBe(`[stripe.errors.${kind}]`);
    }
    expect(cardStepErrorMessage('signedOut', t, 'en')).toBe('[errors.signedOut]');
    expect(cardStepErrorMessage('forbidden', t, 'en')).toBe('[errors.forbidden]');
    expect(cardStepErrorMessage('dormant', t, 'en')).not.toMatch(/^\[/);
  });

  it('keeps the card-on-file reading when a request-step message carries a card code', () => {
    const t = (key: string) => `[${key}]`;
    expect(requestErrorMessage(code('internal_error'), t, 'en', CARD_ON_FILE)).toBe('[stripe.errors.resultUnknown]');
    expect(requestErrorMessage(code('internal_error'), t, 'en')).toBe('[stripe.errors.startFailed]');
  });
});

describe('the billing portal says why it did not open', () => {
  const t = (key: string) => `[${key}]`;

  it('tells a merchant card billing is off when the function answers dormant', () => {
    expect(portalErrorMessage(null, t)).toBe('[stripe.errors.portalOff]');
  });

  it('tells a merchant with no Stripe customer that there is no card yet', () => {
    expect(portalErrorMessage('stripe_billing_failed:no_stripe_customer', t)).toBe('[stripe.errors.noCustomer]');
  });

  it('keeps the access sentences and falls back to a plain retry', () => {
    expect(portalErrorMessage('not_signed_in', t)).toBe('[errors.signedOut]');
    expect(portalErrorMessage('stripe_billing_failed:forbidden', t)).toBe('[errors.forbidden]');
    expect(portalErrorMessage('stripe_billing_failed:stripe_error', t)).toBe('[stripe.errors.portalFailed]');
    expect(portalErrorMessage('', t)).toBe('[stripe.errors.portalFailed]');
    expect(portalErrorMessage(undefined, t)).toBe('[stripe.errors.portalFailed]');
  });
});

// --- the copy itself ---------------------------------------------------------

describe('the withdrawn AI Suite is not sold anywhere a merchant can read it', () => {
  // docs/PACKAGING-2026-09-23.md §1: the add-on is withdrawn and its product row deactivated.
  // The signup page is the first screen a new merchant sees; it promised it in four languages.
  for (const locale of LOCALES) {
    it(`has no AI Suite copy in ${locale}`, () => {
      for (const file of ['auth', 'shell', 'misc', 'settings']) {
        const json = JSON.stringify(messages(locale, file));
        expect(json, `${locale}/${file}`).not.toContain('AI Suite');
        expect(json, `${locale}/${file}`).not.toContain('aiSuite');
      }
    });
  }

  it('has no page left that sells or promises the AI Voice or Signage placeholders', () => {
    // Both were "sold, not built" under the AI Suite and nothing links to them any more. A
    // page that is not there cannot quote a price for a product nobody can buy.
    // _components -> plan -> settings -> [branchId], where the two pages used to live.
    const app = path.resolve(__dirname, '../../..');
    expect(fs.existsSync(path.join(app, 'ai-voice', 'page.tsx'))).toBe(false);
    // Signage is back as a real key-gated screen (wave 2); it must not revive the old sales copy.
    const signage = fs.readFileSync(path.join(app, 'signage', 'page.tsx'), 'utf8');
    expect(signage).toContain("hasFeature(ent, 'digital_signage')");
    expect(signage).not.toMatch(/AI Suite|aiSuite|signageLocked|signageIncluded/);
    for (const locale of LOCALES) {
      const locked = (messages(locale, 'misc') as { lockedFeature: Record<string, string> })
        .lockedFeature;
      for (const key of ['aiVoiceLocked', 'aiVoiceIncluded', 'signageLocked', 'signageIncluded']) {
        expect(locked[key], `${locale}: misc.lockedFeature.${key}`).toBeUndefined();
      }
    }
  });
});
