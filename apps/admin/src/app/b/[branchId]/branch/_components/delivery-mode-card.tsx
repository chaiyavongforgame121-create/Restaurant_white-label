'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Save, Users } from 'lucide-react';
import { Button, Card } from '@favornoms/ui';
import { ChoiceTiles } from './choice-tiles';
import { useSettingsPatch } from './patch-settings';

/**
 * Who delivers this branch's orders (settings.delivery_mode): FavorGo's riders, offered each order
 * by dispatch, or the branch's own staff, who run it from the Live deliveries screen with no rider
 * called and no map for the customer. It shared a card with the delivery hours until those moved up
 * next to Opening hours (2026-12-12); this half stays with the other delivery settings.
 */

type Mode = 'platform' | 'self';

/** Raw database text never reaches the merchant: a known refusal gets its own message,
 *  anything else the generic one. */
function saveErrorKey(err: { message: string; code?: string }): string {
  if (err.code === '42501' || err.message === 'forbidden' || err.message.includes('branch_manager_required')) {
    return 'errors.noPermission';
  }
  return 'errors.generic';
}

export function DeliveryModeCard({
  branchId,
  settings,
}: {
  branchId: string;
  settings: Record<string, unknown>;
}) {
  const t = useTranslations('branchOps');
  const tCommon = useTranslations('common');
  const router = useRouter();
  // Sends only what changed since this card was rendered or last saved.
  const savePatch = useSettingsPatch(branchId, settings);
  // Anything but 'self' is the platform's riders, as dispatch and the dashboard read it.
  const [mode, setMode] = React.useState<Mode>(settings?.delivery_mode === 'self' ? 'self' : 'platform');
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    // Only the key this card owns, merged on the server into the row as it is now.
    const { error: upErr } = await savePatch({ delivery_mode: mode });
    setSaving(false);
    if (upErr) {
      console.error('Saving delivery mode failed', upErr);
      setError(t(saveErrorKey(upErr)));
      return;
    }
    setSavedAt(Date.now());
    router.refresh();
  };

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <Users className="h-5 w-5 text-primary" /> {t('deliveryMode.title')}
      </h2>

      <div className="mt-4 space-y-3">
        <ChoiceTiles<Mode>
          label={t('deliveryMode.title')}
          value={mode}
          onChange={setMode}
          options={(['platform', 'self'] as const).map((key) => ({
            value: key,
            title: t(`deliveryMode.${key}.title`),
            body: t(`deliveryMode.${key}.body`),
          }))}
        />
        {mode === 'self' && (
          <p className="rounded-xl bg-muted/50 px-4 py-3 text-xs text-muted-foreground">
            {t('deliveryMode.selfNote')}
          </p>
        )}
      </div>

      {error && (
        <p className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}
      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {tCommon('save')}
        </Button>
        {savedAt && !saving && <span className="text-sm text-success">{t('common.saved')}</span>}
      </div>
    </Card>
  );
}
