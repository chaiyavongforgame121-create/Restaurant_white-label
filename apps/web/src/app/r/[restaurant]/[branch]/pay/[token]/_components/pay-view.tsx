'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { CheckCircle2, Clock, LogIn } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { FUNCTION_REGION_QUERY, getSupabaseEnv } from '@favornoms/database/env';
import { formatMoney } from '@favornoms/shared';
import { Button } from '@favornoms/ui';
import { isDefiniteCardFailure } from '@/lib/card-payment';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import {
  StripeCardForm,
  type CardFormApi,
  type CardFormState,
} from '@/components/card-payment/stripe-card-form';
import {
  chargeCents,
  countdownLabel,
  crossedAnnouncement,
  emailRequired,
  needsAgreement,
  needsPayerFields,
  payButtonLabel,
  payRefusal,
  payViewState,
  policyLines,
  showsCountdown,
  statusResult,
  subjectLink,
  validEmail,
  whatKey,
  type PayLinkView,
  type PayResult,
} from './pay-model';

interface Props {
  token: string;
  /** The storefront's public base (/r/{web-address} or the long form). */
  base: string;
  view: PayLinkView | null;
  /** The server could not reach pay-link (not a 404): offer a reload, not "not found". */
  loadFailed: boolean;
  signedIn: boolean;
  timeZone: string | null;
  /** What the branch has switched on: the event's or plan's page opens only while it is. */
  features: { catering?: boolean; meal_plans?: boolean };
  /** The server's clock at render, so the first paint is the same on both sides. */
  renderedAt: number;
}

/** pay-link, as the payer (their session when signed in: a save-required link needs it). */
async function callPayLink(body: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  const { data: session } = await getBrowserClient().auth.getSession();
  const { url, publishableKey } = getSupabaseEnv();
  const res = await fetch(`${url}/functions/v1/pay-link?${FUNCTION_REGION_QUERY}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: publishableKey,
      Authorization: `Bearer ${session?.session?.access_token ?? publishableKey}`,
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, data };
}

/** The public pay page (money core §10.1): one payment for one purpose, paid by card. */
export function PayView({ token, base, view, loadFailed, signedIn, timeZone, features, renderedAt }: Props) {
  const t = useTranslations('payments.pay');
  const locale = useLocale();
  const router = useRouter();
  const selfPath = `${base}/pay/${token}`;
  const backHref = view?.storefront.path ?? base;

  const [nowMs, setNowMs] = React.useState(renderedAt);
  const [result, setResult] = React.useState<PayResult | null>(null);
  // A refusal that overrides what the view said (the link needs a sign-in, or cannot take a card).
  const [override, setOverride] = React.useState<'signIn' | 'unavailable' | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [agreed, setAgreed] = React.useState(false);
  const [name, setName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [emailInvalid, setEmailInvalid] = React.useState(false);
  // The server wants an e-mail the link does not carry (a named payer without one): ask for it.
  const [askEmail, setAskEmail] = React.useState(false);
  const [formState, setFormState] = React.useState<CardFormState>('loading');
  const [formKey, setFormKey] = React.useState(0);
  const [policyOpen, setPolicyOpen] = React.useState(false);
  const [announcement, setAnnouncement] = React.useState('');
  const form = React.useRef<CardFormApi | null>(null);

  // A newer view (router.refresh after a refusal) starts from what it says.
  React.useEffect(() => {
    setResult(null);
    setOverride(null);
  }, [view]);

  // While a tap is in flight the form stays mounted (3-D Secure runs over it), even past the countdown.
  const state = override ?? (busy ? 'pay' : payViewState(view, nowMs));
  const open = view !== null && state === 'pay';
  const done = result === 'paid' || result === 'held' || result === 'cancelled' || result === 'processing';
  const ticking = open && !done && view !== null && showsCountdown(view);
  const msLeft = view ? Date.parse(view.expires_at) - nowMs : 0;

  React.useEffect(() => {
    if (!ticking) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);

  const lastLeft = React.useRef(msLeft);
  React.useEffect(() => {
    const mark = crossedAnnouncement(lastLeft.current, msLeft);
    lastLeft.current = msLeft;
    if (mark) setAnnouncement(t('timeLeft', { time: countdownLabel(msLeft) }));
  }, [msLeft, t]);

  // The terms are open by default on a tablet; a phone keeps them folded under their title.
  React.useEffect(() => {
    if (window.matchMedia('(min-width: 768px)').matches) setPolicyOpen(true);
  }, []);

  const checkStatus = React.useCallback(async () => {
    try {
      const res = await callPayLink({ action: 'status', token });
      if (res.status === 404) {
        router.refresh();
        return;
      }
      if (!res.ok) {
        setError(t('error'));
        return;
      }
      const next = statusResult(res.data?.state);
      setResult(next === 'form' ? null : next);
    } catch (err) {
      console.error('pay_link_status_failed', (err as Error)?.message);
      setError(t('error'));
    }
  }, [token, router, t]);

  // Back from a bank or wallet page (Stripe's return_url): drop its query, then ask where it stands.
  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('payment_intent')) return;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    void checkStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pay = async () => {
    const card = form.current;
    if (!view || !card || busy) return;
    const askPayer = needsPayerFields(view, signedIn) || askEmail;
    const typedEmail = email.trim();
    if (askPayer && (typedEmail ? !validEmail(typedEmail) : emailRequired(view, signedIn) || askEmail)) {
      setEmailInvalid(true);
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      // First await of the tap: Stripe checks the details (and opens a wallet sheet) here.
      const submitted = await card.submit();
      if (submitted.error) {
        setError(submitted.error.message ?? t('error'));
        return;
      }
      const res = await callPayLink({
        action: 'pay',
        token,
        ...(askPayer ? { name: name.trim() || undefined, email: typedEmail || undefined } : {}),
        agree_policy: agreed,
        save_card: view.save === 'required',
      });
      if (!res.ok) {
        const code = typeof res.data?.error === 'string' ? res.data.error : null;
        switch (payRefusal(code)) {
          case 'reload':
            router.refresh();
            return;
          case 'signIn':
            setOverride('signIn');
            return;
          case 'email':
            setAskEmail(true);
            setEmailInvalid(true);
            return;
          case 'unavailable':
            setOverride('unavailable');
            return;
          case 'checkStatus':
            await checkStatus();
            return;
          default:
            setError(t('error'));
            return;
        }
      }
      const secret = res.data?.client_secret;
      // The card is asked for exactly what this page showed, or not at all.
      if (typeof secret !== 'string' || res.data?.amount_cents !== chargeCents(view) || card.stripeAccount !== view.card?.stripe_account) {
        setOverride('unavailable');
        return;
      }
      const outcome = await card.confirm(secret, `${window.location.origin}${selfPath}`);
      if (outcome.error && isDefiniteCardFailure(outcome.error)) {
        // Stripe's own words, already in the payer's language; the same intent takes another card.
        setResult('failed');
        setError(outcome.error.message ?? null);
        return;
      }
      // Anything else may still have gone through: the link's status decides, and this line stays if it did not.
      if (outcome.error) setError(outcome.error.message ?? t('error'));
      await checkStatus();
    } catch (err) {
      console.error('pay_link_pay_failed', (err as Error)?.message);
      setError(t('error'));
    } finally {
      setBusy(false);
    }
  };

  const linkClass = 'focus-ring mt-4 inline-flex min-h-11 items-center text-sm font-medium text-primary underline-offset-4 hover:underline';
  const backLink = (
    <Link href={backHref} className={linkClass}>
      {t('backToMenu')}
    </Link>
  );
  const subject = view && subjectLink(view, backHref, features);
  // Once there is nothing to pay here: the event or plan first, as well as the menu. A closed link has it too, for its
  // payment may have been made another way.
  const links = (
    <div className="flex flex-wrap gap-x-6">
      {subject && (
        <Link href={subject.href} className={linkClass}>
          {t(subject.label)}
        </Link>
      )}
      {backLink}
    </div>
  );

  const shell = (children: React.ReactNode) => (
    <div className="container max-w-lg px-4 pb-8 pt-4 md:pt-10">
      <div className="md:rounded-3xl md:border md:border-border md:bg-card md:p-6 md:shadow-soft">
        <h1 className="font-display text-2xl font-bold">{t('title')}</h1>
        {children}
      </div>
    </div>
  );

  const sentence = (text: string, role: 'status' | 'alert' = 'status') =>
    shell(
      <>
        <p role={role} className="mt-4 text-base">
          {text}
        </p>
        {links}
      </>,
    );

  if (!view) {
    if (!loadFailed) return sentence(t('notFound'));
    return shell(
      <>
        <p role="alert" className="mt-4 text-base">
          {t('error')}
        </p>
        <Button className="mt-4" variant="outline" size="md" onClick={() => router.refresh()}>
          {t('tryAgain')}
        </Button>
      </>,
    );
  }

  const amountLabel = formatMoney(view.amount / 100);
  const chargeLabel = formatMoney(chargeCents(view) / 100);
  const orderNumber = view.order_number ?? '';

  if (state === 'paid' || result === 'paid' || result === 'held') {
    return shell(
      <div role="status" className="mt-4">
        <p className="flex items-center gap-2 text-lg font-semibold text-success">
          <CheckCircle2 className="h-6 w-6 shrink-0" aria-hidden />
          {result === 'held' ? t('held') : t('paid')}
        </p>
        {result !== 'held' && (
          <p className="mt-1 text-sm text-muted-foreground">
            {t('paidDetail', { amount: amountLabel, storefront: view.storefront.name })}
          </p>
        )}
        {links}
      </div>,
    );
  }
  if (state === 'expired') return sentence(t('expired'));
  if (state === 'cancelled' || result === 'cancelled') return sentence(t('cancelled'));
  if (state === 'notFound') return sentence(t('notFound'));
  if (state === 'unavailable') return sentence(t('unavailable'), 'alert');
  if (state === 'signIn') {
    return shell(
      <>
        <p className="mt-4 text-base">{t('signInRequired')}</p>
        <Link href={`${base}/sign-in?next=${encodeURIComponent(selfPath)}`} className="mt-4 inline-block">
          <Button variant="gradient" size="lg" leftIcon={<LogIn className="h-4 w-4" />}>
            {t('signIn')}
          </Button>
        </Link>
      </>,
    );
  }
  if (result === 'processing') return sentence(t('processing'));

  const card = view.card!;
  const policy = policyLines(view.policy);
  const askPayer = needsPayerFields(view, signedIn) || askEmail;
  const agreementNeeded = needsAgreement(view);
  const emailNeeded = emailRequired(view, signedIn) || askEmail;
  const emailErrorId = `pay-email-error-${token.slice(0, 6)}`;
  const deduction = view.policy?.processing_deduction_percent ?? 0;

  return shell(
    <>
      <section className="mt-4">
        {view.storefront.name && <p className="text-sm text-muted-foreground">{view.storefront.name}</p>}
        <p className="mt-1 font-medium">{t(whatKey(view), { orderNumber })}</p>
        <p className="mt-2 font-display text-3xl font-bold tabular-nums">{amountLabel}</p>
        {showsCountdown(view) ? (
          <p
            role="timer"
            className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-warning/15 px-3 py-1 text-sm font-semibold text-warning tabular-nums"
          >
            <Clock className="h-4 w-4" aria-hidden />
            {t('timeLeft', { time: countdownLabel(msLeft) })}
          </p>
        ) : view.due_at ? (
          <p className="mt-2 text-sm text-muted-foreground">
            {t('due', { date: bookedTimeLabel(view.due_at, timeZone, locale) })}
          </p>
        ) : null}
        <p aria-live="polite" className="sr-only">
          {announcement}
        </p>
      </section>

      {view.capture_method === 'manual' && (
        <p className="mt-4 rounded-2xl bg-muted/40 px-4 py-3 text-sm">{t('holdNote', { amount: chargeLabel })}</p>
      )}

      {agreementNeeded && (
        <div className="mt-4">
          <details
            open={policyOpen}
            onToggle={(e) => setPolicyOpen((e.currentTarget as HTMLDetailsElement).open)}
            className="rounded-2xl border border-border px-4 py-3"
          >
            <summary className="flex min-h-11 cursor-pointer items-center font-medium">{t('policyTitle')}</summary>
            <ul className="mt-1 space-y-1 text-sm">
              {policy.map((line) => (
                <li key={`${line.key}-${line.days}`}>
                  {line.key === 'policyTier'
                    ? t('policyTier', { days: line.days, percent: line.percent })
                    : t('policyNone', { days: line.days })}
                </li>
              ))}
              {deduction > 0 && <li>{t('processingDeduction', { percent: deduction })}</li>}
            </ul>
          </details>
          <label className="mt-3 flex min-h-11 cursor-pointer items-start gap-3 text-sm">
            <input
              type="checkbox"
              required
              className="mt-0.5 h-5 w-5 shrink-0 accent-primary"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
            />
            <span className="font-medium">{t('agreePolicy')}</span>
          </label>
        </div>
      )}

      {view.save === 'required' && (
        <p className="mt-4 text-sm text-muted-foreground">
          {t('saveRequiredLater', { storefront: view.storefront.name })}
        </p>
      )}

      {askPayer && (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {!view.payer_name && (
            <label className="block">
              <span className="mb-1 block text-sm font-medium">{t('name')}</span>
              <input
                className="focus-ring h-12 w-full rounded-xl border border-border bg-background px-3 text-base"
                value={name}
                maxLength={80}
                autoComplete="name"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          <label className="block">
            <span className="mb-1 block text-sm font-medium">{t('email')}</span>
            <input
              type="email"
              inputMode="email"
              className="focus-ring h-12 w-full rounded-xl border border-border bg-background px-3 text-base"
              value={email}
              maxLength={254}
              autoComplete="email"
              required={emailNeeded}
              aria-invalid={emailInvalid}
              aria-describedby={emailInvalid ? emailErrorId : undefined}
              onChange={(e) => {
                setEmail(e.target.value);
                setEmailInvalid(false);
              }}
            />
            {emailInvalid && (
              <span id={emailErrorId} role="alert" className="mt-1 block text-sm text-danger">
                {t('emailRequired')}
              </span>
            )}
          </label>
        </div>
      )}

      <div className="mt-4">
        <StripeCardForm
          key={formKey}
          publishableKey={card.publishable_key}
          stripeAccount={card.stripe_account}
          locale={locale}
          amountCents={chargeCents(view)}
          captureMethod={view.capture_method === 'manual' ? 'manual' : undefined}
          setupFutureUsage={view.save === 'required' ? 'off_session' : null}
          onApi={(api) => {
            form.current = api;
          }}
          onStateChange={setFormState}
        />
      </div>

      {(result === 'failed' || error) && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {result === 'failed' ? `${t('failed')}${error ? ` ${error}` : ''}` : error}
        </p>
      )}

      {formState === 'failed' ? (
        <div className="mt-3 space-y-2">
          <p role="alert" className="text-sm text-danger">
            {t('error')}
          </p>
          <Button
            variant="outline"
            size="md"
            fullWidth
            onClick={() => {
              setFormState('loading');
              setFormKey((k) => k + 1);
            }}
          >
            {t('tryAgain')}
          </Button>
        </div>
      ) : (
        // Phone: pinned just above the storefront's fixed tab bar (4rem + its safe-area padding); tablet: under the form.
        <div
          style={{ bottom: 'calc(4rem + max(0.75rem, env(safe-area-inset-bottom)))' }}
          className="sticky -mx-4 mt-4 border-t border-border bg-background/95 px-4 py-3 backdrop-blur md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:backdrop-blur-none"
        >
          <Button
            variant="gradient"
            size="lg"
            fullWidth
            loading={busy}
            disabled={busy || formState !== 'ready' || (agreementNeeded && !agreed)}
            onClick={() => void pay()}
          >
            {busy ? t('processing') : t(payButtonLabel(view), { amount: chargeLabel })}
          </Button>
        </div>
      )}
      {backLink}
    </>,
  );
}
