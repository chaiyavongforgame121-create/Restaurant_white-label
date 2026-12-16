'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { QRCodeSVG } from 'qrcode.react';
import { Button, copyText, Sheet } from '@favornoms/ui';

/**
 * Invite people (§9.3): the share link (copy, share, QR), a ready-made reminder, email invites and
 * a reminder email to those who have not picked. Email is best effort (host.emailHint).
 */
export function SharePanel({
  link,
  title,
  cutoffLabel,
  initiallyOpen,
  canRemind,
  onInvite,
  onRemind,
}: {
  /** Absolute, once the page knows its origin; '' before. */
  link: string;
  title: string;
  cutoffLabel: string | null;
  initiallyOpen: boolean;
  canRemind: boolean;
  /** Resolves to the number emailed, or null when refused (the page shows why). */
  onInvite: (emails: string[]) => Promise<number | null>;
  onRemind: () => Promise<number | null>;
}) {
  const t = useTranslations('group');
  const [open, setOpen] = React.useState(initiallyOpen);
  const [qr, setQr] = React.useState(false);
  const [copied, setCopied] = React.useState<string | null>(null);
  const [emails, setEmails] = React.useState('');
  const [sent, setSent] = React.useState<number | null>(null);
  const [busy, setBusy] = React.useState(false);

  const copy = async (what: string, text: string) => {
    if (await copyText(text)) {
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 2000);
    }
  };
  const share = async () => {
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, url: link });
        return;
      } catch {
        /* dismissed, or refused: copying still gets the link out */
      }
    }
    await copy('link', link);
  };
  const run = async (fn: () => Promise<number | null>) => {
    setBusy(true);
    setSent(await fn());
    setBusy(false);
  };

  return (
    <section className="rounded-2xl border border-border bg-card p-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="group-share-panel"
        onClick={() => setOpen((o) => !o)}
        className="focus-ring flex min-h-touch w-full items-center justify-between text-left font-display text-lg font-bold"
      >
        {t('host.invite')}
        <span aria-hidden>{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div id="group-share-panel" className="mt-3 space-y-4">
          <input
            readOnly
            value={link}
            aria-label={t('host.copyLink')}
            onFocus={(e) => e.currentTarget.select()}
            className="focus-ring h-11 w-full rounded-xl border border-border bg-muted px-3 text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => copy('link', link)} disabled={!link}>
              {copied === 'link' ? t('host.copied') : t('host.copyLink')}
            </Button>
            <Button size="sm" variant="outline" onClick={share} disabled={!link}>
              {t('host.share')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setQr(true)} disabled={!link} aria-haspopup="dialog">
              {t('host.qr')}
            </Button>
            {cutoffLabel && (
              <Button
                size="sm"
                variant="outline"
                disabled={!link}
                onClick={() => copy('reminder', t('host.reminderText', { title, time: cutoffLabel, link }))}
              >
                {copied === 'reminder' ? t('host.copied') : t('host.copyReminder')}
              </Button>
            )}
          </div>
          {copied && (
            <p className="sr-only" role="status">
              {t('host.copied')}
            </p>
          )}

          <div className="space-y-2">
            <label htmlFor="group-invite-emails" className="text-sm font-medium">
              {t('host.inviteEmail')}
            </label>
            <textarea
              id="group-invite-emails"
              rows={3}
              value={emails}
              onChange={(e) => setEmails(e.target.value)}
              className="focus-ring w-full rounded-xl border border-border bg-card px-3 py-2 text-base"
            />
            <p className="text-xs text-muted-foreground">{t('host.emailHint')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                loading={busy}
                disabled={busy || !emails.trim()}
                onClick={() =>
                  run(async () => {
                    const list = emails.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean);
                    const n = await onInvite(list);
                    if (n !== null) setEmails('');
                    return n;
                  })
                }
              >
                {t('host.inviteSend')}
              </Button>
              {canRemind && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => run(onRemind)}>
                  {t('host.remind')}
                </Button>
              )}
            </div>
            {sent !== null && (
              <p className="text-sm" role="status">
                {t('host.reminded', { count: sent })}
              </p>
            )}
          </div>
        </div>
      )}
      <Sheet open={qr} onClose={() => setQr(false)} title={t('host.qr')} ariaLabel={t('host.qr')}>
        <div className="flex justify-center px-5 pb-8 pt-2">
          {link && <QRCodeSVG value={link} size={240} marginSize={2} title={title} />}
        </div>
      </Sheet>
    </section>
  );
}
