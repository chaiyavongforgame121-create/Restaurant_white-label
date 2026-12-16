// The browser side of the AI menu import (§3.1, §3.11): upload the sources, call import-menu
// (start, then extract once per unit), and the commit / discard / undo RPCs. Errors are codes the
// card shows as menuImport.errors.<code>.

import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY, getSupabaseEnv } from '@favornoms/database/env';
import { shrinkImage, ShrinkImageError } from '@/lib/shrink-image';
import { UNIT_COLUMNS, type Extraction, type ImportPlan, type UnitRow } from './ai-import-model';
import { rowsToCsvChunks, SheetReadError, sheetText, textRows, xlsxRows } from './xlsx-rows';

const BUCKET = 'branch-assets';
// The edge's limits (import-menu/extract.ts), checked here first so the merchant hears at once.
export const MAX_PHOTOS = 10;
const PHOTO_MAX_BYTES = 4 * 1024 * 1024;
const PDF_MAX_BYTES = 10 * 1024 * 1024;
const ROWS_MAX = 2000;
const ROWS_MAX_BYTES = 400 * 1024;
const CHUNK_ROWS = 150;
const RETRY_AFTER_MS = 10_000;
const CONCURRENCY = 2;

/** The error codes menuImport.errors has a sentence for; any other code reads as generic. */
const KNOWN_ERRORS = new Set([
  'import_cap_reached', 'rate_limited', 'anthropic_not_configured', 'feature_not_entitled', 'url_not_allowed',
  'own_site_required', 'url_unreachable', 'url_no_menu', 'source_unreadable', 'ai_refused', 'unit_truncated',
  'ai_unavailable', 'invalid_ai_output', 'file_too_large', 'too_many_files', 'too_many_rows', 'import_too_large',
  'import_in_use', 'import_not_ready', 'import_closed',
]);

/** The menuImport.errors key for an edge `error` code or an RPC's exception message. */
export function errorKey(code: string | null | undefined): string {
  if (code && code.startsWith('modifier_rule')) return 'modifier_rule';
  if (code && KNOWN_ERRORS.has(code)) return code;
  if (code) console.error('[menu-import] unmapped error', code);
  return 'generic';
}

export class ImportError extends Error {
  readonly code: string;
  /** The edge's whole answer, e.g. {cap, resets_at} with import_cap_reached. */
  readonly body: Record<string, unknown>;

  constructor(code: string, body: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ImportError';
    this.code = code;
    this.body = body;
  }
}

export type SourceInput =
  | { kind: 'photos'; files: File[] }
  | { kind: 'pdf'; file: File }
  | { kind: 'sheet'; file: File }
  | { kind: 'url'; url: string; ownSite: boolean };

export type StartSource =
  | { kind: 'photos'; paths: string[] }
  | { kind: 'pdf'; path: string }
  | { kind: 'rows'; chunks: string[] }
  | { kind: 'url'; url: string; own_site: boolean };

export const jobFolder = (branchId: string, jobId: string) => `imports/${branchId}/${jobId}`;

export function publicUrl(path: string): string {
  return getBrowserClient().storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}

/** A spreadsheet as CSV chunks, checked against the row and size caps. Throws ImportError. */
export async function sheetChunks(file: File): Promise<{ chunks: string[]; rows: number }> {
  let rows: string[][];
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    rows = /\.xlsx$/i.test(file.name) ? await xlsxRows(bytes) : textRows(sheetText(bytes));
  } catch (err) {
    throw new ImportError(err instanceof SheetReadError ? err.code : 'source_unreadable');
  }
  const data = Math.max(0, rows.length - 1);
  if (data === 0) throw new ImportError('source_unreadable');
  if (data > ROWS_MAX) throw new ImportError('too_many_rows');
  const chunks = rowsToCsvChunks(rows, CHUNK_ROWS);
  const bytes = chunks.reduce((n, c) => n + new TextEncoder().encode(c).length, 0);
  if (bytes > ROWS_MAX_BYTES) throw new ImportError('file_too_large');
  return { chunks, rows: data };
}

/**
 * Photos shrunk and uploaded, the PDF uploaded, a sheet read into chunks; the body's `source` for
 * start. Throws ImportError.
 */
export async function uploadSources(branchId: string, jobId: string, input: SourceInput): Promise<StartSource> {
  const storage = getBrowserClient().storage.from(BUCKET);
  const folder = jobFolder(branchId, jobId);
  const upload = async (path: string, body: Blob, contentType: string) => {
    const { error } = await storage.upload(path, body, { contentType, upsert: true });
    if (error) {
      console.error('[menu-import] upload failed', path, error.message);
      throw new ImportError('generic');
    }
  };

  switch (input.kind) {
    case 'photos': {
      if (input.files.length === 0) throw new ImportError('source_unreadable');
      if (input.files.length > MAX_PHOTOS) throw new ImportError('too_many_files');
      const paths: string[] = [];
      for (const [i, file] of input.files.entries()) {
        let shrunk;
        try {
          shrunk = await shrinkImage(file, { maxEdge: 2000, type: 'image/jpeg', quality: 0.85, maxBytes: PHOTO_MAX_BYTES });
        } catch (err) {
          throw new ImportError(err instanceof ShrinkImageError && err.code === 'image_too_big' ? 'file_too_large' : 'source_unreadable');
        }
        const path = `${folder}/${i}.jpg`;
        await upload(path, shrunk.blob, 'image/jpeg');
        paths.push(path);
      }
      return { kind: 'photos', paths };
    }
    case 'pdf': {
      if (input.file.size > PDF_MAX_BYTES) throw new ImportError('file_too_large');
      if (input.file.type && input.file.type !== 'application/pdf') throw new ImportError('source_unreadable');
      const path = `${folder}/menu.pdf`;
      await upload(path, input.file, 'application/pdf');
      return { kind: 'pdf', path };
    }
    case 'sheet':
      return { kind: 'rows', chunks: (await sheetChunks(input.file)).chunks };
    case 'url': {
      // People type "www.myplace.com"; the edge takes absolute http(s) URLs only.
      const url = input.url.trim();
      return { kind: 'url', url: /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`, own_site: input.ownSite };
    }
  }
}

type EdgeAnswer = { ok: true; body: Record<string, unknown> } | { ok: false; status: number | null; body: Record<string, unknown> };

/** One POST to import-menu as the signed-in merchant. Never throws. */
async function callImportMenu(payload: Record<string, unknown>): Promise<EdgeAnswer> {
  try {
    const supabase = getBrowserClient();
    const { data: session } = await supabase.auth.getSession();
    const token = session.session?.access_token;
    if (!token) return { ok: false, status: 401, body: { error: 'auth_required' } };
    const { url, publishableKey } = getSupabaseEnv();
    const res = await fetch(`${url}/functions/v1/import-menu?${FUNCTION_REGION_QUERY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: publishableKey, Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    const body = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    return res.ok ? { ok: true, body } : { ok: false, status: res.status, body };
  } catch (err) {
    console.error('[menu-import] import-menu unreachable', err);
    return { ok: false, status: null, body: {} };
  }
}

export interface Usage {
  used: number;
  cap: number;
  resets_at: string;
}

/** Creates the job and its units. Throws ImportError (the edge's code and answer). */
export async function startJob(branchId: string, jobId: string, source: StartSource): Promise<{ units: number } & Usage> {
  const res = await callImportMenu({ action: 'start', branch_id: branchId, job_id: jobId, source });
  if (!res.ok) throw new ImportError(typeof res.body.error === 'string' ? res.body.error : 'generic', res.body);
  return res.body as unknown as { units: number } & Usage;
}

export type UnitUpdate =
  | { idx: number; status: 'running' }
  | { idx: number; status: 'done'; result: Extraction }
  | { idx: number; status: 'failed'; error: string; retryable: boolean };

/**
 * Reads one unit. A request the edge refused as a whole (cap, closed job, signed out) comes back as
 * `fatal`; a unit another tab is reading (unit_not_pending) as `busy`.
 */
async function extractUnit(
  jobId: string,
  idx: number,
): Promise<{ update: UnitUpdate; units: number | null; fatal: string | null; busy: boolean }> {
  const res = await callImportMenu({ action: 'extract', job_id: jobId, unit: idx });
  const b = res.body;
  const units = typeof b.units === 'number' ? b.units : null;
  if (res.ok && b.status === 'done') {
    return { update: { idx, status: 'done', result: b.result as Extraction }, units, fatal: null, busy: false };
  }
  if (res.ok && b.status === 'failed') {
    const error = typeof b.error === 'string' ? b.error : 'generic';
    return { update: { idx, status: 'failed', error, retryable: b.retryable === true }, units, fatal: null, busy: false };
  }
  const error = typeof b.error === 'string' ? b.error : 'generic';
  if (error === 'unit_not_pending') return { update: { idx, status: 'running' }, units, fatal: null, busy: true };
  // A lost answer (network) may still be read: once, by the merchant's Try again.
  const retryable = res.ok === false && (res.status === null || res.status >= 500);
  return {
    update: { idx, status: 'failed', error, retryable },
    units,
    fatal: retryable ? null : error,
    busy: false,
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads the given units, two at a time. A lone first unit runs before the workers start: it may be
 * a PDF's pages 1–2 (a PDF, or a website that serves one), which reports the page count while the
 * edge adds the other pages as units, read next by both workers. A retryable failure is tried once
 * more after 10 s. Resolves with the unit count and the code that stopped the run, if one did;
 * units another tab is reading are listed in `busy`.
 */
export async function extractAll(
  jobId: string,
  opts: { pending: number[]; total: number; onUnit: (u: UnitUpdate) => void; onTotal?: (n: number) => void },
): Promise<{ total: number; fatal: string | null; busy: number[] }> {
  const queue = [...opts.pending].sort((a, b) => a - b);
  let total = opts.total;
  let fatal: string | null = null;
  const busy: number[] = [];

  const grow = (units: number | null) => {
    if (units === null || units <= total) return;
    for (let i = total; i < units; i++) queue.push(i);
    total = units;
    opts.onTotal?.(total);
  };

  const run = async (idx: number) => {
    for (let attempt = 0; attempt < 2 && !fatal; attempt++) {
      opts.onUnit({ idx, status: 'running' });
      const r = await extractUnit(jobId, idx);
      grow(r.units);
      if (r.fatal) fatal = r.fatal;
      if (r.busy) {
        busy.push(idx);
        return;
      }
      opts.onUnit(r.update);
      if (r.update.status !== 'failed' || !r.update.retryable || attempt === 1) return;
      await wait(RETRY_AFTER_MS);
    }
  };

  if (queue.length === 1) await run(queue.shift()!);
  const worker = async () => {
    while (!fatal && queue.length) await run(queue.shift()!);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { total, fatal, busy };
}

// menu_import_units is newer than the generated types (regenerated at wave close), hence the casts.

/** The job's units without their drafts. Throws ImportError. */
export async function readUnits(jobId: string): Promise<UnitRow[]> {
  const { data, error } = await getBrowserClient()
    .from('menu_import_units' as never)
    .select(UNIT_COLUMNS)
    .eq('job_id', jobId)
    .order('idx');
  if (error) throw new ImportError('generic');
  return (data ?? []) as unknown as UnitRow[];
}

/** The drafts of these units (each can be 20 KB). Throws ImportError. */
export async function readResults(jobId: string, idx: number[]): Promise<Map<number, Extraction>> {
  if (!idx.length) return new Map();
  const { data, error } = await getBrowserClient()
    .from('menu_import_units' as never)
    .select('idx, result')
    .eq('job_id', jobId)
    .in('idx', idx);
  if (error) throw new ImportError('generic');
  const rows = (data ?? []) as unknown as { idx: number; result: Extraction | null }[];
  return new Map(rows.filter((r) => r.result).map((r) => [r.idx, r.result!]));
}

/** An RPC's exception message is its code (the migration's rule). */
async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await getBrowserClient().rpc(name as never, args as never);
  if (error) {
    if (error.message === 'invalid_plan') console.error('[menu-import] invalid_plan', error.details);
    throw new ImportError(error.message || 'generic');
  }
  return data as T;
}

export interface CommitSummary {
  job_id: string;
  categories: number;
  items: number;
  groups: number;
  options: number;
  rules: number;
}

export const commit = (jobId: string, plan: ImportPlan, publish: boolean) =>
  rpc<CommitSummary>('import_menu_batch', { p_job_id: jobId, p_plan: plan, p_publish: publish });

export const discard = (jobId: string) => rpc<null>('discard_menu_import', { p_job_id: jobId });

export const undo = (jobId: string) =>
  rpc<{ items: number; groups: number; categories: number }>('undo_menu_import', { p_job_id: jobId });

/** Best effort: the edge's sweep removes whatever is left. */
export async function removeJobFiles(branchId: string, jobId: string): Promise<void> {
  try {
    const storage = getBrowserClient().storage.from(BUCKET);
    const folder = jobFolder(branchId, jobId);
    const { data } = await storage.list(folder, { limit: 100 });
    if (data?.length) await storage.remove(data.map((f) => `${folder}/${f.name}`));
  } catch (err) {
    console.error('[menu-import] removing the job files failed', err);
  }
}

const draftKey = (jobId: string) => `fn-import-draft:${jobId}`;

export function loadDraft<T>(jobId: string): T | null {
  try {
    const raw = localStorage.getItem(draftKey(jobId));
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function saveDraft(jobId: string, draft: unknown): void {
  try {
    localStorage.setItem(draftKey(jobId), JSON.stringify(draft));
  } catch {
    // A full or blocked storage only costs the resume.
  }
}

export function clearDraft(jobId: string): void {
  try {
    localStorage.removeItem(draftKey(jobId));
  } catch {
    // As above.
  }
}
