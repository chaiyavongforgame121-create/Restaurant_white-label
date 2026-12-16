'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { LayoutGroup } from 'framer-motion';
import { AlertTriangle, ListVideo, Pencil, Plus, RefreshCw, Trash2, Tv } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import {
  DEFAULT_UI_LOCALE,
  SIGNAGE_IMAGE_CAP,
  SIGNAGE_SCREEN_CAP,
  UI_LOCALES,
  UI_LOCALE_NAMES,
  intlLocaleFor,
  isUiLocale,
  screenOnline,
} from '@favornoms/shared';
import { Badge, Button, Card, EmptyState, IconButton, Segmented, cn, useConfirm, usePrompt } from '@favornoms/ui';
import { AddScreenDialog } from './add-screen-dialog';
import { removeUnusedImages, signageTable } from './signage-data';
import {
  NAME_MAX,
  SCREEN_COLUMNS,
  cleanName,
  contentImagePaths,
  type Orientation,
  type SignagePlaylist,
  type SignageScreen,
} from './signage-model';

interface Props {
  branchId: string;
  /** null when a read failed: an empty list would read as "no screens yet". */
  screens: SignageScreen[] | null;
  playlists: SignagePlaylist[] | null;
  imageCount: number;
  /** The branch switch signage_enabled, as the page read it. */
  switchOn: boolean;
  /** branch.settings (owner, admin): what patch_branch_settings needs. */
  canSwitch: boolean;
  /** The storefront's /screen address the TV opens. */
  playerUrl: string;
  timeZone: string;
  /** The server's clock, so the first render matches the HTML it sent. */
  now: number;
}

const playlistColumns = 'id, name, created_at';

export function SignageView({ branchId, screens, playlists, imageCount, switchOn, canSwitch, playerUrl, timeZone, now }: Props) {
  const t = useTranslations('signage');
  const tc = useTranslations('common');
  const router = useRouter();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const [screenList, setScreenList] = React.useState<SignageScreen[]>(screens ?? []);
  const [playlistList, setPlaylistList] = React.useState<SignagePlaylist[]>(playlists ?? []);
  const [images, setImages] = React.useState(imageCount);
  // A new server read (router.refresh after a change, or another tab's) wins over the local copy.
  React.useEffect(() => setScreenList(screens ?? []), [screens]);
  React.useEffect(() => setPlaylistList(playlists ?? []), [playlists]);
  React.useEffect(() => setImages(imageCount), [imageCount]);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState(0);
  const [clock, setClock] = React.useState(now);
  React.useEffect(() => {
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);

  const fail = (context: string, err: unknown) => {
    console.error(`[signage] ${context} failed`, err);
    setProblem(t('errors.generic'));
  };

  const seenFormat = React.useMemo(() => {
    const opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
    try {
      return new Intl.DateTimeFormat(intlLocaleFor(locale), { ...opts, timeZone });
    } catch {
      return new Intl.DateTimeFormat(intlLocaleFor(locale), opts);
    }
  }, [locale, timeZone]);

  const replaceScreen = (row: SignageScreen) => setScreenList((cur) => cur.map((s) => (s.id === row.id ? row : s)));

  type ScreenPatch = Partial<Pick<SignageScreen, 'name' | 'playlist_id' | 'orientation' | 'locale'>>;
  const updateScreen = async (screen: SignageScreen, patch: ScreenPatch) => {
    setProblem(null);
    replaceScreen({ ...screen, ...patch });
    // .select().single(): an update RLS quietly skipped returns no row, and must not read as saved.
    const { data, error } = await signageTable('signage_screens')
      .update(patch as never)
      .eq('id', screen.id)
      .select(SCREEN_COLUMNS)
      .single();
    if (error || !data) {
      replaceScreen(screen);
      return fail('screen update', error);
    }
    replaceScreen(data as unknown as SignageScreen);
  };

  const askName = async (title: string, defaultValue = '') => {
    const value = await prompt({ title, defaultValue, required: true, confirmLabel: t('slides.save') });
    if (value === null) return null;
    const name = cleanName(value);
    if (!name) setProblem(t('errors.name', { max: NAME_MAX }));
    return name;
  };

  const renameScreen = async (screen: SignageScreen) => {
    const name = await askName(t('screens.rename'), screen.name);
    if (name && name !== screen.name) await updateScreen(screen, { name });
  };

  const removeScreen = async (screen: SignageScreen) => {
    const ok = await confirm({
      title: t('screens.removeConfirm', { name: screen.name }),
      confirmLabel: t('screens.remove'),
      destructive: true,
    });
    if (!ok) return;
    setProblem(null);
    const { data, error } = await signageTable('signage_screens').delete().eq('id', screen.id).select('id');
    if (error || !data || (data as unknown[]).length === 0) return fail('screen removal', error);
    setScreenList((cur) => cur.filter((s) => s.id !== screen.id));
    router.refresh();
  };

  const newPlaylist = async () => {
    const name = await askName(t('playlists.namePrompt'));
    if (!name) return;
    setProblem(null);
    const { data, error } = await signageTable('signage_playlists')
      .insert({ branch_id: branchId, name } as never)
      .select(playlistColumns)
      .single();
    if (error || !data) return fail('playlist create', error);
    router.push(`/b/${branchId}/signage/playlists/${(data as { id: string }).id}`);
  };

  const renamePlaylist = async (playlist: SignagePlaylist) => {
    const name = await askName(t('screens.rename'), playlist.name);
    if (!name || name === playlist.name) return;
    setProblem(null);
    const { data, error } = await signageTable('signage_playlists')
      .update({ name } as never)
      .eq('id', playlist.id)
      .select(playlistColumns)
      .single();
    if (error || !data) return fail('playlist rename', error);
    setPlaylistList((cur) => cur.map((p) => (p.id === playlist.id ? { ...p, name } : p)));
  };

  const deletePlaylist = async (playlist: SignagePlaylist) => {
    const ok = await confirm({
      title: t('playlists.deleteConfirm', { name: playlist.name }),
      confirmLabel: t('playlists.delete'),
      destructive: true,
    });
    if (!ok) return;
    setProblem(null);
    // Its slides go with it (cascade); their images are removed once nothing else shows them.
    const { data: slides, error: readErr } = await signageTable('signage_slides')
      .select('content')
      .eq('playlist_id', playlist.id);
    if (readErr) return fail('playlist slides read', readErr);
    const { data, error } = await signageTable('signage_playlists').delete().eq('id', playlist.id).select('id');
    if (error || !data || (data as unknown[]).length === 0) return fail('playlist delete', error);
    setPlaylistList((cur) => cur.filter((p) => p.id !== playlist.id));
    // The screens' foreign key sets their playlist to none.
    setScreenList((cur) => cur.map((s) => (s.playlist_id === playlist.id ? { ...s, playlist_id: null } : s)));
    const paths = ((slides ?? []) as Array<{ content: Record<string, unknown> | null }>).flatMap((s) => contentImagePaths(s.content));
    const removed = await removeUnusedImages(branchId, paths);
    setImages((n) => Math.max(0, n - removed));
    router.refresh();
  };

  const loaded = screens !== null && playlists !== null;
  const full = screenList.length >= SIGNAGE_SCREEN_CAP;

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-6 px-2 lg:px-0">
        <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
        <p className="mt-1 text-muted-foreground">{t('subtitle')}</p>
      </header>

      <SwitchCard branchId={branchId} initialOn={switchOn} canSwitch={canSwitch} />

      {problem && (
        <p role="alert" className="mt-4 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
          {problem}
        </p>
      )}

      {!loaded ? (
        <Card className="mt-6 p-6" role="alert">
          <p className="flex items-center gap-2 font-semibold text-danger">
            <AlertTriangle className="h-5 w-5" /> {t('errors.generic')}
          </p>
          <Button className="mt-4" variant="outline" leftIcon={<RefreshCw className="h-4 w-4" />} onClick={() => router.refresh()}>
            {tc('retry')}
          </Button>
        </Card>
      ) : (
        <div className="mt-6 grid gap-6 md:grid-cols-2 md:items-start">
          <Card className="p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-lg font-semibold">
                {t('screens.count', { count: screenList.length, max: SIGNAGE_SCREEN_CAP })}
              </h2>
              <Button
                variant="gradient"
                size="sm"
                leftIcon={<Plus className="h-4 w-4" />}
                disabled={full}
                onClick={() => setAdding((n) => n + 1)}
              >
                {t('screens.add')}
              </Button>
            </div>
            {full && (
              <p className="mt-2 text-sm text-muted-foreground">{t('errors.signage_screen_limit', { max: SIGNAGE_SCREEN_CAP })}</p>
            )}

            {screenList.length === 0 ? (
              <EmptyState icon={<Tv className="h-7 w-7" />} title={t('screens.empty')} className="py-8" />
            ) : (
              <ul className="mt-4 space-y-3">
                {screenList.map((screen) => {
                  const online = screenOnline(screen.last_seen_at, clock);
                  const id = `screen-${screen.id}`;
                  return (
                    <li key={screen.id} className="rounded-xl border border-border p-3">
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <p className="min-w-0 truncate font-semibold">{screen.name}</p>
                            <Badge variant={online ? 'success' : 'muted'}>
                              {online ? t('screens.online') : t('screens.offline')}
                            </Badge>
                          </div>
                          {screen.last_seen_at && (
                            <p className="mt-0.5 text-xs text-muted-foreground" suppressHydrationWarning>
                              {t('screens.lastSeen', { time: seenFormat.format(new Date(screen.last_seen_at)) })}
                            </p>
                          )}
                        </div>
                        <IconButton label={`${t('screens.rename')}: ${screen.name}`} size="sm" onClick={() => void renameScreen(screen)}>
                          <Pencil className="h-4 w-4" />
                        </IconButton>
                        <IconButton
                          label={`${t('screens.remove')}: ${screen.name}`}
                          size="sm"
                          className="text-danger"
                          onClick={() => void removeScreen(screen)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </IconButton>
                      </div>

                      <div className="mt-3 grid gap-3">
                        <label className="block text-sm font-medium">
                          {t('screens.playlist')}
                          <select
                            value={screen.playlist_id ?? ''}
                            onChange={(e) => void updateScreen(screen, { playlist_id: e.target.value || null })}
                            className="input mt-1 w-full"
                          >
                            <option value="">{t('screens.noPlaylist')}</option>
                            {playlistList.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div>
                          <p id={`${id}-orientation`} className="mb-1 text-sm font-medium">
                            {t('screens.orientation')}
                          </p>
                          {/* Its own layout group: every Segmented shares one pill id across the page. */}
                          <LayoutGroup id={id}>
                            <div aria-labelledby={`${id}-orientation`} role="group">
                              <Segmented<Orientation>
                                value={screen.orientation}
                                onChange={(orientation) => {
                                  if (orientation !== screen.orientation) void updateScreen(screen, { orientation });
                                }}
                                options={[
                                  { value: 'landscape', label: t('screens.landscape') },
                                  { value: 'portrait', label: t('screens.portrait') },
                                ]}
                                // The portrait label is long: on a phone each half wraps instead of running off.
                                className="flex w-full [&>button]:min-w-0 [&>button]:flex-1 [&>button]:justify-center [&>button]:text-center"
                              />
                            </div>
                          </LayoutGroup>
                        </div>
                        <label className="block text-sm font-medium">
                          {t('screens.language')}
                          <select
                            value={screen.locale}
                            onChange={(e) => void updateScreen(screen, { locale: e.target.value })}
                            className="input mt-1 w-full"
                          >
                            {UI_LOCALES.map((l) => (
                              <option key={l} value={l}>
                                {UI_LOCALE_NAMES[l]}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card className="p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-lg font-semibold">{t('playlists.title')}</h2>
              <Button variant="soft" size="sm" leftIcon={<Plus className="h-4 w-4" />} onClick={() => void newPlaylist()}>
                {t('playlists.new')}
              </Button>
            </div>

            {playlistList.length === 0 ? (
              <EmptyState icon={<ListVideo className="h-7 w-7" />} title={t('playlists.empty')} className="py-8" />
            ) : (
              <ul className="mt-4 divide-y divide-border">
                {playlistList.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 py-2">
                    <div className="min-w-0 flex-1 px-1">
                      <p className="truncate font-medium">{p.name}</p>
                      <p className="text-xs text-muted-foreground">{t('playlists.slides', { count: p.slide_count })}</p>
                    </div>
                    <Link
                      href={`/b/${branchId}/signage/playlists/${p.id}`}
                      aria-label={`${t('playlists.edit')}: ${p.name}`}
                      className="focus-ring inline-flex min-h-[44px] items-center rounded-xl px-3 text-sm font-semibold text-primary hover:bg-primary/10"
                    >
                      {t('playlists.edit')}
                    </Link>
                    <IconButton label={`${t('screens.rename')}: ${p.name}`} size="sm" onClick={() => void renamePlaylist(p)}>
                      <Pencil className="h-4 w-4" />
                    </IconButton>
                    <IconButton
                      label={`${t('playlists.delete')}: ${p.name}`}
                      size="sm"
                      className="text-danger"
                      onClick={() => void deletePlaylist(p)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-4 text-xs text-muted-foreground">
              {t('image.limit', { count: images, max: SIGNAGE_IMAGE_CAP })}
            </p>
          </Card>
        </div>
      )}

      <AddScreenDialog
        key={adding}
        open={adding > 0}
        onClose={() => setAdding(0)}
        branchId={branchId}
        playlists={playlistList}
        playerUrl={playerUrl}
        onAdded={(row) => {
          setAdding(0);
          if (row) setScreenList((cur) => [...cur.filter((s) => s.id !== row.id), row]);
          router.refresh();
        }}
      />
    </div>
  );
}

/** signage_enabled: saves the moment it is flipped, like the branch page's Delivery switch. */
function SwitchCard({ branchId, initialOn, canSwitch }: { branchId: string; initialOn: boolean; canSwitch: boolean }) {
  const t = useTranslations('signage');
  const router = useRouter();
  const [on, setOn] = React.useState(initialOn);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // A press before hydration would be lost or replayed against a state the merchant never saw.
  const [hydrated, setHydrated] = React.useState(false);
  React.useEffect(() => setHydrated(true), []);
  React.useEffect(() => setOn(initialOn), [initialOn]);
  const labelId = `signage-switch-${branchId}`;

  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    const { data, error: rpcErr } = await getBrowserClient().rpc('patch_branch_settings', {
      p_branch_id: branchId,
      p_patch: { signage_enabled: !on },
    });
    setSaving(false);
    if (rpcErr) {
      console.error('[signage] signage_enabled save failed', rpcErr);
      return setError(rpcErr.message.includes('not_authorized') ? t('switch.ownerOnly') : t('errors.generic'));
    }
    // The answer is the whole merged settings object: show what the server holds.
    setOn((data as Record<string, unknown> | null)?.signage_enabled === true);
    router.refresh();
  };

  return (
    <Card className="p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 id={labelId} className="font-display text-lg font-semibold">
            {t('switch.label')}
          </h2>
          {!on && <p className="mt-1 text-sm text-muted-foreground">{t('switch.offHint')}</p>}
          {!canSwitch && <p className="mt-1 text-sm text-muted-foreground">{t('switch.ownerOnly')}</p>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby={labelId}
          disabled={!canSwitch || !hydrated || saving}
          onClick={() => void toggle()}
          className={cn(
            'focus-ring relative mt-1 inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50',
            on ? 'bg-primary' : 'bg-muted-foreground/30',
          )}
        >
          <span
            aria-hidden
            className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transition-transform', on ? 'translate-x-6' : 'translate-x-1')}
          />
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-3 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
          {error}
        </p>
      )}
    </Card>
  );
}
