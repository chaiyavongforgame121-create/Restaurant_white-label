'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { AlertTriangle, Lock, Percent, Save } from 'lucide-react';
import { SERVICE_FEE_MAX_PERCENT, formatMoney, storedServiceFeePercent } from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { useSettingsPatch } from './patch-settings';

// Structured editor for branches.settings.service_fee_percent (jsonb). Saves
// independently from the main BranchSettings form, through patch_branch_settings: only this
// key, and only when it changed, so a save here never rewrites unrelated settings.
//
// service_fee_percent is the SAME key the authoritative pricing already reads:
// supabase/functions/place-order applies `subtotal * service_fee_percent / 100`
// ONLY when payment_method is 'card' (Stripe) — cash, QR transfer and dine-in
// orders store 0, whether they were rung up by a diner or by staff at the
// counter. Blank/0 here means "no service fee" end to end.
//
// It is a card surcharge, so it is capped at SERVICE_FEE_MAX_PERCENT (3%), the ceiling the US
// card networks put on credit-card surcharges. Branches saved above it under the old 25%
// ceiling are charged the cap everywhere; the card says so rather than quietly showing 3.

interface Props {
  branchId: string;
  settings: Record<string, unknown>;
  /** `card_payment` entitlement. Without it no order can be paid by card, so the
   *  fee is dead however it is set — say so instead of letting it look live. */
  canUseCard: boolean;
}

const INPUT_CLS =
  'h-12 w-full rounded-xl border border-border bg-background px-4 text-base outline-none transition-colors focus-visible:border-primary';

const PREVIEW_SUBTOTALS = [20, 40, 80];
// Same ceiling place-order clamps to, so the preview can never promise a fee the
// server would trim.
const MAX_PCT = SERVICE_FEE_MAX_PERCENT;

/** Raw database text never reaches the merchant: a known refusal gets its own message,
 *  anything else the generic one. */
function saveErrorKey(err: { message: string; code?: string }): string {
  if (err.code === '42501' || err.message === 'forbidden' || err.message.includes('branch_manager_required')) {
    return 'errors.noPermission';
  }
  return 'errors.generic';
}

export function ServiceFeeCard({ branchId, settings, canUseCard }: Props) {
  const t = useTranslations('branchOps');
  const router = useRouter();
  // Sends only what changed since this card was rendered or last saved.
  const savePatch = useSettingsPatch(branchId, settings);
  // What the row holds, unclamped. A branch saved at 5% under the old 25% ceiling is charged 3%
  // today; the card shows that figure beside the cap until the owner saves the capped value.
  const [stored, setStored] = React.useState<number | null>(() => storedServiceFeePercent(settings));
  // The box opens on what card orders are actually charged, so pressing Save on a branch stored
  // above the cap writes the cap rather than re-saving a figure nobody is charged.
  const [percent, setPercent] = React.useState<string>(() =>
    stored !== null && stored >= 0 ? String(Math.min(MAX_PCT, stored)) : '0',
  );
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  // Empty input reads as 0 rather than NaN, so clearing the box is a valid way
  // to turn the fee off.
  const parsed = React.useMemo(() => {
    const n = Number(percent);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(MAX_PCT, n);
  }, [percent]);
  const storedAboveCap = stored !== null && stored > MAX_PCT;
  const typedAboveCap = Number(percent) > MAX_PCT;

  const save = async () => {
    setSaving(true);
    setError(null);
    const { error: updateError } = await savePatch({ service_fee_percent: parsed });
    setSaving(false);
    if (updateError) {
      console.error('Saving service fee failed', updateError);
      setError(t(saveErrorKey(updateError)));
      return;
    }
    setStored(parsed);
    setPercent(String(parsed));
    setSavedAt(Date.now());
    router.refresh();
  };

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <Percent className="h-5 w-5 text-primary" /> {t('serviceFee.title')}
      </h2>
      <p className="text-sm text-muted-foreground">
        {t.rich('serviceFee.description', { strong: (chunks) => <strong>{chunks}</strong> })}
      </p>

      <div className="mt-4 max-w-xs">
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('serviceFee.label')}</span>
          <input
            type="number"
            min={0}
            max={MAX_PCT}
            step="0.1"
            inputMode="decimal"
            value={percent}
            onChange={(e) => setPercent(e.target.value)}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-xs text-muted-foreground">
            {t('serviceFee.hint', { max: MAX_PCT })}
          </span>
          {typedAboveCap && (
            <span role="status" className="mt-1 block text-xs font-medium text-warning">
              {t('serviceFee.typedAboveCap', { max: MAX_PCT })}
            </span>
          )}
        </label>
      </div>

      <p className="mt-3 text-xs text-muted-foreground">{t('serviceFee.capNote', { max: MAX_PCT })}</p>

      {storedAboveCap && (
        <p
          role="status"
          className="mt-3 flex items-start gap-2 rounded-xl bg-warning/10 px-4 py-3 text-sm text-foreground"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span>{t('serviceFee.storedAboveCap', { stored: stored ?? 0, max: MAX_PCT })}</span>
        </p>
      )}

      <div className="mt-4 rounded-xl bg-muted/50 p-3">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('serviceFee.previewTitle')}
        </p>
        <div className="mt-2 grid grid-cols-3 gap-2 text-center text-sm">
          {PREVIEW_SUBTOTALS.map((s) => (
            <div key={s} className="rounded-lg bg-card p-2">
              <p className="text-xs text-muted-foreground">{t('serviceFee.previewOrder', { amount: formatMoney(s) })}</p>
              <p className="font-display text-base font-bold text-primary">
                {formatMoney(Math.round(s * parsed) / 100)}
              </p>
            </div>
          ))}
        </div>
      </div>

      {!canUseCard && (
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
          <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{t('serviceFee.cardLocked')}</span>
        </p>
      )}

      {error && (
        <p className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}

      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {t('serviceFee.save')}
        </Button>
        {savedAt && !saving && <span className="text-sm text-success">{t('common.saved')}</span>}
      </div>
    </Card>
  );
}
