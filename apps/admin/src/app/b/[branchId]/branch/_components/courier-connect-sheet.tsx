'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Lock } from 'lucide-react';
import { Button, Sheet, copyText } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { Problem } from '../../meal-plans/_components/meal-plans-view';
import {
  ACCOUNT_FIELDS,
  type AccountRow,
  accountRefusal,
  callCourierAction,
  useCourierError,
  webhookAddress,
} from './courier-settings-model';

/** The address the provider sends its courier news to, to copy into its dashboard. */
export function WebhookAddress({ url, provider }: { url: string; provider: string }) {
  const t = useTranslations('couriers.connect');
  const field = React.useRef<HTMLInputElement>(null);
  const [copied, setCopied] = React.useState<boolean | null>(null);
  return (
    <div className="text-sm">
      <Labeled label={t('webhookUrl', { provider })} className="block">
        <input ref={field} readOnly className={INPUT_CLS} value={url} onFocus={(e) => e.target.select()} />
      </Labeled>
      <Button
        type="button"
        variant="soft"
        className="mt-2 w-full sm:w-auto"
        leftIcon={<Copy className="h-4 w-4" />}
        aria-label={`${t('copy')}: ${provider}`}
        onClick={async () => setCopied(await copyText(url, field.current))}
      >
        {t('copy')}
      </Button>
      <p role="status" className="mt-1 text-xs text-muted-foreground">
        {copied === null ? '' : t(copied ? 'copied' : 'copyFailed')}
      </p>
    </div>
  );
}

const WIDE_QUERY = '(min-width: 768px)';
function subscribeWide(onChange: () => void) {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

interface Props {
  account: AccountRow;
  name: string;
  restaurantId: string;
  onClose: () => void;
  onConnected: () => void;
}

/** Connect a courier account, or type a connected one's details again. Bottom sheet on a phone, drawer from md up. */
export function CourierConnectSheet({ account, name, onClose, ...rest }: Props) {
  const t = useTranslations('couriers.connect');
  const wide = React.useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => false);
  const [busy, setBusy] = React.useState(false);
  const title = t('title', { provider: name });
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side={wide ? 'right' : 'bottom'} title={title} ariaLabel={title}>
      <CourierConnectForm account={account} name={name} busy={busy} setBusy={setBusy} {...rest} />
    </Sheet>
  );
}

/** Apart from its sheet, so that a test can render it: the sheet is a portal. */
export function CourierConnectForm({ account, name, restaurantId, busy, setBusy, onConnected }: Omit<Props, 'onClose'> & {
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const t = useTranslations('couriers');
  const errorText = useCourierError();
  const [error, setError] = React.useState<string | null>(null);
  const fields = ACCOUNT_FIELDS[account.kind];
  const webhook = account.connection && webhookAddress(account.connection);

  // Sheet leaves the keyboard on the page behind it. The form, not its first field: a phone's keyboard would cover it.
  const form = React.useRef<HTMLFormElement>(null);
  React.useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    form.current?.focus({ preventScroll: true });
    return () => opener?.focus({ preventScroll: true });
  }, []);

  // The keys live in the inputs only, never in React state, and are gone with the sheet.
  const connect = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const typed = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const { error: code } = await callCourierAction({
      action: 'connect',
      restaurant_id: restaurantId,
      provider: account.provider,
      environment: account.environment,
      creds: Object.fromEntries(fields.map((f) => [f.name, String(typed.get(f.name) ?? '').trim()])),
      terms: typed.get('terms') === 'on',
    });
    setBusy(false);
    if (!code) return onConnected();
    setError(errorText(accountRefusal(account.kind, code), name));
  };

  return (
    <form ref={form} tabIndex={-1} onSubmit={connect} autoComplete="off" className="space-y-4 px-5 pb-8 pt-2 outline-none">
      {webhook && <WebhookAddress url={webhook} provider={name} />}
      {account.connection && fields.length > 0 && <p className="text-sm">{t('connect.enterAll')}</p>}
      {fields.map((f) => (
        <Labeled key={f.name} label={t(`connect.${f.label}`)} className="block">
          <input
            name={f.name}
            type={f.secret ? 'password' : 'text'}
            required={f.required}
            maxLength={500}
            // 'off' does not stop a browser from filling in the merchant's own FavorNoms password.
            autoComplete={f.secret ? 'new-password' : 'off'}
            autoCapitalize="none"
            spellCheck={false}
            className={INPUT_CLS}
          />
        </Labeled>
      ))}
      {fields.length > 0 && (
        <>
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <Lock aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" /> <span>{t('connect.secretNote')}</span>
          </p>
          {!webhook && <p className="text-xs text-muted-foreground">{t('connect.webhookLater', { provider: name })}</p>}
        </>
      )}
      <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 text-sm">
        <input type="checkbox" name="terms" required className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{t('connect.terms', { provider: name })}</span>
      </label>
      {error && <Problem>{error}</Problem>}
      <Button type="submit" fullWidth loading={busy}>{t(busy ? 'connect.testing' : 'connect.testAndSave')}</Button>
    </form>
  );
}
