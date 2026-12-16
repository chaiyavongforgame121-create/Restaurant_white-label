'use client';

import * as React from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { AlertCircle, CheckCircle2, Loader2, Sparkles } from 'lucide-react';
import type { MenuCategory } from '@favornoms/shared';
import { Button, Card, Segmented, useConfirm } from '@favornoms/ui';
import type { KitchenStation } from '@/lib/kitchen-stations';
import {
  buildImportPlan,
  planTooLarge,
  mergeUnits,
  type ExistingDish,
  type Extraction,
  type ReviewDraft,
  type UnitRow,
} from './ai-import-model';
import {
  commit,
  discard,
  errorKey,
  extractAll,
  ImportError,
  MAX_PHOTOS,
  readResults,
  readUnits,
  removeJobFiles,
  sheetChunks,
  startJob,
  undo,
  uploadSources,
  clearDraft,
  loadDraft,
  saveDraft,
  type CommitSummary,
  type SourceInput,
  type UnitUpdate,
  type Usage,
} from './ai-import-run';
import { AiImportReview } from './ai-import-review';

/** The open job the page found, with its units (their drafts are read on Continue). */
export interface OpenImportJob {
  id: string;
  source_kind: 'photos' | 'pdf' | 'rows' | 'url';
  files_purged_at: string | null;
  units: UnitRow[];
}

export interface AiImportData {
  usage: Usage | null;
  openJob: OpenImportJob | null;
  existingItems: ExistingDish[];
}

type Tab = 'photos' | 'pdf' | 'sheet' | 'url';

interface UnitView {
  idx: number;
  status: 'pending' | 'running' | 'done' | 'failed';
  error?: string | null;
  retryable?: boolean;
}

type Phase =
  | { kind: 'pick' }
  | { kind: 'uploading' }
  | { kind: 'reading'; running: boolean }
  | { kind: 'review' }
  | { kind: 'done'; summary: CommitSummary; published: boolean };

/** A running unit this old died with its edge call (the database's rule). */
const STALE_MS = 3 * 60 * 1000;

const fileInputClass =
  'block w-full text-sm file:mr-3 file:min-h-touch file:cursor-pointer file:rounded-xl file:border-0 file:bg-muted file:px-4 file:py-2 file:text-foreground';

/** The AI half of Menu › Import (§3.11). Shown only with ai_menu_import. */
export function AiImportCard({
  branchId,
  ai,
  categories,
  stations,
  currency,
  onChanged,
}: {
  branchId: string;
  ai: AiImportData;
  categories: MenuCategory[];
  stations: KitchenStation[];
  currency: string;
  /** The menu or the open job changed: re-read the page. */
  onChanged: () => void;
}) {
  const t = useTranslations('menuImport');
  const locale = useLocale();
  const confirm = useConfirm();

  const [usage, setUsage] = React.useState<Usage | null>(ai.usage);
  const [tab, setTab] = React.useState<Tab>('photos');
  const [photos, setPhotos] = React.useState<File[]>([]);
  const [pdf, setPdf] = React.useState<File | null>(null);
  const [sheet, setSheet] = React.useState<{ file: File; rows: number } | null>(null);
  const [url, setUrl] = React.useState('');
  const [ownSite, setOwnSite] = React.useState(false);

  const [phase, setPhase] = React.useState<Phase>({ kind: 'pick' });
  const [jobId, setJobId] = React.useState<string | null>(null);
  const [purged, setPurged] = React.useState(false);
  const [units, setUnits] = React.useState<UnitView[]>([]);
  const [sources, setSources] = React.useState<UnitRow[]>([]);
  const results = React.useRef(new Map<number, Extraction>());
  const [draft, setDraft] = React.useState<ReviewDraft | null>(null);
  const [busy, setBusy] = React.useState<'submit' | 'discard' | 'undo' | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [resumable, setResumable] = React.useState(ai.openJob);
  // A refresh after a commit, discard or undo brings the new count and open job.
  React.useEffect(() => setUsage(ai.usage), [ai.usage]);
  React.useEffect(() => setResumable(ai.openJob), [ai.openJob]);

  const formatDate = (iso: string) =>
    new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(iso));

  const message = (err: unknown) => {
    const code = err instanceof ImportError ? err.code : 'generic';
    if (!(err instanceof ImportError)) console.error('[menu-import] unexpected', err);
    const key = errorKey(code);
    if (key === 'import_cap_reached') {
      const body = err instanceof ImportError ? err.body : {};
      const cap = Number(body.cap ?? usage?.cap ?? 30);
      const resets = typeof body.resets_at === 'string' ? body.resets_at : usage?.resets_at;
      return t('errors.import_cap_reached', { cap, date: resets ? formatDate(resets) : '' });
    }
    return t(`errors.${key}`);
  };

  // The draft survives a reload or an expired session (§3.11).
  React.useEffect(() => {
    if (!jobId || !draft) return;
    const timer = setTimeout(() => saveDraft(jobId, draft), 500);
    return () => clearTimeout(timer);
  }, [jobId, draft]);

  const applyUpdate = (u: UnitUpdate) => {
    if (u.status === 'done') results.current.set(u.idx, u.result);
    setUnits((prev) => {
      const next = prev.some((x) => x.idx === u.idx) ? prev : [...prev, { idx: u.idx, status: 'pending' as const }];
      return next
        .map((x) =>
          x.idx !== u.idx
            ? x
            : u.status === 'failed'
              ? { idx: u.idx, status: 'failed' as const, error: u.error, retryable: u.retryable }
              : { idx: u.idx, status: u.status },
        )
        .sort((a, b) => a.idx - b.idx);
    });
  };

  const toReview = (id: string, rows: UnitRow[]) => {
    const done = [...results.current].map(([idx, result]) => ({ idx, result }));
    setDraft(mergeUnits(done, categories.map((c) => ({ id: c.id, name: c.name })), ai.existingItems));
    setSources(rows);
    setJobId(id);
    setPhase({ kind: 'review' });
  };

  /**
   * After a reading run: the units as the database has them (another tab, a lost answer), the drafts
   * still missing here, then the review, or the list with its failures.
   */
  const settle = async (id: string, fatal: string | null) => {
    try {
      const rows = await readUnits(id);
      const missing = rows.filter((r) => r.status === 'done' && !results.current.has(r.idx)).map((r) => r.idx);
      for (const [idx, result] of await readResults(id, missing)) results.current.set(idx, result);
      setSources(rows);
      const views = rows.map(viewOf);
      setUnits(views);
      if (!fatal && views.every((u) => u.status === 'done')) return toReview(id, rows);
    } catch (err) {
      setError(message(err));
    }
    if (fatal) setError(message(new ImportError(fatal)));
    setPhase({ kind: 'reading', running: false });
  };

  // The edge added units (a PDF's other pages, a split part): listed as waiting at once.
  const addUnits = (total: number) =>
    setUnits((prev) => {
      const have = new Set(prev.map((u) => u.idx));
      const added = Array.from({ length: total }, (_, idx) => idx).filter((idx) => !have.has(idx));
      return added.length
        ? [...prev, ...added.map((idx) => ({ idx, status: 'pending' as const }))].sort((a, b) => a.idx - b.idx)
        : prev;
    });

  const read = async (id: string, pending: number[], total: number) => {
    setError(null);
    setPhase({ kind: 'reading', running: true });
    setUnits((prev) => prev.map((u) => (pending.includes(u.idx) ? { idx: u.idx, status: 'pending' } : u)));
    const { fatal } = await extractAll(id, { pending, total, onUnit: applyUpdate, onTotal: addUnits });
    await settle(id, fatal);
  };

  const sourceInput = (): SourceInput | null => {
    if (tab === 'photos') return photos.length ? { kind: 'photos', files: photos } : null;
    if (tab === 'pdf') return pdf ? { kind: 'pdf', file: pdf } : null;
    if (tab === 'sheet') return sheet ? { kind: 'sheet', file: sheet.file } : null;
    return url.trim() ? { kind: 'url', url, ownSite } : null;
  };

  const start = async () => {
    const input = sourceInput();
    if (!input) return;
    if (input.kind === 'photos' && input.files.length > MAX_PHOTOS) return setError(t('errors.too_many_files'));
    if (input.kind === 'url' && !ownSite) return setError(t('errors.own_site_required'));
    setError(null);
    setNotice(null);
    const id = crypto.randomUUID();
    results.current = new Map();
    setPhase({ kind: 'uploading' });
    try {
      const source = await uploadSources(branchId, id, input);
      const res = await startJob(branchId, id, source);
      setUsage({ used: res.used, cap: res.cap, resets_at: res.resets_at });
      setJobId(id);
      setPurged(false);
      setResumable(null);
      setUnits(Array.from({ length: res.units }, (_, idx) => ({ idx, status: 'pending' as const })));
      await read(id, Array.from({ length: res.units }, (_, i) => i), res.units);
    } catch (err) {
      if (input.kind !== 'url' && input.kind !== 'sheet') void removeJobFiles(branchId, id);
      setError(message(err));
      setPhase({ kind: 'pick' });
    }
  };

  const resume = async () => {
    const job = resumable;
    if (!job) return;
    setError(null);
    setNotice(null);
    setJobId(job.id);
    setPurged(job.files_purged_at !== null);
    results.current = new Map();
    setSources(job.units);
    const views = job.units.map(viewOf);
    setUnits(views);
    const saved = loadDraft<ReviewDraft>(job.id);
    if (saved) {
      setDraft(saved);
      setPhase({ kind: 'review' });
      return;
    }
    const pending = views.filter((u) => u.status === 'pending' || (u.status === 'failed' && u.retryable)).map((u) => u.idx);
    if (pending.length) return read(job.id, pending, job.units.length);
    // The drafts read so far are fetched here, not with the page (up to 30 × 20 KB).
    setPhase({ kind: 'reading', running: true });
    await settle(job.id, null);
  };

  const submit = async (publish: boolean) => {
    if (!jobId || !draft) return;
    const plan = buildImportPlan(draft);
    if (planTooLarge(plan)) return setError(t('errors.import_too_large'));
    setBusy('submit');
    setError(null);
    try {
      const summary = await commit(jobId, plan, publish);
      clearDraft(jobId);
      // Also ends the debounced save, which would otherwise write the committed draft back.
      setDraft(null);
      void removeJobFiles(branchId, jobId);
      setPhase({ kind: 'done', summary, published: publish });
      onChanged();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const discardJob = async () => {
    if (!jobId) return;
    const ok = await confirm({ title: t('review.discard'), body: t('review.discardConfirm'), destructive: true });
    if (!ok) return;
    setBusy('discard');
    setError(null);
    let closed = false;
    try {
      await discard(jobId);
    } catch (err) {
      // Already closed (another tab, or a commit whose answer was lost): nothing left to discard,
      // and it may have been added, so the notice says so rather than "discarded".
      closed = err instanceof ImportError && err.code === 'import_closed';
      if (!closed) {
        setError(message(err));
        setBusy(null);
        return;
      }
    }
    clearDraft(jobId);
    void removeJobFiles(branchId, jobId);
    reset();
    setNotice(t(closed ? 'errors.import_closed' : 'review.discarded'));
    setBusy(null);
    onChanged();
  };

  const undoJob = async () => {
    if (!jobId) return;
    const ok = await confirm({ title: t('done.undo'), body: t('done.undoConfirm'), destructive: true });
    if (!ok) return;
    setBusy('undo');
    setError(null);
    try {
      await undo(jobId);
      reset();
      setNotice(t('done.undone'));
      onChanged();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const reset = () => {
    setPhase({ kind: 'pick' });
    setJobId(null);
    setDraft(null);
    setUnits([]);
    setSources([]);
    setResumable(null);
    results.current = new Map();
  };

  const pickSheet = async (file: File | null) => {
    setSheet(null);
    setError(null);
    if (!file) return;
    try {
      setSheet({ file, rows: (await sheetChunks(file)).rows });
    } catch (err) {
      setError(message(err));
    }
  };

  const capReached = usage !== null && usage.used >= usage.cap;
  const settled = units.filter((u) => u.status === 'done' || u.status === 'failed').length;

  return (
    <Card className="space-y-4 p-5">
      <header className="flex items-center gap-3">
        <span className="grid h-10 w-10 place-items-center rounded-xl bg-primary/10 text-primary">
          <Sparkles className="h-5 w-5" aria-hidden />
        </span>
        <div className="flex-1">
          <h2 className="font-display text-lg font-semibold">{t('ai.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('ai.subtitle')}</p>
        </div>
      </header>

      {usage && phase.kind === 'pick' && (
        <p className="text-xs text-muted-foreground">
          {t('ai.usage', { used: usage.used, cap: usage.cap, date: formatDate(usage.resets_at) })}
        </p>
      )}

      {notice && (
        <p role="status" className="rounded-xl bg-success/10 px-4 py-3 text-sm text-success">
          {notice}
        </p>
      )}

      {phase.kind === 'pick' && (
        <div className="space-y-4">
          {resumable && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl bg-info/10 px-4 py-3 text-sm">
              <span className="flex-1">{t('ai.resume')}</span>
              <Button variant="soft" size="sm" className="min-h-touch" onClick={resume}>
                {t('ai.continue')}
              </Button>
            </div>
          )}
          <div className="overflow-x-auto">
            <Segmented<Tab>
              value={tab}
              onChange={(v) => {
                setTab(v);
                setError(null);
              }}
              options={[
                { value: 'photos', label: t('ai.tab.photos') },
                { value: 'pdf', label: t('ai.tab.pdf') },
                { value: 'sheet', label: t('ai.tab.sheet') },
                { value: 'url', label: t('ai.tab.url') },
              ]}
            />
          </div>

          {tab === 'photos' && (
            <FilePick
              hint={t('ai.photos.hint')}
              label={t('ai.photos.pick')}
              accept="image/*"
              multiple
              chosen={photos.length ? t('ai.chosen', { count: photos.length }) : null}
              onFiles={(files) => setPhotos(files)}
            />
          )}
          {tab === 'pdf' && (
            <FilePick
              hint={t('ai.pdf.hint')}
              label={t('ai.pdf.pick')}
              accept="application/pdf"
              chosen={pdf ? pdf.name : null}
              onFiles={(files) => setPdf(files[0] ?? null)}
            />
          )}
          {tab === 'sheet' && (
            <FilePick
              hint={t('ai.sheet.hint')}
              label={t('ai.sheet.pick')}
              accept=".xlsx,.csv,.tsv,.txt"
              chosen={sheet ? `${sheet.file.name} · ${t('ai.sheet.rows', { count: sheet.rows })}` : null}
              onFiles={(files) => void pickSheet(files[0] ?? null)}
            />
          )}
          {tab === 'url' && (
            <div className="space-y-3">
              <label className="block space-y-1 text-sm font-medium">
                <span>{t('ai.url.label')}</span>
                <input
                  type="url"
                  inputMode="url"
                  autoComplete="url"
                  value={url}
                  placeholder="https://"
                  onChange={(e) => setUrl(e.target.value)}
                  className="focus-ring min-h-touch w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                />
              </label>
              <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  checked={ownSite}
                  onChange={(e) => setOwnSite(e.target.checked)}
                  className="h-5 w-5 accent-primary"
                />
                <span>{t('ai.url.ownSite')}</span>
              </label>
              <p className="text-xs text-muted-foreground">{t('ai.url.hint')}</p>
            </div>
          )}

          {capReached && usage && (
            <p className="rounded-xl bg-warning/10 px-4 py-3 text-sm">
              {t('errors.import_cap_reached', { cap: usage.cap, date: formatDate(usage.resets_at) })}
            </p>
          )}
          {error && <ErrorLine text={error} />}

          <Button
            variant="gradient"
            onClick={start}
            disabled={capReached || !sourceInput()}
            leftIcon={<Sparkles className="h-4 w-4" />}
          >
            {t('ai.start')}
          </Button>
        </div>
      )}

      {phase.kind === 'uploading' && (
        <p role="status" className="flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          {t('ai.uploading')}
        </p>
      )}

      {phase.kind === 'reading' && (
        <div className="space-y-3">
          {phase.running && (
            <p role="status" className="flex items-center gap-2 text-sm font-medium">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              {t('ai.progress', { done: Math.min(settled + 1, units.length), total: units.length })}
            </p>
          )}
          <ul className="divide-y divide-border rounded-xl border border-border">
            {units.map((u) => (
              <li key={u.idx} className="flex min-h-touch flex-wrap items-center gap-2 px-3 py-2 text-sm">
                <UnitIcon status={u.status} />
                {u.status === 'failed' ? (
                  <span className="flex-1 text-destructive">
                    {t('ai.partFailed', { n: u.idx + 1, reason: t(`errors.${errorKey(u.error)}`) })}
                  </span>
                ) : (
                  <span className="flex-1">
                    {t('ai.part', { n: u.idx + 1 })}
                    <span className="text-muted-foreground"> · {t(`ai.unitStatus.${u.status}`)}</span>
                  </span>
                )}
                {u.status === 'failed' && u.retryable && !phase.running && jobId && (
                  <Button variant="soft" size="sm" className="min-h-touch" onClick={() => read(jobId, [u.idx], units.length)}>
                    {t('ai.retry')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {error && <ErrorLine text={error} />}
          {!phase.running && jobId && (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={discardJob} loading={busy === 'discard'} disabled={busy !== null}>
                {t('review.discard')}
              </Button>
              {(units.some((u) => u.status === 'done') || units.some((u) => u.status === 'pending' || u.status === 'running')) && (
                <Button
                  variant="gradient"
                  disabled={busy !== null}
                  onClick={() => {
                    const again = units.filter((u) => u.status === 'pending' || u.status === 'running').map((u) => u.idx);
                    if (again.length) void read(jobId, again, units.length);
                    else toReview(jobId, sources);
                  }}
                >
                  {t('ai.continue')}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {phase.kind === 'review' && draft && (
        <AiImportReview
          draft={draft}
          onChange={setDraft}
          units={sources}
          purged={purged}
          categories={categories}
          stations={stations}
          currency={currency}
          busy={busy === 'submit' || busy === 'discard' ? busy : null}
          error={error}
          onSubmit={submit}
          onDiscard={discardJob}
        />
      )}

      {phase.kind === 'done' && (
        <div className="space-y-3">
          <p role="status" className="flex items-center gap-2 font-display text-lg font-semibold text-success">
            <CheckCircle2 className="h-5 w-5" aria-hidden />
            {t('done.title')}
          </p>
          <p className="text-sm">
            {t('done.summary', {
              items: phase.summary.items,
              groups: phase.summary.groups,
              categories: phase.summary.categories,
            })}
          </p>
          {!phase.published && <p className="text-sm text-muted-foreground">{t('done.offNote')}</p>}
          {error && <ErrorLine text={error} />}
          <div className="flex flex-wrap gap-2">
            <Link
              href={`/b/${branchId}/menu`}
              className="focus-ring inline-flex min-h-touch items-center rounded-[var(--radius)] bg-primary px-5 text-sm font-medium text-primary-foreground"
            >
              {t('done.openMenu')}
            </Link>
            <Button variant="ghost" onClick={undoJob} loading={busy === 'undo'} disabled={busy !== null}>
              {t('done.undo')}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

/** A unit row's state for the list: a running unit older than 3 minutes died, so it can be read again. */
function viewOf(r: UnitRow): UnitView {
  if (r.status === 'running' && Date.now() - Date.parse(r.updated_at) > STALE_MS) {
    return { idx: r.idx, status: 'failed', error: 'ai_unavailable', retryable: r.attempts < 2 };
  }
  if (r.status === 'failed') {
    const retryable = r.attempts < 2 && (r.error === 'ai_unavailable' || r.error === 'invalid_ai_output');
    return { idx: r.idx, status: 'failed', error: r.error, retryable };
  }
  return { idx: r.idx, status: r.status };
}

function UnitIcon({ status }: { status: UnitView['status'] }) {
  if (status === 'running') return <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden />;
  if (status === 'done') return <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />;
  if (status === 'failed') return <AlertCircle className="h-4 w-4 text-destructive" aria-hidden />;
  return <span className="h-4 w-4 rounded-full border-2 border-border" aria-hidden />;
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
      {text}
    </p>
  );
}

function FilePick({
  hint,
  label,
  accept,
  multiple,
  chosen,
  onFiles,
}: {
  hint: string;
  label: string;
  accept: string;
  multiple?: boolean;
  chosen: string | null;
  onFiles: (files: File[]) => void;
}) {
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-sm font-medium">
        <span>{label}</span>
        <input
          type="file"
          accept={accept}
          multiple={multiple}
          onChange={(e) => onFiles(Array.from(e.target.files ?? []))}
          className={fileInputClass}
        />
      </label>
      <p className="text-xs text-muted-foreground">{hint}</p>
      {chosen && <p className="text-xs font-medium">{chosen}</p>}
    </div>
  );
}
