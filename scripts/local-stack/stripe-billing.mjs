// The billing half of the fake Stripe (stripe.mjs loads it): products, prices, Checkout, subscriptions, invoices and the
// customer portal, only as far as stripe-billing and stripe-webhook call them. Everything here is on the platform account.
export function billing(kit) {
  const { PLATFORM, HOSTED, CARDS, objects, route, pages, make, find, all, list, out, emit, need, int, bool, oneOf, amount, metadata, booleans, customerOf, attachedTo, paymentMethod, cardName, newIntent, attempt, bad, refused, StripeError, now, newId, money, html, button, cardSelect, local } = kit;
  const send = (type, o, previous) => emit(type, o, PLATFORM, previous);
  const listOf = (data) => ({ object: 'list', data, has_more: false });

  // ---- products and prices -------------------------------------------------------------------------------------------
  route('POST /v1/products', 'id name description metadata active', ({ p, acct }) => {
    need(p, 'name');
    if (p.id && objects.has(p.id)) throw refused('resource_already_exists', 'Product already exists.', { param: 'id' });
    const product = make('product', 'prod', acct, { active: p.active === undefined || bool(p.active, 'active'), name: p.name, description: p.description || null, metadata: metadata(p.metadata), default_price: null, type: 'service' });
    if (p.id) {
      objects.delete(product.id);
      objects.set(p.id, Object.assign(product, { id: p.id }));
    }
    return product;
  });
  route('GET /v1/products/:id', '', (ctx) => find('product', ctx.id, ctx.acct));
  route('POST /v1/products/:id', 'name description metadata active', ({ p, id, acct }) => {
    const product = find('product', id, acct);
    if (p.name !== undefined) product.name = p.name;
    if (p.description !== undefined) product.description = p.description || null;
    if (p.active !== undefined) product.active = bool(p.active, 'active');
    if (p.metadata !== undefined) product.metadata = metadata(p.metadata, product.metadata);
    return product;
  });

  /** A Price from the parameters of POST /v1/prices or from price_data (inline: not listed, not active). */
  function newPrice(p, inline) {
    need(p, 'currency', 'unit_amount');
    if (!p.product && !p.product_data?.name) throw bad('You must specify either `product` or `product_data` when creating a price.', 'product');
    const cents = int(p.unit_amount, 'unit_amount');
    if (cents < 0) throw bad('Invalid non-negative integer', 'unit_amount', 'parameter_invalid_integer');
    const product = p.product ? find('product', p.product, PLATFORM, 'product') : make('product', 'prod', PLATFORM, { active: false, name: p.product_data.name, metadata: metadata(p.product_data.metadata) });
    return make('price', 'price', PLATFORM, {
      active: !inline, billing_scheme: 'per_unit', currency: p.currency, lookup_key: null, metadata: metadata(p.metadata), nickname: null, product: product.id,
      recurring: p.recurring ? { interval: oneOf(p.recurring.interval, ['month'], 'recurring[interval]'), interval_count: 1, usage_type: 'licensed', meter: null } : null,
      type: p.recurring ? 'recurring' : 'one_time', unit_amount: cents, unit_amount_decimal: String(cents),
    });
  }
  route('POST /v1/prices', 'product product_data currency unit_amount recurring lookup_key transfer_lookup_key metadata', ({ p }) => {
    const held = p.lookup_key && all('price', PLATFORM, (x) => x.lookup_key === p.lookup_key)[0];
    if (held && !bool(p.transfer_lookup_key, 'transfer_lookup_key')) throw refused(undefined, `A price (\`${held.id}\`) already uses that lookup key.`, { param: 'lookup_key' });
    const price = newPrice(p, false);
    if (held) held.lookup_key = null;
    price.lookup_key = p.lookup_key || null;
    return price;
  });
  route('GET /v1/prices', 'lookup_keys active product type limit starting_after', (ctx) => {
    const { p } = ctx;
    if (p.lookup_keys?.length > 10) throw bad('You may only specify up to 10 lookup_keys.', 'lookup_keys');
    return list(ctx, all('price', PLATFORM, (x) => (!p.lookup_keys || p.lookup_keys.includes(x.lookup_key)) && (p.active === undefined || x.active === bool(p.active, 'active')) && (!p.product || x.product === p.product) && (!p.type || x.type === p.type)));
  });

  route('POST /v1/customers/:id/balance_transactions', 'amount currency description metadata', ({ p, id }) => {
    need(p, 'amount', 'currency');
    const customer = find('customer', id, PLATFORM);
    const cents = int(p.amount, 'amount');
    if (cents === 0) throw bad('Amount must be non-zero.', 'amount');
    customer.balance += cents;
    return make('customer_balance_transaction', 'cbtxn', PLATFORM, { amount: cents, currency: p.currency, customer: id, description: p.description || null, ending_balance: customer.balance, metadata: metadata(p.metadata), type: 'adjustment' });
  });

  // ---- invoices ------------------------------------------------------------------------------------------------------
  const priceOf = (item) => objects.get(item.price.id);
  const productName = (price) => objects.get(price.product)?.name ?? price.product;
  const line = (fields) => ({ id: newId('il'), object: 'line_item', currency: 'usd', discountable: true, discounts: [], livemode: false, metadata: {}, ...fields });
  const pricing = (price) => ({ type: 'price_details', price_details: { price: price.id, product: price.product }, unit_amount_decimal: price.unit_amount_decimal });
  /** The monthly line of a subscription item for one period. */
  const itemLine = (sub, item, start, end) => line({ amount: item.price.unit_amount * item.quantity, description: `${item.quantity} × ${productName(item.price)}`, quantity: item.quantity, period: { start, end }, pricing: pricing(item.price),
    parent: { type: 'subscription_item_details', subscription_item_details: { invoice_item: null, proration: false, subscription: sub.id, subscription_item: item.id } } });
  function newItem(customer, fields) {
    return make('invoiceitem', 'ii', PLATFORM, { amount: 0, currency: 'usd', customer, date: now(), description: null, invoice: null, metadata: {}, parent: null, period: { start: now(), end: now() }, pricing: null, proration: false, quantity: 1, ...fields });
  }
  const oneTimeItem = (customer, price, quantity, fields) => newItem(customer, { amount: price.unit_amount * quantity, description: productName(price), quantity, pricing: pricing(price), ...fields });
  function put(invoice, item) {
    item.invoice = invoice.id;
    const { proration, _item } = item;
    invoice.lines.data.push(line({ amount: item.amount, description: item.description, quantity: item.quantity, period: item.period, pricing: item.pricing, metadata: { ...item.metadata },
      parent: _item
        ? { type: 'subscription_item_details', subscription_item_details: { invoice_item: item.id, proration, subscription: item._sub, subscription_item: _item } }
        : { type: 'invoice_item_details', invoice_item_details: { invoice_item: item.id, proration, subscription: item._sub ?? null } } }));
    total(invoice);
  }
  function total(invoice) {
    invoice.subtotal = invoice.total = invoice.lines.data.reduce((sum, l) => sum + l.amount, 0);
    invoice.amount_due = invoice.amount_remaining = Math.max(0, invoice.total);
  }
  function newInvoice(customer, sub, reason, fields = {}) {
    const invoice = make('invoice', 'in', PLATFORM, {
      amount_due: 0, amount_paid: 0, amount_remaining: 0, attempt_count: 0, attempted: false, auto_advance: true, billing_reason: reason, collection_method: 'charge_automatically', currency: 'usd', customer,
      default_payment_method: null, description: null, ending_balance: null, hosted_invoice_url: null, invoice_pdf: null, metadata: {}, number: null, period_start: now(), period_end: now(), starting_balance: 0, status: 'draft',
      status_transitions: { finalized_at: null, marked_uncollectible_at: null, paid_at: null, voided_at: null }, subtotal: 0, total: 0,
      parent: sub ? { type: 'subscription_details', subscription_details: { subscription: sub.id, metadata: { ...sub.metadata } }, quote_details: null } : null, lines: listOf([]), ...fields,
    });
    if (sub) sub.latest_invoice = invoice.id;
    return invoice;
  }
  const subOf = (invoice) => objects.get(invoice.parent?.subscription_details.subscription);
  /** Closes a draft: the customer's credit is used, an amount under 50 cents is carried over, and nothing due is paid. */
  function finalize(invoice) {
    const customer = objects.get(invoice.customer);
    const due = invoice.total + customer.balance;
    const carried = due < 50 ? due : 0;
    Object.assign(invoice, { status: 'open', number: invoice.id.slice(-8).toUpperCase(), starting_balance: customer.balance, ending_balance: carried, amount_due: due - carried, amount_remaining: due - carried, hosted_invoice_url: `${HOSTED}/hosted/invoice/${invoice.id}` });
    invoice.status_transitions.finalized_at = now();
    customer.balance = carried;
    if (invoice.amount_due === 0) paid(invoice, null);
  }
  function paid(invoice, pi) {
    Object.assign(invoice, { status: 'paid', attempted: true, amount_paid: invoice.amount_due, amount_remaining: 0 });
    invoice.status_transitions.paid_at = now();
    if (pi) make('invoice_payment', 'inpay', PLATFORM, { amount_paid: pi.amount, amount_requested: pi.amount, currency: 'usd', invoice: invoice.id, is_default: true, payment: { type: 'payment_intent', payment_intent: pi.id }, status: 'paid', status_transitions: { paid_at: now(), canceled_at: null } });
    const sub = subOf(invoice);
    if (sub?.pending_update && sub.latest_invoice === invoice.id) {
      sub.items.data = sub._next;
      dropPending(sub);
      send('customer.subscription.pending_update_applied', sub);
      send('customer.subscription.updated', sub, { pending_update: {} });
    } else if (sub?.status === 'past_due' && sub.latest_invoice === invoice.id) {
      sub.status = 'active';
      send('customer.subscription.updated', sub, { status: 'past_due' });
    }
    send('invoice.paid', invoice);
  }
  /** Charges an open invoice. Returns null when it is paid, else the error; the invoice then stays open. */
  function charge(invoice, { card = null, offSession = false, authenticated = false } = {}) {
    const sub = subOf(invoice);
    const pmId = card ?? invoice.default_payment_method ?? sub?.default_payment_method ?? objects.get(invoice.customer).invoice_settings.default_payment_method;
    if (!pmId) return refused(undefined, 'This customer has no attached payment source or default payment method. Please consider adding a default payment method.');
    let pi = objects.get(invoice._pi);
    if (!pi || pi.status === 'canceled') pi = newIntent(PLATFORM, { amount: invoice.amount_due, customer: invoice.customer, description: `Invoice ${invoice.number}` });
    invoice._pi = pi.id;
    invoice.attempted = true;
    invoice.attempt_count++;
    const error = attempt(pi, objects.get(pmId), { offSession, authenticated });
    if (!error && pi.status === 'succeeded') {
      paid(invoice, pi);
      return null;
    }
    send('invoice.payment_failed', invoice);
    if (pi.status !== 'requires_action') return error;
    send('invoice.payment_action_required', invoice);
    return new StripeError(402, { type: 'card_error', code: 'invoice_payment_intent_requires_action', message: 'This payment requires additional user action before it can be completed successfully. Payment can be completed using the PaymentIntent associated with this invoice.', payment_intent: out(pi) });
  }
  function voidInvoice(invoice) {
    const customer = objects.get(invoice.customer);
    customer.balance += invoice.starting_balance - (invoice.ending_balance ?? 0);
    invoice.status = 'void';
    invoice.status_transitions.voided_at = now();
    const sub = subOf(invoice);
    if (sub?.pending_update && sub.latest_invoice === invoice.id) {
      dropPending(sub);
      send('customer.subscription.updated', sub, { pending_update: {} });
    }
  }

  route('GET /v1/invoices', 'customer subscription status limit starting_after', (ctx) => list(ctx, all('invoice', PLATFORM, (i) => (!ctx.p.customer || i.customer === ctx.p.customer) && (!ctx.p.subscription || subOf(i)?.id === ctx.p.subscription) && (!ctx.p.status || i.status === ctx.p.status))));
  route('GET /v1/invoices/:id', '', (ctx) => find('invoice', ctx.id, PLATFORM));
  route('POST /v1/invoices', 'customer subscription pending_invoice_items_behavior auto_advance metadata description', (ctx) => {
    const { p } = ctx;
    need(p, 'customer');
    const customer = customerOf(ctx);
    const sub = p.subscription ? find('subscription', p.subscription, PLATFORM, 'subscription') : null;
    if (sub && sub.customer !== customer) throw bad('The subscription does not belong to the customer.', 'subscription');
    const invoice = newInvoice(customer, sub, 'manual', { auto_advance: bool(p.auto_advance, 'auto_advance'), metadata: metadata(p.metadata), description: p.description || null });
    if ((p.pending_invoice_items_behavior ?? 'exclude') === 'include') pendingItems(customer).forEach((item) => put(invoice, item));
    return invoice;
  });
  route('DELETE /v1/invoices/:id', '', (ctx) => {
    const invoice = find('invoice', ctx.id, PLATFORM);
    if (invoice.status !== 'draft') throw refused('invoice_not_editable', 'You can only delete draft invoices.');
    for (const item of all('invoiceitem', PLATFORM, (i) => i.invoice === invoice.id)) objects.delete(item.id);
    objects.delete(invoice.id);
    const sub = subOf(invoice);
    if (sub?.latest_invoice === invoice.id) sub.latest_invoice = all('invoice', PLATFORM, (i) => subOf(i) === sub)[0]?.id ?? null;
    return { id: invoice.id, object: 'invoice', deleted: true };
  });
  route('POST /v1/invoices/:id/finalize', 'auto_advance', (ctx) => {
    const invoice = find('invoice', ctx.id, PLATFORM);
    if (invoice.status !== 'draft') throw refused('invoice_not_editable', "This invoice is already finalized, you can't re-finalize a non-draft invoice.");
    if (ctx.p.auto_advance !== undefined) invoice.auto_advance = bool(ctx.p.auto_advance, 'auto_advance');
    finalize(invoice);
    return invoice;
  });
  route('POST /v1/invoices/:id/pay', 'payment_method off_session', (ctx) => {
    const invoice = find('invoice', ctx.id, PLATFORM);
    if (invoice.status === 'draft') finalize(invoice);
    else if (invoice.status === 'paid') throw refused(undefined, 'Invoice is already paid');
    else if (invoice.status === 'void') throw refused(undefined, 'This invoice can no longer be paid.');
    if (invoice.status === 'open') {
      const card = ctx.p.payment_method ? attachedTo(objects.get(invoice.customer), ctx.p.payment_method) : null;
      const error = charge(invoice, { card, offSession: bool(ctx.p.off_session, 'off_session') });
      if (error) throw error;
    }
    return invoice;
  });
  route('POST /v1/invoices/:id/void', '', (ctx) => {
    const invoice = find('invoice', ctx.id, PLATFORM);
    if (!['open', 'uncollectible'].includes(invoice.status)) throw refused(undefined, "You can only pass in open invoices. This invoice isn't open.");
    voidInvoice(invoice);
    return invoice;
  });
  route('GET /v1/invoice_payments', 'invoice status limit starting_after', (ctx) => list(ctx, all('invoice_payment', PLATFORM, (x) => (!ctx.p.invoice || x.invoice === ctx.p.invoice) && (!ctx.p.status || x.status === ctx.p.status))));

  const pendingItems = (customer) => all('invoiceitem', PLATFORM, (i) => i.customer === customer && !i.invoice).reverse();
  route('GET /v1/invoiceitems', 'customer invoice pending limit starting_after', (ctx) => list(ctx, all('invoiceitem', PLATFORM, (i) => (!ctx.p.customer || i.customer === ctx.p.customer) && (!ctx.p.invoice || i.invoice === ctx.p.invoice) && (ctx.p.pending === undefined || !i.invoice === bool(ctx.p.pending, 'pending')))));
  route('POST /v1/invoiceitems', 'customer invoice price_data quantity metadata description', (ctx) => {
    const { p } = ctx;
    need(p, 'customer', 'price_data');
    const customer = customerOf(ctx);
    const invoice = p.invoice ? find('invoice', p.invoice, PLATFORM, 'invoice') : null;
    if (invoice && invoice.status !== 'draft') throw refused('invoice_not_editable', 'You can only add invoice items to draft invoices.', { param: 'invoice' });
    if (invoice && invoice.customer !== customer) throw bad('The invoice belongs to another customer.', 'invoice');
    const item = oneTimeItem(customer, newPrice(p.price_data, true), p.quantity === undefined ? 1 : int(p.quantity, 'quantity'), { metadata: metadata(p.metadata), ...(p.description ? { description: p.description } : {}) });
    if (invoice) put(invoice, item);
    return item;
  });
  route('DELETE /v1/invoiceitems/:id', '', (ctx) => {
    const item = find('invoiceitem', ctx.id, PLATFORM);
    const invoice = objects.get(item.invoice);
    if (invoice && invoice.status !== 'draft') throw refused('invoice_not_editable', 'You can only delete invoice items that are not attached to a finalized invoice.');
    if (invoice) {
      invoice.lines.data = invoice.lines.data.filter((l) => l.parent.invoice_item_details?.invoice_item !== item.id);
      total(invoice);
    }
    objects.delete(item.id);
    return { id: item.id, object: 'invoiceitem', deleted: true };
  });

  // ---- subscriptions -------------------------------------------------------------------------------------------------
  function addMonth(seconds) {
    const d = new Date(seconds * 1000);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 1);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
    return d.getTime() / 1000;
  }
  const newSubItem = (sub, price, quantity, start, end) => ({ id: newId('si'), object: 'subscription_item', created: now(), current_period_start: start, current_period_end: end, metadata: {}, price: out(price), quantity, subscription: sub.id });
  const dropPending = (sub) => Object.assign(sub, { pending_update: null, _next: undefined });

  route('GET /v1/subscriptions', 'customer status limit starting_after', (ctx) => {
    oneOf(ctx.p.status, ['active', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'trialing', 'paused', 'all', 'ended'], 'status');
    return list(ctx, all('subscription', PLATFORM, (s) => (!ctx.p.customer || s.customer === ctx.p.customer) && (ctx.p.status === 'all' || (ctx.p.status ? s.status === ctx.p.status : s.status !== 'canceled'))));
  });
  route('GET /v1/subscriptions/:id', '', (ctx) => find('subscription', ctx.id, PLATFORM));
  route('DELETE /v1/subscriptions/:id', 'invoice_now prorate', (ctx) => {
    const sub = find('subscription', ctx.id, PLATFORM);
    if (sub.status === 'canceled') throw new StripeError(404, { type: 'invalid_request_error', code: 'resource_missing', message: `No such subscription: '${ctx.id}'`, param: 'id' });
    if (bool(ctx.p.invoice_now, 'invoice_now') || bool(ctx.p.prorate, 'prorate')) throw bad('The local fake cancels without a last invoice only.');
    end(sub);
    return sub;
  });
  function end(sub) {
    Object.assign(sub, { status: 'canceled', canceled_at: sub.canceled_at ?? now(), ended_at: now() });
    dropPending(sub);
    send('customer.subscription.deleted', sub);
  }

  // What Stripe takes together with pending_if_incomplete on this API version (metadata only from 2026-05-27.dahlia).
  const WITH_PENDING = ['items', 'add_invoice_items', 'proration_behavior', 'payment_behavior', 'proration_date', 'trial_end', 'billing_cycle_anchor', 'expand'];
  route('POST /v1/subscriptions/:id', 'items add_invoice_items proration_behavior payment_behavior default_payment_method metadata cancel_at_period_end', ({ p, id }) => {
    const sub = find('subscription', id, PLATFORM);
    if (sub.status === 'canceled') throw refused(undefined, 'A canceled subscription can only update its cancellation_details and metadata.');
    const prorate = oneOf(p.proration_behavior, ['always_invoice', 'create_prorations', 'none'], 'proration_behavior') ?? 'create_prorations';
    const pending = oneOf(p.payment_behavior, ['allow_incomplete', 'pending_if_incomplete'], 'payment_behavior') === 'pending_if_incomplete';
    const extra = pending && Object.keys(p).filter((k) => !WITH_PENDING.includes(k));
    if (extra?.length) throw bad(`The following parameters are not supported when \`payment_behavior\` is set to \`pending_if_incomplete\`: ${extra.join(', ')}.`, extra[0]);

    const { current_period_start: start, current_period_end: finish } = sub.items.data[0];
    const next = structuredClone(sub.items.data);
    for (const [i, change] of (p.items ?? []).entries()) {
      const quantity = change.quantity === undefined ? undefined : int(change.quantity, `items[${i}][quantity]`);
      const price = change.price ? find('price', change.price, PLATFORM, `items[${i}][price]`) : null;
      if (price && !price.recurring) throw bad(`The price specified is set to \`type=one_time\` but this field only accepts prices with \`type=recurring\`.`, `items[${i}][price]`);
      const at = change.id ? next.findIndex((x) => x.id === change.id) : -1;
      if (change.id && at < 0) throw bad(`No such subscription item: '${change.id}'`, `items[${i}][id]`, 'resource_missing');
      if (bool(change.deleted, `items[${i}][deleted]`)) next.splice(at, 1);
      else if (at >= 0) Object.assign(next[at], quantity === undefined ? {} : { quantity }, price ? { price: out(price) } : {});
      else if (!price) throw bad('You must pass a price for a new item.', `items[${i}][price]`);
      else if (next.some((x) => x.price.id === price.id)) throw bad(`Cannot add multiple subscription items with the same plan: ${price.id}`, `items[${i}][price]`);
      else next.push(newSubItem(sub, price, quantity ?? 1, start, finish));
    }
    if (!next.length) throw bad('A subscription must have at least one active plan. To cancel a subscription, please use the cancel API endpoint on this subscription.', 'items');

    const before = structuredClone(sub);
    if (p.default_payment_method !== undefined) sub.default_payment_method = attachedTo(objects.get(sub.customer), p.default_payment_method);
    if (p.metadata !== undefined) sub.metadata = metadata(p.metadata, sub.metadata);
    if (p.cancel_at_period_end !== undefined) cancelLater(sub, bool(p.cancel_at_period_end, 'cancel_at_period_end'));

    // The unused days of every changed item come back and the days left of the new one are charged. A trial owes nothing.
    const items = [];
    const trialing = sub.status === 'trialing';
    const left = Math.max(0, Math.min(1, (finish - now()) / (finish - start)));
    const period = { start: now(), end: finish };
    const share = (item, sign) => item && items.push(newItem(sub.customer, { amount: sign * Math.round(item.price.unit_amount * item.quantity * left), description: `${sign < 0 ? 'Unused time on' : 'Remaining time on'} ${item.quantity} × ${productName(item.price)}`, quantity: item.quantity, period, pricing: pricing(item.price), proration: true, _item: item.id, _sub: sub.id }));
    if (!trialing && prorate !== 'none')
      for (const itemId of new Set([...sub.items.data, ...next].map((x) => x.id))) {
        const [was, is] = [sub.items.data, next].map((set) => set.find((x) => x.id === itemId));
        if (was && is && was.quantity === is.quantity && was.price.id === is.price.id) continue;
        share(was, -1);
        share(is, 1);
      }
    for (const [i, add] of (p.add_invoice_items ?? []).entries()) {
      const price = add.price ? find('price', add.price, PLATFORM, `add_invoice_items[${i}][price]`) : newPrice(add.price_data ?? {}, true);
      items.push(oneTimeItem(sub.customer, price, add.quantity === undefined ? 1 : int(add.quantity, `add_invoice_items[${i}][quantity]`), { metadata: metadata(add.metadata), _sub: sub.id }));
    }

    // Only one pending update can wait: a new one takes the place of the old one, whose invoice is void.
    if (sub.pending_update && p.items) voidInvoice(objects.get(sub.latest_invoice));
    if (prorate === 'always_invoice' && !trialing && items.length) {
      const invoice = newInvoice(sub.customer, sub, 'subscription_update', { period_start: start, period_end: finish });
      items.forEach((item) => put(invoice, item));
      finalize(invoice);
      if (invoice.status === 'open' && charge(invoice)) {
        if (pending) {
          Object.assign(sub, { _next: next, pending_update: { billing_cycle_anchor: null, expires_at: now() + 23 * 3600, subscription_items: out(next), trial_end: null, trial_from_plan: null } });
          send('customer.subscription.updated', sub, { pending_update: null });
          return sub;
        }
        sub.status = 'past_due';
      }
    }
    if (p.items) sub.items.data = next;
    const changed = Object.keys(before).filter((k) => k[0] !== '_' && JSON.stringify(before[k]) !== JSON.stringify(sub[k]));
    if (changed.length) send('customer.subscription.updated', sub, Object.fromEntries(changed.map((k) => [k, before[k]])));
    return sub;
  });
  function cancelLater(sub, yes) {
    const end = sub.items.data[0].current_period_end;
    Object.assign(sub, { cancel_at_period_end: yes, cancel_at: yes ? end : null, canceled_at: yes ? now() : null });
  }

  /** The next month starts: the cycle invoice is made and charged to the saved card. */
  function renew({ subscription }) {
    const sub = objects.get(subscription);
    if (sub?.object !== 'subscription' || sub.status === 'canceled') throw bad('No such running subscription', 'subscription');
    if (sub.pending_update) {
      voidInvoice(objects.get(sub.latest_invoice));
      send('customer.subscription.pending_update_expired', sub);
    }
    const { current_period_start: before, current_period_end: start } = sub.items.data[0];
    if (sub.cancel_at_period_end) {
      end(sub);
      return sub;
    }
    const finish = addMonth(start);
    for (const item of sub.items.data) Object.assign(item, { current_period_start: start, current_period_end: finish });
    if (sub.status === 'trialing') sub.status = 'active';
    const invoice = newInvoice(sub.customer, sub, 'subscription_cycle', { period_start: before, period_end: start });
    for (const item of sub.items.data) invoice.lines.data.push(itemLine(sub, item, start, finish));
    total(invoice);
    pendingItems(sub.customer).forEach((item) => put(invoice, item));
    finalize(invoice);
    if (invoice.status === 'open' && charge(invoice, { offSession: true })) sub.status = 'past_due';
    send('customer.subscription.updated', sub, { status: 'active' });
    return sub;
  }

  // ---- Checkout ------------------------------------------------------------------------------------------------------
  const session = (id) => {
    const s = find('checkout.session', id, PLATFORM);
    if (s.status === 'open' && s.expires_at < now()) expire(s);
    return s;
  };
  function expire(s) {
    Object.assign(s, { status: 'expired', url: null });
    send('checkout.session.expired', s);
  }
  route('POST /v1/checkout/sessions', 'mode customer client_reference_id success_url cancel_url payment_method_types payment_method_collection metadata subscription_data line_items', (ctx) => {
    const { p } = ctx;
    need(p, 'success_url', 'line_items', 'customer');
    if (p.mode !== 'subscription') throw bad('The local fake has Checkout in subscription mode only.', 'mode');
    const trialEnd = p.subscription_data?.trial_end === undefined ? null : int(p.subscription_data.trial_end, 'subscription_data[trial_end]');
    if (trialEnd !== null && trialEnd < now() + 48 * 3600) throw bad('The `trial_end` date has to be at least 2 days in the future.', 'subscription_data[trial_end]');
    const items = p.line_items.map((l, i) => {
      const price = l.price ? find('price', l.price, PLATFORM, `line_items[${i}][price]`) : newPrice(l.price_data ?? {}, true);
      if (l.price && !price.active) throw bad(`The price specified is inactive. This field only accepts active prices.`, `line_items[${i}][price]`);
      const quantity = int(l.quantity ?? '', `line_items[${i}][quantity]`);
      if (quantity < 1) throw bad('Invalid positive integer', `line_items[${i}][quantity]`, 'parameter_invalid_integer');
      return { price: price.id, quantity };
    });
    const priced = items.map((i) => ({ ...objects.get(i.price), quantity: i.quantity }));
    if (!priced.some((x) => x.recurring)) throw bad('You must provide at least one recurring price in `subscription` mode when using prices.', 'line_items');
    const due = priced.filter((x) => !x.recurring || trialEnd === null).reduce((sum, x) => sum + x.unit_amount * x.quantity, 0);
    const s = make('checkout.session', 'cs_test', PLATFORM, {
      amount_subtotal: due, amount_total: due, cancel_url: p.cancel_url || null, client_reference_id: p.client_reference_id || null, currency: 'usd', customer: customerOf(ctx), expires_at: now() + 86400, invoice: null,
      metadata: metadata(p.metadata), mode: 'subscription', payment_intent: null, payment_method_collection: p.payment_method_collection ?? 'always', payment_method_types: p.payment_method_types ?? ['card'],
      payment_status: 'unpaid', setup_intent: null, status: 'open', subscription: null, success_url: p.success_url, url: null, _items: items, _data: { metadata: metadata(p.subscription_data?.metadata), trialEnd },
    });
    s.url = `${HOSTED}/hosted/checkout/${s.id}`;
    return s;
  });
  route('GET /v1/checkout/sessions', 'customer status subscription limit starting_after', (ctx) => list(ctx, all('checkout.session', PLATFORM, (s) => session(s.id) && (!ctx.p.customer || s.customer === ctx.p.customer) && (!ctx.p.status || s.status === ctx.p.status) && (!ctx.p.subscription || s.subscription === ctx.p.subscription))));
  route('GET /v1/checkout/sessions/:id', '', (ctx) => session(ctx.id));
  route('POST /v1/checkout/sessions/:id/expire', '', (ctx) => {
    const s = session(ctx.id);
    if (s.status !== 'open') throw refused(undefined, `Only Checkout Sessions with a status in ["open"] can be expired. This Checkout Session has a status of ${s.status}.`);
    expire(s);
    return s;
  });
  /** A card given on Stripe's own page. shortcut: its 3-D Secure is taken as passed; the storefront's card form has the full step. */
  const readyCard = (card, customer) => Object.assign(paymentMethod(card, PLATFORM, customer), { _setUp: true });
  /** The merchant pays on the Checkout page. Returns the words of a decline, or null. */
  function complete(s, card) {
    if (CARDS[card].decline) return CARDS[card].decline.message;
    const pm = readyCard(card, s.customer);
    const { trialEnd } = s._data;
    const start = now();
    const finish = trialEnd ?? addMonth(start);
    const sub = make('subscription', 'sub', PLATFORM, {
      billing_cycle_anchor: finish, cancel_at: null, cancel_at_period_end: false, canceled_at: null, collection_method: 'charge_automatically', currency: 'usd', customer: s.customer, default_payment_method: pm.id, ended_at: null,
      items: listOf([]), latest_invoice: null, metadata: s._data.metadata, pending_update: null, start_date: start, status: trialEnd ? 'trialing' : 'active', trial_start: trialEnd ? start : null, trial_end: trialEnd,
    });
    const invoice = newInvoice(s.customer, sub, 'subscription_create');
    for (const { price: id, quantity } of s._items) {
      const price = objects.get(id);
      if (price.recurring) {
        const item = newSubItem(sub, price, quantity, start, finish);
        sub.items.data.push(item);
        const l = itemLine(sub, item, start, finish);
        if (trialEnd) Object.assign(l, { amount: 0, description: `Trial period for ${productName(price)}` });
        invoice.lines.data.push(l);
      } else put(invoice, oneTimeItem(s.customer, price, quantity, { _sub: sub.id }));
    }
    total(invoice);
    finalize(invoice);
    if (invoice.status === 'open') charge(invoice, { authenticated: true });
    Object.assign(s, { status: 'complete', payment_status: s.amount_total ? 'paid' : 'no_payment_required', subscription: sub.id, invoice: invoice.id, url: null });
    send('customer.subscription.created', sub);
    send('checkout.session.completed', s);
    return null;
  }

  // ---- portal --------------------------------------------------------------------------------------------------------
  route('POST /v1/billing_portal/configurations', 'business_profile features metadata default_return_url', ({ p }) => {
    need(p, 'features');
    const off = { enabled: false };
    return make('billing_portal.configuration', 'bpc', PLATFORM, { active: true, business_profile: p.business_profile ?? {}, default_return_url: p.default_return_url ?? null, is_default: false, metadata: metadata(p.metadata),
      features: { customer_update: off, invoice_history: off, payment_method_update: off, subscription_cancel: off, subscription_update: off, ...booleans(p.features) } });
  });
  route('GET /v1/billing_portal/configurations/:id', '', (ctx) => find('billing_portal.configuration', ctx.id, PLATFORM));
  route('POST /v1/billing_portal/sessions', 'customer return_url configuration', (ctx) => {
    need(ctx.p, 'customer', 'configuration');
    const s = make('billing_portal.session', 'bps', PLATFORM, { configuration: find('billing_portal.configuration', ctx.p.configuration, PLATFORM, 'configuration').id, customer: customerOf(ctx), return_url: ctx.p.return_url || null });
    s.url = `${HOSTED}/hosted/portal/${s.id}`;
    return s;
  });

  // ---- the pages a merchant sees on Stripe's site --------------------------------------------------------------------
  const alert = (words) => (words ? `<p role="alert">${html(words)}</p>` : '');
  const back = (url, text) => (url ? `<p><a href="${html(local(url))}">${html(text)}</a></p>` : '');
  pages.checkout = (id, p, posted) => {
    const s = session(id);
    const done = () => ({ go: s.success_url.replaceAll('{CHECKOUT_SESSION_ID}', s.id) });
    if (s.status === 'complete') return done();
    if (s.status !== 'open') return '<p>This checkout page has expired.</p>';
    const problem = posted && CARDS[cardName(p.card)] ? complete(s, cardName(p.card)) : null;
    if (s.status === 'complete') return done();
    const rows = s._items.map(({ price, quantity }) => ({ quantity, ...objects.get(price) })).map((x) => `<li>${x.quantity} × ${html(productName(x))} ${money(x.unit_amount)}${x.recurring ? ' a month' : ''}</li>`).join('');
    return `<ul>${rows}</ul><p>Due today: ${money(s.amount_total)}</p>${alert(problem)}${cardSelect}${button('do', 'pay', 'Subscribe')}${back(s.cancel_url, 'Go back')}`;
  };
  pages.invoice = (id, p, posted) => {
    const invoice = find('invoice', id, PLATFORM);
    let problem = null;
    if (posted && invoice.status === 'open' && CARDS[cardName(p.card)]) {
      const pm = readyCard(cardName(p.card), invoice.customer);
      problem = charge(invoice, { card: pm.id, authenticated: true })?.message;
    }
    return `<p>Invoice ${html(invoice.number ?? '')}: ${money(invoice.amount_due)}, ${invoice.status}</p>${alert(problem)}${invoice.status === 'open' ? cardSelect + button('do', 'pay', 'Pay') : ''}`;
  };
  pages.portal = (id, p, posted) => {
    const s = find('billing_portal.session', id, PLATFORM);
    const { features } = objects.get(s.configuration);
    const customer = objects.get(s.customer);
    const subs = all('subscription', PLATFORM, (x) => x.customer === customer.id && x.status !== 'canceled');
    if (posted && p.do === 'card' && CARDS[cardName(p.card)] && features.payment_method_update.enabled) {
      const before = { ...customer.invoice_settings };
      customer.invoice_settings.default_payment_method = readyCard(cardName(p.card), customer.id).id;
      send('customer.updated', customer, { invoice_settings: before });
    }
    if (posted && ['cancel', 'keep'].includes(p.do) && features.subscription_cancel.enabled)
      for (const sub of subs) {
        const was = { cancel_at_period_end: sub.cancel_at_period_end, cancel_at: sub.cancel_at };
        cancelLater(sub, p.do === 'cancel');
        send('customer.subscription.updated', sub, was);
      }
    const card = objects.get(customer.invoice_settings.default_payment_method);
    const invoices = features.invoice_history.enabled ? all('invoice', PLATFORM, (i) => i.customer === customer.id && i.hosted_invoice_url) : [];
    return `<p>${html(customer.name ?? customer.id)}${card ? `, card ${html(card.card.last4)}` : ''}</p>
      ${features.payment_method_update.enabled ? cardSelect + button('do', 'card', 'Use this card') : ''}
      ${features.subscription_cancel.enabled ? subs.map((x) => `<p>Subscription ${x.status}${x.cancel_at_period_end ? ', ends with this period' : ''}</p>`).join('') + button('do', 'cancel', 'Cancel at the end of the period') + button('do', 'keep', 'Keep the subscription') : ''}
      <ul>${invoices.map((i) => `<li><a href="${html(i.hosted_invoice_url)}">${html(i.number)} ${money(i.amount_due)} ${i.status}</a></li>`).join('')}</ul>${back(s.return_url, 'Return')}`;
  };

  return { renew };
}
