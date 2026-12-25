'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2, CircleDashed, Lock, Save, Truck } from 'lucide-react';
import { currencySymbol, formatMoney } from '@favornoms/shared';
import { Button, Card, QuantityStepper, cn, useConfirm } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { Done, Problem } from '../../meal-plans/_components/meal-plans-view';
import { ChoiceTiles } from './choice-tiles';
import { CourierConnectSheet, WebhookAddress } from './courier-connect-sheet';
import {
  ACCOUNT_FIELDS,
  type AccountRow,
  COURIER_CHOICES,
  COURIER_MODES,
  type CourierConnection,
  type CourierForm,
  MAX_FALLBACK_MIN,
  accountRefusal,
  accountRows,
  callCourierAction,
  canSave,
  courierValues,
  feeExample,
  formOf,
  pickupPhone,
  useCourierError,
  valuesOf,
  webhookAddress,
} from './courier-settings-model';
import { useSettingsPatch } from './patch-settings';

export interface CourierCardProps {
  branchId: string;
  settings: Record<string, unknown>;
  restaurantId: string;
  restaurantName: string;
  /** hasFeature(entitlements, 'courier_delivery'): the restaurant has outside couriers at all. */
  entitled: boolean;
  /** The branch delivers. Without delivery there is nothing for a courier to carry. */
  deliveryOn: boolean;
  /** The restaurant's accounts (COURIER_CONNECTION_SELECT); null when they could not be read. */
  connections: CourierConnection[] | null;
  /** billing.manage: may connect, test and disconnect. courier-action checks it again. */
  canConnect: boolean;
  /** Platform admins are also offered the two demo accounts. */
  platformAdmin: boolean;
  /** platform_settings.features.doordash_drive. */
  doordashDemo: boolean;
  /** The server's clock at render, so that "tested 2 hours ago" is the same text in the browser. */
  nowMs: number;
}

/** Outside couriers at this branch (docs/phase2/wave5-couriers-pos.md §3.1), and the restaurant's courier accounts. */
export function CourierCard(props: CourierCardProps) {
  const t = useTranslations('couriers');
  if (!props.deliveryOn) return null;
  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <Truck className="h-5 w-5 text-primary" /> {t('card.title')}
      </h2>
      {props.entitled ? (
        <>
          <p className="mt-1 text-sm text-muted-foreground">{t('card.hint')}</p>
          <CourierSettings {...props} />
          <CourierAccounts {...props} />
        </>
      ) : (
        // A line in the card, as the catering card: LockedFeature is a whole page.
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
          <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{t('card.locked')}</span>
        </p>
      )}
    </Card>
  );
}

function CourierSettings({ branchId, settings, connections }: CourierCardProps) {
  const t = useTranslations('couriers');
  const tOps = useTranslations('branchOps');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const id = React.useId();
  const savePatch = useSettingsPatch(branchId, () => courierValues(settings));
  const [kept, setKept] = React.useState(() => courierValues(settings));
  const [form, setForm] = React.useState(() => formOf(kept));
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const set = (change: Partial<CourierForm>) => {
    setSaved(false);
    setForm((all) => ({ ...all, ...change }));
  };
  const next = valuesOf(form, kept);
  const currency = typeof settings?.currency === 'string' ? settings.currency : 'USD';
  const symbol = currencySymbol(currency);
  const money = (cents: number) => formatMoney(cents / 100, currency);
  const example = feeExample(next);
  const ready = canSave(form);
  const choices = COURIER_CHOICES.filter(
    (c) => c !== 'doordash_drive' || c === form.provider || connections?.some((conn) => conn.provider === c),
  );

  const save = async () => {
    setSaving(true);
    setSaved(false);
    setError(null);
    const { error: updateError } = await savePatch(next);
    setSaving(false);
    if (updateError) {
      console.error('Saving courier settings failed', updateError);
      setError(tOps(updateError.code === '42501' ? 'errors.noPermission' : 'errors.generic'));
      return;
    }
    // Show what was kept (a number out of range is saved at its limit).
    setKept(next);
    setForm(formOf(next));
    setSaved(true);
    router.refresh();
  };

  return (
    <div className="mt-4 space-y-4">
      <ChoiceTiles
        label={t('card.title')}
        value={form.mode}
        onChange={(mode) => set({ mode })}
        options={COURIER_MODES.map((mode) => ({
          value: mode,
          title: t(`mode.${mode}`),
          body: mode === 'off' ? '' : t(`mode.${mode}Hint`, { minutes: form.fallbackMin }),
        }))}
      />

      {form.mode !== 'off' && (
        <>
          {connections && !connections.some((c) => c.status === 'active') && (
            <p role="status" className="rounded-xl bg-warning/10 px-4 py-3 text-sm">{t('errors.no_connection')}</p>
          )}

          {form.mode === 'own_first' && (
            <div role="group" aria-labelledby={`${id}-fallback`} className="flex flex-wrap items-center justify-between gap-3">
              <span id={`${id}-fallback`} className="text-sm font-medium">{t('fallback.label')}</span>
              <QuantityStepper value={form.fallbackMin} onChange={(fallbackMin) => set({ fallbackMin })} max={MAX_FALLBACK_MIN} />
            </div>
          )}

          {/* Only here does the customer pay the courier's price; in the other modes the branch's own delivery fee stands. */}
          {form.mode === 'courier_only' && (
            <div>
              <div className="grid items-end gap-4 md:grid-cols-2">
                <Labeled label={t('fee.adjustLabel', { symbol })} className="block">
                  {/* No inputMode: the iPhone's decimal keypad has no minus sign. */}
                  <input
                    type="number"
                    min={-20}
                    max={20}
                    step={0.01}
                    value={form.adjust}
                    aria-describedby={`${id}-adjust`}
                    onChange={(e) => set({ adjust: e.target.value })}
                    className={INPUT_CLS}
                  />
                </Labeled>
                <Labeled label={t('fee.capLabel', { symbol })} className="block">
                  <input
                    inputMode="decimal"
                    maxLength={6}
                    value={form.cap}
                    onChange={(e) => set({ cap: e.target.value })}
                    className={INPUT_CLS}
                  />
                </Labeled>
              </div>
              <p id={`${id}-adjust`} className="mt-1 text-xs text-muted-foreground">{t('fee.adjustHint')}</p>
              <p className="mt-2 rounded-xl bg-muted/50 px-4 py-3 text-sm tabular-nums" aria-live="polite">
                {t(example.store < 0 ? 'fee.exampleKeep' : 'fee.example', {
                  price: money(example.price),
                  customer: money(example.customer),
                  store: money(Math.abs(example.store)),
                })}
              </p>
            </div>
          )}

          <Labeled label={t('provider.label')} className="block">
            <select
              value={form.provider}
              onChange={(e) => set({ provider: e.target.value as CourierForm['provider'] })}
              className={INPUT_CLS}
            >
              {choices.map((choice) => <option key={choice} value={choice}>{t(`provider.${choice}`)}</option>)}
            </select>
          </Labeled>

          <div>
            <Labeled label={t('pickup.phone')} className="block">
              <input
                type="tel"
                autoComplete="off"
                maxLength={30}
                value={form.phone}
                aria-required
                aria-invalid={(form.phone.trim() !== '' && pickupPhone(form.phone) === null) || undefined}
                aria-describedby={`${id}-phone`}
                onChange={(e) => set({ phone: e.target.value })}
                className={cn(INPUT_CLS, 'aria-[invalid=true]:border-danger')}
              />
            </Labeled>
            <p id={`${id}-phone`} className="mt-1 text-xs text-muted-foreground">{t('pickup.phoneHint')}</p>
          </div>

          <Labeled label={t('pickup.notes')} className="block">
            <textarea
              rows={2}
              maxLength={200}
              value={form.notes}
              onChange={(e) => set({ notes: e.target.value })}
              className={cn(INPUT_CLS, 'h-auto py-2')}
            />
          </Labeled>
        </>
      )}

      {error && <Problem>{error}</Problem>}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          onClick={save}
          loading={saving}
          disabled={!ready || saving}
          aria-describedby={ready ? undefined : `${id}-why`}
          leftIcon={<Save className="h-4 w-4" />}
        >
          {tCommon('save')}
        </Button>
        {!ready && <span id={`${id}-why`} className="text-sm text-muted-foreground">{t('errors.phone_required')}</span>}
        <span role="status" className="text-sm text-success">{saved && !saving ? tOps('common.saved') : ''}</span>
      </div>
    </div>
  );
}

function CourierAccounts({ connections, restaurantId, restaurantName, canConnect, platformAdmin, doordashDemo, nowMs }: CourierCardProps) {
  const t = useTranslations('couriers');
  const tErrors = useTranslations('errors');
  const format = useFormatter();
  const router = useRouter();
  const confirm = useConfirm();
  const errorText = useCourierError();
  const titleId = React.useId();
  const [refreshing, startRefresh] = React.useTransition();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState<AccountRow | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);

  const nameOf = (row: AccountRow) => t(`provider.${row.kind}`);
  const refusalText = (row: AccountRow, code: string) => errorText(accountRefusal(row.kind, code), nameOf(row));
  const connectedText = (testedMs: number) =>
    t('connections.connected', { when: format.relativeTime(Math.min(testedMs, nowMs), nowMs) });
  const wait = busy !== null || refreshing;

  const run = async (action: 'retest' | 'disconnect', row: AccountRow, connection: CourierConnection) => {
    setBusy(`${action}:${connection.id}`);
    setError(null);
    setDone(null);
    const { error: code } = await callCourierAction({ action, connection_id: connection.id });
    setBusy(null);
    if (code) setError(refusalText(row, code));
    else setDone(`${nameOf(row)}: ${action === 'retest' ? connectedText(nowMs) : t('connections.notConnected')}`);
    // After a refusal too: the test may have marked the account, or another tab removed it.
    startRefresh(() => router.refresh());
  };

  const disconnect = async (row: AccountRow, connection: CourierConnection) => {
    const ok = await confirm({
      title: t('connections.disconnectConfirm', { provider: nameOf(row) }),
      body: t('connections.disconnectBody'),
      confirmLabel: t('connections.disconnect'),
      destructive: true,
    });
    if (ok) await run('disconnect', row, connection);
  };

  const statusOf = (row: AccountRow) => {
    const c = row.connection;
    if (!c) return { Icon: CircleDashed, tone: 'text-muted-foreground', text: t('connections.notConnected') };
    if (c.status === 'active') return { Icon: CheckCircle2, tone: 'text-success', text: connectedText(Date.parse(c.last_tested_at)) };
    // 'disconnecting' is a disconnect that stopped half-way; the provider refused nothing.
    const reason = c.last_error === 'disconnecting' ? tErrors('generic') : refusalText(row, 'credentials_rejected');
    return { Icon: AlertTriangle, tone: 'text-danger', text: t('connections.failing', { error: reason }) };
  };

  const action = (row: AccountRow, label: string, onClick: () => void, look: { loading?: boolean; danger?: boolean } = {}) => (
    <Button
      type="button"
      size="sm"
      variant={look.danger ? 'ghost' : 'soft'}
      className={cn('min-h-touch', look.danger && 'text-danger')}
      loading={look.loading}
      disabled={wait}
      aria-label={`${label}: ${nameOf(row)}`}
      onClick={onClick}
    >
      {label}
    </Button>
  );

  return (
    <section aria-labelledby={titleId} className="mt-6 border-t border-border pt-5">
      <h3 id={titleId} className="text-sm font-semibold">{t('connections.title')}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{t('connections.hint', { restaurant: restaurantName })}</p>
      {!canConnect && (
        <p className="mt-2 flex items-start gap-2 text-sm text-muted-foreground">
          <Lock aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> <span>{t('errors.owner_only')}</span>
        </p>
      )}
      {error && <Problem className="mt-3">{error}</Problem>}
      <div className="mt-3"><Done text={done} /></div>

      {connections === null ? (
        <p className="text-sm text-muted-foreground">{t('connections.loadFailed')}</p>
      ) : (
        <ul className="divide-y divide-border">
          {accountRows(connections, { restaurantId, platformAdmin, doordashDemo }).map((row) => {
            const c = row.connection;
            const { Icon, tone, text } = statusOf(row);
            const typed = ACCOUNT_FIELDS[row.kind].length > 0;
            // DoorDash's address belongs in FavorNoms' own portal, and no Change details shows it.
            const webhook = c?.status === 'active' && (typed ? !c.has_webhook : platformAdmin) ? webhookAddress(c) : null;
            return (
              <li key={`${row.kind}:${row.provider}`} className="space-y-3 py-3">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-1 basis-56">
                    {/* The label says which account it is ("Uber Direct · …4f2a"); the demo ones say so themselves. */}
                    <p className="break-words text-sm font-semibold">
                      {c?.label && typed ? c.label : nameOf(row)}
                    </p>
                    <p className={`flex items-start gap-1.5 text-sm ${tone}`}>
                      <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" /> <span>{text}</span>
                    </p>
                  </div>
                  {canConnect && (
                    <div className="flex flex-wrap gap-2">
                      {c ? (
                        <>
                          {action(row, t('connections.retest'), () => run('retest', row, c), { loading: busy === `retest:${c.id}` })}
                          {typed && action(row, t('connections.change'), () => setOpen(row))}
                          {action(row, t('connections.disconnect'), () => disconnect(row, c), {
                            loading: busy === `disconnect:${c.id}`,
                            danger: true,
                          })}
                        </>
                      ) : (
                        action(row, t('connections.connect'), () => setOpen(row))
                      )}
                    </div>
                  )}
                </div>
                {canConnect && webhook && (
                  <div className="rounded-xl bg-muted/50 p-3">
                    <WebhookAddress url={webhook} provider={nameOf(row)} />
                    {typed && <p className="text-xs text-muted-foreground">{t('connections.webhookHint')}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {open && (
        <CourierConnectSheet
          account={open}
          name={nameOf(open)}
          restaurantId={restaurantId}
          onClose={() => setOpen(null)}
          onConnected={() => {
            setDone(`${nameOf(open)}: ${connectedText(nowMs)}`);
            setError(null);
            setOpen(null);
            startRefresh(() => router.refresh());
          }}
        />
      )}
    </section>
  );
}
