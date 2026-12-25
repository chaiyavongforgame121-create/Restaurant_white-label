// A small fake of the Stripe API for this PC: node stripe.mjs listens on 127.0.0.1:54341. It has the endpoints this
// repo calls and nothing else, with Stripe's own rules (API 2025-08-27.basil), and sends signed webhooks to the local
// functions. It never calls anything outside this PC. Billing (plans, invoices, Checkout) is in stripe-billing.mjs.
//
//   POST /_test/reset                                           forget everything
//   GET  /_test/objects?type=payment_intent&account=acct_…      what exists, the webhooks sent, and their fate
//   POST /_test/webhooks {action:'pause'}                       hold every webhook back (late events)
//                        {action:'resume', drop?, reverse?}     send them now, in reverse order, or lose them
//                        {action:'replay', id?, type?}          send again (duplicates); the last one without id or type
//   POST /_test/card {payment_method, card}                     a saved card starts to behave like another test card
//   POST /_test/expire_hold {payment_intent}                    the seven days of a hold are over
//   POST /_test/refund {refund, status}                         a refund later fails or succeeds
//   POST /_test/dispute {payment_intent, status?, reason?}      the card holder disputes; status moves it: under_review, won, lost
//   POST /_test/account {account, charges_enabled?, …}          Stripe changes an account; {deauthorized: true} disconnects it
//   POST /_test/renew {subscription}                            the next month starts
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STRIPE_ACCOUNTS, STRIPE_ENV, URLS } from './config.mjs';
import { billing } from './stripe-billing.mjs';

const PLATFORM = 'acct_localplatform';
// Stripe's hosted pages must be https and, for invoices, under stripe.com. A name part over 63 characters can not be
// looked up, so nothing leaves this PC; routeStripe() below shows the pages in a Playwright browser.
const HOSTED = 'https://local-fake-stripe-page-a-name-longer-than-63-characters-that-no-dns-server-is-asked-for.stripe.com';
const EVENT_VERSION = '2026-08-26.dahlia';
// The events each webhook endpoint of this project is subscribed to.
const PLATFORM_EVENTS = new Set(`checkout.session.completed checkout.session.expired invoice.paid invoice.payment_failed
  invoice.payment_action_required customer.subscription.created customer.subscription.updated customer.subscription.deleted
  customer.subscription.trial_will_end customer.subscription.pending_update_applied customer.subscription.pending_update_expired
  customer.updated`.split(/\s+/));
const CONNECT_EVENTS = new Set(`account.updated account.application.deauthorized payment_intent.succeeded payment_intent.payment_failed
  payment_intent.canceled payment_intent.processing payment_intent.amount_capturable_updated charge.refunded refund.created
  refund.updated refund.failed charge.dispute.created charge.dispute.updated charge.dispute.closed charge.dispute.funds_withdrawn
  payment_method.detached payment_method.automatically_updated`.split(/\s+/));
// shortcut: gives up after about ten minutes, Stripe tries for three days; replay sends a lost one again.
const RETRY_SECONDS = [1, 2, 5, 10, 30, 60, 120, 300];

const declined = (code, message = 'Your card was declined.', decline_code = code) => ({ code, decline_code, message });
const AUTHENTICATION = declined('authentication_required', 'Your card was declined. This transaction requires authentication.');
// auth: 'always' asks for 3-D Secure on every payment; 'once' until the card was saved with 3-D Secure done.
export const CARDS = {
  pm_card_visa: { brand: 'visa', last4: '4242' },
  pm_card_mastercard: { brand: 'mastercard', last4: '4444' },
  pm_card_amex: { brand: 'amex', last4: '8431' },
  pm_card_chargeDeclined: { brand: 'visa', last4: '0002', decline: declined('card_declined', undefined, 'generic_decline') },
  pm_card_chargeDeclinedInsufficientFunds: { brand: 'visa', last4: '9995', decline: declined('card_declined', 'Your card has insufficient funds.', 'insufficient_funds') },
  pm_card_chargeDeclinedLostCard: { brand: 'visa', last4: '9987', decline: declined('card_declined', undefined, 'lost_card') },
  pm_card_chargeDeclinedExpiredCard: { brand: 'visa', last4: '0069', decline: declined('expired_card', 'Your card has expired.') },
  pm_card_chargeDeclinedIncorrectCvc: { brand: 'visa', last4: '0127', decline: declined('incorrect_cvc', "Your card's security code is incorrect.") },
  pm_card_chargeDeclinedProcessingError: { brand: 'visa', last4: '0119', decline: declined('processing_error', 'An error occurred while processing your card. Try again in a little bit.') },
  pm_card_authenticationRequired: { brand: 'visa', last4: '3184', auth: 'always' },
  pm_card_authenticationRequiredOnSetup: { brand: 'visa', last4: '3155', auth: 'once' },
};
const cardName = (value) => String(value).replace('pm_card_visa_charge', 'pm_card_charge');

class StripeError extends Error {
  // Stripe keeps the answer for a repeated idempotency key once the request ran; bad parameters are not kept.
  constructor(status, body, ran = true) {
    super(body.message);
    Object.assign(this, { status, body, ran });
  }
}
const bad = (message, param, code) => new StripeError(400, { type: 'invalid_request_error', code, message, param }, false);
const refused = (code, message, extra) => new StripeError(400, { type: 'invalid_request_error', code, message, ...extra });
const now = () => Math.floor(Date.now() / 1000);
const newId = (prefix) => `${prefix}_${randomBytes(18).toString('base64url').replace(/[-_]/g, '0')}`;
const isLoopback = (url) => /^https?:\/\/(localhost|127\.0\.0\.1|[a-z0-9-]+\.localhost)(:\d+)?(\/|$)/.test(url);
const html = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** a[b][0]=c&a[b][]=d as Stripe reads it: nested objects, and lists where every key is a number. */
export function parseForm(text) {
  const root = {};
  for (const [name, value] of new URLSearchParams(text)) {
    const path = name.replace(/\]/g, '').split('[');
    let at = root;
    path.forEach((raw, i) => {
      const key = raw === '' ? String(Object.keys(at).length) : raw;
      if (key === '__proto__') throw bad(`Invalid parameter: ${name}`);
      if (i === path.length - 1) at[key] = value;
      else at = at[key] = typeof at[key] === 'object' ? at[key] : {};
    });
  }
  const lists = (v) => {
    if (typeof v !== 'object') return v;
    const keys = Object.keys(v);
    return keys.length && keys.every((k) => /^\d+$/.test(k)) ? keys.map((k) => lists(v[k])) : Object.fromEntries(keys.map((k) => [k, lists(v[k])]));
  };
  return lists(root);
}

/** Stripe-Signature for a body, as Stripe makes it. */
export const signature = (body, secret, t = now()) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

export async function startStripe({
  port = 54341,
  stateFile = null,
  // Where the two webhook endpoints are. Only addresses on this PC are accepted.
  webhooks = { platform: `${URLS.api}/functions/v1/stripe-webhook`, connect: `${URLS.api}/functions/v1/stripe-connect-webhook` },
  retrySeconds = RETRY_SECONDS,
} = {}) {
  for (const url of Object.values(webhooks)) if (!isLoopback(url)) throw new Error(`webhook address is not on this PC: ${url}`);
  const saved = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null;
  const objects = new Map((saved?.objects ?? []).map((o) => [o.id, o]));
  const state = { keys: saved?.keys ?? {}, events: saved?.events ?? [], paused: saved?.paused ?? false };
  const timers = new Set();
  let closed = false;

  let saving = false;
  function save() {
    if (!stateFile || saving) return;
    saving = true;
    setImmediate(() => {
      saving = false;
      writeFileSync(`${stateFile}.tmp`, JSON.stringify({ objects: [...objects.values()], ...state }));
      renameSync(`${stateFile}.tmp`, stateFile);
    });
  }

  // ---- objects -------------------------------------------------------------------------------------------------------
  // Every object remembers its account in _a. Names with a leading _ are the fake's own and never leave it.
  const out = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k[0] === '_' ? undefined : v)));
  function make(object, prefix, acct, fields) {
    const o = { id: newId(prefix), object, _a: acct, created: now(), livemode: false, ...fields };
    objects.set(o.id, o);
    return o;
  }
  function find(object, id, acct, param = 'id') {
    const o = objects.get(id);
    if (o?.object === object && o._a === acct) return o;
    throw new StripeError(404, { type: 'invalid_request_error', code: 'resource_missing', message: `No such ${object}: '${id}'`, param });
  }
  const all = (object, acct, keep = () => true) => [...objects.values()].filter((o) => o.object === object && o._a === acct && keep(o)).reverse();
  function list(ctx, rows) {
    const limit = ctx.p.limit === undefined ? 10 : int(ctx.p.limit, 'limit');
    if (limit < 1 || limit > 100) throw bad('This value must be between 1 and 100.', 'limit', 'parameter_invalid_integer');
    const from = ctx.p.starting_after ? rows.findIndex((r) => r.id === ctx.p.starting_after) + 1 : 0;
    return { object: 'list', url: ctx.path, has_more: rows.length > from + limit, data: rows.slice(from, from + limit) };
  }
  function expand(root, paths) {
    for (const path of paths ?? []) {
      const parts = path.split('.');
      if (parts.length > 4) throw bad('You cannot expand more than 4 levels of a property.', 'expand');
      let nodes = [root];
      for (const part of parts) {
        nodes = nodes.flatMap((n) => {
          let v = n[part];
          if (typeof v === 'string' && objects.has(v)) v = n[part] = out(objects.get(v));
          if (v === undefined || (v !== null && typeof v !== 'object')) throw bad(`This property cannot be expanded (${path}).`, 'expand');
          return v ?? [];
        });
      }
    }
    return root;
  }

  // ---- parameters ----------------------------------------------------------------------------------------------------
  function int(value, param) {
    if (!/^-?\d+$/.test(String(value))) throw bad(`Invalid integer: ${value}`, param, 'parameter_invalid_integer');
    return Number(value);
  }
  function bool(value, param) {
    if (!['true', 'false', undefined].includes(value)) throw bad(`Invalid boolean: ${value}`, param);
    return value === 'true';
  }
  function need(p, ...names) {
    for (const n of names) if (p[n] === undefined || p[n] === '') throw bad(`Missing required param: ${n}.`, n, 'parameter_missing');
  }
  function oneOf(value, choices, param) {
    if (value !== undefined && !choices.includes(value)) throw bad(`Invalid ${param}: must be one of ${choices.join(', ')}`, param);
    return value;
  }
  function amount(p, param = 'amount') {
    const cents = int(p[param], param);
    if (cents < 1) throw bad(`Invalid positive integer`, param, 'parameter_invalid_integer');
    return cents;
  }
  function chargeable(cents, currency) {
    if (currency !== 'usd') throw bad(`Invalid currency: ${currency}. The local fake takes usd only.`, 'currency');
    if (cents < 50) throw bad('Amount must be at least $0.50 usd', 'amount', 'amount_too_small');
    if (cents > 99999999) throw bad('Amount must be no more than $999,999.99', 'amount', 'amount_too_large');
  }
  /** Metadata is merged; an empty value deletes the key and an empty metadata deletes them all. */
  function metadata(changes, before = {}) {
    if (changes === '') return {};
    const next = { ...before };
    for (const [k, v] of Object.entries(changes ?? {})) {
      if (k.length > 40) throw bad(`Metadata keys can have up to 40 characters, but you passed in a key that is ${k.length} characters.`, 'metadata');
      if (typeof v !== 'string') throw bad('Metadata values must be strings.', 'metadata');
      if (v.length > 500) throw bad(`Metadata values can have up to 500 characters, but you passed in a value that is ${v.length} characters.`, 'metadata');
      if (v === '') delete next[k];
      else next[k] = v;
    }
    if (Object.keys(next).length > 50) throw bad('You can only have up to 50 metadata keys.', 'metadata');
    return next;
  }

  // ---- webhooks ------------------------------------------------------------------------------------------------------
  function emit(type, object, acct, previous) {
    const platform = acct === PLATFORM;
    if (!(platform ? PLATFORM_EVENTS : CONNECT_EVENTS).has(type)) return;
    const event = {
      id: newId('evt'), object: 'event', api_version: EVENT_VERSION, created: now(), type, livemode: false, pending_webhooks: 1,
      ...(platform ? {} : { account: acct }),
      data: { object: out(object), ...(previous ? { previous_attributes: previous } : {}) },
    };
    const entry = { event, to: platform ? 'platform' : 'connect', status: 'pending', attempts: [] };
    state.events.push(entry);
    if (state.events.length > 1000) state.events.splice(0, 500);
    if (!state.paused) later(entry, 0.05);
  }
  function dropTimers() {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  }
  function later(entry, seconds) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!state.paused && entry.status === 'pending') void deliver(entry);
    }, seconds * 1000);
    timers.add(timer);
  }
  async function deliver(entry) {
    const body = JSON.stringify(entry.event);
    let status = 0;
    try {
      const res = await fetch(webhooks[entry.to], {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': signature(body, entry.to === 'platform' ? STRIPE_ENV.STRIPE_WEBHOOK_SECRET : STRIPE_ENV.STRIPE_CONNECT_WEBHOOK_SECRET) },
      });
      status = res.status;
      await res.body?.cancel();
    } catch { /* not listening yet, or no answer in time: status 0, tried again below */ }
    if (closed) return;
    entry.attempts.push({ at: now(), status });
    if (status >= 200 && status < 300) entry.status = 'delivered';
    else if (entry.status !== 'delivered') {
      const wait = retrySeconds[entry.attempts.length - 1];
      if (wait === undefined) entry.status = 'failed';
      else later(entry, wait);
    }
    save();
  }

  // ---- cards and payments --------------------------------------------------------------------------------------------
  function paymentMethod(card, acct, customer = null) {
    const { brand, last4 } = CARDS[card];
    return make('payment_method', 'pm', acct, {
      _card: card, type: 'card', customer, allow_redisplay: 'unspecified', metadata: {},
      billing_details: { address: null, email: null, name: null, phone: null },
      card: { brand, last4, exp_month: 12, exp_year: new Date().getUTCFullYear() + 3, country: 'US', funding: 'credit', fingerprint: `local${last4}`, checks: { cvc_check: 'pass' } },
    });
  }
  /** A payment method for an intent: a test card's name makes a new one, as Stripe's test tokens do. */
  function cardFor(value, intent) {
    if (CARDS[cardName(value)]) return paymentMethod(cardName(value), intent._a);
    const pm = find('payment_method', value, intent._a, 'payment_method');
    if (pm.customer && pm.customer !== intent.customer)
      throw refused(undefined, 'The payment method you provided is attached to a customer so for security purposes you must provide the customer in the request.', { param: 'payment_method' });
    if (!pm.customer && pm._used)
      throw refused(undefined, 'The provided PaymentMethod was previously used with a PaymentIntent without Customer attachment, shared with a connected account without Customer attachment, or was detached from a Customer. It may not be used again. To use a PaymentMethod multiple times, you must attach it to a Customer first.', { param: 'payment_method' });
    return pm;
  }
  function newIntent(acct, fields) {
    const pi = make('payment_intent', 'pi', acct, {
      amount: 0, amount_capturable: 0, amount_received: 0, application_fee_amount: null, automatic_payment_methods: null, canceled_at: null,
      cancellation_reason: null, capture_method: 'automatic', client_secret: null, confirmation_method: 'automatic', currency: 'usd', customer: null,
      description: null, last_payment_error: null, latest_charge: null, metadata: {}, next_action: null, payment_method: null,
      payment_method_types: ['card'], processing: null, receipt_email: null, setup_future_usage: null, status: 'requires_payment_method',
      transfer_data: null, ...fields,
    });
    pi.client_secret = `${pi.id}_secret_${newId('s').slice(2)}`;
    return pi;
  }
  function newCharge(pi, pm, decline, offSession) {
    const manual = pi.capture_method === 'manual' && !decline;
    const ch = make('charge', 'ch', pi._a, {
      amount: pi.amount, amount_captured: manual || decline ? 0 : pi.amount, amount_refunded: 0, application_fee: null, application_fee_amount: pi.application_fee_amount,
      balance_transaction: null, billing_details: pm.billing_details, captured: !manual && !decline, currency: pi.currency, customer: pi.customer, description: pi.description,
      disputed: false, failure_code: decline?.code ?? null, failure_message: decline?.message ?? null, metadata: { ...pi.metadata }, paid: !decline,
      payment_intent: pi.id, payment_method: pm.id, receipt_url: null, refunded: false, status: decline ? 'failed' : 'succeeded', transfer: null,
      payment_method_details: { type: 'card', card: { brand: pm.card.brand, last4: pm.card.last4, exp_month: pm.card.exp_month, exp_year: pm.card.exp_year } },
    });
    // Visa keeps a hold 4 days and 18 hours when the shop charges a saved card, 7 days when the buyer is there.
    if (manual) ch.payment_method_details.card.capture_before = now() + (offSession ? 4.75 : 7) * 86400;
    return ch;
  }
  /** Money of a charge arrived (at once, or by a capture): the platform's fee and a destination's transfer are split off. */
  function settle(pi, ch, cents) {
    Object.assign(ch, { captured: true, amount_captured: cents });
    Object.assign(pi, { status: 'succeeded', amount_received: cents, amount_capturable: 0 });
    const fee = Math.min(pi.application_fee_amount ?? 0, cents);
    if (fee) {
      ch.application_fee_amount = fee;
      ch.application_fee = make('application_fee', 'fee', PLATFORM, { account: pi.transfer_data?.destination ?? pi._a, amount: fee, amount_refunded: 0, charge: ch.id, currency: pi.currency, refunded: false }).id;
    }
    if (pi.transfer_data) ch.transfer = make('transfer', 'tr', pi._a, { amount: cents - fee, amount_reversed: 0, currency: pi.currency, destination: pi.transfer_data.destination, reversed: false, source_transaction: ch.id }).id;
    emit('payment_intent.succeeded', pi, pi._a);
  }
  /** The payment did not go through; the intent waits for another card. Returns Stripe's error. */
  function fail(pi, error) {
    Object.assign(pi, { status: 'requires_payment_method', payment_method: null, next_action: null, last_payment_error: error });
    emit('payment_intent.payment_failed', pi, pi._a);
    return new StripeError(402, { ...error, payment_intent: out(pi) });
  }
  /** Tries the card. Returns null when it worked or the buyer must do 3-D Secure (requires_action), else the error. */
  function attempt(pi, pm, { offSession = false, authenticated = false, returnUrl = null } = {}) {
    const card = CARDS[pm._card];
    const ask = !authenticated && (card.auth === 'always' || (card.auth === 'once' && !pm._setUp));
    if (ask && !offSession) {
      const redirect = returnUrl && { type: 'redirect_to_url', redirect_to_url: { return_url: returnUrl, url: `${HOSTED}/hosted/3ds/${pi.id}?client_secret=${pi.client_secret}` } };
      Object.assign(pi, { status: 'requires_action', payment_method: pm.id, last_payment_error: null, next_action: redirect || { type: 'use_stripe_sdk', use_stripe_sdk: { type: 'three_d_secure_redirect' } } });
      return null;
    }
    const decline = ask ? AUTHENTICATION : card.decline;
    if (!pm.customer) pm._used = true;
    const ch = newCharge(pi, pm, decline, offSession);
    pi.latest_charge = ch.id;
    if (decline) return fail(pi, { type: 'card_error', ...decline, charge: ch.id, payment_method: out(pm) });
    if (pi.setup_future_usage && pi.customer) pm.customer = pi.customer;
    if (pi.setup_future_usage === 'off_session' && authenticated) pm._setUp = true;
    Object.assign(pi, { payment_method: pm.id, next_action: null, last_payment_error: null });
    if (ch.captured) settle(pi, ch, pi.amount);
    else {
      Object.assign(pi, { status: 'requires_capture', amount_capturable: pi.amount });
      emit('payment_intent.amount_capturable_updated', pi, pi._a);
    }
    return null;
  }
  function attemptSetup(si, pm, { authenticated = false } = {}) {
    const card = CARDS[pm._card];
    if (card.auth && !authenticated) {
      Object.assign(si, { status: 'requires_action', payment_method: pm.id, next_action: { type: 'use_stripe_sdk', use_stripe_sdk: { type: 'three_d_secure_redirect' } } });
      return null;
    }
    if (card.decline) {
      const error = { type: 'card_error', ...card.decline, payment_method: out(pm) };
      Object.assign(si, { status: 'requires_payment_method', payment_method: null, last_setup_error: error });
      return new StripeError(402, { ...error, setup_intent: out(si) });
    }
    if (si.customer) pm.customer = si.customer;
    pm._setUp = authenticated;
    Object.assign(si, { status: 'succeeded', payment_method: pm.id, next_action: null, last_setup_error: null });
    return null;
  }
  /** The buyer finished 3-D Secure (or did not). Returns the error, or null. */
  function finishAction(intent, passed) {
    if (intent.status !== 'requires_action') throw unexpected(intent, `This intent is not in the requires_action state; it has a status of ${intent.status}.`);
    const setup = intent.object === 'setup_intent';
    const pm = objects.get(intent.payment_method);
    if (passed) return setup ? attemptSetup(intent, pm, { authenticated: true }) : attempt(intent, pm, { authenticated: true });
    const error = { type: 'invalid_request_error', code: `${intent.object}_authentication_failure`, message: 'We are unable to authenticate your payment method. Please choose a different payment method and try again.', payment_method: out(pm) };
    if (!setup) {
      const failed = fail(intent, error);
      return new StripeError(400, failed.body);
    }
    Object.assign(intent, { status: 'requires_payment_method', payment_method: null, next_action: null, last_setup_error: error });
    return new StripeError(400, { ...error, setup_intent: out(intent) });
  }
  const unexpected = (intent, message) => refused(`${intent.object}_unexpected_state`, message, { [intent.object]: out(intent) });
  const CONFIRMABLE = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

  function confirm(ctx, intent) {
    const { p } = ctx;
    const label = intent.object === 'setup_intent' ? 'SetupIntent' : 'PaymentIntent';
    if (!CONFIRMABLE.includes(intent.status)) throw unexpected(intent, `You cannot confirm this ${label} because it has ${intent.status === 'succeeded' ? 'already succeeded after being previously confirmed' : `a status of ${intent.status}`}.`);
    const offSession = bool(p.off_session, 'off_session');
    if (offSession && intent.setup_future_usage) throw bad('You cannot provide `setup_future_usage` when `off_session` is true.', 'off_session');
    const value = p.payment_method ?? intent.payment_method;
    if (!value) throw unexpected(intent, `You cannot confirm this ${label} because it's missing a payment method. You can either update the ${label} with a payment method and then confirm it again, or confirm it again directly with a payment method or ConfirmationToken.`);
    const pm = cardFor(value, intent);
    // Stripe.js shows 3-D Secure itself and says so; without it the buyer is sent to a page of the bank.
    const returnUrl = bool(p.use_stripe_sdk, 'use_stripe_sdk') ? null : p.return_url;
    const error = intent.object === 'setup_intent' ? attemptSetup(intent, pm) : attempt(intent, pm, { offSession, returnUrl });
    if (error) throw error;
    return intent;
  }

  // ---- the endpoints -------------------------------------------------------------------------------------------------
  const routes = [];
  /** route('POST /v1/things/:id', 'the parameters it takes', handler, {browser: true} when Stripe.js may call it). */
  function route(spec, params, run, options = {}) {
    const [method, path] = spec.split(' ');
    routes.push({ method, match: new RegExp(`^${path.replace(/:id/, '([^/]+)')}$`), params: new Set(['expand', ...params.split(' ').filter(Boolean)]), run, ...options });
  }
  const connectedOnly = (ctx) => {
    if (ctx.acct !== PLATFORM && !objects.get(ctx.acct).charges_enabled) throw refused('account_invalid', 'Your account cannot currently make live charges. The local fake: finish onboarding, or POST /_test/account.', {});
  };
  const intentOf = (ctx, object = 'payment_intent') => {
    const intent = find(object, ctx.id, ctx.acct, 'intent');
    if (ctx.browser && ctx.p.client_secret !== intent.client_secret) throw refused('resource_missing', `No such ${object}: '${ctx.id}'`, { param: 'intent' });
    return intent;
  };
  const customerOf = (ctx) => (ctx.p.customer ? find('customer', ctx.p.customer, ctx.acct, 'customer').id : null);

  route('POST /v1/customers', 'email name phone description metadata', (ctx) => make('customer', 'cus', ctx.acct, {
    email: ctx.p.email || null, name: ctx.p.name || null, phone: ctx.p.phone || null, description: ctx.p.description || null, metadata: metadata(ctx.p.metadata),
    balance: 0, currency: null, default_source: null, delinquent: false, invoice_settings: { custom_fields: null, default_payment_method: null, footer: null },
  }));
  route('GET /v1/customers/:id', '', (ctx) => find('customer', ctx.id, ctx.acct));
  route('POST /v1/customers/:id', 'email name phone description metadata invoice_settings', ({ p, id, acct }) => {
    const customer = find('customer', id, acct);
    const before = structuredClone(customer);
    for (const k of ['email', 'name', 'phone', 'description']) if (p[k] !== undefined) customer[k] = p[k] || null;
    if (p.metadata !== undefined) customer.metadata = metadata(p.metadata, customer.metadata);
    if (p.invoice_settings?.default_payment_method !== undefined) customer.invoice_settings = { ...customer.invoice_settings, default_payment_method: attachedTo(customer, p.invoice_settings.default_payment_method) };
    const changed = Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(customer[k]));
    if (changed.length) emit('customer.updated', customer, acct, Object.fromEntries(changed.map((k) => [k, before[k]])));
    return customer;
  });
  function attachedTo(customer, pmId) {
    if (pmId === '') return null;
    if (objects.get(pmId)?.customer !== customer.id)
      throw refused('resource_missing', `The customer does not have a payment method with the ID ${pmId}. The payment method must be attached to the customer.`, { param: 'default_payment_method' });
    return pmId;
  }

  route('POST /v1/customer_sessions', 'customer components', (ctx) => {
    need(ctx.p, 'customer', 'components');
    const customer = customerOf(ctx);
    const secret = newId('cuss_secret');
    return make('customer_session', 'cuss', ctx.acct, { client_secret: secret, components: booleans(ctx.p.components), customer, expires_at: now() + 1800 });
  });
  const booleans = (v) => (typeof v === 'object' ? (Array.isArray(v) ? v : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, booleans(x)]))) : v === 'true' ? true : v === 'false' ? false : v);

  route('POST /v1/payment_intents',
    'amount currency payment_method_types automatic_payment_methods capture_method customer setup_future_usage description metadata receipt_email confirm off_session payment_method return_url application_fee_amount transfer_data use_stripe_sdk',
    (ctx) => {
      const { p, acct } = ctx;
      need(p, 'amount', 'currency');
      const cents = amount(p);
      chargeable(cents, p.currency);
      connectedOnly(ctx);
      const types = p.payment_method_types ?? ['card'];
      if (!Array.isArray(types) || types.some((t) => t !== 'card')) throw bad('The local fake takes payment_method_types[]=card only.', 'payment_method_types');
      if (p.payment_method_types && p.automatic_payment_methods) throw bad('You may only specify one of these parameters: automatic_payment_methods, payment_method_types.');
      for (const k of ['off_session', 'return_url']) if (p[k] !== undefined && !bool(p.confirm, 'confirm')) throw bad(`The parameter \`${k}\` cannot be passed when creating a PaymentIntent unless \`confirm\` is set to true.`, k);
      const fee = applicationFee(ctx, cents);
      if (p.transfer_data && acct !== PLATFORM) throw bad('`transfer_data` cannot be used with a direct charge in the local fake.', 'transfer_data');
      if (p.transfer_data) find('account', p.transfer_data.destination, PLATFORM, 'transfer_data[destination]');
      const pi = newIntent(acct, {
        amount: cents, currency: p.currency, customer: customerOf(ctx), payment_method_types: types, description: p.description || null, receipt_email: p.receipt_email || null,
        automatic_payment_methods: p.automatic_payment_methods ? booleans(p.automatic_payment_methods) : null, metadata: metadata(p.metadata), application_fee_amount: fee,
        capture_method: oneOf(p.capture_method, ['automatic', 'automatic_async', 'manual'], 'capture_method') ?? 'automatic',
        setup_future_usage: oneOf(p.setup_future_usage || undefined, ['on_session', 'off_session'], 'setup_future_usage') ?? null,
        transfer_data: p.transfer_data ? { destination: p.transfer_data.destination } : null,
      });
      if (bool(p.confirm, 'confirm')) return confirm(ctx, pi);
      if (p.payment_method) Object.assign(pi, { payment_method: cardFor(p.payment_method, pi).id, status: 'requires_confirmation' });
      return pi;
    });
  function applicationFee({ p, acct }, cents) {
    if (p.application_fee_amount === undefined || p.application_fee_amount === '') return null;
    if (acct === PLATFORM && !p.transfer_data) throw bad('Can only apply an application_fee_amount when the PaymentIntent is attempting a direct payment (using an OAuth key or Stripe-Account header) or destination payment (using `transfer_data[destination]`).', 'application_fee_amount');
    const fee = amount(p, 'application_fee_amount');
    if (fee > cents) throw bad('Your application_fee_amount must be less than or equal to the amount.', 'application_fee_amount');
    return fee;
  }
  route('GET /v1/payment_intents/:id', 'client_secret', (ctx) => intentOf(ctx), { browser: true });
  route('POST /v1/payment_intents/:id', 'amount currency customer setup_future_usage metadata description receipt_email payment_method application_fee_amount', (ctx) => {
    const { p } = ctx;
    const pi = intentOf(ctx);
    const locked = Object.keys(p).filter((k) => !['metadata', 'description', 'receipt_email', 'expand'].includes(k));
    if (locked.length && !CONFIRMABLE.includes(pi.status)) throw unexpected(pi, `This PaymentIntent's ${locked[0]} could not be updated because it has a status of ${pi.status}. You may only update the ${locked[0]} of a PaymentIntent with one of the following statuses: ${CONFIRMABLE.join(', ')}.`);
    if (p.customer !== undefined && pi.customer && p.customer !== pi.customer) throw refused(undefined, 'You cannot modify `customer` on a PaymentIntent once it already has been set. To fulfill a payment with a different Customer, cancel this PaymentIntent and create a new one.', { param: 'customer' });
    const cents = p.amount === undefined ? pi.amount : amount(p);
    chargeable(cents, p.currency ?? pi.currency);
    const next = { amount: cents };
    if (p.metadata !== undefined) next.metadata = metadata(p.metadata, pi.metadata);
    if (p.customer) next.customer = customerOf(ctx);
    if (p.application_fee_amount !== undefined) next.application_fee_amount = applicationFee(ctx, cents);
    if (p.setup_future_usage !== undefined) next.setup_future_usage = oneOf(p.setup_future_usage || undefined, ['on_session', 'off_session'], 'setup_future_usage') ?? null;
    for (const k of ['description', 'receipt_email']) if (p[k] !== undefined) next[k] = p[k] || null;
    Object.assign(pi, next);
    if (p.payment_method) Object.assign(pi, { payment_method: cardFor(p.payment_method, pi).id, status: 'requires_confirmation' });
    return pi;
  });
  route('POST /v1/payment_intents/:id/confirm', 'client_secret payment_method off_session return_url use_stripe_sdk', (ctx) => {
    connectedOnly(ctx);
    return confirm(ctx, intentOf(ctx));
  }, { browser: true });
  route('POST /v1/payment_intents/:id/capture', 'amount_to_capture application_fee_amount final_capture metadata', (ctx) => {
    const { p } = ctx;
    const pi = intentOf(ctx);
    if (pi._expired) throw refused('charge_expired_for_capture', 'This charge could not be captured because the authorization has expired.', { payment_intent: out(pi) });
    if (pi.status !== 'requires_capture') throw unexpected(pi, `This PaymentIntent could not be captured because it has a status of ${pi.status}. Only a PaymentIntent with one of the following statuses may be captured: requires_capture.`);
    const cents = p.amount_to_capture === undefined ? pi.amount_capturable : amount(p, 'amount_to_capture');
    if (cents > pi.amount_capturable) throw refused('amount_too_large', 'The amount to capture is greater than the amount you can capture for this PaymentIntent.', { param: 'amount_to_capture', payment_intent: out(pi) });
    if (p.metadata !== undefined) pi.metadata = metadata(p.metadata, pi.metadata);
    if (p.application_fee_amount !== undefined) pi.application_fee_amount = applicationFee(ctx, cents);
    // Since API 2025-03-31.basil the part not captured is just let go: no Refund, amount_refunded stays 0, no charge.refunded.
    settle(pi, objects.get(pi.latest_charge), cents);
    return pi;
  });
  function cancelIntent(intent, reason) {
    const cancelable = [...CONFIRMABLE, 'requires_capture', 'processing'];
    if (!cancelable.includes(intent.status)) throw unexpected(intent, `You cannot cancel this ${intent.object === 'setup_intent' ? 'SetupIntent' : 'PaymentIntent'} because it has a status of ${intent.status}. Only a PaymentIntent with one of the following statuses may be canceled: ${cancelable.join(', ')}.`);
    Object.assign(intent, { status: 'canceled', canceled_at: now(), cancellation_reason: reason ?? null, next_action: null });
    if (intent.object === 'payment_intent') {
      intent.amount_capturable = 0;
      emit('payment_intent.canceled', intent, intent._a);
    }
    return intent;
  }
  const REASONS = ['duplicate', 'fraudulent', 'requested_by_customer', 'abandoned'];
  route('POST /v1/payment_intents/:id/cancel', 'cancellation_reason', (ctx) => cancelIntent(intentOf(ctx), oneOf(ctx.p.cancellation_reason, REASONS, 'cancellation_reason')));

  route('POST /v1/setup_intents', 'customer payment_method_types usage payment_method confirm description metadata return_url use_stripe_sdk', (ctx) => {
    const { p, acct } = ctx;
    connectedOnly(ctx);
    const si = make('setup_intent', 'seti', acct, {
      customer: customerOf(ctx), description: p.description || null, last_setup_error: null, metadata: metadata(p.metadata), next_action: null, payment_method: null,
      payment_method_types: ['card'], status: 'requires_payment_method', usage: oneOf(p.usage, ['on_session', 'off_session'], 'usage') ?? 'off_session', cancellation_reason: null,
    });
    si.client_secret = `${si.id}_secret_${newId('s').slice(2)}`;
    if (bool(p.confirm, 'confirm')) return confirm(ctx, si);
    if (p.payment_method) Object.assign(si, { payment_method: cardFor(p.payment_method, si).id, status: 'requires_confirmation' });
    return si;
  });
  route('GET /v1/setup_intents/:id', 'client_secret', (ctx) => intentOf(ctx, 'setup_intent'), { browser: true });
  route('POST /v1/setup_intents/:id/confirm', 'client_secret payment_method return_url use_stripe_sdk', (ctx) => confirm(ctx, intentOf(ctx, 'setup_intent')), { browser: true });
  route('POST /v1/setup_intents/:id/cancel', 'cancellation_reason', (ctx) => cancelIntent(intentOf(ctx, 'setup_intent'), oneOf(ctx.p.cancellation_reason, REASONS, 'cancellation_reason')));

  route('GET /v1/payment_methods', 'customer type limit starting_after', (ctx) => {
    need(ctx.p, 'customer');
    const customer = customerOf(ctx);
    return list(ctx, all('payment_method', ctx.acct, (pm) => pm.customer === customer));
  });
  route('GET /v1/payment_methods/:id', '', (ctx) => find('payment_method', ctx.id, ctx.acct));
  route('POST /v1/payment_methods/:id/attach', 'customer', (ctx) => {
    need(ctx.p, 'customer');
    const customer = customerOf(ctx);
    const pm = CARDS[cardName(ctx.id)] ? paymentMethod(cardName(ctx.id), ctx.acct) : find('payment_method', ctx.id, ctx.acct);
    if (pm.customer && pm.customer !== customer) throw refused(undefined, 'The payment method you provided has already been attached to a customer.', { param: 'payment_method' });
    if (pm._used) throw refused(undefined, 'This PaymentMethod was previously used without being attached to a Customer or was detached from a Customer, and may not be used again.', { param: 'payment_method' });
    pm.customer = customer;
    return pm;
  });
  route('POST /v1/payment_methods/:id/detach', '', (ctx) => {
    const pm = find('payment_method', ctx.id, ctx.acct);
    if (!pm.customer) throw refused(undefined, 'The payment method you provided is not attached to a customer so detachment is impossible.', { param: 'payment_method' });
    const customer = objects.get(pm.customer);
    if (customer.invoice_settings.default_payment_method === pm.id) customer.invoice_settings.default_payment_method = null;
    Object.assign(pm, { customer: null, _used: true });
    emit('payment_method.detached', pm, ctx.acct, { customer: customer.id });
    return pm;
  });

  route('GET /v1/charges/:id', '', (ctx) => find('charge', ctx.id, ctx.acct));
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;
  route('POST /v1/refunds', 'payment_intent charge amount reason metadata refund_application_fee reverse_transfer', ({ p, acct }) => {
    if (!p.payment_intent && !p.charge) throw bad('One of the following params should be provided for this request: payment_intent or charge.');
    const wanted = p.amount === undefined ? null : amount(p);
    const pi = p.payment_intent ? find('payment_intent', p.payment_intent, acct, 'payment_intent') : null;
    const ch = pi ? objects.get(pi.latest_charge) : find('charge', p.charge, acct, 'charge');
    if (!ch?.captured) throw refused(undefined, pi ? `This PaymentIntent (${pi.id}) does not have a successful charge to refund.` : `Charge ${ch.id} has not been captured; cancel its PaymentIntent instead.`, { param: pi ? 'payment_intent' : 'charge' });
    if (ch.disputed) throw refused('charge_disputed', `Charge ${ch.id} has been charged back; cannot issue a refund.`);
    const left = ch.amount_captured - ch.amount_refunded;
    if (left <= 0) throw refused('charge_already_refunded', `Charge ${ch.id} has already been refunded.`);
    const cents = wanted ?? left;
    if (cents > left) throw refused(undefined, `Refund amount (${money(cents)}) is greater than unrefunded amount on charge (${money(left)})`, { param: 'amount' });
    const share = (whole) => Math.round((whole * cents) / ch.amount_captured);
    if (bool(p.refund_application_fee, 'refund_application_fee')) {
      const fee = objects.get(ch.application_fee);
      if (!fee) throw refused(undefined, `Charge ${ch.id} has no application fee to refund.`, { param: 'refund_application_fee' });
      fee.amount_refunded = Math.min(fee.amount, fee.amount_refunded + share(fee.amount));
      fee.refunded = fee.amount_refunded === fee.amount;
    }
    if (bool(p.reverse_transfer, 'reverse_transfer')) {
      const transfer = objects.get(ch.transfer);
      if (!transfer) throw refused(undefined, 'Cannot reverse transfer on this charge because it has no associated transfer.', { param: 'reverse_transfer' });
      transfer.amount_reversed = Math.min(transfer.amount, transfer.amount_reversed + share(transfer.amount));
      transfer.reversed = transfer.amount_reversed === transfer.amount;
    }
    const refund = make('refund', 're', acct, {
      amount: cents, balance_transaction: null, charge: ch.id, currency: ch.currency, metadata: metadata(p.metadata), payment_intent: ch.payment_intent,
      reason: oneOf(p.reason, ['duplicate', 'fraudulent', 'requested_by_customer'], 'reason') ?? null, receipt_number: null, status: 'succeeded',
    });
    ch.amount_refunded += cents;
    ch.refunded = ch.amount_refunded === ch.amount_captured;
    emit('refund.created', refund, acct);
    emit('charge.refunded', ch, acct);
    return refund;
  });
  route('GET /v1/refunds', 'payment_intent charge limit starting_after', (ctx) => list(ctx, all('refund', ctx.acct, (r) => (!ctx.p.charge || r.charge === ctx.p.charge) && (!ctx.p.payment_intent || r.payment_intent === ctx.p.payment_intent))));
  route('GET /v1/refunds/:id', '', (ctx) => find('refund', ctx.id, ctx.acct));

  // ---- accounts ------------------------------------------------------------------------------------------------------
  function account(id, enabled, fields = {}) {
    const due = enabled ? [] : ['business_profile.url', 'external_account', 'tos_acceptance.date'];
    const a = {
      id, object: 'account', _a: PLATFORM, created: now(), country: 'US', default_currency: 'usd', email: null, metadata: {}, type: 'none',
      charges_enabled: enabled, payouts_enabled: enabled, details_submitted: enabled, capabilities: { card_payments: enabled ? 'active' : 'inactive', transfers: enabled ? 'active' : 'inactive' },
      controller: { type: 'application', fees: { payer: 'account' }, losses: { payments: 'stripe' }, requirement_collection: 'stripe', stripe_dashboard: { type: 'full' } },
      requirements: { currently_due: due, eventually_due: due, past_due: due, pending_verification: [], disabled_reason: enabled ? null : 'requirements.past_due', current_deadline: null, errors: [] }, ...fields,
    };
    objects.set(id, a);
    return a;
  }
  // The accounts seed.mjs connects the branches to are ready to take cards from the start.
  function seed() {
    for (const id of Object.values(STRIPE_ACCOUNTS)) if (!objects.has(id)) account(id, true);
    if (!objects.has(PLATFORM)) account(PLATFORM, true, { type: 'standard', external_accounts: { object: 'list', has_more: false, url: `/v1/accounts/${PLATFORM}/external_accounts`, data: [{ id: 'ba_local', object: 'bank_account', bank_name: 'STRIPE TEST BANK', last4: '6789', currency: 'usd', country: 'US', status: 'new' }] } });
  }
  if (!objects.size) seed();
  route('GET /v1/account', '', (ctx) => objects.get(ctx.acct));
  route('GET /v1/accounts/:id', '', (ctx) => {
    if (objects.get(ctx.id)?.object !== 'account') throw noAccess(ctx.id);
    return objects.get(ctx.id);
  });
  const noAccess = (id) => new StripeError(403, { type: 'invalid_request_error', code: 'account_invalid', message: `The provided key does not have access to account '${id}' (or that account does not exist). Application access may have been revoked.` });

  route('POST /v2/core/accounts', 'dashboard identity defaults configuration metadata include contact_email display_name', ({ p }) => {
    if (!p.identity?.country) throw bad('identity.country is required.', 'identity.country');
    if (!p.configuration?.merchant?.capabilities?.card_payments?.requested) throw bad('The local fake makes accounts that ask for merchant card_payments only.', 'configuration');
    const a = account(newId('acct'), false, { email: p.contact_email ?? null, metadata: metadata(p.metadata) });
    const waiting = { status: 'restricted', status_details: [{ code: 'requirements_past_due', resolution: 'provide_info' }] };
    return {
      id: a.id, object: 'v2.core.account', applied_configurations: ['merchant'], contact_email: a.email, created: new Date(a.created * 1000).toISOString(), dashboard: p.dashboard ?? 'none', display_name: p.display_name ?? null, livemode: false, metadata: a.metadata,
      configuration: p.include?.includes('configuration.merchant') ? { merchant: { applied: true, capabilities: { card_payments: { requested: true, ...waiting }, stripe_balance: { payouts: { requested: true, ...waiting } } } } } : null,
    };
  });
  route('POST /v2/core/account_links', 'account use_case', ({ p }) => {
    const a = find('account', p.account, PLATFORM, 'account');
    const use = p.use_case?.account_onboarding;
    if (p.use_case?.type !== 'account_onboarding' || !use) throw bad('use_case.type must be account_onboarding here.', 'use_case');
    for (const k of ['return_url', 'refresh_url']) if (!/^https:\/\//.test(use[k] ?? '')) throw bad(`${k} must be an HTTPS URL.`, `use_case.account_onboarding.${k}`);
    // One link at a time: a new one replaces the last, and opening it uses it up.
    a._link = { token: newId('link'), return_url: use.return_url, refresh_url: use.refresh_url, expires: now() + 300 };
    return { object: 'v2.core.account_link', account: a.id, created: new Date().toISOString(), expires_at: new Date(a._link.expires * 1000).toISOString(), livemode: false, url: `${HOSTED}/hosted/connect/${a.id}?token=${a._link.token}`, use_case: p.use_case };
  });
  function changeAccount(a, patch) {
    Object.assign(a, patch);
    a.capabilities = { card_payments: a.charges_enabled ? 'active' : 'inactive', transfers: a.payouts_enabled ? 'active' : 'inactive' };
    if (a.charges_enabled && !patch.requirements) a.requirements = { ...a.requirements, currently_due: [], eventually_due: [], past_due: [], disabled_reason: null };
    emit('account.updated', a, a.id);
    return a;
  }

  // What stripe-js.js asks before it shows the form: the account, the intent and the buyer's saved cards.
  route('GET /v1/elements/sessions', 'client_secret customer_session_client_secret', (ctx) => {
    connectedOnly(ctx);
    const { p, acct } = ctx;
    let intent = null;
    if (p.client_secret) {
      intent = objects.get(String(p.client_secret).split('_secret_')[0]);
      if (intent?._a !== acct || intent.client_secret !== p.client_secret) throw refused('resource_missing', `No such intent: '${String(p.client_secret).split('_secret_')[0]}'`, { param: 'intent' });
    }
    const session = p.customer_session_client_secret && all('customer_session', acct, (s) => s.client_secret === p.customer_session_client_secret && s.expires_at > now())[0];
    if (p.customer_session_client_secret && !session) throw refused('customer_session_expired', 'The customer session is not valid or has expired.', { param: 'customer_session_client_secret' });
    const element = session && session.components.payment_element;
    const shown = element?.enabled && element.features?.payment_method_redisplay === 'enabled' ? element.features.payment_method_allow_redisplay_filters ?? ['always'] : [];
    return { object: 'local.elements_session', intent, saved: session ? all('payment_method', acct, (pm) => pm.customer === session.customer && shown.includes(pm.allow_redisplay)) : [] };
  }, { browser: true });
  route('POST /v1/3ds2/authenticate', 'intent client_secret result', (ctx) => {
    const intent = intentOf({ ...ctx, id: ctx.p.intent }, String(ctx.p.intent).startsWith('seti_') ? 'setup_intent' : 'payment_intent');
    const error = finishAction(intent, oneOf(ctx.p.result, ['succeed', 'fail'], 'result') === 'succeed');
    if (error) throw error;
    return intent;
  }, { browser: true });

  // ---- hosted pages --------------------------------------------------------------------------------------------------
  const pages = {};
  /** pages[name] = (id, params, posted) => the page's body, or {go: address}. */
  const button = (name, value, text) => `<button name="${name}" value="${html(value)}">${html(text)}</button>`;
  const cardSelect = `<label>Card <select name="card">${Object.entries(CARDS).map(([k, c]) => `<option value="${k}">${c.brand} ${c.last4} ${k.slice(8)}</option>`).join('')}</select></label>`;
  // Nothing on this PC has TLS: an address the functions had to write as https://localhost is opened as http.
  const local = (url) => (isLoopback(url) ? url.replace(/^https:/, 'http:') : url);
  function withQuery(url, params) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.href;
  }
  pages.connect = (id, p, posted) => {
    const a = objects.get(id);
    const link = a?._link;
    if (!link || link.token !== p.token || link.expires < now()) return link ? { go: link.refresh_url } : '<p>This link is not valid.</p>';
    if (!posted) return `<p>Account ${html(id)}. Stripe asks for the business, a bank account and an identity here.</p>${button('do', 'finish', 'Finish onboarding')}${button('do', 'later', 'Leave without finishing')}`;
    delete a._link;
    if (p.do === 'finish') changeAccount(a, { charges_enabled: true, payouts_enabled: true, details_submitted: true });
    return { go: link.return_url };
  };
  pages['3ds'] = (id, p, posted) => {
    const pi = objects.get(id);
    if (!pi || pi.client_secret !== p.client_secret || pi.next_action?.type !== 'redirect_to_url') return '<p>This page is not valid any more.</p>';
    if (!posted) return `<p>Your bank asks you to approve ${money(pi.amount)}.</p>${button('do', 'succeed', 'Complete')}${button('do', 'fail', 'Fail')}`;
    const back = pi.next_action.redirect_to_url.return_url;
    const error = finishAction(pi, p.do === 'succeed');
    return { go: withQuery(back, { payment_intent: pi.id, payment_intent_client_secret: pi.client_secret, redirect_status: error ? 'failed' : 'succeeded' }) };
  };

  const kit = { PLATFORM, HOSTED, CARDS, objects, routes, route, pages, make, find, all, list, out, emit, need, int, bool, oneOf, amount, metadata, booleans, customerOf, attachedTo, paymentMethod, cardName, newIntent, attempt, bad, refused, StripeError, now, newId, money, html, button, cardSelect, local };
  const { renew } = billing(kit);

  // ---- for the tests -------------------------------------------------------------------------------------------------
  const TEST = {
    reset() {
      dropTimers();
      objects.clear();
      Object.assign(state, { keys: {}, events: [], paused: false });
      seed();
      return { ok: true };
    },
    objects: (p) => ({
      objects: [...objects.values()].filter((o) => (!p.type || o.object === p.type) && (!p.account || o._a === p.account)).map((o) => ({ account: o._a, ...out(o) })),
      webhooks: { paused: state.paused, events: state.events.map((e) => ({ id: e.event.id, type: e.event.type, account: e.event.account ?? null, object: e.event.data.object.id, status: e.status, attempts: e.attempts })) },
    }),
    webhooks(p) {
      if (p.action === 'pause') {
        state.paused = true;
        dropTimers();
      } else if (p.action === 'resume') {
        const waiting = state.events.filter((e) => e.status === 'pending');
        state.paused = false;
        if (p.drop) waiting.forEach((e) => (e.status = 'lost'));
        else (p.reverse ? waiting.reverse() : waiting).forEach((e, i) => later(e, 0.05 * i));
      } else if (p.action === 'replay') {
        const chosen = state.events.filter((e) => (p.id ? e.event.id === p.id : p.type ? e.event.type === p.type : true));
        const again = p.id || p.type ? chosen : chosen.slice(-1);
        again.forEach((e) => void deliver(e));
        return { ok: true, replayed: again.map((e) => e.event.id) };
      } else throw bad('action must be pause, resume or replay', 'action');
      return { ok: true, paused: state.paused };
    },
    card(p) {
      if (!CARDS[cardName(p.card)]) throw bad(`Unknown test card: ${p.card}. One of ${Object.keys(CARDS).join(', ')}`, 'card');
      const pm = objects.get(p.payment_method);
      if (pm?.object !== 'payment_method') throw bad('No such payment_method', 'payment_method');
      Object.assign(pm, { _card: cardName(p.card), _setUp: false });
      return pm;
    },
    expire_hold(p) {
      const pi = objects.get(p.payment_intent);
      if (pi?.status !== 'requires_capture') throw bad('That payment intent holds nothing', 'payment_intent');
      pi._expired = true;
      return cancelIntent(pi, 'expired');
    },
    refund(p) {
      const refund = objects.get(p.refund);
      if (refund?.object !== 'refund') throw bad('No such refund', 'refund');
      const ch = objects.get(refund.charge);
      const counts = (s) => s !== 'failed' && s !== 'canceled';
      const next = oneOf(p.status, ['pending', 'succeeded', 'failed'], 'status') ?? 'failed';
      ch.amount_refunded += (Number(counts(next)) - Number(counts(refund.status))) * refund.amount;
      ch.refunded = ch.amount_refunded === ch.amount_captured;
      Object.assign(refund, { status: next, failure_reason: next === 'failed' ? 'expired_or_canceled_card' : undefined });
      emit('refund.updated', refund, refund._a);
      if (next === 'failed') emit('refund.failed', refund, refund._a);
      return refund;
    },
    dispute(p) {
      const pi = objects.get(p.payment_intent);
      const ch = objects.get(pi?.latest_charge);
      if (!ch?.captured) throw bad('That payment intent has no captured charge', 'payment_intent');
      let dispute = all('dispute', pi._a, (d) => d.charge === ch.id)[0];
      if (!dispute) {
        ch.disputed = true;
        dispute = make('dispute', 'du', pi._a, { amount: ch.amount_captured, charge: ch.id, currency: ch.currency, evidence_details: { due_by: now() + 7 * 86400, has_evidence: false, past_due: false, submission_count: 0 }, is_charge_refundable: false, metadata: {}, payment_intent: pi.id, reason: p.reason ?? 'fraudulent', status: p.status ?? 'needs_response' });
        emit('charge.dispute.created', dispute, pi._a);
        emit('charge.dispute.funds_withdrawn', dispute, pi._a);
      } else {
        dispute.status = p.status ?? dispute.status;
        emit(['won', 'lost'].includes(dispute.status) ? 'charge.dispute.closed' : 'charge.dispute.updated', dispute, pi._a);
      }
      return dispute;
    },
    account({ account: id, deauthorized, ...patch }) {
      const a = objects.get(id);
      if (a?.object !== 'account') throw bad('No such account', 'account');
      if (!deauthorized) return changeAccount(a, patch);
      emit('account.application.deauthorized', { id: 'ca_local', object: 'application', name: 'FavorNoms local' }, id);
      objects.delete(id);
      return { ok: true };
    },
    renew,
  };

  // ---- http ----------------------------------------------------------------------------------------------------------
  // What Stripe.js may see of an intent.
  const PUBLIC = 'id object amount canceled_at cancellation_reason capture_method client_secret confirmation_method created currency description last_payment_error last_setup_error livemode next_action payment_method payment_method_types processing receipt_email setup_future_usage status usage'.split(' ');
  const forBrowser = (v) => {
    if (!v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(forBrowser);
    return Object.fromEntries(Object.entries(v).filter(([k]) => !['payment_intent', 'setup_intent'].includes(v.object) || PUBLIC.includes(k)).map(([k, x]) => [k, forBrowser(x)]));
  };

  function api(req, url, body) {
    const v2 = url.pathname.startsWith('/v2/');
    const key = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? (req.headers.authorization?.startsWith('Basic ') ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':')[0] : null);
    const browser = key === STRIPE_ENV.STRIPE_PUBLISHABLE_KEY;
    // Only the made-up local keys: a real key sent here by mistake is refused, not used.
    if (!browser && key !== STRIPE_ENV.STRIPE_SECRET_KEY) throw new StripeError(401, { type: 'invalid_request_error', message: key ? 'Invalid API Key provided. The local fake takes the keys of config.mjs only.' : 'You did not provide an API key.' }, false);
    const version = req.headers['stripe-version'];
    if (v2 && !version) throw bad('The Stripe-Version header is required for API v2.');
    if (version && !/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/.test(version)) throw bad(`Invalid Stripe API version: ${version}`);
    const acct = req.headers['stripe-account'] ?? PLATFORM;
    if (objects.get(acct)?.object !== 'account') throw noAccess(acct);

    const found = routes.map((r) => ({ r, m: r.method === req.method && r.match.exec(url.pathname) })).find((x) => x.m);
    if (!found) throw new StripeError(404, { type: 'invalid_request_error', message: `Unrecognized request URL (${req.method}: ${url.pathname}). The local fake has only the endpoints this repo calls.` }, false);
    if (browser && !found.r.browser) throw new StripeError(403, { type: 'invalid_request_error', code: 'secret_key_required', message: 'This API call cannot be made with a publishable API key. Please use a secret API key.' }, false);

    // v1 remembers a key for a day and replays whatever the first call answered; v2 for 30 days, and only a success.
    const given = req.method === 'POST' ? req.headers['idempotency-key'] : undefined;
    if (given && given.length > 255) throw bad('Idempotency keys can be at most 255 characters long.');
    const slot = given && `${v2 ? 'v2' : 'v1'} ${acct} ${given}`;
    const print = slot && createHash('sha256').update(`${req.method} ${url.pathname}\n${body}`).digest('hex');
    const seen = slot && state.keys[slot];
    if (seen && now() - seen.at < (v2 ? 30 : 1) * 86400) {
      if (seen.print !== print) throw new StripeError(400, { type: 'idempotency_error', message: `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${given}' if you meant to execute a different request.` }, false);
      return { ...seen.answer, replayed: true };
    }

    let answer;
    let ran = true;
    try {
      const p = req.method === 'GET' || req.method === 'DELETE' ? parseForm(url.search + (body ? `&${body}` : '')) : v2 ? JSON.parse(body || '{}') : parseForm(body);
      const unknown = Object.keys(p).find((k) => !found.r.params.has(k));
      if (unknown) throw bad(`Received unknown parameter: ${unknown}`, unknown, 'parameter_unknown');
      const result = found.r.run({ p, acct, browser, id: decodeURIComponent(found.m[1] ?? ''), path: url.pathname });
      const json = expand(out(result), p.expand);
      answer = { status: 200, json: browser ? forBrowser(json) : json };
    } catch (err) {
      if (!(err instanceof StripeError)) throw err;
      ran = err.ran && !v2;
      const error = out(err.body);
      answer = { status: err.status, json: { error: browser ? forBrowser(error) : error } };
    }
    if (slot && ran) state.keys[slot] = { at: now(), print, answer };
    return answer;
  }

  function hosted(url, method, body) {
    const [, , name, id] = url.pathname.split('/');
    const posted = method === 'POST';
    const p = { ...Object.fromEntries(url.searchParams), ...(posted ? Object.fromEntries(new URLSearchParams(body)) : {}) };
    const body_ = Object.hasOwn(pages, name) ? pages[name](id, p, posted) : '<p>There is no such page.</p>';
    if (body_.go) return `<p><a id="continue" href="${html(local(body_.go))}">Continue</a></p><script>location.replace(document.getElementById('continue').href)</script>`;
    return `<form method="post">${body_}</form>`;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const headers = { 'content-type': 'application/json', 'request-id': newId('req'), 'x-local-stack': '1' };
    // Only pages of this PC may read the answers.
    if (isLoopback(req.headers.origin ?? '')) Object.assign(headers, { 'access-control-allow-origin': req.headers.origin, 'access-control-allow-headers': 'authorization, content-type, stripe-account, stripe-version, idempotency-key', 'access-control-allow-methods': 'GET, POST, DELETE', vary: 'origin' });
    const send = (status, json, more) => res.writeHead(status, { ...headers, ...more }).end(typeof json === 'string' ? json : JSON.stringify(json));
    try {
      if (req.method === 'OPTIONS') return send(204, '');
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      if (url.pathname.startsWith('/hosted/')) return send(200, `<!doctype html><meta charset="utf-8"><title>Local fake of Stripe</title><body style="font:16px system-ui;max-width:32rem;margin:3rem auto"><h1>Local fake of Stripe</h1>${hosted(url, req.method, body)}`, { 'content-type': 'text/html; charset=utf-8' });
      const test = /^\/_test\/(\w+)$/.exec(url.pathname)?.[1];
      if (test && Object.hasOwn(TEST, test)) return send(200, out(TEST[test](req.method === 'POST' ? JSON.parse(body || '{}') : Object.fromEntries(url.searchParams))));
      const answer = api(req, url, body);
      return send(answer.status, answer.json, { ...(req.headers['stripe-version'] ? { 'stripe-version': req.headers['stripe-version'] } : {}), ...(req.headers['idempotency-key'] ? { 'idempotency-key': req.headers['idempotency-key'] } : {}), ...(answer.replayed ? { 'idempotent-replayed': 'true' } : {}) });
    } catch (err) {
      if (err instanceof StripeError) return send(err.status, { error: err.body });
      console.error(req.method, url.pathname, err);
      return send(500, { error: { type: 'api_error', message: `The local fake broke: ${err.message}` } });
    } finally {
      if (req.method !== 'GET') save();
    }
  });
  server.keepAliveTimeout = 600_000; // as in server.mjs: an idle connection must not close under a slow client
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  if (!state.paused) state.events.filter((e) => e.status === 'pending').forEach((e, i) => later(e, 1 + 0.05 * i));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      closed = true;
      dropTimers();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/**
 * For Playwright: await routeStripe(context) before the first page. Stripe.js becomes stripe-js.js, Stripe's hosted
 * pages come from the fake, and every other address of Stripe is blocked.
 */
export async function routeStripe(context, base = URLS.stripe) {
  await context.route(/^https:\/\/([a-z0-9-]+\.)*stripe\.(com|network)(:\d+)?\//, async (route) => {
    const url = route.request().url();
    if (/^https:\/\/js\.stripe\.com\/(v3|[a-z]+)\/(stripe\.js)?(\?|$)/.test(url)) {
      const script = readFileSync(new URL('./stripe-js.js', import.meta.url), 'utf8').replaceAll(URLS.stripe, base);
      return route.fulfill({ contentType: 'text/javascript', body: script });
    }
    if (url.startsWith(`${HOSTED}/hosted/`)) return route.fulfill({ response: await route.fetch({ url: base + url.slice(HOSTED.length) }) });
    return route.abort();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = new URL('./.data/', import.meta.url);
  mkdirSync(data, { recursive: true });
  const { url } = await startStripe({ stateFile: fileURLToPath(new URL('stripe.json', data)) });
  console.log(`Fake Stripe on ${url}`);
}
