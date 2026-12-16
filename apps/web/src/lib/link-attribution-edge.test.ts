import { describe, expect, it } from 'vitest';
import * as edge from '../../../../supabase/functions/_shared/order-pricing';
import { isUuid as clientIsUuid } from './link-click';

/**
 * place-order's tracked-link attribution (v12.1), pinned from here because a Deno function cannot
 * run under this app's test runner but a module with no imports can:
 * supabase/functions/_shared/order-pricing.ts imports nothing for exactly this reason.
 *
 * The rule (docs/phase2/wave1-favorites-links-units.md D7, 3.4): the order goes to the link of the
 * diner's last click when the storefront's JS confirmed it, it is on the order's branch and it is at
 * most 30 days old. Anything else credits nothing and never refuses the order.
 */

const BRANCH = '11111111-1111-4111-8111-111111111111';
const OTHER_BRANCH = '22222222-2222-4222-8222-222222222222';
const LINK = '33333333-3333-4333-8333-333333333333';
const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const click = (agoMs: number, over: Partial<edge.MarketingClick> = {}): edge.MarketingClick => ({
  link_id: LINK,
  branch_id: BRANCH,
  clicked_at: new Date(NOW - agoMs).toISOString(),
  confirmed_at: new Date(NOW - agoMs + 2000).toISOString(),
  ...over,
});

describe('attributedLinkId', () => {
  it('credits a confirmed click on the same branch from a day ago', () => {
    expect(edge.attributedLinkId(click(DAY), BRANCH, NOW)).toBe(LINK);
  });

  it('credits nothing for an unconfirmed click', () => {
    expect(edge.attributedLinkId(click(DAY, { confirmed_at: null }), BRANCH, NOW)).toBeNull();
  });

  it("credits nothing for another branch's link", () => {
    expect(edge.attributedLinkId(click(DAY, { branch_id: OTHER_BRANCH }), BRANCH, NOW)).toBeNull();
  });

  it('credits a click exactly 30 days old, and not one a millisecond older', () => {
    expect(edge.ATTRIBUTION_WINDOW_MS).toBe(30 * DAY);
    expect(edge.attributedLinkId(click(30 * DAY), BRANCH, NOW)).toBe(LINK);
    expect(edge.attributedLinkId(click(30 * DAY + 1), BRANCH, NOW)).toBeNull();
  });

  it("allows the database's clock 5 minutes ahead, not 6", () => {
    expect(edge.CLOCK_SKEW_MS).toBe(5 * 60 * 1000);
    expect(edge.attributedLinkId(click(-4 * 60 * 1000), BRANCH, NOW)).toBe(LINK);
    expect(edge.attributedLinkId(click(-6 * 60 * 1000), BRANCH, NOW)).toBeNull();
  });

  it('credits nothing without a click', () => {
    expect(edge.attributedLinkId(null, BRANCH, NOW)).toBeNull();
  });

  it('reads timestamps as PostgREST returns them (microseconds, +00:00)', () => {
    const at = click(DAY, { clicked_at: '2026-12-15T12:00:00.123456+00:00', confirmed_at: '2026-12-15T12:00:02.5+00:00' });
    expect(edge.attributedLinkId(at, BRANCH, NOW)).toBe(LINK);
  });

  it('credits nothing for an unreadable clicked_at', () => {
    expect(edge.attributedLinkId(click(DAY, { clicked_at: 'not a time' }), BRANCH, NOW)).toBeNull();
  });
});

describe('isUuid', () => {
  it('takes a uuid in either case and nothing else', () => {
    expect(edge.isUuid(LINK)).toBe(true);
    expect(edge.isUuid(LINK.toUpperCase())).toBe(true);
    for (const v of ['', 'abc', `${LINK}x`, ` ${LINK}`, '33333333333343338333333333333333', 42, null, undefined, {}]) {
      expect(edge.isUuid(v)).toBe(false);
    }
  });

  it("agrees with the checkout's reading of the click id", () => {
    for (const v of [LINK, LINK.toUpperCase(), '', 'abc', `${LINK}x`, 42, null]) {
      expect(edge.isUuid(v)).toBe(clientIsUuid(v));
    }
  });
});
