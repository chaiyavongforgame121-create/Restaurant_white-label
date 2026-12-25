// Which page a payment link leads back to: the real handler against a fake PostgREST.
// Run with an isolated config (an in-repo deno run writes `workspaces` into package.json):
//   deno test --allow-env --allow-read --config <scratch>/deno.json supabase/functions/pay-link/pay-link.test.ts
// No network: every request the handler makes is answered by `answer` below.

const INVOICE = '55555555-5555-4555-8555-555555555555';
const VIEW_TOKEN = 'ab'.repeat(32);
const LINK_MADE = '2027-02-01T13:00:00+00:00';

type Json = Record<string, unknown>;
/** What each table answers; an Error is a failed read. */
let tables: Record<string, unknown> = {};
let audit: URL | null = null;

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const name = url.pathname.slice('/rest/v1/'.length);
  if (url.hostname !== 'fake.localhost' || req.method !== 'GET' || !(name in tables)) throw new Error(`unexpected ${req.method} ${req.url}`);
  if (name === 'audit_logs') audit = url;
  const data = tables[name];
  return Promise.resolve(data instanceof Error ? reply(500, { code: 'XX000', message: data.message }) : reply(200, data));
}

let handler!: (req: Request) => Promise<Response>;
Object.defineProperty(Deno, 'serve', { value: (h: typeof handler) => void (handler = h) });
globalThis.fetch = answer as typeof fetch;
Deno.env.set('SUPABASE_URL', 'http://fake.localhost');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
await import('./index.ts');

/** The page's subject for a paid link of a company invoice. */
async function subject(more: Json): Promise<unknown> {
  audit = null;
  tables = {
    pay_links: {
      id: 'l', branch_id: 'b', purpose: 'installment', installment_id: 'i', order_id: null, amount: 12.5, capture_method: 'automatic',
      payer_user_id: null, payer_name: 'Acme', payer_email: null, payment_id: 'p', expires_at: '2027-02-02T13:00:00+00:00',
      used_at: LINK_MADE, cancelled_at: null, created_at: LINK_MADE,
    },
    // needsSavedCard reads nothing: this schedule has no payer account.
    payment_installments: {
      kind: 'charge', due_at: LINK_MADE, schedule_id: 's',
      payment_schedules: { order_id: null, payer_user_id: null, saved_payment_method_id: null, policy: null, feature: 'corporate', subject_id: INVOICE },
    },
    branches: { name: 'Main', slug: 'main', public_slug: null, settings: {}, restaurants: { name: 'Demo', slug: 'demo' } },
    corporate_invoices: { view_token: VIEW_TOKEN },
    audit_logs: [],
    ...more,
  };
  const log = console.error;
  console.error = () => {};
  try {
    const res = await handler(new Request('http://fake.localhost/pay-link', { method: 'POST', body: JSON.stringify({ action: 'view', token: 'c'.repeat(43) }) }));
    const body = await res.json();
    if (res.status !== 200 || body.status !== 'paid') throw new Error(`the page did not render: ${res.status} ${JSON.stringify(body)}`);
    return body.subject;
  } finally {
    console.error = log;
  }
}
function same(actual: unknown, expected: unknown) {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`expected ${b}\n     got ${a}`);
}

Deno.test({
  name: 'a company invoice: back to its page, never through a payment link older than its "New invoice link"',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    same(await subject({}), { feature: 'corporate', id: VIEW_TOKEN });
    same(
      ['entity_type', 'entity_id', 'action', 'created_at'].map((k) => audit?.searchParams.get(k)),
      ['eq.corporate_invoice', `eq.${INVOICE}`, 'eq.corporate.new_link', `gt.${LINK_MADE}`],
    );
    same(await subject({ audit_logs: [{ id: 'a' }] }), null);
    // Not known: not handed out, and the page still renders.
    same(await subject({ audit_logs: new Error('down') }), null);
    same(await subject({ corporate_invoices: new Error('down') }), null);
  },
});
