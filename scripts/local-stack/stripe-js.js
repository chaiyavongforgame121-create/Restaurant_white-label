// A browser stand-in for Stripe.js: routeStripe() in stripe.mjs serves it in place of https://js.stripe.com/…/stripe.js.
// It draws a list of test cards where Stripe draws its card form, and talks to the fake Stripe on this PC only.
// For a test: select[data-stripe-card] picks a card by its value (pm_card_visa, …), and the 3-D Secure box has the
// buttons "Complete" and "Fail". Messages are in English whatever the locale is.
(() => {
  const API = 'http://127.0.0.1:54341';
  const CARDS = [
    ['pm_card_visa', 'Visa 4242, works'],
    ['pm_card_mastercard', 'Mastercard 4444, works'],
    ['pm_card_authenticationRequired', 'Visa 3184, 3-D Secure every time'],
    ['pm_card_authenticationRequiredOnSetup', 'Visa 3155, 3-D Secure once'],
    ['redirect:pm_card_authenticationRequired', "Visa 3184, 3-D Secure on the bank's page"],
    ['pm_card_chargeDeclined', 'Visa 0002, declined'],
    ['pm_card_chargeDeclinedInsufficientFunds', 'Visa 9995, insufficient funds'],
    ['pm_card_chargeDeclinedLostCard', 'Visa 9987, lost card'],
    ['pm_card_chargeDeclinedExpiredCard', 'Visa 0069, expired'],
    ['pm_card_chargeDeclinedIncorrectCvc', 'Visa 0127, wrong security code'],
    ['pm_card_chargeDeclinedProcessingError', 'Visa 0119, processing error'],
  ];
  const integration = (message) => Object.assign(new Error(message), { name: 'IntegrationError' });
  const kindOf = (secret) => (String(secret).startsWith('seti_') ? 'setup' : 'payment');

  function Stripe(key, options = {}) {
    if (typeof key !== 'string' || !/^pk_test_/.test(key)) throw integration(`The local fake takes a pk_test_ key only. You provided: ${String(key).slice(0, 8)}`);
    const account = options.stripeAccount;

    async function call(method, path, params = {}) {
      const body = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined));
      const url = `${API}/v1/${path}${method === 'GET' && body.size ? `?${body}` : ''}`;
      try {
        const res = await fetch(url, { method, headers: { authorization: `Bearer ${key}`, ...(account ? { 'stripe-account': account } : {}) }, ...(method === 'GET' ? {} : { body }) });
        const json = await res.json();
        return res.ok ? { ok: json } : { error: json.error };
      } catch {
        return { error: { type: 'api_connection_error', message: 'We are experiencing issues connecting to our payments provider. You have not been charged. Please check your internet connection and try again.' } };
      }
    }
    const answer = (kind, r) => (r.error ? { error: r.error } : { [`${kind}Intent`]: r.ok });
    const intentPath = (secret) => `${kindOf(secret)}_intents/${String(secret).split('_secret_')[0]}`;
    const retrieve = async (secret) => answer(kindOf(secret), await call('GET', intentPath(secret), { client_secret: secret }));

    function threeDSecure(intent) {
      return new Promise((resolve) => {
        const box = document.createElement('div');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-label', '3-D Secure');
        box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-content:center;gap:12px;background:rgba(0,0,0,.6);pointer-events:auto';
        const panel = document.createElement('div');
        panel.style.cssText = 'background:#fff;color:#111;padding:24px;border-radius:12px;font:16px system-ui';
        panel.innerHTML = '<p style="margin:0 0 12px">3-D Secure (local fake of Stripe)</p>';
        for (const [text, result] of [['Complete', 'succeed'], ['Fail', 'fail']]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = text;
          b.style.cssText = 'min-height:44px;padding:0 16px;margin-right:8px;border:1px solid #111;border-radius:8px;background:#fff;color:#111';
          b.onclick = async () => {
            box.remove();
            resolve(await call('POST', '3ds2/authenticate', { intent: intent.id, client_secret: intent.client_secret, result }));
          };
          panel.append(b);
        }
        box.append(panel);
        document.body.append(box);
        panel.querySelector('button').focus();
      });
    }

    async function confirm(kind, { elements, clientSecret, confirmParams = {}, redirect = 'always' }) {
      const state = elements && elements._state;
      if (!state) throw integration(`stripe.confirm${kind === 'setup' ? 'Setup' : 'Payment'}(): elements should have a mounted Payment Element.`);
      const secret = clientSecret || state.options.clientSecret;
      if (!secret) throw integration('The client_secret is missing: pass clientSecret, or create Elements with it.');
      if (!confirmParams.return_url && redirect !== 'if_required') throw integration('You must provide a `confirmParams.return_url` when `redirect` is not "if_required".');
      if (state.options.mode && !state.submitted) throw integration('elements.submit() must be called before stripe.confirmPayment().');
      if (!state.element || !state.element._node) throw integration('Invalid value for elements: it should have a mounted Payment Element.');
      if (!state.options.mode) {
        const checked = state.check();
        if (checked.error) return checked;
      }
      if (state.options.mode === 'payment') {
        const r = await retrieve(secret);
        if (r.error) return r;
        const difference = mismatch(state.options, r.paymentIntent);
        if (difference) return { error: { type: 'invalid_request_error', message: `The ${difference} on the PaymentIntent does not match the ${difference} Elements was created with.` } };
      }
      state.submitted = false;
      const [, away, card] = /^(redirect:)?(.*)$/.exec(state.card);
      let r = await call('POST', `${intentPath(secret)}/confirm`, { client_secret: secret, payment_method: card, return_url: confirmParams.return_url, use_stripe_sdk: away ? undefined : 'true' });
      const next = r.ok && r.ok.status === 'requires_action' && r.ok.next_action;
      if (next && next.type === 'redirect_to_url') {
        location.assign(next.redirect_to_url.url);
        return new Promise(() => {});
      }
      if (next) r = await threeDSecure(r.ok);
      if (r.error || redirect === 'if_required') return answer(kind, r);
      const to = new URL(confirmParams.return_url);
      for (const [k, v] of [[`${kind}_intent`, r.ok.id], [`${kind}_intent_client_secret`, r.ok.client_secret], ['redirect_status', 'succeeded']]) to.searchParams.set(k, v);
      location.assign(to.href);
      return new Promise(() => {});
    }
    /** What Stripe refuses to confirm: a form made for another payment than the intent. */
    function mismatch(o, intent) {
      const wanted = { amount: o.amount, currency: o.currency, 'capture method': o.captureMethod || 'automatic', 'setup future usage': o.setupFutureUsage || null, 'payment method types': (o.paymentMethodTypes || ['card']).join() };
      const has = { amount: intent.amount, currency: intent.currency, 'capture method': intent.capture_method, 'setup future usage': intent.setup_future_usage, 'payment method types': intent.payment_method_types.join() };
      return Object.keys(wanted).find((k) => wanted[k] !== has[k]);
    }

    function elements(given = {}) {
      if (given.clientSecret && given.mode) throw integration('Pass either clientSecret or mode to stripe.elements(), not both.');
      if (given.clientSecret && !/^(pi|seti)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/.test(given.clientSecret)) throw integration('Invalid value for stripe.elements(): clientSecret should be of the form ${id}_secret_${secret}.');
      if (!given.clientSecret) checkMode(given);
      const state = {
        options: { ...given }, element: null, card: '', submitted: false,
        check: () => (state.card ? {} : { error: { type: 'validation_error', code: 'incomplete_number', message: 'Your card number is incomplete.' } }),
      };
      return {
        _state: state,
        create(type, elementOptions) {
          if (type !== 'payment') throw integration(`The local fake has the Payment Element only, not '${type}'.`);
          if (state.element) throw integration("Can only create one Element of type payment through a single instance of Elements. Use getElement('payment') instead.");
          return (state.element = paymentElement(state, elementOptions));
        },
        getElement: () => state.element,
        update(next) {
          if (next.clientSecret !== undefined && next.clientSecret !== state.options.clientSecret) throw integration('elements.update(): clientSecret cannot be changed.');
          const options = { ...state.options, ...next };
          if (!options.clientSecret) checkMode(options);
          state.options = options;
          state.submitted = false;
        },
        async submit() {
          const checked = state.check();
          state.submitted = !checked.error;
          if (state.element) state.element._showError(checked.error);
          return checked.error ? checked : { selectedPaymentMethod: 'card' };
        },
        fetchUpdates: async () => ({}),
      };
    }
    function checkMode({ mode, amount, currency }) {
      if (!['payment', 'setup'].includes(mode)) throw integration("stripe.elements(): expected clientSecret, or mode 'payment' or 'setup'.");
      if (!currency && mode === 'payment') throw integration('stripe.elements(): currency is required.');
      if (mode === 'payment' && (!Number.isInteger(amount) || amount <= 0)) throw integration('stripe.elements(): amount must be a positive whole number of cents.');
    }

    function paymentElement(state) {
      const listeners = {};
      const fire = (event, detail) => (listeners[event] || []).slice().forEach((fn) => fn({ elementType: 'payment', ...detail }));
      const changed = () => fire('change', { empty: !state.card, complete: Boolean(state.card), collapsed: false, value: { type: 'card' } });
      const element = {
        _node: null,
        _showError(error) {
          const line = element._node && element._node.querySelector('[role=alert]');
          if (line) line.textContent = error ? error.message : '';
        },
        mount(target) {
          const node = typeof target === 'string' ? document.querySelector(target) : target;
          if (!node) throw integration('The selector you specified applies to no DOM elements that are currently on the page.');
          if (element._node === node) return;
          element._node = node;
          void draw(node);
        },
        unmount() {
          if (element._node) element._node.replaceChildren();
          element._node = null;
        },
        destroy() {
          element.unmount();
          if (state.element === element) state.element = null;
        },
        update() {},
        collapse() {},
        blur() {},
        focus: () => element._node && element._node.querySelector('select') && element._node.querySelector('select').focus(),
        on(event, fn) {
          (listeners[event] = listeners[event] || []).push(fn);
          return element;
        },
        off(event, fn) {
          listeners[event] = fn ? (listeners[event] || []).filter((x) => x !== fn) : [];
          return element;
        },
        once(event, fn) {
          const one = (e) => (element.off(event, one), fn(e));
          return element.on(event, one);
        },
      };
      async function draw(node) {
        const { clientSecret, customerSessionClientSecret } = state.options;
        const r = await call('GET', 'elements/sessions', { client_secret: clientSecret, customer_session_client_secret: customerSessionClientSecret });
        if (element._node !== node) return;
        const over = r.ok && r.ok.intent && ['succeeded', 'canceled', 'requires_capture', 'processing'].includes(r.ok.intent.status);
        if (r.error || over) return fire('loaderror', { error: r.error || { type: 'invalid_request_error', code: `${kindOf(clientSecret)}_intent_unexpected_state`, message: `The intent is in a terminal state and cannot be used to initialize Elements.` } });
        const box = document.createElement('div');
        box.style.cssText = 'border:1px dashed #888;border-radius:14px;padding:12px;font:16px system-ui';
        const label = document.createElement('label');
        label.textContent = 'Test card (local fake of Stripe) ';
        const select = document.createElement('select');
        select.dataset.stripeCard = '';
        select.style.cssText = 'display:block;width:100%;min-height:44px;margin-top:6px;background:#fff;color:#111';
        select.add(new Option('Choose a card', ''));
        // The buyer's saved cards come first and the newest is chosen, as in Stripe's own form.
        for (const pm of r.ok.saved) select.add(new Option(`Saved ${pm.card.brand} ${pm.card.last4}`, pm.id));
        for (const [value, text] of CARDS) select.add(new Option(text, value));
        state.card = select.value = r.ok.saved[0] ? r.ok.saved[0].id : '';
        select.onchange = () => {
          state.card = select.value;
          state.submitted = false;
          element._showError();
          changed();
        };
        const line = document.createElement('p');
        line.setAttribute('role', 'alert');
        line.style.cssText = 'margin:6px 0 0;color:#b00020';
        label.append(select);
        box.append(label, line);
        node.replaceChildren(box);
        fire('ready');
        changed();
      }
      return element;
    }

    const missing = (name) => () => {
      throw integration(`The local fake has no stripe.${name}(): this app does not use it.`);
    };
    return {
      elements,
      confirmPayment: (o) => confirm('payment', o),
      confirmSetup: (o) => confirm('setup', o),
      retrievePaymentIntent: retrieve,
      retrieveSetupIntent: retrieve,
      async handleNextAction({ clientSecret }) {
        const r = await retrieve(clientSecret);
        const kind = kindOf(clientSecret);
        const intent = r[`${kind}Intent`];
        if (r.error) return r;
        if (intent.status !== 'requires_action') return { error: { type: 'invalid_request_error', code: `${kind}_intent_unexpected_state`, message: `handleNextAction: The ${kind === 'setup' ? 'SetupIntent' : 'PaymentIntent'} supplied is not in the requires_action state.` } };
        return answer(kind, await threeDSecure(intent));
      },
      // @stripe/react-stripe-js looks for these before it accepts the object.
      createToken: missing('createToken'),
      createPaymentMethod: missing('createPaymentMethod'),
      confirmCardPayment: missing('confirmCardPayment'),
      registerAppInfo() {},
      _registerWrapper() {},
    };
  }
  Stripe.version = 'dahlia';
  window.Stripe = Stripe;
})();
