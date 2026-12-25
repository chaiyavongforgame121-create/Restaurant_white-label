// What a diner's card is charged, against a fake Supabase and a fake Stripe: the order's total, less what
// their company pays of it (place-order v12.5), and nothing when the payment row says another amount.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/stripe-create-payment-intent/index.test.ts

const [ORDER, BRANCH, USER, PAYMENT] = ['1', '2', '3', '4'].map((c) => `${c.repeat(8)}-7777-4777-8777-777777777777`);

let order: Record<string, unknown>;
let payment: Record<string, unknown>;
let charged: URLSearchParams[] = [];

function rows(table: string): unknown[] {
  switch (table) {
    case 'orders': return [order];
    case 'payments': return [payment];
    case 'customers': return [{ user_id: USER }];
    case 'branches': return [{ restaurant_id: 'r1' }];
    case 'branch_payment_accounts': return [{ stripe_account_id: 'acct_123', charges_enabled: true }];
    case 'billing_entitlements':
      return [{ restaurant_id: 'r1', plan_code: 'pro', status: 'active', entitled_through: '2999-01-01T00:00:00Z', features: { card_payment: true } }];
    default: return [];
  }
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const { hostname, pathname } = new URL(req.url);
  const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  if (pathname === '/auth/v1/user') return reply({ id: USER, aud: 'authenticated', email: 'ann@example.com' });
  if (hostname === 'api.stripe.com') {
    const sent = new URLSearchParams(await req.text());
    charged.push(sent);
    return reply({ id: 'pi_1', status: 'requires_payment_method', client_secret: 'secret', amount: Number(sent.get('amount')), currency: 'usd' });
  }
  const found = rows(pathname.split('/').at(-1)!);
  return reply((req.headers.get('accept') ?? '').includes('vnd.pgrst.object') ? found[0] : found);
}) as typeof fetch;

let handler: (req: Request) => Promise<Response>;
Object.defineProperty(Deno, 'serve', { value: (h: typeof handler) => void (handler = h) });
for (const [k, v] of Object.entries({
  SUPABASE_URL: 'http://fake.localhost',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_PUBLISHABLE_KEY: 'pk_test_fake',
})) Deno.env.set(k, v);
await import('./index.ts');

async function create(total: number, corporate_amount: number | string | null, amount: number) {
  order = {
    id: ORDER, order_number: 'A-2612-0001', branch_id: BRANCH, customer_id: 'cust', status: 'pending', total, corporate_amount,
    awaiting_payment: true, created_at: new Date().toISOString(), source: 'web', payment_plan: null,
  };
  payment = { id: PAYMENT, method: 'card', status: 'pending', amount, gateway: 'stripe', gateway_charge_id: null, gateway_metadata: { stripe_account: 'acct_123' } };
  charged = [];
  const res = await handler(new Request('http://fake.localhost/', { method: 'POST', headers: { authorization: 'Bearer diner-jwt' }, body: JSON.stringify({ order_id: ORDER }) }));
  const answer = await res.json();
  return [res.status, answer.error ?? answer.amount, charged.map((c) => c.get('amount'))];
}

const cases: [name: string, order: Parameters<typeof create>, expected: unknown[]][] = [
  ['an ordinary order: its total', [22, 0, 22], [200, 2200, ['2200']]],
  ['a company order: the diner\'s part', [22, 15, 7], [200, 700, ['700']]],
  ['the smallest card part', [18.4, '17.90', 0.5], [200, 50, ['50']]],
  ['a payment row for the whole of a company order charges nothing', [22, 15, 22], [409, 'payment_mismatch', []]],
];
for (const [name, args, expected] of cases) {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const got = JSON.stringify(await create(...args));
      if (got !== JSON.stringify(expected)) throw new Error(`expected ${JSON.stringify(expected)}\n     got ${got}`);
    },
  });
}
