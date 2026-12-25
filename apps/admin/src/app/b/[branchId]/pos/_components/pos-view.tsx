'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Download, Plug, RefreshCw, Unplug } from 'lucide-react';
import type { MenuCategory } from '@favornoms/shared';
import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY } from '@favornoms/database/env';
import { listCategories, listKitchenStations, listMenuItems } from '@favornoms/database/queries';
import { Badge, Button, Card, buttonVariants, useConfirm } from '@favornoms/ui';
import type { KitchenStation } from '@/lib/kitchen-stations';
import { patchBranchSettings } from '../../branch/_components/patch-settings';
import { Done, Problem } from '../../meal-plans/_components/meal-plans-view';
import { buildImportPlan, planTooLarge, type ReviewDraft } from '../../menu/import/_components/ai-import-model';
import { AiImportReview } from '../../menu/import/_components/ai-import-review';
import { ImportError, commit, discard, errorKey, undo, type CommitSummary } from '../../menu/import/_components/ai-import-run';
import { posErrorKey, posExtractionToDraft, type PosExtraction, type PosStatus } from './pos-model';

type Answer<T> = { data: T; error: null } | { data: null; error: string };

/** One action of the pos-connect function; a refusal is its code. */
async function posCall<T>(branchId: string, action: string, args: Record<string, unknown> = {}): Promise<Answer<T>> {
  const { data, error } = await getBrowserClient().functions.invoke(`pos-connect?${FUNCTION_REGION_QUERY}`, {
    body: { ...args, action, branch_id: branchId },
  });
  if (!error) return { data: data as T, error: null };
  // A refusal's body is {error}; a request that never got there has no Response.
  const res = (error as { context?: Response }).context;
  const answered = !!res && typeof res.json === 'function';
  const refusal = answered ? ((await res.json().catch(() => null)) as { error?: string } | null) : null;
  console.error(`[pos] ${action} failed`, res?.status, refusal ?? error);
  return { data: null, error: answered ? refusal?.error ?? 'generic' : 'network' };
}

/** What a refusal means, in the reader's language. */
function usePosError() {
  const t = useTranslations('pos.errors');
  const tErrors = useTranslations('errors');
  const tCatering = useTranslations('catering.errors');
  return (code: string): string => {
    const key = posErrorKey(code);
    if (key) return t(key);
    if (code === 'auth_required') return tCatering('not_signed_in');
    return tErrors(code === 'network' ? 'network' : code === 'not_authorized' ? 'permissionDenied' : 'generic');
  };
}

type Maps = Record<'categories' | 'groups' | 'options' | 'items', Record<string, string>>;

interface Review {
  jobId: string;
  draft: ReviewDraft;
  categories: MenuCategory[];
  stations: KitchenStation[];
}
interface Added {
  summary: CommitSummary & { maps: Maps };
  published: boolean;
  /** The new rows follow Square only once they are linked. */
  link: 'busy' | 'failed' | 'done';
}

export function PosView({ branchId, switchedOn, pos, canImport, canTest, currency, connected, failed }: {
  branchId: string;
  switchedOn: boolean;
  /** null: it could not be read. */
  pos: PosStatus | null;
  canImport: boolean;
  /** The demo's test account may be connected. */
  canTest: boolean;
  currency: string;
  /** What Square's page came back with: '1', or the ticket that lets this browser choose the location. */
  connected: string | null;
  failed: 'oauth_denied' | 'oauth_expired' | null;
}) {
  const t = useTranslations('pos');
  const tImport = useTranslations('menuImport');
  const errorText = usePosError();
  const router = useRouter();
  const confirm = useConfirm();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(failed && t(`errors.${failed}`));
  const [done, setDone] = React.useState<string | null>(connected === '1' ? t('square.ready') : null);
  const [review, setReview] = React.useState<Review | null>(null);
  const [added, setAdded] = React.useState<Added | null>(null);
  const [importError, setImportError] = React.useState<string | null>(null);
  /** Square has to be asked again for order access, though the account works. */
  const [askOrders, setAskOrders] = React.useState(false);
  const importRef = React.useRef<HTMLDivElement>(null);
  const again = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(again.current), []);

  // Each step of the import opens below, or takes away, the button that was pressed.
  const step = review ? 'review' : added ? 'added' : null;
  React.useEffect(() => {
    if (step) importRef.current?.focus();
  }, [step]);

  /** Reads the page again: now, and once more when the sync that this started has had time to finish. */
  const refresh = () => {
    router.refresh();
    clearTimeout(again.current);
    again.current = setTimeout(() => router.refresh(), 6000);
  };
  /** The same, without what Square's page left in the address. */
  const reread = () => {
    if (connected || failed) router.replace(`/b/${branchId}/pos`);
    refresh();
  };

  /** One action at a time; the answer, or null once `error` says why there is none. */
  const run = async <T,>(name: string, action: string, args?: Record<string, unknown>): Promise<T | null> => {
    setBusy(name);
    setError(null);
    setDone(null);
    const { data, error: code } = await posCall<T>(branchId, action, args);
    setBusy(null);
    if (code === null) return data;
    setError(name === 'test' && code === 'not_authorized' ? t('errors.test_off') : errorText(code));
    if (code === 'order_access_missing') setAskOrders(true);
    // The page shows an old state: read it again beside the refusal.
    if (posErrorKey(code) === 'stale' || code === 'token_revoked') router.refresh();
    return null;
  };
  /** An action that only says ok. */
  const act = async (name: string, action: string, args?: Record<string, unknown>, said: string | null = null) => {
    const ok = await run(name, action, args);
    if (!ok) return false;
    setDone(said);
    reread();
    return true;
  };

  const connect = async (test = false) => {
    const to = await run<{ url: string }>(test ? 'test' : 'connect', 'start', test ? { environment: 'stub' } : {});
    if (to) window.location.assign(to.url);
  };
  const disconnect = async () => {
    if (await confirm({ title: t('disconnect'), body: t('disconnectConfirm'), confirmLabel: t('disconnect'), destructive: true })) {
      await act('disconnect', 'disconnect', {}, t('disconnected'));
    }
  };

  const startImport = async () => {
    setBusy('import');
    setError(null);
    setDone(null);
    setAdded(null);
    setImportError(null);
    try {
      // The menu first: the answer to `import` opens a job, which a failed read would leave behind.
      const db = getBrowserClient();
      const [categories, stations, dishes] = await Promise.all([
        listCategories(db, branchId),
        listKitchenStations(db, branchId),
        listMenuItems(db, branchId, { includeInactive: true }),
      ]);
      const got = await run<{ job_id: string; extraction: PosExtraction }>('import', 'import');
      if (got) setReview({ jobId: got.job_id, draft: posExtractionToDraft(got.extraction, categories, dishes), categories, stations });
    } catch (err) {
      console.error('[pos] the menu could not be read', err);
      setError(errorText('generic'));
      setBusy(null);
    }
  };

  const importProblem = (err: unknown) => {
    const code = err instanceof ImportError ? err.code : null;
    // The import's own sentence for this one is about the AI.
    setImportError(code === 'feature_not_entitled' ? errorText(code) : tImport(`errors.${errorKey(code)}` as 'errors.generic'));
  };

  const link = async (now: Added) => {
    setAdded({ ...now, link: 'busy' });
    setImportError(null);
    const { error: code } = await posCall(branchId, 'link', { job_id: now.summary.job_id, maps: now.summary.maps });
    // shortcut: the maps live in this tab only, so leaving before a retry works needs an undo and a new import;
    // keep them on the job when a store loses links this way.
    setAdded({ ...now, link: code === null ? 'done' : 'failed' });
    if (code !== null) setImportError(errorText(code));
    refresh();
  };

  const submit = async (publish: boolean) => {
    if (!review) return;
    const plan = buildImportPlan(review.draft);
    if (planTooLarge(plan)) return setImportError(tImport('errors.import_too_large'));
    setBusy('submit');
    setImportError(null);
    let summary: Added['summary'];
    try {
      summary = (await commit(review.jobId, plan, publish)) as Added['summary'];
    } catch (err) {
      importProblem(err);
      return;
    } finally {
      setBusy(null);
    }
    setReview(null);
    await link({ summary, published: publish, link: 'busy' });
  };

  const discardReview = async () => {
    if (!review) return;
    if (!(await confirm({ title: tImport('review.discard'), body: t('import.discardConfirm'), destructive: true }))) return;
    setBusy('discard');
    setImportError(null);
    let closed = false;
    try {
      await discard(review.jobId);
    } catch (err) {
      // Closed already, by a commit whose answer was lost: it may have been added.
      closed = err instanceof ImportError && err.code === 'import_closed';
      if (!closed) return importProblem(err);
    } finally {
      setBusy(null);
    }
    setReview(null);
    if (closed) setError(tImport('errors.import_closed'));
    else setDone(tImport('review.discarded'));
  };

  const undoImport = async () => {
    if (!added) return;
    if (!(await confirm({ title: tImport('done.undo'), body: tImport('done.undoConfirm'), destructive: true }))) return;
    setBusy('undo');
    setImportError(null);
    try {
      await undo(added.summary.job_id);
      setAdded(null);
      setDone(tImport('done.undone'));
      router.refresh();
    } catch (err) {
      importProblem(err);
    } finally {
      setBusy(null);
    }
  };

  const ticket = connected && connected !== '1' ? connected : null;
  // What a review or its links need stays as it is until they are through.
  const locked = busy !== null || !!review || added?.link === 'busy';
  const button = (name: string) => ({ loading: busy === name, disabled: locked });
  const account = pos && pos.status !== 'none';

  return (
    <div className="container max-w-6xl py-8">
      <h1 className="font-display text-3xl font-bold">{t('page.title')}</h1>
      <p className="mt-1 text-muted-foreground">{t('page.hint')}</p>
      <BranchSwitch branchId={branchId} switchedOn={switchedOn} disabled={locked} />

      <div className="mt-6 space-y-6">
        <div>
          <Done text={done} />
          {error && <Problem>{error}</Problem>}
        </div>
        {!pos && <Problem>{t('loadFailed')}</Problem>}

        {pos && (switchedOn || account) && (
          <div className="grid items-start gap-6 md:grid-cols-2">
            <Card className="space-y-4 p-5">
              <h2 className="flex flex-wrap items-center gap-2 font-display text-lg font-semibold">
                {t('square.title')}
                {account && pos.test && <Badge variant="muted">{t('square.test')}</Badge>}
              </h2>
              <div className="text-sm">
                {pos.status !== 'error' && (
                  <p>
                    {!account ? t('square.none')
                      : pos.merchant ? t('square.connected', { merchant: pos.merchant })
                      : t('square.ready')}
                  </p>
                )}
                {pos.location && <p className="text-muted-foreground">{t('square.location', { location: pos.location })}</p>}
              </div>

              {switchedOn && pos.status === 'none' && (
                <div className="flex flex-wrap gap-2">
                  <Button leftIcon={<Plug className="h-4 w-4" />} onClick={() => connect()} {...button('connect')}>{t('square.connect')}</Button>
                  {canTest && <Button variant="outline" onClick={() => connect(true)} {...button('test')}>{t('square.connectTest')}</Button>}
                </div>
              )}

              {switchedOn && pos.status === 'needs_location' && (ticket ? (
                <LocationPicker
                  branchId={branchId}
                  ticket={ticket}
                  saving={busy === 'location'}
                  disabled={locked}
                  onSave={(location_id) => act('location', 'set_location', { ticket, location_id }, t('square.ready'))}
                />
              ) : (
                <p className="text-sm">{t('location.again')}</p>
              ))}

              {pos.problem && <Problem>{t(`errors.${pos.problem}`)}</Problem>}

              {switchedOn && pos.status === 'active' && (
                <>
                  <ul className="space-y-1 text-sm text-muted-foreground">
                    <li>{t('sync.linked', { count: pos.linked })}</li>
                    <li>{pos.lastSync ? t('sync.last', { when: pos.lastSync }) : t('sync.never')}</li>
                    {pos.newItems > 0 && <li className="font-semibold text-foreground">{t('import.newItems', { count: pos.newItems })}</li>}
                  </ul>
                  <div className="flex flex-wrap gap-2">
                    {canImport && (
                      <Button
                        leftIcon={<Download className="h-4 w-4" />}
                        onClick={startImport}
                        {...button('import')}
                        // Another import would throw away the only copy of the links that are still to be saved.
                        disabled={locked || added?.link === 'failed'}
                      >
                        {t('import.button')}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      leftIcon={<RefreshCw className="h-4 w-4" />}
                      onClick={() => act('sync', 'sync_now', {}, t('sync.started'))}
                      {...button('sync')}
                    >
                      {t('sync.now')}
                    </Button>
                  </div>
                  {!canImport && <p className="text-xs text-muted-foreground">{t('import.noAccess')}</p>}
                  <PushSwitch
                    on={pos.orderPush}
                    waiting={!pos.orderAccess}
                    disabled={locked}
                    onChange={(on) => act('push', 'set_push', { on })}
                  />
                </>
              )}

              {account && (
                <div className="flex flex-wrap gap-2">
                  {switchedOn && (pos.status !== 'active' || askOrders) && (
                    <Button
                      variant={ticket ? 'outline' : 'primary'}
                      leftIcon={<Plug className="h-4 w-4" />}
                      onClick={() => connect(pos.test && canTest)}
                      {...button(pos.test && canTest ? 'test' : 'connect')}
                    >
                      {t('square.again')}
                    </Button>
                  )}
                  <Button variant="ghost" leftIcon={<Unplug className="h-4 w-4" />} onClick={disconnect} {...button('disconnect')}>
                    {t('disconnect')}
                  </Button>
                </div>
              )}
            </Card>

            <Card className="space-y-3 p-5">
              <h2 className="font-display text-lg font-semibold">{t('jobs.title')}</h2>
              {pos.jobs.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('jobs.none')}</p>
              ) : (
                <ul className="divide-y divide-border">
                  {pos.jobs.map((j) => (
                    <li key={j.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">{t(`jobs.kind.${j.kind}`)}</p>
                        {j.at && <p className="text-xs text-muted-foreground">{j.at}</p>}
                        <p>{t(`jobs.reason.${j.reason}`)}</p>
                        {j.detail && <p className="break-words text-xs text-muted-foreground">{j.detail}</p>}
                      </div>
                      {switchedOn && pos.status === 'active' && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-touch"
                          aria-label={`${t('jobs.retry')}: ${t(`jobs.kind.${j.kind}`)}${j.at ? `, ${j.at}` : ''}`}
                          onClick={() => act(j.id, 'retry', { job_id: j.id })}
                          {...button(j.id)}
                        >
                          {t('jobs.retry')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        )}

        <Card className="p-5 text-sm">
          <h2 className="font-display text-lg font-semibold">{t('others.title')}</h2>
          <p className="text-muted-foreground">{t('others.hint')}</p>
        </Card>

        {step && (
          <div ref={importRef} tabIndex={-1} className="scroll-mt-4 rounded-2xl focus:outline-none">
            <Card className="p-5">
              {review ? (
                <AiImportReview
                  source="pos"
                  draft={review.draft}
                  onChange={(draft) => setReview({ ...review, draft })}
                  categories={review.categories}
                  stations={review.stations}
                  currency={currency}
                  busy={busy === 'submit' || busy === 'discard' ? busy : null}
                  error={importError}
                  onSubmit={submit}
                  onDiscard={discardReview}
                />
              ) : added && (
                <div className="space-y-3">
                  <h2 className="font-display text-lg font-semibold">{tImport('done.title')}</h2>
                  <p className="text-sm">
                    {tImport('done.summary', { items: added.summary.items, groups: added.summary.groups, categories: added.summary.categories })}
                  </p>
                  {!added.published && <p className="text-sm text-muted-foreground">{tImport('done.offNote')}</p>}
                  <p role="status" className="text-sm text-muted-foreground">{added.link === 'busy' && t('import.linking')}</p>
                  {added.link === 'failed' && <Problem>{t('import.linkFailed')}</Problem>}
                  {importError && <Problem>{importError}</Problem>}
                  <div className="flex flex-wrap gap-2">
                    {added.link === 'failed' ? (
                      <Button onClick={() => link(added)} disabled={busy !== null}>{t('jobs.retry')}</Button>
                    ) : (
                      <Link href={`/b/${branchId}/menu`} className={buttonVariants({ variant: 'primary' })}>{tImport('done.openMenu')}</Link>
                    )}
                    <Button variant="ghost" onClick={undoImport} loading={busy === 'undo'} disabled={busy !== null || added.link === 'busy'}>
                      {tImport('done.undo')}
                    </Button>
                  </div>
                </div>
              )}
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}

function BranchSwitch({ branchId, switchedOn, disabled }: { branchId: string; switchedOn: boolean; disabled: boolean }) {
  const t = useTranslations('pos.enable');
  const tErrors = useTranslations('errors');
  const router = useRouter();
  const [on, setOn] = React.useState(switchedOn);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => setOn(switchedOn), [switchedOn]);

  const change = async (next: boolean) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setOn(next);
    const { error: failed } = await patchBranchSettings(branchId, { pos_integration_enabled: next });
    setSaving(false);
    if (failed) {
      console.error('[pos] switch failed', failed.message);
      setOn(!next);
      setError(tErrors(failed.code === '42501' ? 'permissionDenied' : 'generic'));
      return;
    }
    router.refresh();
  };

  return (
    <Card className="mt-4 p-4 text-sm">
      <label className="flex min-h-touch cursor-pointer items-center gap-3">
        <input
          type="checkbox"
          role="switch"
          className="focus-ring h-5 w-5 shrink-0 accent-primary"
          checked={on}
          disabled={disabled}
          onChange={(e) => void change(e.target.checked)}
        />
        <span className="font-semibold">{t('label')}</span>
      </label>
      <p role="status" className="text-muted-foreground">{!on && t('offNote')}</p>
      {error && <Problem className="mt-3">{error}</Problem>}
    </Card>
  );
}

/** Which of the account's locations is this branch: asked once, by the browser that came back from Square. */
function LocationPicker({ branchId, ticket, saving, disabled, onSave }: {
  branchId: string;
  ticket: string;
  saving: boolean;
  disabled: boolean;
  onSave: (id: string) => void;
}) {
  const t = useTranslations('pos.location');
  const errorText = usePosError();
  const [places, setPlaces] = React.useState<{ id: string; name: string }[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [chosen, setChosen] = React.useState('');

  React.useEffect(() => {
    let current = true;
    void posCall<{ locations: { id: string; name: string }[] }>(branchId, 'locations', { ticket }).then(({ data, error: code }) => {
      if (!current) return;
      if (code !== null) return setError(errorText(code));
      setPlaces(data.locations);
      if (data.locations.length === 1) setChosen(data.locations[0]!.id);
    });
    return () => {
      current = false;
    };
    // errorText is a new function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, ticket]);

  if (error) return <Problem>{error}</Problem>;
  if (!places) return <p role="status" className="text-sm text-muted-foreground">{t('loading')}</p>;
  if (!places.length) return <p className="text-sm">{t('none')}</p>;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(chosen);
      }}
    >
      <label className="block space-y-1 text-sm font-medium">
        <span>{t('label')}</span>
        <select value={chosen} onChange={(e) => setChosen(e.target.value)} disabled={disabled} className="input">
          <option value="" disabled>{t('choose')}</option>
          {places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      <Button type="submit" loading={saving} disabled={disabled || !chosen}>{t('save')}</Button>
    </form>
  );
}

/** The server decides: only it may read whether the platform allows sending orders, so the switch asks and says no. */
function PushSwitch({ on, waiting, disabled, onChange }: {
  on: boolean;
  waiting: boolean;
  disabled: boolean;
  /** Whether it was saved. */
  onChange: (on: boolean) => Promise<boolean>;
}) {
  const t = useTranslations('pos.push');
  const noteId = React.useId();
  const [checked, setChecked] = React.useState(on);
  React.useEffect(() => setChecked(on), [on]);
  const change = async (next: boolean) => {
    setChecked(next);
    if (!(await onChange(next))) setChecked(!next);
  };
  return (
    <div className="text-sm">
      <label className="flex min-h-touch cursor-pointer items-center gap-3">
        <input
          type="checkbox"
          role="switch"
          className="focus-ring h-5 w-5 shrink-0 accent-primary"
          checked={checked}
          disabled={disabled}
          aria-describedby={waiting ? noteId : undefined}
          onChange={(e) => void change(e.target.checked)}
        />
        <span className="font-semibold">{t('label')}</span>
      </label>
      {waiting && <p id={noteId} className="text-xs text-muted-foreground">{t('waiting')}</p>}
    </div>
  );
}
