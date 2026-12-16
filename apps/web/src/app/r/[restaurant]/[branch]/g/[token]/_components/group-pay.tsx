'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { formatMoney } from '@favornoms/shared';
import { Button } from '@favornoms/ui';
import { StripeCardForm, type CardFormApi, type CardFormState } from '@/components/card-payment/stripe-card-form';
import { isDefiniteCardFailure } from '@/lib/card-payment';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import { holdStatus, requestHold, type GroupPayment, type HoldAnswer, type SaveAs } from '@/lib/group-api';
import { earlyChargeAtMs, holdErrorKey, holdLabels, payPanel, payStateOf, type PayRole } from './group-pay-model';

interface Props {
  role: PayRole;
  /** Who asks for the hold: the Participant's tokens, or the Organizer form (the guarantee). */
  as: SaveAs;
  /** The newest row of this person (of the guarantee for the Organizer). */
  payment: GroupPayment | null;
  /** The latest hold answer (save_lines' or hold's); the page keeps it so a save can hand one in. */
  hold: HoldAnswer | undefined;
  onHold: (hold: HoldAnswer | undefined) => void;
  roundOpen: boolean;
  cutoffAt: string | null;
  timezone: string;
  /** Reads the page's data again (the row behind `payment`). */
  onChanged: () => Promise<void>;
  /** Stores the payer's e-mail (Q13); resolves to an error text, or null when saved. */
  onEmail?: (email: string) => Promise<string | null>;
  /** A Participant whose saved picks their own card pays for (paysOwnShare). */
  owes?: boolean;
}

/**
 * A card group's pay area (money §19.6): the hold's card form (Stripe's Payment Element, manual
 * capture), its state line, and the way to a new hold. One `hold_status` after the card confirms;
 * the pages' own polls show every later change.
 */
export function GroupPay({ role, as, payment, hold, onHold, roundOpen, cutoffAt, timezone, onChanged, onEmail, owes }: Props) {
  const t = useTranslations('group');
  const locale = useLocale();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [formState, setFormState] = React.useState<CardFormState>('loading');
  const [formKey, setFormKey] = React.useState(0);
  const [email, setEmail] = React.useState('');
  const form = React.useRef<CardFormApi | null>(null);
  const emailId = React.useId();

  const live = hold && 'client_secret' in hold ? hold : null;
  const state = payStateOf(payment);
  // A hold answer of null this visit means the server found nothing to hold.
  const panel = payPanel({ role, state, roundOpen, liveHold: !!live, owes: !!owes && hold === undefined });
  const cutoffMs = cutoffAt ? Date.parse(cutoffAt) : null;
  const time = (ms: number) => bookedTimeLabel(new Date(ms).toISOString(), timezone, locale);

  const askHold = React.useCallback(async () => {
    setBusy(true);
    setError(null);
    const res = await requestHold(as);
    setBusy(false);
    if (res.error) {
      if (res.error.code === 'email_required') onHold({ email_required: true });
      else setError(t(`errors.${holdErrorKey(res.error.code)}`));
      return;
    }
    onHold(res.data.hold);
    // Nothing to hold (keep, or owed under 50 cents): the row as it stands now.
    if (!res.data.hold) await onChanged();
  }, [as, onHold, onChanged, t]);

  // The first guarantee is asked for once by itself: the group opens when it is held (§6.2).
  const asked = React.useRef(false);
  React.useEffect(() => {
    if (panel.action !== 'auto' || hold !== undefined || asked.current) return;
    asked.current = true;
    void askHold();
  }, [panel.action, hold, askHold]);

  const confirm = async () => {
    const card = form.current;
    if (!live || !card || busy) return;
    setBusy(true);
    setError(null);
    try {
      // First await of the tap: Stripe checks the details here (the deferred form's rule).
      const submitted = await card.submit();
      if (submitted.error) {
        setError(submitted.error.message ?? t('errors.hold_failed'));
        return;
      }
      const outcome = await card.confirm(live.client_secret, `${window.location.origin}${window.location.pathname}`);
      if (outcome.error && isDefiniteCardFailure(outcome.error)) {
        // Stripe's own words in the payer's language; the same intent takes another card.
        setError(outcome.error.message ?? t('pay.state.declined'));
        return;
      }
      // Anything else may have gone through: the intent decides, then the page reads the row again.
      const status = await holdStatus(as, live.payment_id);
      if (outcome.error || status.error) setError(outcome.error?.message ?? t('errors.hold_failed'));
      await onChanged();
      onHold(undefined);
    } catch (err) {
      console.error('group_hold_confirm_failed', (err as Error)?.message);
      setError(t('errors.hold_failed'));
    } finally {
      setBusy(false);
    }
  };

  const saveEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onEmail || busy) return;
    setBusy(true);
    setError(null);
    const problem = await onEmail(email.trim());
    setBusy(false);
    if (problem) {
      setError(problem);
      return;
    }
    await askHold();
  };

  const errorLine = error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;

  if (roundOpen && live) {
    const labels = holdLabels(role);
    const amount = formatMoney(live.amount_cents / 100);
    // Read only here: the form appears after a tap, never in the server render.
    const early = earlyChargeAtMs({ role, cutoffMs, captureBeforeMs: null, authorizedAtMs: Date.now() });
    return (
      <section className="space-y-3 rounded-2xl border border-border bg-card p-4" aria-label={labels.title ? t(`pay.${labels.title}`) : undefined}>
        {labels.title && <h2 className="font-display text-lg font-bold">{t(`pay.${labels.title}`)}</h2>}
        <p className="text-sm">{t(`pay.${labels.note}`, { amount })}</p>
        {early !== null && cutoffMs !== null && (
          <p className="text-sm text-muted-foreground">{t('pay.earlyNote', { date: time(cutoffMs), chargeDate: time(early) })}</p>
        )}
        {live.card ? (
          <>
            <StripeCardForm
              key={formKey}
              publishableKey={live.card.publishable_key}
              stripeAccount={live.card.stripe_account}
              locale={locale}
              amountCents={live.amount_cents}
              captureMethod="manual"
              onApi={(api) => {
                form.current = api;
              }}
              onStateChange={setFormState}
            />
            {errorLine}
            {formState === 'failed' ? (
              <Button
                variant="outline"
                fullWidth
                onClick={() => {
                  setFormState('loading');
                  setFormKey((k) => k + 1);
                }}
              >
                {t('host.tryAgain')}
              </Button>
            ) : (
              <Button variant="gradient" fullWidth loading={busy} disabled={busy || formState !== 'ready'} onClick={() => void confirm()}>
                {t(`pay.${labels.button}`, { amount })}
              </Button>
            )}
          </>
        ) : (
          // A hold made without a publishable key (the stub) cannot be confirmed in a browser.
          <p role="alert" className="text-sm text-destructive">
            {t('errors.stripe_not_configured')}
          </p>
        )}
      </section>
    );
  }

  if (roundOpen && hold && 'email_required' in hold) {
    return (
      <form onSubmit={saveEmail} className="space-y-3 rounded-2xl border border-border bg-card p-4">
        <p role="alert" className="text-sm font-medium">
          {t('errors.email_required')}
        </p>
        {onEmail && (
          <>
            <label htmlFor={emailId} className="block text-sm font-medium">
              {t('pay.emailLabel')}
            </label>
            <input
              id={emailId}
              type="email"
              required
              maxLength={254}
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base"
            />
            {errorLine}
            <Button type="submit" fullWidth loading={busy} disabled={busy}>
              {t('host.tryAgain')}
            </Button>
          </>
        )}
      </form>
    );
  }

  const holdError = roundOpen && hold && 'error' in hold ? hold.error : null;
  const showButton = (panel.action !== null && panel.action !== 'auto') || (!!(holdError || error) && roundOpen);
  const asking = panel.action === 'auto' && busy;
  if (!panel.state && !showButton && !holdError && !error && !asking) return null;

  const amount = payment ? formatMoney(Number(payment.amount)) : '';
  const heldEarly =
    state === 'held' && payment?.capture_before
      ? earlyChargeAtMs({ role, cutoffMs, captureBeforeMs: Date.parse(payment.capture_before), authorizedAtMs: 0 })
      : null;
  const buttonKey = panel.action === 'renewHold' ? 'pay.renewHold' : panel.action === 'tryAgain' ? 'pay.tryAgain' : 'host.tryAgain';
  return (
    <section className="space-y-2 rounded-2xl border border-border bg-card p-4" aria-busy={asking || undefined}>
      {role === 'organizer' && panel.action === 'auto' && (
        <h2 className="font-display text-lg font-bold">{t('pay.guaranteeTitle')}</h2>
      )}
      {panel.state && (
        <p role="status" className="text-sm font-semibold">
          {t(`pay.state.${panel.state}`, { amount })}
        </p>
      )}
      {role === 'organizer' && state === 'rehold_needed' && roundOpen && <p className="text-sm">{t('pay.renewNote')}</p>}
      {heldEarly !== null && cutoffMs !== null && (
        <p className="text-sm text-muted-foreground">{t('pay.earlyNote', { date: time(cutoffMs), chargeDate: time(heldEarly) })}</p>
      )}
      {holdError && !error && (
        <p role="alert" className="text-sm text-destructive">
          {t(`errors.${holdErrorKey(holdError)}`)}
        </p>
      )}
      {errorLine}
      {showButton && (
        <Button variant="outline" fullWidth loading={busy} disabled={busy} onClick={() => void askHold()}>
          {t(buttonKey)}
        </Button>
      )}
    </section>
  );
}
