'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { getBrowserClient } from '@favornoms/database/client';
import { SIGNAGE_SCREEN_CAP } from '@favornoms/shared';
import { Button, Sheet } from '@favornoms/ui';
import { signageTable } from './signage-data';
import {
  NAME_MAX,
  SCREEN_COLUMNS,
  cleanCode,
  cleanName,
  signageErrorKey,
  type SignagePlaylist,
  type SignageScreen,
} from './signage-model';

interface Props {
  open: boolean;
  onClose: () => void;
  branchId: string;
  playlists: SignagePlaylist[];
  playerUrl: string;
  /** The new screen as read back; null when it was made but could not be read (the page reloads). */
  onAdded: (screen: SignageScreen | null) => void;
}

/** Add screen: the TV shows a 6-digit code, staff type it here (signage_claim_code). */
export function AddScreenDialog({ open, onClose, branchId, playlists, playerUrl, onAdded }: Props) {
  const t = useTranslations('signage');
  const [code, setCode] = React.useState('');
  const [name, setName] = React.useState('');
  const [playlistId, setPlaylistId] = React.useState(playlists[0]?.id ?? '');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const ids = React.useId();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const cleanedCode = cleanCode(code);
    if (!cleanedCode) return setError(t('errors.pairing_code_invalid'));
    const cleanedName = cleanName(name);
    if (!cleanedName) return setError(t('errors.name', { max: NAME_MAX }));
    setBusy(true);
    setError(null);
    const { data: screenId, error: rpcErr } = await getBrowserClient().rpc(
      'signage_claim_code' as never,
      { p_branch_id: branchId, p_code: cleanedCode, p_name: cleanedName } as never,
    );
    if (rpcErr || !screenId) {
      setBusy(false);
      if (rpcErr) console.error('[signage] signage_claim_code failed', rpcErr);
      // A wrong or expired code answers null rather than raising, so the attempt still counts.
      return setError(t(`errors.${rpcErr ? signageErrorKey(rpcErr) : 'pairing_code_invalid'}`, { max: SIGNAGE_SCREEN_CAP }));
    }
    // The screen exists from here on: a failed playlist write or read-back still closes the dialog.
    const id = screenId as unknown as string;
    const { data, error: readErr } = playlistId
      ? await signageTable('signage_screens').update({ playlist_id: playlistId } as never).eq('id', id).select(SCREEN_COLUMNS).single()
      : await signageTable('signage_screens').select(SCREEN_COLUMNS).eq('id', id).single();
    if (readErr) console.error('[signage] new screen write/read failed', readErr);
    setBusy(false);
    onAdded((data as unknown as SignageScreen | null) ?? null);
  };

  return (
    <Sheet open={open} onClose={onClose} side="right" title={t('add.title')} ariaLabel={t('add.title')}>
      <form onSubmit={submit} className="space-y-5 px-5 pb-6 pt-2">
        <ol className="list-decimal space-y-2 pl-5 text-sm">
          <li>{t('add.step1', { url: playerUrl })}</li>
          <li>{t('add.step2')}</li>
        </ol>

        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('add.code')}</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            inputMode="numeric"
            pattern="[0-9]{6}"
            autoComplete="off"
            maxLength={6}
            required
            aria-describedby={error ? `${ids}-err` : undefined}
            className="input text-center font-mono text-2xl tracking-[0.4em]"
          />
        </label>

        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('add.name')}</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={NAME_MAX}
            required
            placeholder={t('add.namePlaceholder')}
            className="input"
          />
        </label>

        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('screens.playlist')}</span>
          <select value={playlistId} onChange={(e) => setPlaylistId(e.target.value)} className="input w-full">
            <option value="">{t('screens.noPlaylist')}</option>
            {playlists.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>

        {error && (
          <p id={`${ids}-err`} role="alert" className="rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
            {error}
          </p>
        )}

        <Button type="submit" variant="gradient" fullWidth loading={busy}>
          {t('add.submit')}
        </Button>
        <p className="text-xs text-muted-foreground">{t('add.devices')}</p>
      </form>
    </Sheet>
  );
}
