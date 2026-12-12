'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CalendarClock, Save } from 'lucide-react';
import { asapDeliveryEnabled, kitchenLeadMin } from '@favornoms/shared';
import { Button, Card } from '@favornoms/ui';
import { bookedTimesFollow } from './channel-hours-model';
import { useSettingsPatch } from './patch-settings';

// Scheduling policy for this branch. Merges its own keys into branches.settings and never
// clobbers the rest, matching ServiceFeeCard.
//
// Every value here used to be a constant somewhere the merchant could not reach:
//
//   scheduling_enabled      there was no off switch — "Schedule for later" was always on.
//   schedule_min_lead_min   hardcoded twice, and differently: the checkout input said
//                           now+15m, place-order rejected under now+10m. A diner picking a
//                           12-minute-out slot passed the picker and failed the submit.
//   schedule_max_days       hardcoded 14 in both places.
//
// When a booking reaches the kitchen is NOT set here. It had its own key for a while
// (schedule_lead_time_min, "Send to kitchen (minutes before)"), until the owner decided on
// 2026-11-16 that the prep time is that moment too: one number the kitchen actually needs, so
// updating it moves customer ETAs and the kitchen's notice together. The lead is the prep time on
// the Delivery settings card (DeliverySettingsCard, titled "Delivery") plus the kitchen's Busy
// extra (kitchenLeadMin); this card only shows it. The old key stays in older rows and nothing
// reads it.
//
// WHEN a diner may book is not set here. A booked delivery follows the branch's delivery hours,
// the same hours as a delivery for now: the Delivery hours card's own windows when "Set delivery
// hours" is saved there (settings.delivery_hours_enabled), its opening hours otherwise
// (is_branch_open_for(branch, 'delivery', at)). A booked pickup follows the pickup hours the same
// way (the Pickup hours card, settings.pickup_hours_enabled). This card only says which
// (bookedTimesFollow). It used to have its own per-day booking windows for delivery ("Limit the
// times customers can book a delivery": schedule_hours_enabled and branch_schedule_hours), which
// could only NARROW the delivery hours. Two delivery-time settings on two cards were "very hard and
// confusing" (the owner, 2026-12-12: he set 06:00 there and customers saw 07:00, because the
// delivery hours started at 07:00), so the windows were retired: every save here writes
// schedule_hours_enabled false (see save()), and place-order, tg_enforce_scheduled_time and the
// storefront, which still honour the switch, then ask the delivery hours alone.
// branch_schedule_hours keeps its rows for history.
//
// The card also owns asap_delivery_enabled ("Accept ASAP delivery orders", owner request
// 2026-10-26): together with scheduling_enabled it decides the storefront's "When" block for a
// delivery — the "As soon as possible" box, the day and time pickers, or both. Off unless it is
// exactly true (asapDeliveryEnabled), so a branch that never saved it shows unticked, as the
// storefront and place-order read it.
//
// Pickup can be booked too since the owner's request of 2026-12-12, on the same switch
// (scheduling_enabled) and the same earliest and furthest booking, slot size and closures. A pickup
// time is any time inside the PICKUP hours (is_branch_open_for(branch, 'pickup', at)): the Pickup
// hours card's own windows when "Set pickup hours" is saved there (a later request the same day),
// opening hours otherwise; never the Delivery hours card's windows. Pickup "as soon as possible"
// has no switch here: it is offered during those same pickup hours.

interface Props {
  branchId: string;
  /** As saved, and refreshed by router.refresh() after any card saves: the "Times customers can
   *  book" lines read pickup_hours_enabled and delivery_hours_enabled from here, so they follow
   *  the Pickup hours and Delivery hours cards. */
  settings: Record<string, unknown>;
}

const INPUT_CLS =
  'h-12 w-full rounded-xl border border-border bg-background px-4 text-base outline-none transition-colors focus-visible:border-primary';

const SLOT_CHOICES = [5, 10, 15, 20, 30, 60];

/** Raw database text never reaches the merchant: a known refusal gets its own message,
 *  anything else the generic one. */
function saveErrorKey(err: { message: string; code?: string }): string {
  if (err.code === '42501' || err.message === 'forbidden' || err.message.includes('branch_manager_required')) {
    return 'errors.noPermission';
  }
  return 'errors.generic';
}

/** Mirrors storefront_status's defaults exactly. If these two drift, the picker offers
 *  times the server then refuses. asap_delivery_enabled is not here: storefront_status does not
 *  carry it, and a missing key is off (ASAP_DELIVERY_DEFAULT, read through asapDeliveryEnabled). */
const DEFAULTS = {
  scheduling_enabled: true,
  schedule_min_lead_min: 15,
  schedule_max_days: 14,
  schedule_slot_minutes: 15,
};

function intOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function ScheduledOrdersCard({ branchId, settings }: Props) {
  const t = useTranslations('branchOps');
  const router = useRouter();
  // Sends only what changed since this card was rendered or last saved.
  const savePatch = useSettingsPatch(branchId, settings);
  // "Accept ASAP delivery orders": unticked unless the branch saved exactly true.
  const [asap, setAsap] = React.useState(() => asapDeliveryEnabled(settings));
  const [enabled, setEnabled] = React.useState<boolean>(
    settings?.scheduling_enabled === undefined
      ? DEFAULTS.scheduling_enabled
      : settings.scheduling_enabled === true,
  );
  const [minLead, setMinLead] = React.useState(() =>
    String(intOr(settings?.schedule_min_lead_min, DEFAULTS.schedule_min_lead_min)),
  );
  const [maxDays, setMaxDays] = React.useState(() =>
    String(intOr(settings?.schedule_max_days, DEFAULTS.schedule_max_days)),
  );
  const [slot, setSlot] = React.useState(() =>
    String(intOr(settings?.schedule_slot_minutes, DEFAULTS.schedule_slot_minutes)),
  );
  // Which hours a booked pickup and a booked delivery follow, from the SAVED settings the
  // storefront reads; the Pickup hours and Delivery hours cards refresh the page when they save,
  // so these follow them.
  const pickupFollows = bookedTimesFollow(settings, 'pickup');
  const deliveryFollows = bookedTimesFollow(settings, 'delivery');
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  // When a booking reaches the kitchen, from the saved settings (the Delivery settings card's save
  // refreshes them) by the one rule the release job, place-order and the kitchen board all read
  // (kitchenLeadMin), so this says what the server does. The prep part alone is the same rule
  // with no Busy extra; the rest is the Busy extra in force now.
  const leadMinutes = kitchenLeadMin(settings);
  const busyMinutes = leadMinutes - kitchenLeadMin({ prep_time_min: settings?.prep_time_min });
  const minLeadMinutes = intOr(minLead, DEFAULTS.schedule_min_lead_min);

  const save = async () => {
    setSaving(true);
    setError(null);

    // Only the keys that changed, merged on the server into the row as it is now.
    const { error: updateError } = await savePatch({
      asap_delivery_enabled: asap,
      scheduling_enabled: enabled,
      // Always false: the booking windows are retired (2026-12-12) and the delivery hours alone
      // decide when a delivery can be booked. Written here so a branch that still had them on
      // stops narrowing bookings the next time this card is saved, the same as the migration
      // that switched them off everywhere. Sent only while the row says otherwise.
      schedule_hours_enabled: false,
      schedule_min_lead_min: Math.max(0, Math.min(24 * 60, intOr(minLead, DEFAULTS.schedule_min_lead_min))),
      schedule_max_days: Math.max(0, Math.min(365, intOr(maxDays, DEFAULTS.schedule_max_days))),
      schedule_slot_minutes: Math.max(5, Math.min(60, intOr(slot, DEFAULTS.schedule_slot_minutes))),
    });
    setSaving(false);
    if (updateError) {
      console.error('Saving scheduling settings failed', updateError);
      setError(t(saveErrorKey(updateError)));
      return;
    }
    setSavedAt(Date.now());
    router.refresh();
  };

  const strong = (chunks: React.ReactNode) => <strong>{chunks}</strong>;

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <CalendarClock className="h-5 w-5 text-primary" /> {t('scheduling.title')}
      </h2>
      <p className="text-sm text-muted-foreground">{t.rich('scheduling.description', { strong })}</p>

      {/* ASAP first, then bookings: the order the storefront shows them in. */}
      <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
        <input
          type="checkbox"
          checked={asap}
          onChange={(e) => setAsap(e.target.checked)}
          className="mt-1 h-4 w-4"
        />
        <span>
          <span className="block text-sm font-semibold">{t('scheduling.asap')}</span>
          <span className="block text-xs text-muted-foreground">{t('scheduling.asapHint')}</span>
        </span>
      </label>

      <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="mt-1 h-4 w-4"
        />
        <span>
          <span className="block text-sm font-semibold">{t('scheduling.accept')}</span>
          <span className="block text-xs text-muted-foreground">{t('scheduling.acceptHint')}</span>
        </span>
      </label>

      {/* Both off is allowed — a branch may stop taking deliveries online — but it is never a
          surprise: delivery leaves the storefront entirely, so say it before it is saved. */}
      {!asap && !enabled && (
        <p role="status" className="mt-3 rounded-xl bg-warning/10 px-4 py-3 text-sm">
          {t('scheduling.noDelivery')}
        </p>
      )}

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('scheduling.minLead')}</span>
          <input
            type="number"
            min={0}
            max={24 * 60}
            step="5"
            inputMode="numeric"
            value={minLead}
            onChange={(e) => setMinLead(e.target.value)}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-xs text-muted-foreground">{t('scheduling.minLeadHint')}</span>
        </label>

        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('scheduling.maxDays')}</span>
          <input
            type="number"
            min={0}
            max={365}
            step="1"
            inputMode="numeric"
            value={maxDays}
            onChange={(e) => setMaxDays(e.target.value)}
            className={INPUT_CLS}
          />
          <span className="mt-1 block text-xs text-muted-foreground">{t('scheduling.maxDaysHint')}</span>
        </label>

        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">{t('scheduling.slot')}</span>
          <select
            value={slot}
            onChange={(e) => setSlot(e.target.value)}
            className={INPUT_CLS}
          >
            {SLOT_CHOICES.map((m) => (
              <option key={m} value={m}>
                {t('scheduling.slotOption', { minutes: m })}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs text-muted-foreground">{t('scheduling.slotHint')}</span>
        </label>
      </div>

      {/* Read-only: the lead is the Delivery settings card's prep time (plus Busy), so it is
          changed there; the copy calls that card by its title, "Delivery". Shown here because
          this is where a merchant looks for when bookings reach the kitchen. */}
      <p className="mt-4 rounded-xl bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
        {busyMinutes > 0
          ? t.rich('scheduling.kitchenReachBusy', { minutes: leadMinutes, busyMinutes, strong })
          : t.rich('scheduling.kitchenReach', { minutes: leadMinutes, strong })}
      </p>

      {/* Earliest booking and the kitchen lead are separate settings and nothing links them, so
          a diner can book closer than the kitchen needs. Nothing breaks — the booking simply is
          not held — but it is never what the merchant meant, and there was no way to notice it
          before placing the order. */}
      {enabled && leadMinutes > minLeadMinutes && (
        <p role="status" className="mt-3 rounded-xl bg-warning/10 px-4 py-3 text-sm">
          {t.rich('scheduling.leadGap', {
            bookMinutes: minLeadMinutes,
            kitchenMinutes: leadMinutes,
            strong,
          })}
        </p>
      )}

      {/* Read-only: when a booking can be made is decided by the hours above (Pickup hours for
          pickup, Delivery hours for delivery, each either its own times or opening hours), not
          here. Hidden while scheduling is off: times to book for a feature the merchant just
          switched off say nothing. */}
      {enabled && (
        <div className="mt-4 rounded-xl border border-border p-3">
          <p className="text-sm font-semibold">{t('scheduling.bookable.title')}</p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            <li>
              {pickupFollows === 'ownHours'
                ? t('scheduling.bookable.pickupHours')
                : t('scheduling.bookable.pickupOpening')}
            </li>
            <li>
              {deliveryFollows === 'ownHours'
                ? t('scheduling.bookable.deliveryHours')
                : t('scheduling.bookable.deliveryOpening')}
            </li>
          </ul>
        </div>
      )}

      {error && (
        <p className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}

      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {t('scheduling.save')}
        </Button>
        {savedAt && !saving && <span className="text-sm text-success">{t('common.saved')}</span>}
      </div>
    </Card>
  );
}
