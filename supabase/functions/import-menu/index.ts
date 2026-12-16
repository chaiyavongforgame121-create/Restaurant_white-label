// import-menu v2 (docs/phase2/wave2-ai-import-signage.md §3.5–§3.10). Reads a restaurant menu with
// Claude one unit at a time (a photo, two PDF pages, a block of sheet rows, a chunk of the merchant's
// own website) and keeps the validated draft on the unit row. It never writes menu rows: the merchant
// reviews the draft in the admin and commits it with import_menu_batch (one transaction, undoable).
//
//   POST {action:'start', branch_id, job_id, source}  → {job_id, units, used, cap, resets_at}
//   POST {action:'extract', job_id, unit}             → {unit, status, result?, error?, retryable?, units}
//
// Every action: Bearer (401 auth_required); menu.manage at the branch (403 not_authorized);
// ANTHROPIC_API_KEY set (503 anthropic_not_configured); ai_menu_import granted (403
// feature_not_entitled). Caps: 30 billed jobs per branch per UTC month (menu_import_usage; checked at
// start and again by extract until the job's first billed call, 429 import_cap_reached), 20 starts
// per branch per hour, ≤ 30 units per job, ≤ 2 attempts per unit. Every billed call stores model,
// tokens and cost_usd on its unit (the cost log, §3.9).
//
// Deploy with import-menu/index.ts, import-menu/extract.ts and _shared/entitlements.ts.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import {
  edgeHasFeature,
  featureNotEntitledBody,
  loadEntitlements,
} from '../_shared/entitlements.ts';
import {
  ANTHROPIC_TIMEOUT_MS,
  ANTHROPIC_URL,
  ANTHROPIC_VERSION,
  buildRequest,
  chunkText,
  checkUrl,
  htmlToText,
  isPrivateIp,
  isUuid,
  jwtSub,
  MAX_UNITS,
  MODEL,
  outcomeOf,
  parseStartSource,
  parseUnitSource,
  PDF_MAX_BYTES,
  pdfFollowUps,
  pdfSplit,
  PHOTO_MAX_BYTES,
  SITE_CHUNK_CHARS,
  SITE_HTML_MAX_BYTES,
  SITE_MAX_REDIRECTS,
  SITE_MAX_UNITS,
  SITE_MIN_TEXT,
  SITE_TIMEOUT_MS,
  startUnits,
  type StartSource,
  type UnitSource,
  unitContent,
  usageOf,
} from './extract.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY');
const BUCKET = 'branch-assets';
const DAY_MS = 24 * 60 * 60 * 1000;

type Body = Record<string, unknown>;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return cors(new Response('ok'));
  if (req.method !== 'POST') return cors(json({ error: 'method_not_allowed' }, 405));

  let body: Body;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Body;
  } catch {
    return cors(json({ error: 'invalid_body' }, 400));
  }

  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return cors(json({ error: 'auth_required' }, 401));

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  try {
    if (body.action === 'start') return cors(await start(auth, admin, body));
    if (body.action === 'extract') return cors(await extract(auth, admin, body));
    return cors(json({ error: 'invalid_body' }, 400));
  } catch (err) {
    console.error('import-menu: unexpected', err instanceof Error ? err.message : err);
    return cors(json({ error: 'server_error' }, 500));
  }
});

/**
 * The checks every action makes. Capability and entitlements are read together (one round trip
 * less) and answered in the spec's order. Null when the caller may go on.
 */
async function gate(auth: string, admin: SupabaseClient, branchId: string): Promise<Response | null> {
  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false },
    global: { headers: { Authorization: auth } },
  });
  const [allowed, ent] = await Promise.all([
    hasCapability(userClient, branchId, 'menu.manage'),
    loadEntitlements(admin, { branchId }),
  ]);
  if (!allowed) return json({ error: 'not_authorized' }, 403);
  if (!ANTHROPIC_API_KEY) {
    console.error('import-menu: ANTHROPIC_API_KEY is not set; set it with `supabase secrets set ANTHROPIC_API_KEY=...`');
    return json({ error: 'anthropic_not_configured' }, 503);
  }
  if (!edgeHasFeature(ent, 'ai_menu_import')) return json(featureNotEntitledBody('ai_menu_import'), 403);
  return null;
}

// ---------------------------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------------------------

async function start(auth: string, admin: SupabaseClient, body: Body): Promise<Response> {
  const branchId = body.branch_id;
  const jobId = body.job_id;
  if (!isUuid(branchId) || !isUuid(jobId)) return json({ error: 'invalid_body' }, 400);

  const denied = await gate(auth, admin, branchId);
  if (denied) return denied;
  // After gate: my_capabilities ran with this token, so PostgREST has verified its signature.
  const createdBy = jwtSub(auth);
  if (!createdBy) return json({ error: 'auth_required' }, 401);

  const parsed = parseStartSource(body.source, branchId, jobId);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const source = parsed.source;

  const { data: usage, error: usageError } = await admin.rpc('menu_import_usage', { p_branch_id: branchId });
  if (usageError || !usage || typeof usage !== 'object') {
    console.error('import-menu: menu_import_usage failed', usageError?.message);
    return json({ error: 'server_error' }, 500);
  }
  const { used, cap, resets_at } = usage as { used: number; cap: number; resets_at: string };
  if (Number(used) >= Number(cap)) return json({ error: 'import_cap_reached', used, cap, resets_at }, 429);

  const { data: rl } = await admin.rpc('check_rate_limit', {
    p_bucket_key: `import:branch:${branchId}`,
    p_max_count: 20,
    p_window_seconds: 3600,
  });
  if (rl && !(rl as { allowed: boolean }).allowed) {
    return json({ error: 'rate_limited', retry_after_seconds: 3600 }, 429);
  }

  let units: UnitSource[];
  if (source.kind === 'url') {
    const site = await readSite(source.url);
    if ('error' in site) return json({ error: site.error }, site.status);
    if (site.kind === 'pdf') {
      const path = `imports/${branchId}/${jobId}/site.pdf`;
      const { error } = await admin.storage.from(BUCKET).upload(path, site.bytes, {
        contentType: 'application/pdf',
        upsert: true,
      });
      if (error) {
        console.error('import-menu: site.pdf upload failed', error.message);
        return json({ error: 'server_error' }, 500);
      }
      units = startUnits({ kind: 'pdf', path });
    } else {
      // shortcut: a site with more than 5 chunks (200K characters) is read from the top only; let
      // the merchant pick pages if real menus run longer.
      units = chunkText(site.text, SITE_CHUNK_CHARS)
        .slice(0, SITE_MAX_UNITS)
        .map((text) => ({ kind: 'text', text, label: source.url.hostname }));
    }
  } else {
    if (source.kind !== 'rows') {
      const problem = await storedFilesProblem(admin, branchId, jobId, source);
      if (problem) return problem;
    }
    units = startUnits(source);
  }

  const { error: jobError } = await admin.from('menu_import_jobs').insert({
    id: jobId,
    branch_id: branchId,
    created_by: createdBy,
    source_kind: source.kind,
  });
  if (jobError) {
    if (jobError.code === '23505') return json({ error: 'job_exists' }, 409);
    console.error('import-menu: job insert failed', jobError.message);
    return json({ error: 'server_error' }, 500);
  }
  const { error: unitsError } = await admin
    .from('menu_import_units')
    .insert(units.map((s, idx) => ({ job_id: jobId, idx, source: s })));
  if (unitsError) {
    console.error('import-menu: units insert failed', unitsError.message);
    await admin.from('menu_import_jobs').delete().eq('id', jobId);
    return json({ error: 'server_error' }, 500);
  }

  inBackground(sweep(admin));
  return json({ job_id: jobId, units: units.length, used, cap, resets_at });
}

/** The uploaded files exist under the job's folder and are within their size limit. */
async function storedFilesProblem(
  admin: SupabaseClient,
  branchId: string,
  jobId: string,
  source: Extract<StartSource, { kind: 'photos' | 'pdf' }>,
): Promise<Response | null> {
  const folder = `imports/${branchId}/${jobId}`;
  const { data, error } = await admin.storage.from(BUCKET).list(folder, { limit: 100 });
  if (error || !data) {
    console.error('import-menu: storage list failed', error?.message);
    return json({ error: 'server_error' }, 500);
  }
  const sizes = new Map(data.map((f) => [`${folder}/${f.name}`, Number(f.metadata?.size)]));
  const paths = source.kind === 'photos' ? source.paths : [source.path];
  const max = source.kind === 'photos' ? PHOTO_MAX_BYTES : PDF_MAX_BYTES;
  for (const path of paths) {
    const size = sizes.get(path);
    if (size === undefined) return json({ error: 'bad_paths' }, 400);
    if (!(size <= max)) return json({ error: 'file_too_large' }, 400);
  }
  return null;
}

type SiteRead =
  | { kind: 'text'; text: string }
  | { kind: 'pdf'; bytes: Uint8Array }
  | { error: string; status: number };

/**
 * The merchant's own website: every hop re-checked (URL rules and resolved addresses), 8 s for the
 * whole read, at most 2 MB of HTML or a 10 MB PDF.
 */
async function readSite(start: URL): Promise<SiteRead> {
  const unreachable = { error: 'url_unreachable', status: 422 };
  const signal = AbortSignal.timeout(SITE_TIMEOUT_MS);
  let url = start;
  try {
    for (let hop = 0; hop <= SITE_MAX_REDIRECTS; hop++) {
      if (!(await resolvesPublic(url.hostname))) return { error: 'url_not_allowed', status: 400 };
      const res = await fetch(url, {
        redirect: 'manual',
        signal,
        headers: {
          accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5',
          'user-agent': 'Mozilla/5.0 (compatible; FavorNomsMenuImport/2.0)',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        const location = res.headers.get('location');
        if (!location) return unreachable;
        const next = checkUrl(new URL(location, url).href);
        if (!next) return { error: 'url_not_allowed', status: 400 };
        url = next;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        return unreachable;
      }
      const type = (res.headers.get('content-type') ?? '').toLowerCase();
      const looksText = /html|text\/|xml/.test(type);
      const { bytes, over } = await readCapped(res, looksText ? SITE_HTML_MAX_BYTES : PDF_MAX_BYTES);
      const isPdf = type.includes('application/pdf') || new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-';
      if (isPdf) return over ? { error: 'file_too_large', status: 400 } : { kind: 'pdf', bytes };
      if (!looksText && type) return { error: 'url_no_menu', status: 422 };
      // An HTML page over 2 MB is read from the top: the menu text rarely sits past that.
      const text = htmlToText(decode(bytes, type));
      if (text.length < SITE_MIN_TEXT) return { error: 'url_no_menu', status: 422 };
      return { kind: 'text', text };
    }
    return unreachable;
  } catch (err) {
    console.error('import-menu: site fetch failed', err instanceof Error ? err.message : err);
    return unreachable;
  }
}

/**
 * No A or AAAA record of the host may be private. shortcut: DNS rebinding between this check and the
 * fetch is not covered, and without Deno.resolveDns only the URL rules apply (risk 5); the function
 * has no private network of ours to reach and only hands text to the model.
 */
async function resolvesPublic(host: string): Promise<boolean> {
  if (host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return true; // a literal, checked by checkUrl
  if (typeof Deno.resolveDns !== 'function') return true;
  const answers = await Promise.allSettled([Deno.resolveDns(host, 'A'), Deno.resolveDns(host, 'AAAA')]);
  return !answers.some((a) => a.status === 'fulfilled' && a.value.some((ip) => isPrivateIp(ip)));
}

async function readCapped(res: Response, max: number): Promise<{ bytes: Uint8Array; over: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), over: false };
  const parts: Uint8Array[] = [];
  let size = 0;
  let over = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > max) {
      parts.push(value.subarray(0, max - size));
      size = max;
      over = true;
      await reader.cancel();
      break;
    }
    parts.push(value);
    size += value.length;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return { bytes, over };
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

// ---------------------------------------------------------------------------------------------
// extract
// ---------------------------------------------------------------------------------------------

async function extract(auth: string, admin: SupabaseClient, body: Body): Promise<Response> {
  const jobId = body.job_id;
  const idx = body.unit;
  if (!isUuid(jobId) || typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= MAX_UNITS) {
    return json({ error: 'invalid_body' }, 400);
  }

  const { data: job, error: jobError } = await admin
    .from('menu_import_jobs')
    .select('id, branch_id, status, source_kind')
    .eq('id', jobId)
    .maybeSingle();
  if (jobError) {
    console.error('import-menu: job read failed', jobError.message);
    return json({ error: 'server_error' }, 500);
  }
  if (!job) return json({ error: 'job_not_found' }, 404);

  const [denied, { data: billed, error: billedError }] = await Promise.all([
    gate(auth, admin, job.branch_id as string),
    admin.from('menu_import_units').select('idx').eq('job_id', jobId).not('input_tokens', 'is', null).limit(1),
  ]);
  if (denied) return denied;
  if (job.status !== 'open') return json({ error: 'import_closed' }, 409);
  // The cap counts billed jobs and a job is billed by its first call, so it is checked again until
  // then: else a branch at 29 of 30 could start many jobs and read them all afterwards.
  if (billedError) {
    console.error('import-menu: billed read failed', billedError.message);
    return json({ error: 'server_error' }, 500);
  }
  if (!billed?.length) {
    const { data: usage, error: usageError } = await admin.rpc('menu_import_usage', { p_branch_id: job.branch_id });
    if (usageError || !usage || typeof usage !== 'object') {
      console.error('import-menu: menu_import_usage failed', usageError?.message);
      return json({ error: 'server_error' }, 500);
    }
    const { used, cap, resets_at } = usage as { used: number; cap: number; resets_at: string };
    if (Number(used) >= Number(cap)) return json({ error: 'import_cap_reached', used, cap, resets_at }, 429);
  }

  const { data: claimed, error: claimError } = await admin.rpc('menu_import_claim_unit', {
    p_job_id: jobId,
    p_idx: idx,
  });
  if (claimError) {
    // The RPC raises its code as the message.
    if (claimError.message === 'unit_not_pending') return json({ error: 'unit_not_pending' }, 409);
    console.error('import-menu: claim failed', claimError.message);
    return json({ error: 'server_error' }, 500);
  }
  const unitFilter = { job_id: jobId, idx };

  // Earlier attempts' tokens and cost stay counted: the row is the cost log. `attempts` already
  // counts this run (the claim added it).
  const { data: prior } = await admin
    .from('menu_import_units')
    .select('input_tokens, output_tokens, cost_usd, attempts')
    .match(unitFilter)
    .maybeSingle();

  const source = parseUnitSource(claimed);
  let httpStatus: number | null = null;
  let answer: unknown = null;
  if (source) {
    const url = source.kind === 'text' ? null : admin.storage.from(BUCKET).getPublicUrl(source.path).data.publicUrl;
    try {
      const res = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': ANTHROPIC_API_KEY!,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(buildRequest(unitContent(source, url, job.source_kind as string))),
        signal: AbortSignal.timeout(ANTHROPIC_TIMEOUT_MS),
      });
      const text = await res.text();
      httpStatus = res.status;
      if (!res.ok) console.error(`import-menu: anthropic ${res.status}`, text.slice(0, 500));
      try {
        answer = JSON.parse(text);
      } catch {
        answer = null;
      }
    } catch (err) {
      console.error('import-menu: anthropic unreachable', err instanceof Error ? err.message : err);
    }
  }
  // A source the claim returned but we cannot read is the merchant's file, not the AI's fault.
  const outcome = source ? outcomeOf(httpStatus, answer) : ({ status: 'failed', error: 'source_unreadable', retryable: false } as const);
  const usage = usageOf(answer);

  // A truncated two-page PDF unit is read again as two one-page units (once: the unit is closed).
  // A plain insert, retried on a taken index: two units splitting at once must not drop one's pages.
  let split = false;
  if (source && outcome.status === 'failed' && outcome.error === 'unit_truncated') {
    for (let tries = 0; tries < 3 && !split; tries++) {
      const { data: existing } = await admin.from('menu_import_units').select('idx, source').eq('job_id', jobId);
      const rows = pdfSplit(existing ?? [], source);
      if (!rows.length) break;
      const { error } = await admin.from('menu_import_units').insert(rows.map((r) => ({ job_id: jobId, ...r })));
      if (!error) split = true;
      else if (error.code !== '23505') {
        console.error('import-menu: pdf split failed', error.message);
        break;
      }
    }
  }

  const update: Record<string, unknown> = {
    status: outcome.status,
    result: outcome.status === 'done' ? outcome.result : null,
    error: outcome.status === 'failed' ? outcome.error : null,
    updated_at: new Date().toISOString(),
  };
  if (usage) {
    const priorCost = prior?.cost_usd === null || prior?.cost_usd === undefined ? null : Number(prior.cost_usd);
    update.model = MODEL;
    update.input_tokens = (prior?.input_tokens ?? 0) + usage.input_tokens;
    update.output_tokens = (prior?.output_tokens ?? 0) + usage.output_tokens;
    update.cost_usd = usage.cost_usd === null
      ? priorCost
      : Math.round(((priorCost ?? 0) + usage.cost_usd) * 1e6) / 1e6;
  }
  if (split) update.attempts = 2;
  const { error: updateError } = await admin
    .from('menu_import_units')
    .update(update)
    .match(unitFilter)
    .eq('status', 'running');
  if (updateError) {
    // The unit stays running; it can be claimed again after 3 minutes.
    console.error('import-menu: unit update failed', updateError.message);
    return json({ error: 'server_error' }, 500);
  }

  // The unit that reads page 1 reports the page count; the remaining pages become units. Page 2
  // too: when unit 0 was split and page 1 alone still truncates, the rest is not lost.
  if (source?.kind === 'pdf' && source.from <= 2 && outcome.status === 'done' && outcome.result.page_count) {
    const { data: existing } = await admin.from('menu_import_units').select('idx, source').eq('job_id', jobId);
    const rows = pdfFollowUps(existing ?? [], outcome.result.page_count);
    if (rows.length) {
      const { error } = await admin
        .from('menu_import_units')
        .upsert(rows.map((r) => ({ job_id: jobId, ...r })), { onConflict: 'job_id,idx', ignoreDuplicates: true });
      if (error) console.error('import-menu: pdf follow-up units failed', error.message);
    }
  }

  const { count } = await admin
    .from('menu_import_units')
    .select('idx', { count: 'exact', head: true })
    .eq('job_id', jobId);
  return json(
    outcome.status === 'done'
      ? { unit: idx, status: 'done', result: outcome.result, units: count }
      // No retry left after the second attempt: a claim would answer unit_not_pending.
      : {
        unit: idx,
        status: 'failed',
        error: outcome.error,
        retryable: outcome.retryable && (prior?.attempts ?? 0) < 2,
        units: count,
      },
  );
}

// ---------------------------------------------------------------------------------------------
// Sweep (§3.10)
// ---------------------------------------------------------------------------------------------

/**
 * Removes the source files of closed jobs and of open jobs older than 7 days (those expire), at most
 * 20 jobs per call, any branch; then clears the drafts and text sources of jobs closed at least 7
 * days ago. Tokens and cost stay. shortcut: files of an abandoned job stay until any branch's next AI
 * import; move this to pg_cron + pg_net if storage grows.
 */
async function sweep(admin: SupabaseClient): Promise<void> {
  const weekAgo = new Date(Date.now() - 7 * DAY_MS).toISOString();
  const { data: jobs, error } = await admin
    .from('menu_import_jobs')
    .select('id, branch_id, status')
    .is('files_purged_at', null)
    .or(`status.neq.open,created_at.lt."${weekAgo}"`)
    .order('created_at', { ascending: true })
    .limit(20);
  if (error) throw new Error(error.message);
  for (const job of jobs ?? []) {
    if (job.status === 'open') {
      await admin.from('menu_import_jobs').update({ status: 'expired' }).eq('id', job.id).eq('status', 'open');
    }
    const folder = `imports/${job.branch_id}/${job.id}`;
    const bucket = admin.storage.from(BUCKET);
    const { data: files, error: listError } = await bucket.list(folder, { limit: 100 });
    if (listError) continue;
    if (files?.length) {
      const { error: removeError } = await bucket.remove(files.map((f) => `${folder}/${f.name}`));
      if (removeError) continue;
    }
    await admin.from('menu_import_jobs').update({ files_purged_at: new Date().toISOString() }).eq('id', job.id);
  }

  // A draft is reviewed within its job's first 7 days (the job expires then), so 14 days after
  // creation a closed job's drafts and sheet or website text are no longer needed.
  const twoWeeksAgo = new Date(Date.now() - 14 * DAY_MS).toISOString();
  const { data: stale, error: staleError } = await admin
    .from('menu_import_units')
    .select('job_id, menu_import_jobs!inner(status, created_at)')
    .neq('menu_import_jobs.status', 'open')
    .lt('menu_import_jobs.created_at', twoWeeksAgo)
    .or('result.not.is.null,source->>kind.eq.text')
    .limit(200);
  if (staleError) throw new Error(staleError.message);
  const ids = [...new Set((stale ?? []).map((u) => u.job_id as string))].slice(0, 20);
  if (!ids.length) return;
  await admin.from('menu_import_units').update({ result: null }).in('job_id', ids).not('result', 'is', null);
  await admin.from('menu_import_units').update({ source: {} }).in('job_id', ids).eq('source->>kind', 'text');
}

function inBackground(work: Promise<unknown>) {
  const done = work.catch((err) => console.error('import-menu: sweep failed', err instanceof Error ? err.message : err));
  const edge = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  edge?.waitUntil(done);
}

// ---------------------------------------------------------------------------------------------

/** Does the signed-in caller hold `capability` at this branch? Fails closed. */
async function hasCapability(
  client: SupabaseClient,
  branchId: string,
  capability: string,
): Promise<boolean> {
  const { data, error } = await client.rpc('my_capabilities', { p_branch_id: branchId });
  if (error || !Array.isArray(data)) return false;
  return (data as unknown[]).includes(capability);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function cors(res: Response) {
  res.headers.set('Access-Control-Allow-Origin', '*');
  res.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'authorization, content-type');
  return res;
}
