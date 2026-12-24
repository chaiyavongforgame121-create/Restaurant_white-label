// insights-report (docs/phase2/wave4-insights.md §4): writes the text of the AI analyst's reports. The
// figures are already computed and stored by SQL (20261223140000_ai_analyst.sql); this only gets words
// around placeholders from Claude, checks them, and hands them to insights_complete.
//
//   POST {action: 'tick'}  (+ x-worker-secret when NOTIFY_WORKER_SECRET is set, else 403 forbidden) from
//                     private.insights_tick (pg_cron, every 5 minutes, only when a report is waiting)
//                     → 202 {accepted: true}, the work goes on in the background.
//   POST {report_id}  Bearer <user token>, "Ask again" → 200 {status, numbers_reason?}. Browsers append
//                     FUNCTION_REGION_QUERY. insights_ask_again runs as the caller: PostgREST checks the
//                     token, the SQL checks reports.view, the feature and the monthly caps. Any other token
//                     (forged, expired, the anon key) is refused there, before the AI.
//   Errors: 400 report_id_required, 401 auth_required, 403 not_authorized | feature_not_entitled,
//   404 not_found, 409 not_ready, 422 thin_data, 429 regen_cap | ai_cap, 500 failed.
//
// THE OPEN TICK. Until the owner sets NOTIFY_WORKER_SECRET anyone may send it, as group-orders' submit_due.
// It names no report, answers no data and creates no work: only the cron makes reports due. Calling it more
// often adds no AI call: insights_claim takes rows with skip locked, so two runs never get the same report,
// and a report is taken at most 3 times, 10 minutes apart, with at most 2 AI calls each time.
//
// Without ANTHROPIC_API_KEY the report gets a sample text (ai_mode 'stub', cost 0).
//
// A run cut short is safe: the report stays 'generating' and the tick claims it again after 10 minutes,
// at most 3 times.
// shortcut: AI calls count toward the monthly caps when their report completes, so runs side by side can pass
// a cap by the reports in hand and a run cut short at 150 s is not counted; count each call as it is made
// when cut-off runs show up in the logs.
//
// DEPLOYMENT: after 20261223140000 is applied. Uploads insights-report/index.ts, insights-report/report-logic.ts
// and _shared/entitlements.ts (no other _shared file). Deploy WITH --no-verify-jwt, as group-orders: the tick
// sends no token. Its URL comes from private.app_settings notify_worker_url, its secret from
// notify_worker_secret. notify-catalog-insights.ts belongs to notify-worker's deploy, not this one.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { featureNotEntitledBody } from '../_shared/entitlements.ts';
import {
  ANTHROPIC_URL,
  ANTHROPIC_VERSION,
  type AnthropicAnswer,
  askAgainError,
  type InsightPayload,
  type ReportResult,
  runReport,
  sameSecret,
} from './report-logic.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY');
const WORKER_SECRET = Deno.env.get('NOTIFY_WORKER_SECRET') ?? '';
// No new claim after this: the Free plan stops a function at 150 s.
const CLAIM_MS = 100_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  const body = (await req.json().catch(() => null)) as { action?: unknown; report_id?: unknown } | null;
  if (body?.action === 'tick') {
    if (WORKER_SECRET && !sameSecret(req.headers.get('x-worker-secret') ?? '', WORKER_SECRET)) {
      return json(403, { error: 'forbidden' });
    }
    const work = runBatches();
    // pg_net gives up after 5 s.
    const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
    if (edge) edge.waitUntil(work);
    else await work;
    return json(202, { accepted: true });
  }

  const token = /^bearer\s+(.+)$/i.exec(req.headers.get('Authorization') ?? '')?.[1]?.trim();
  if (!token) return json(401, { error: 'auth_required' });
  const reportId = body?.report_id;
  if (typeof reportId !== 'string' || !UUID_RE.test(reportId)) return json(400, { error: 'report_id_required' });
  try {
    return await askAgain(token, reportId);
  } catch (err) {
    console.error(`insights-report ${reportId} ask again failed`, message(err));
    return json(500, { error: 'failed' });
  }
});

async function askAgain(token: string, reportId: string): Promise<Response> {
  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error, status } = await userClient.rpc('insights_ask_again', { p_report_id: reportId });
  if (error) {
    const answer = askAgainError(error, status);
    if (answer.status === 500) console.error('insights-report: insights_ask_again failed', error.code, error.message);
    if (answer.error === 'feature_off') return json(answer.status, featureNotEntitledBody('ai_analyst'));
    return json(answer.status, { error: answer.error });
  }
  const result = await finish(data as InsightPayload);
  return json(200, { status: result.status, numbers_reason: result.numbers_reason });
}

async function runBatches(): Promise<void> {
  const stopAt = Date.now() + CLAIM_MS;
  while (Date.now() < stopAt) {
    const { data, error } = await admin.rpc('insights_claim', { p_limit: 3 });
    if (error) {
      console.error('insights-report: insights_claim failed', error.message);
      return;
    }
    const payloads = Array.isArray(data) ? (data as InsightPayload[]) : [];
    if (!payloads.length) return;
    // Together, so a slow answer does not push the others past the 150 s limit.
    await Promise.all(
      payloads.map((p) => finish(p).catch((err) => console.error(`insights-report ${p.report_id} failed`, message(err)))),
    );
  }
}

async function finish(payload: InsightPayload): Promise<ReportResult> {
  const result = await runReport(payload, ANTHROPIC_API_KEY ? callAnthropic : null);
  const { data, error } = await admin.rpc('insights_complete', { p_report_id: payload.report_id, p_result: result });
  if (error) throw new Error(`insights_complete: ${error.message}`);
  // Never the prompt or the answer.
  console.log(`insights-report ${payload.report_id} ${result.status} ${result.numbers_reason ?? result.ai_mode}`);
  const stored = data as { ok?: boolean; error?: string } | null;
  if (stored?.ok !== true) console.error(`insights-report ${payload.report_id} not stored`, stored?.error);
  return result;
}

async function callAnthropic(body: unknown): Promise<AnthropicAnswer> {
  try {
    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY!,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const answer = await res.json().catch(() => null);
    if (!res.ok) console.error('insights-report: Anthropic answered', res.status, answer?.error?.type);
    return { status: res.status, body: answer };
  } catch (err) {
    console.error('insights-report: Anthropic call failed', message(err));
    return { status: null, body: null };
  }
}
