import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASAP_NO_BOOKING_ORDER_ERRORS,
  ASAP_ORDER_ERRORS,
  NO_PICKUP_ORDER_ERRORS,
  ORDER_ERRORS,
  PICKUP_ASAP_BOOKABLE_ORDER_ERRORS,
  PICKUP_ASAP_NO_BOOKING_ORDER_ERRORS,
  orderErrorKey,
  placeOrderBody,
  refusedCartPart,
} from './order-errors';

/** What placeOrder throws for a refusal: `place_order_failed:<status>:<body>`. */
const refusal = (status: number, body: Record<string, unknown>) =>
  `place_order_failed:${status}:${JSON.stringify(body)}`;

const STALE = 'stale_client_refresh_required';

describe('orderErrorKey', () => {
  // place-order adds the stale-client hint to these bodies for checkouts that predate the codes.
  // The matcher is a substring scan in table order, so each code must win over the hint.
  it.each([
    [{ error: 'gift_card_changed', reason: 'expired', hint: STALE }, 'errors.order.giftCardRefused'],
    [{ error: 'gift_card_changed', hint: STALE }, 'errors.order.giftCardRefused'],
    [{ error: 'promo_exhausted', promo: true, hint: STALE }, 'errors.order.promoRefused'],
    [{ error: 'promo_unavailable', promo: true, hint: STALE }, 'errors.order.promoRefused'],
    [{ error: 'per_customer_limit_reached', promo: true, hint: STALE }, 'errors.order.promoRefused'],
    [{ error: 'meal_credit_changed', hint: STALE }, 'checkout.mealCreditChanged'],
  ])('reads %j as its own sentence, not the refresh one', (body, key) => {
    expect(orderErrorKey(refusal(409, body))).toBe(key);
  });

  it('still reads a bare stale-client refusal as the refresh sentence', () => {
    expect(orderErrorKey(refusal(409, { error: STALE }))).toBe('errors.order.staleClientRefreshRequired');
  });

  it("reads a dish's own minimum and notice, and a Catering-only dish as unavailable", () => {
    expect(orderErrorKey(refusal(409, { error: 'below_min_qty', item_id: 'a', min_qty: 5 }))).toBe('errors.order.belowMinQty');
    expect(orderErrorKey(refusal(409, { error: 'needs_lead_time', item_id: 'a', lead_hours: 24 }))).toBe('errors.order.needsLeadTime');
    expect(orderErrorKey(refusal(400, { error: 'item_inactive', item_id: 'a', reason: 'catering_only' }))).toBe('errors.order.itemUnavailable');
  });

  it('reads a combo refusal as unavailable even when its reason is a stock code', () => {
    expect(
      orderErrorKey(
        refusal(409, {
          error: 'combo_item_unavailable',
          combo_id: 'c1',
          item_id: 'i1',
          reason: 'insufficient_stock',
          available: 0,
          hint: 'combo_inactive',
        }),
      ),
    ).toBe('errors.order.itemUnavailable');
    expect(orderErrorKey(refusal(409, { error: 'combo_empty', combo_id: 'c1', hint: 'combo_inactive' }))).toBe(
      'errors.order.itemUnavailable',
    );
  });

  it("reads a v12 option-rules refusal as its own sentence, not the hint's 'no longer available'", () => {
    const body = {
      error: 'modifier_selection_invalid',
      item_id: 'i1',
      group_id: 'g1',
      reason: 'below_min',
      hint: 'modifier_inactive',
    };
    expect(orderErrorKey(refusal(400, body))).toBe('errors.order.selectionChanged');
  });

  it('keeps the dish-level stock sentences', () => {
    expect(orderErrorKey(refusal(409, { error: 'insufficient_stock', item_id: 'i1', available: 2 }))).toBe(
      'errors.order.insufficientStock',
    );
    expect(orderErrorKey(refusal(409, { error: 'item_sold_out', item_id: 'i1' }))).toBe('errors.order.itemSoldOut');
  });

  it('reads the mid-checkout delivery refusal as "this branch does not deliver" (DELIV-6)', () => {
    // place-order's up-front gate and its quote race both send this for a branch whose
    // delivery is off; the diner is at ONE branch of a restaurant that may deliver elsewhere.
    expect(orderErrorKey(refusal(403, { error: 'feature_not_entitled', feature: 'delivery' }))).toBe(
      'errors.order.deliveryNotOffered',
    );
    for (const locale of ['en', 'es', 'th', 'vi']) {
      const dir = path.resolve(__dirname, '../../../../../../../messages', locale);
      const read = (ns: string) => JSON.parse(fs.readFileSync(path.join(dir, `${ns}.json`), 'utf8'));
      const refusalCopy: string = read('errors').order.deliveryNotOffered;
      const branchCopy: string = read('checkout').orderType.deliveryNotOffered;
      // The same permanent, branch-scoped sentence the checkout's order-type picker uses —
      // not "this restaurant", and not the temporary "right now" wording.
      expect(refusalCopy.startsWith(branchCopy), `${locale}: ${refusalCopy}`).toBe(true);
    }
  });

  it('reads the card refusals as "pick another way to pay", not "try again"', () => {
    // The branch has no Stripe account that can take charges: the money would have nowhere to go.
    expect(orderErrorKey(refusal(400, { error: 'card_not_configured' }))).toBe('errors.order.cardNotConfigured');
    expect(orderErrorKey(refusal(400, { error: 'card_amount_too_small', minimum: 0.5 }))).toBe(
      'errors.order.cardAmountTooSmall',
    );
    expect(orderErrorKey(refusal(500, { error: 'payment_insert_failed' }))).toBe('errors.order.cardSetupFailed');
    // The entitlement refusal keeps its own sentence.
    expect(orderErrorKey(refusal(403, { error: 'feature_not_entitled', feature: 'card_payment' }))).toBe(
      'errors.order.cardNotAvailable',
    );
  });

  // docs/ASAP-AND-SCHEDULING-2026-10-25.md §1: the delivery-hours trigger judges an ASAP delivery
  // at "now", with the same code as a booked one — the sentence must not ask for another time.
  it('words the delivery-hours refusal for "now" on an ASAP delivery, for "that time" on a booking', () => {
    const body = refusal(409, { error: 'delivery_not_available_at_that_time' });
    expect(orderErrorKey(body)).toBe('errors.order.deliveryNotAvailableAtThatTime');
    expect(orderErrorKey(body, { asap: false })).toBe('errors.order.deliveryNotAvailableAtThatTime');
    expect(orderErrorKey(body, { asap: true })).toBe('errors.order.deliveryNotAvailableNow');
    expect(orderErrorKey(body, { asap: true, bookable: true })).toBe('errors.order.deliveryNotAvailableNow');
    // No time can be booked instead (scheduling off, no slot left): the sentence must not offer one.
    expect(orderErrorKey(body, { asap: true, bookable: false })).toBe(
      'errors.order.deliveryNotAvailableNowNoBooking',
    );
    expect(orderErrorKey(body, { asap: false, bookable: false })).toBe('errors.order.deliveryNotAvailableAtThatTime');
    // Everything else reads the same either way.
    expect(orderErrorKey(refusal(409, { error: 'branch_closed' }), { asap: true })).toBe('errors.order.branchClosed');
    expect(orderErrorKey('TypeError: Failed to fetch', { asap: true })).toBeNull();
  });

  // Delivery hours may lie outside opening hours, so the branch refusing a delivery is often closed
  // for pickup as well: "or choose Pickup" would point at a greyed-out button.
  it('leaves Pickup out of the delivery-hours refusal when Pickup cannot be ordered', () => {
    const body = refusal(409, { error: 'delivery_not_available_at_that_time' });
    expect(orderErrorKey(body, { pickup: false })).toBe('errors.order.deliveryNotAvailableAtThatTimeNoPickup');
    expect(orderErrorKey(body, { asap: false, bookable: true, pickup: false })).toBe(
      'errors.order.deliveryNotAvailableAtThatTimeNoPickup',
    );
    expect(orderErrorKey(body, { asap: false, bookable: false, pickup: false })).toBe(
      'errors.order.deliveryNotAvailableAtThatTimeNoPickup',
    );
    expect(orderErrorKey(body, { asap: true, pickup: false })).toBe('errors.order.deliveryNotAvailableNowNoPickup');
    expect(orderErrorKey(body, { asap: true, bookable: true, pickup: false })).toBe(
      'errors.order.deliveryNotAvailableNowNoPickup',
    );
    expect(orderErrorKey(body, { asap: true, bookable: false, pickup: false })).toBe(
      'errors.order.deliveryNotAvailableNowNoBookingNoPickup',
    );
    // Pickup open, or not said: the sentences that offer it, exactly as before.
    expect(orderErrorKey(body, { pickup: true })).toBe('errors.order.deliveryNotAvailableAtThatTime');
    expect(orderErrorKey(body, { asap: true, pickup: true })).toBe('errors.order.deliveryNotAvailableNow');
    expect(orderErrorKey(body, { asap: true, bookable: false, pickup: true })).toBe(
      'errors.order.deliveryNotAvailableNowNoBooking',
    );
    expect(orderErrorKey(body, { asap: true, bookable: false })).toBe('errors.order.deliveryNotAvailableNowNoBooking');
    // Every other code reads the same whatever pickup is doing.
    expect(orderErrorKey(refusal(409, { error: 'branch_closed' }), { asap: true, pickup: false })).toBe(
      'errors.order.branchClosed',
    );
    expect(
      orderErrorKey(refusal(400, { error: 'delivery_must_be_scheduled', hint: 'invalid_channel' }), {
        asap: true,
        pickup: false,
      }),
    ).toBe('errors.order.deliveryMustBeScheduled');
    expect(orderErrorKey('TypeError: Failed to fetch', { pickup: false })).toBeNull();
  });

  it('words the no-pickup sentences without Pickup in any language', () => {
    // The word each language's sentences name Pickup by ("elige Recoger", "เลือกรับที่ร้าน", ...).
    const pickupWord: Record<string, string> = { en: 'pickup', es: 'recoger', th: 'ที่ร้าน', vi: 'lấy' };
    for (const locale of ['en', 'es', 'th', 'vi']) {
      const dir = path.resolve(__dirname, '../../../../../../../messages', locale);
      const errors = JSON.parse(fs.readFileSync(path.join(dir, 'errors.json'), 'utf8')).order as Record<string, string>;
      const word = pickupWord[locale]!;
      for (const [from, to] of Object.entries(NO_PICKUP_ORDER_ERRORS)) {
        const offered = (errors[from.replace('errors.order.', '')] ?? '').toLowerCase();
        const withheld = (errors[to.replace('errors.order.', '')] ?? '').toLowerCase();
        expect(withheld.length > 0, `${locale}: ${to}`).toBe(true);
        // The sentence it replaces does offer Pickup, which is why it is replaced.
        expect(offered.includes(word), `${locale}: ${from}`).toBe(true);
        expect(withheld.includes(word), `${locale}: ${to}`).toBe(false);
      }
    }
  });

  it('has every sentence it can pick in all four languages', () => {
    const keys: Array<[string, string]> = [
      ...ORDER_ERRORS,
      ...Object.entries(ASAP_ORDER_ERRORS).map(([from, to]): [string, string] => [`asap:${from}`, to]),
      ...Object.entries(ASAP_NO_BOOKING_ORDER_ERRORS).map(([from, to]): [string, string] => [`asap-no-booking:${from}`, to]),
      ...Object.entries(NO_PICKUP_ORDER_ERRORS).map(([from, to]): [string, string] => [`no-pickup:${from}`, to]),
      ...Object.entries(PICKUP_ASAP_BOOKABLE_ORDER_ERRORS).map(([from, to]): [string, string] => [
        `pickup-asap-bookable:${from}`,
        to,
      ]),
      ...Object.entries(PICKUP_ASAP_NO_BOOKING_ORDER_ERRORS).map(([from, to]): [string, string] => [
        `pickup-asap-no-booking:${from}`,
        to,
      ]),
    ];
    for (const locale of ['en', 'es', 'th', 'vi']) {
      const dir = path.resolve(__dirname, '../../../../../../../messages', locale);
      for (const [code, key] of keys) {
        const [ns, ...rest] = key.split('.');
        const messages = JSON.parse(fs.readFileSync(path.join(dir, `${ns}.json`), 'utf8')) as Record<string, unknown>;
        const value = rest.reduce<unknown>(
          (o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined),
          messages,
        );
        expect(typeof value === 'string' && value.length > 0, `${locale}: ${code} -> ${key}`).toBe(true);
      }
    }
  });

  // docs/PICKUP-SCHEDULING-2026-12-12.md: a pickup can be booked, so its refusals are worded for it.
  describe('pickup orders', () => {
    const closed = refusal(409, { error: 'branch_closed' });

    it('a pickup for now refused as closed points at booking when a booking is possible', () => {
      expect(orderErrorKey(closed, { channel: 'pickup', asap: true, bookable: true })).toBe(
        'errors.order.branchClosedPickupCanBook',
      );
      // No booking to offer, or the order was itself booked: the plain sentence.
      expect(orderErrorKey(closed, { channel: 'pickup', asap: true, bookable: false })).toBe('errors.order.branchClosed');
      expect(orderErrorKey(closed, { channel: 'pickup', asap: false, bookable: true })).toBe('errors.order.branchClosed');
    });

    it('never takes a delivery remap', () => {
      const deliveryHours = refusal(409, { error: 'delivery_not_available_at_that_time' });
      expect(orderErrorKey(deliveryHours, { channel: 'pickup', asap: true, bookable: false, pickup: false })).toBe(
        'errors.order.deliveryNotAvailableAtThatTime',
      );
    });

    it('a booked pickup refused at its time reads the channel-neutral sentence', () => {
      expect(
        orderErrorKey(refusal(409, { error: 'branch_closed_at_scheduled_time' }), { channel: 'pickup', asap: false }),
      ).toBe('errors.order.closedAtScheduledTime');
      for (const locale of ['en', 'es', 'th', 'vi']) {
        const dir = path.resolve(__dirname, '../../../../../../../messages', locale);
        const errors = JSON.parse(fs.readFileSync(path.join(dir, 'errors.json'), 'utf8')).order as Record<string, string>;
        // The sentence used to say "the delivery time you picked"; a booked pickup reaches it now.
        const deliveryWord: Record<string, string> = { en: 'deliver', es: 'entrega', th: 'จัดส่ง', vi: 'giao' };
        for (const key of ['closedAtScheduledTime', 'schedulingDisabled']) {
          expect(errors[key]!.toLowerCase().includes(deliveryWord[locale]!), `${locale}: ${key}`).toBe(false);
        }
      }
    });

    it('a table order naming a time has its own sentence', () => {
      expect(orderErrorKey(refusal(400, { error: 'scheduling_not_for_channel' }))).toBe(
        'errors.order.schedulingNotForChannel',
      );
    });

    // Pickup hours (2026-12-12): place-order refuses a pickup outside them, at a branch otherwise
    // taking orders, with its own code — the shop may be open, so it is not "closed".
    describe('pickup hours', () => {
      const pickupHours = refusal(409, { error: 'pickup_not_available_at_that_time' });

      it('a booked pickup reads "that time", worded for a pickup', () => {
        expect(orderErrorKey(pickupHours, { channel: 'pickup', asap: false, bookable: true })).toBe(
          'errors.order.pickupNotAvailableAtThatTime',
        );
        expect(orderErrorKey(pickupHours, { channel: 'pickup', asap: false })).toBe(
          'errors.order.pickupNotAvailableAtThatTime',
        );
      });

      it('a pickup for now reads "right now": choose a time where one can be booked, else pickup hours', () => {
        expect(orderErrorKey(pickupHours, { channel: 'pickup', asap: true, bookable: true })).toBe(
          'errors.order.pickupNotAvailableNow',
        );
        expect(orderErrorKey(pickupHours, { channel: 'pickup', asap: true, bookable: false })).toBe(
          'errors.order.pickupNotAvailableNowNoBooking',
        );
        // Not known to be bookable: never point at pickers that may not be there.
        expect(orderErrorKey(pickupHours, { channel: 'pickup', asap: true })).toBe(
          'errors.order.pickupNotAvailableNowNoBooking',
        );
      });

      it('is not read as the delivery-hours refusal, nor as closed', () => {
        expect(orderErrorKey(pickupHours)).toBe('errors.order.pickupNotAvailableAtThatTime');
        // A delivery remap never touches it, whatever the flags say.
        expect(orderErrorKey(pickupHours, { channel: 'delivery', asap: true, bookable: false, pickup: false })).toBe(
          'errors.order.pickupNotAvailableAtThatTime',
        );
        // And the delivery code still reads as delivery's.
        expect(orderErrorKey(refusal(409, { error: 'delivery_not_available_at_that_time' }))).toBe(
          'errors.order.deliveryNotAvailableAtThatTime',
        );
      });

      it('names neither a closed restaurant nor opening hours, in any language', () => {
        // The shop may be open while pickup is not: "closed" would send the diner away for nothing.
        const closedWord: Record<string, string[]> = {
          en: ['closed', 'opening hours'],
          es: ['cerrado', 'horario de atención'],
          th: ['ร้านปิด', 'เวลาทำการ'],
          vi: ['đóng cửa', 'giờ mở cửa'],
        };
        for (const locale of ['en', 'es', 'th', 'vi']) {
          const dir = path.resolve(__dirname, '../../../../../../../messages', locale);
          const errors = JSON.parse(fs.readFileSync(path.join(dir, 'errors.json'), 'utf8')).order as Record<string, string>;
          for (const key of ['pickupNotAvailableAtThatTime', 'pickupNotAvailableNow', 'pickupNotAvailableNowNoBooking']) {
            for (const word of closedWord[locale]!) {
              expect(errors[key]!.toLowerCase().includes(word), `${locale}: ${key} says "${word}"`).toBe(false);
            }
          }
        }
      });
    });

    it('an old place-order refusing a booked pickup keeps its sentence', () => {
      expect(orderErrorKey(refusal(409, { error: 'pickup_is_asap_only', hint: 'invalid_channel' }), { channel: 'pickup' })).toBe(
        'errors.order.pickupIsAsapOnly',
      );
    });
  });

  it('knows nothing it was not told', () => {
    expect(orderErrorKey(refusal(500, { error: 'something_new' }))).toBeNull();
    expect(orderErrorKey('TypeError: Failed to fetch')).toBeNull();
  });
});

describe('placeOrderBody', () => {
  it('parses the JSON body of a refusal', () => {
    expect(placeOrderBody(refusal(409, { error: 'promo_exhausted', promo: true, min_subtotal: 20 }))).toEqual({
      error: 'promo_exhausted',
      promo: true,
      min_subtotal: 20,
    });
  });

  it('is null for anything else', () => {
    expect(placeOrderBody('place_order_failed:502:<html>Bad gateway</html>')).toBeNull();
    expect(placeOrderBody('TypeError: Failed to fetch')).toBeNull();
    expect(placeOrderBody('place_order_failed:500:null')).toBeNull();
  });
});

describe('refusedCartPart', () => {
  it.each(['combo_item_unavailable', 'combo_empty', 'combo_not_in_branch', 'combo_inactive'])(
    'names the combo for %s',
    (error) => {
      expect(refusedCartPart(refusal(409, { error, combo_id: 'c1', item_id: 'i1' }))).toEqual({
        kind: 'combo',
        id: 'c1',
      });
    },
  );

  it('names the dish and the option', () => {
    expect(refusedCartPart(refusal(400, { error: 'item_inactive', item_id: 'i1' }))).toEqual({ kind: 'item', id: 'i1' });
    expect(refusedCartPart(refusal(400, { error: 'modifier_inactive', option_id: 'o1' }))).toEqual({
      kind: 'option',
      id: 'o1',
    });
  });

  it('names the dish of an option refused on that dish only (not_on_item)', () => {
    expect(
      refusedCartPart(
        refusal(400, { error: 'modifier_inactive', option_id: 'o1', item_id: 'i1', reason: 'not_on_item' }),
      ),
    ).toEqual({ kind: 'option', id: 'o1', itemId: 'i1' });
    // Without the reason the option is off everywhere, whatever else the body carries.
    expect(refusedCartPart(refusal(400, { error: 'modifier_inactive', option_id: 'o1', item_id: 'i1' }))).toEqual({
      kind: 'option',
      id: 'o1',
    });
  });

  it("names the dish whose option rules refuse its picks, so all that dish's lines go", () => {
    expect(
      refusedCartPart(
        refusal(400, {
          error: 'modifier_selection_invalid',
          item_id: 'i1',
          group_id: 'g1',
          option_id: 'o1',
          reason: 'hidden_group',
          hint: 'modifier_inactive',
        }),
      ),
    ).toEqual({ kind: 'item', id: 'i1' });
  });

  it('takes nothing out for a shortage the diner can fix, or a refusal without an id', () => {
    expect(refusedCartPart(refusal(409, { error: 'insufficient_stock', item_id: 'i1', available: 1 }))).toBeNull();
    expect(refusedCartPart(refusal(409, { error: 'combo_empty' }))).toBeNull();
    expect(refusedCartPart(refusal(400, { error: 'modifier_selection_invalid', group_id: 'g1' }))).toBeNull();
  });
});
