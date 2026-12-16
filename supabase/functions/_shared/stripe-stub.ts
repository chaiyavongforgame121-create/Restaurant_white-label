// An in-memory Stripe for the money core (docs/phase2/wave2-money-core.md §8.1, D12): unit tests and
// stub mode (no Stripe key, or PAYMENTS_STRIPE_STUB=1 with a test key) call this instead of
// api.stripe.com, so no real money can move. Never used with a live key (paymentsDeps decides).
//
// Same signature as stripeRequest. Deterministic: ids count up per stub, and the outcome of a
// money request follows the last two cents of its amount (create: `amount`, capture:
// `amount_to_capture`, refund: `amount`):
//   02  soft decline (card_declined / insufficient_funds)      intent create only
//   03  authentication_required                                 intent create only
//   04  hard decline (card_declined / lost_card) on create; on capture the hold is gone
//       (charge_expired_for_capture, intent canceled); on a refund Stripe refuses it
//   05  the request is carried out but its answer is lost (status 0), once per idempotency key
//   anything else succeeds. A created intent stands for one its card holder already confirmed:
//   a manual one is requires_capture, an automatic one succeeded.
// A repeated idempotency key answers the first result again (different parameters: 400
// idempotency_error), as Stripe does. Objects belong to the account they were made on. A hold
// expires at capture_before (created + 7 days): capturing it later fails like 04.
//
// Imports only types, so Node (Vitest) and Deno both load it.

import type { StripeErrorBody, StripeResult, stripeRequest } from './stripe-connect.ts';

type StripeCall = typeof stripeRequest;
type Obj = Record<string, unknown>;

/** The secret key paymentsDeps hands out in stub mode. Matches no real key. */
export const STUB_SECRET_KEY = 'sk_stub_payments';

const HOLD_LIFE_SECONDS = 7 * 86_400;
const CONFIRMABLE = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

const DECLINES: Record<string, { code: string; decline_code: string }> = {
  '02': { code: 'card_declined', decline_code: 'insufficient_funds' },
  '03': { code: 'authentication_required', decline_code: 'authentication_required' },
  '04': { code: 'card_declined', decline_code: 'lost_card' },
};

function fail(status: number, code: string, extra: Obj = {}): StripeResult<never> {
  const type = status === 402 ? 'card_error' : code === 'idempotency_error' ? 'idempotency_error' : 'invalid_request_error';
  return { ok: false, status, error: { error: { type, code, message: `stub: ${code}`, ...extra } } as StripeErrorBody };
}

function ok(data: unknown): StripeResult<unknown> {
  return { ok: true, status: 200, data };
}

function cents(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function lastTwo(v: unknown): string {
  const c = cents(v);
  return c === null ? '' : String(c % 100).padStart(2, '0');
}

export function stubStripe(opts: { nowMs?: () => number } = {}): StripeCall {
  const now = () => Math.floor((opts.nowMs?.() ?? Date.now()) / 1000);
  let seq = 0;
  const newId = (prefix: string) => `${prefix}_stub${++seq}`;
  const intents = new Map<string, Obj>();
  const charges = new Map<string, Obj>();
  const customers = new Map<string, Obj>();
  const methods = new Map<string, Obj>();
  const replays = new Map<string, { fingerprint: string; result: StripeResult<unknown> }>();
  const dropped = new Set<string>();

  const owned = (map: Map<string, Obj>, id: string, account: string | null) => {
    const o = map.get(id);
    return o && o.account === account ? o : null;
  };

  const view = (pi: Obj, expandCharge: boolean): Obj => {
    const { account: _a, ...out } = pi;
    const ch = typeof pi.latest_charge === 'string' ? charges.get(pi.latest_charge) : undefined;
    if (expandCharge && ch) {
      const { account: _c, ...charge } = ch;
      out.latest_charge = charge;
    }
    return out;
  };
  const plain = (o: Obj): Obj => {
    const { account: _a, ...out } = o;
    return out;
  };

  const newCardFor = (account: string | null, customer: string | null): string => {
    const id = newId('pm');
    const year = new Date(now() * 1000).getUTCFullYear() + 3;
    methods.set(id, {
      id,
      object: 'payment_method',
      type: 'card',
      customer,
      allow_redisplay: 'unspecified',
      card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: year },
      account,
    });
    return id;
  };

  const createIntent = (p: Obj, account: string | null): StripeResult<unknown> => {
    const amount = cents(p.amount);
    if (amount === null || amount < 50) return fail(400, 'amount_too_small');
    const manual = p.capture_method === 'manual';
    const decline = DECLINES[lastTwo(amount)];
    const customer = typeof p.customer === 'string' ? p.customer : null;
    if (customer && !owned(customers, customer, account)) return fail(400, 'resource_missing', { param: 'customer' });
    const id = newId('pi');
    const pi: Obj = {
      id,
      object: 'payment_intent',
      amount,
      currency: p.currency ?? 'usd',
      capture_method: manual ? 'manual' : 'automatic',
      payment_method_types: p.payment_method_types ?? ['card'],
      client_secret: `${id}_secret_stub`,
      customer,
      payment_method: typeof p.payment_method === 'string' ? p.payment_method : null,
      setup_future_usage: p.setup_future_usage ?? null,
      metadata: (p.metadata as Obj) ?? {},
      created: now(),
      livemode: false,
      amount_capturable: 0,
      amount_received: 0,
      last_payment_error: null,
      latest_charge: null,
      status: 'requires_payment_method',
      account,
    };
    intents.set(id, pi);
    if (decline) {
      pi.last_payment_error = { type: 'card_error', message: `stub: ${decline.decline_code}`, ...decline };
      // A confirm=true create (off-session) answers 402 with the failed intent, as Stripe does.
      if (p.confirm === true) return fail(402, decline.code, { decline_code: decline.decline_code, payment_intent: view(pi, false) });
      return ok(view(pi, false));
    }
    const chargeId = newId('ch');
    charges.set(chargeId, {
      id: chargeId,
      object: 'charge',
      amount,
      amount_captured: manual ? 0 : amount,
      amount_refunded: 0,
      captured: !manual,
      payment_intent: id,
      payment_method_details: { card: { capture_before: manual ? now() + HOLD_LIFE_SECONDS : null } },
      account,
    });
    pi.latest_charge = chargeId;
    if (!pi.payment_method) pi.payment_method = newCardFor(account, pi.setup_future_usage && customer ? customer : null);
    if (manual) {
      pi.status = 'requires_capture';
      pi.amount_capturable = amount;
    } else {
      pi.status = 'succeeded';
      pi.amount_received = amount;
    }
    return ok(view(pi, false));
  };

  const capture = (pi: Obj, p: Obj): StripeResult<unknown> => {
    if (pi.status !== 'requires_capture') return fail(400, 'payment_intent_unexpected_state');
    const amount = p.amount_to_capture === undefined ? (pi.amount_capturable as number) : cents(p.amount_to_capture);
    if (amount === null || amount < 1) return fail(400, 'parameter_invalid_integer', { param: 'amount_to_capture' });
    if (amount > (pi.amount_capturable as number)) return fail(400, 'amount_too_large', { param: 'amount_to_capture' });
    const ch = charges.get(pi.latest_charge as string)!;
    const before = (ch.payment_method_details as { card: { capture_before: number } }).card.capture_before;
    if (lastTwo(amount) === '04' || now() >= before) {
      Object.assign(pi, { status: 'canceled', amount_capturable: 0, cancellation_reason: 'automatic' });
      return fail(400, 'charge_expired_for_capture');
    }
    Object.assign(pi, { status: 'succeeded', amount_received: amount, amount_capturable: 0 });
    Object.assign(ch, { amount_captured: amount, captured: true });
    return ok(view(pi, false));
  };

  const refund = (p: Obj, account: string | null): StripeResult<unknown> => {
    const pi = typeof p.payment_intent === 'string' ? owned(intents, p.payment_intent, account) : null;
    if (!pi) return fail(404, 'resource_missing', { param: 'payment_intent' });
    if (pi.status !== 'succeeded') return fail(400, 'charge_not_captured');
    const ch = charges.get(pi.latest_charge as string)!;
    const left = (pi.amount_received as number) - (ch.amount_refunded as number);
    if (left <= 0) return fail(400, 'charge_already_refunded');
    const amount = p.amount === undefined ? left : cents(p.amount);
    if (amount === null || amount < 1 || amount > left) return fail(400, 'amount_too_large', { param: 'amount' });
    if (lastTwo(amount) === '04') return fail(400, 'charge_disputed');
    ch.amount_refunded = (ch.amount_refunded as number) + amount;
    return ok({
      id: newId('re'),
      object: 'refund',
      amount,
      currency: 'usd',
      status: 'succeeded',
      payment_intent: pi.id,
      charge: ch.id,
      reason: p.reason ?? null,
      metadata: (p.metadata as Obj) ?? {},
      created: now(),
    });
  };

  const route = (method: string, path: string, p: Obj, account: string | null): StripeResult<unknown> => {
    const parts = path.split('?')[0].split('/').filter(Boolean); // ['v1', 'payment_intents', id, verb]
    if (parts[0] !== 'v1') return fail(404, 'resource_missing');
    const [, kind, id, verb] = parts;

    if (kind === 'customers' && method === 'POST' && !id) {
      const cid = newId('cus');
      customers.set(cid, { id: cid, object: 'customer', email: p.email ?? null, name: p.name ?? null, metadata: p.metadata ?? {}, account });
      return ok(plain(customers.get(cid)!));
    }
    if (kind === 'customer_sessions' && method === 'POST' && !id) {
      if (typeof p.customer !== 'string' || !owned(customers, p.customer, account)) return fail(400, 'resource_missing', { param: 'customer' });
      return ok({ object: 'customer_session', client_secret: `cuss_secret_stub${++seq}`, customer: p.customer, expires_at: now() + 1800, livemode: false, components: p.components ?? {} });
    }
    if (kind === 'payment_intents') {
      if (!id) return method === 'POST' ? createIntent(p, account) : fail(404, 'resource_missing');
      const pi = owned(intents, id, account);
      if (!pi) return fail(404, 'resource_missing', { param: 'intent' });
      if (method === 'GET' && !verb) {
        const expand = Array.isArray(p.expand) ? p.expand : [];
        return ok(view(pi, expand.includes('latest_charge')));
      }
      if (method === 'POST' && verb === 'capture') return capture(pi, p);
      if (method === 'POST' && verb === 'cancel') {
        if (pi.status === 'succeeded' || pi.status === 'canceled') return fail(400, 'payment_intent_unexpected_state');
        Object.assign(pi, { status: 'canceled', amount_capturable: 0, cancellation_reason: p.cancellation_reason ?? null });
        return ok(view(pi, false));
      }
      if (method === 'POST' && !verb) {
        if (!CONFIRMABLE.includes(pi.status as string)) return fail(400, 'payment_intent_unexpected_state');
        for (const k of ['customer', 'setup_future_usage'] as const) if (p[k] !== undefined) pi[k] = p[k];
        if (p.metadata) pi.metadata = { ...(pi.metadata as Obj), ...(p.metadata as Obj) };
        return ok(view(pi, false));
      }
    }
    if (kind === 'payment_methods' && id) {
      const pm = owned(methods, id, account);
      if (!pm) return fail(404, 'resource_missing', { param: 'payment_method' });
      if (method === 'GET' && !verb) return ok(plain(pm));
      if (method === 'POST' && verb === 'detach') {
        if (!pm.customer) return fail(400, 'payment_method_unexpected_state');
        pm.customer = null;
        return ok(plain(pm));
      }
    }
    if (kind === 'refunds' && method === 'POST' && !id) return refund(p, account);
    return fail(404, 'resource_missing');
  };

  const answer = (
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    o: { params?: Record<string, unknown>; account?: string | null; idempotencyKey?: string } = {},
  ): StripeResult<unknown> => {
    const p = (o.params ?? {}) as Obj;
    const account = o.account ?? null;
    const key = method === 'POST' && o.idempotencyKey ? `${account ?? ''}|${o.idempotencyKey}` : null;
    const fingerprint = JSON.stringify([method, path, p]);
    if (key) {
      const seen = replays.get(key);
      if (seen) return seen.fingerprint === fingerprint ? structuredClone(seen.result) : fail(400, 'idempotency_error');
    }
    const result = route(method, path, p, account);
    if (key) replays.set(key, { fingerprint, result: structuredClone(result) });
    const amount = p.amount_to_capture ?? p.amount;
    if (key && lastTwo(amount) === '05' && !dropped.has(key)) {
      dropped.add(key);
      return { ok: false, status: 0, error: null };
    }
    return structuredClone(result);
  };
  return ((_secretKey: string, method: 'GET' | 'POST' | 'DELETE', path: string, o?: Parameters<typeof answer>[2]) =>
    Promise.resolve(answer(method, path, o))) as StripeCall;
}
