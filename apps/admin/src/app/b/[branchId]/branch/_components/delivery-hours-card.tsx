'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Clock, Plus, Save, Trash2 } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import {
  DEFAULT_UI_LOCALE,
  describeRanges,
  intlLocaleFor,
  isUiLocale,
  type MinuteRange,
  type UiLocale,
  type WeekdayWindow,
} from '@favornoms/shared';
import { Button, Card, RiderIcon } from '@favornoms/ui';
import { deliveryNotBookable, deliveryOutsideOpening } from './delivery-hours-model';
import { useSettingsPatch } from './patch-settings';
import { ROW_REMOVE_CLS, ROW_TIME_CLS } from './window-row-classes';

/**
 * Delivery hours and who does the delivering.
 *
 * Separate from opening hours on purpose: a kitchen open 09:00–22:00 may only want to
 * run its own deliveries over lunch and dinner, and a shop open 09:00–17:30 may want to
 * deliver only 08:00–09:00 and 18:00–19:00 (owner report, 2026-11-16). Switched on, these
 * windows ARE the delivery hours (public.is_branch_open_for(branch, 'delivery', at)):
 * opening hours no longer gate delivery, so a window may lie before opening or after
 * closing. Pickup and dine-in still follow opening hours, and a closure or a pause still
 * stops delivery. Switched off, delivery follows opening hours like pickup.
 *
 * Fail-CLOSED, unlike branch_hours where "no rows" means always open. Delivery hours
 * do nothing until switched on, and once on, a day with no window is a day with no
 * delivery. Copying the fail-open default would invert the merchant's intent the first
 * time they saved an empty day.
 */

/**
 * Weekday names in the interface language, Sunday first to match day_of_week (0 = Sunday).
 * 1 January 2023 was a Sunday; UTC keeps the device's zone out of it.
 */
function weekdayNames(intlLocale: string): string[] {
  const fmt = new Intl.DateTimeFormat(intlLocale, { weekday: 'long', timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, d) => {
    const name = fmt.format(new Date(Date.UTC(2023, 0, 1 + d)));
    return name.charAt(0).toLocaleUpperCase(intlLocale) + name.slice(1);
  });
}

/** Raw database text never reaches the merchant: a known refusal gets its own message,
 *  anything else the generic one. */
function saveErrorKey(err: { message: string; code?: string }): string {
  if (err.code === '42501' || err.message === 'forbidden' || err.message.includes('branch_manager_required')) {
    return 'errors.noPermission';
  }
  return 'errors.generic';
}

interface Window {
  opens_at: string;
  closes_at: string;
}
type WeekHours = Record<number, Window[]>;

const INPUT_CLS =
  'h-10 rounded-lg border border-border bg-background px-2 text-sm outline-none transition-colors focus-visible:border-primary';

export function DeliveryHoursCard({
  branchId,
  settings,
  openingHours,
  scheduleWindows,
}: {
  branchId: string;
  settings: Record<string, unknown>;
  /**
   * Opening hours as saved, read by the page (so a save in the Opening hours card, which refreshes
   * the page, reaches this card) and used only to say which delivery windows fall outside them.
   * Null when the read failed: the note is then left out rather than guessed.
   */
  openingHours: WeekdayWindow[] | null;
  /**
   * The Scheduled orders card's saved booking windows, read by the page; null when unread. While
   * "Limit the times customers can book" is on, a delivery can be booked only where they and these
   * delivery windows overlap, so each day says which of its delivery hours they leave out.
   */
  scheduleWindows: WeekdayWindow[] | null;
}) {
  const t = useTranslations('branchOps');
  const rawLocale = useLocale();
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE;
  const intlLocale = intlLocaleFor(locale);
  const days = React.useMemo(() => weekdayNames(intlLocale), [intlLocale]);
  const router = useRouter();
  // Sends only what changed since this card was rendered or last saved.
  const savePatch = useSettingsPatch(branchId, settings);
  const [enabled, setEnabled] = React.useState(
    settings?.delivery_hours_enabled === true,
  );
  const [mode, setMode] = React.useState<'platform' | 'self'>(
    (settings?.delivery_mode as 'platform' | 'self') === 'self' ? 'self' : 'platform',
  );
  const [week, setWeek] = React.useState<WeekHours>({});
  // The booking windows narrow bookings only while bookings are taken and the windows are on, read
  // as the Scheduled orders card reads them (scheduling_enabled is on unless saved false).
  const bookingWindowsLimit =
    (settings?.scheduling_enabled === undefined || settings?.scheduling_enabled === true) &&
    settings?.schedule_hours_enabled === true;
  const [loaded, setLoaded] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const supabase = getBrowserClient();
    void supabase
      .from('branch_delivery_hours')
      .select('day_of_week, opens_at, closes_at')
      .eq('branch_id', branchId)
      .order('day_of_week')
      .order('opens_at')
      .then(({ data }) => {
        const w: WeekHours = {};
        for (const row of data ?? []) {
          const d = row.day_of_week as number;
          (w[d] ??= []).push({
            opens_at: String(row.opens_at).slice(0, 5),
            closes_at: String(row.closes_at).slice(0, 5),
          });
        }
        setWeek(w);
        setLoaded(true);
      });
  }, [branchId]);

  const setWindow = (day: number, idx: number, patch: Partial<Window>) =>
    setWeek((w) => ({
      ...w,
      [day]: (w[day] ?? []).map((win, i) => (i === idx ? { ...win, ...patch } : win)),
    }));
  const addWindow = (day: number) =>
    setWeek((w) => ({ ...w, [day]: [...(w[day] ?? []), { opens_at: '11:00', closes_at: '14:00' }] }));
  const removeWindow = (day: number, idx: number) =>
    setWeek((w) => ({ ...w, [day]: (w[day] ?? []).filter((_, i) => i !== idx) }));
  const copyToAll = (fromDay: number) => {
    const src = week[fromDay] ?? [];
    setWeek(() => {
      const w: WeekHours = {};
      for (let d = 0; d < 7; d++) w[d] = src.map((win) => ({ ...win }));
      return w;
    });
  };

  const totalWindows = Object.values(week).reduce((n, wins) => n + (wins?.length ?? 0), 0);
  const armedButEmpty = enabled && loaded && totalWindows === 0;
  const windows: WeekdayWindow[] = Object.entries(week).flatMap(([day, wins]) =>
    (wins ?? [])
      .filter((w) => w.opens_at && w.closes_at)
      .map((w) => ({ day_of_week: Number(day), opens_at: w.opens_at, closes_at: w.closes_at })),
  );

  const save = async () => {
    setSaving(true);
    setError(null);
    const supabase = getBrowserClient();

    // Windows first: if the settings write lands and this one fails, the branch is armed
    // with no windows, which is "delivery closed all week".
    const { error: rpcErr } = await supabase.rpc('set_branch_delivery_hours', {
      p_branch_id: branchId,
      p_windows: windows,
    });
    if (rpcErr) {
      setSaving(false);
      console.error('Saving delivery hours failed', rpcErr);
      setError(t(saveErrorKey(rpcErr)));
      return;
    }

    // Only the two keys this card owns, and only when they changed (patch_branch_settings
    // merges them into the row as it is now, not as it was when the page loaded).
    const { error: upErr } = await savePatch({ delivery_hours_enabled: enabled, delivery_mode: mode });
    setSaving(false);
    if (upErr) {
      console.error('Saving delivery mode failed', upErr);
      setError(t(saveErrorKey(upErr)));
      // The windows above were saved; the Scheduled orders card previews from them.
      router.refresh();
      return;
    }
    setSavedAt(Date.now());
    router.refresh();
  };

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <RiderIcon className="h-5 w-5 text-primary" /> {t('deliveryHours.title')}
      </h2>

      <div className="mt-4 space-y-3">
        <p className="text-sm font-medium">{t('deliveryHours.whoDelivers')}</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {(['platform', 'self'] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setMode(key)}
              className={`focus-ring rounded-xl border p-3 text-left transition ${
                mode === key ? 'border-primary bg-primary/5' : 'border-border bg-card'
              }`}
            >
              <p className="text-sm font-semibold">{t(`deliveryHours.${key}.title`)}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{t(`deliveryHours.${key}.body`)}</p>
            </button>
          ))}
        </div>
        {mode === 'self' && (
          <p className="rounded-xl bg-muted/50 px-4 py-3 text-xs text-muted-foreground">
            {t('deliveryHours.selfNote')}
          </p>
        )}
      </div>

      <div className="mt-6 border-t border-border pt-4">
        <label className="flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="mt-1 h-5 w-5 accent-primary"
          />
          <span>
            <span className="flex items-center gap-1.5 text-sm font-medium">
              <Clock className="h-4 w-4 text-muted-foreground" /> {t('deliveryHours.limit')}
            </span>
            <span className="block text-xs text-muted-foreground">
              {t.rich('deliveryHours.limitHint', {
                strong: (chunks) => <strong>{chunks}</strong>,
              })}
            </span>
          </span>
        </label>
      </div>

      {enabled && (
        <>
          {!loaded ? (
            <p className="mt-4 text-sm text-muted-foreground">{t('common.loading')}</p>
          ) : (
            <div className="mt-4 space-y-3">
              {days.map((name, day) => (
                <div key={day} className="rounded-xl border border-border p-3">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-semibold">{name}</p>
                    <div className="flex items-center gap-2">
                      {(week[day]?.length ?? 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => copyToAll(day)}
                          className="focus-ring text-xs text-muted-foreground underline"
                        >
                          {t('common.copyToAll')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => addWindow(day)}
                        className="focus-ring inline-flex items-center gap-1 text-xs font-medium text-primary"
                      >
                        <Plus className="h-3.5 w-3.5" /> {t('common.addWindow')}
                      </button>
                    </div>
                  </div>
                  {(week[day]?.length ?? 0) === 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">{t('deliveryHours.noDelivery')}</p>
                  ) : (
                    <div className="mt-2 space-y-2">
                      {(week[day] ?? []).map((win, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="time"
                            value={win.opens_at}
                            onChange={(e) => setWindow(day, idx, { opens_at: e.target.value })}
                            className={`${INPUT_CLS} ${ROW_TIME_CLS}`}
                          />
                          <span className="text-xs text-muted-foreground">{t('common.to')}</span>
                          <input
                            type="time"
                            value={win.closes_at}
                            onChange={(e) => setWindow(day, idx, { closes_at: e.target.value })}
                            className={`${INPUT_CLS} ${ROW_TIME_CLS}`}
                          />
                          {win.closes_at <= win.opens_at && (
                            <span className="text-xs text-muted-foreground">{t('common.overnight')}</span>
                          )}
                          <button
                            type="button"
                            onClick={() => removeWindow(day, idx)}
                            className={ROW_REMOVE_CLS}
                            aria-label={t('common.removeWindow')}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {/* After the day's own windows, not inside them: a day with none of its own
                      still delivers the morning tail of the previous evening's window. */}
                  {/* Information, never a block on saving: delivering before opening or after
                      closing is exactly what this switch is for. */}
                  <OutsideOpeningNote
                    ranges={openingHours ? deliveryOutsideOpening(openingHours, windows, day) : []}
                    locale={locale}
                  />
                  {/* Read live from the settings prop (the Scheduled orders card refreshes the page
                      when it saves) against the windows being edited here. */}
                  <NotBookableNote
                    ranges={bookingWindowsLimit && scheduleWindows ? deliveryNotBookable(windows, scheduleWindows, day) : []}
                    locale={locale}
                  />
                </div>
              ))}
            </div>
          )}

          {armedButEmpty && (
            <p className="mt-3 rounded-xl bg-warning/10 px-4 py-3 text-sm">
              {t('deliveryHours.armedButEmpty')}
            </p>
          )}
        </>
      )}

      {error && (
        <p className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}
      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} leftIcon={<Save className="h-4 w-4" />}>
          {t('deliveryHours.save')}
        </Button>
        {savedAt && !saving && <span className="text-sm text-success">{t('common.saved')}</span>}
      </div>
    </Card>
  );
}

/** Delivery hours the booking windows leave out: customers cannot book them. A warning, not a
 *  block: the merchant may mean it, but usually the two cards just fell out of step. */
function NotBookableNote({ ranges, locale }: { ranges: MinuteRange[]; locale: UiLocale }) {
  const t = useTranslations('branchOps');
  if (ranges.length === 0) return null;
  return (
    <p role="status" className="mt-2 rounded-xl bg-warning/10 px-3 py-2 text-xs">
      {t.rich('deliveryHours.notBookable', {
        ranges: describeRanges(ranges, undefined, locale),
        strong: (chunks) => <strong>{chunks}</strong>,
      })}
    </p>
  );
}

function OutsideOpeningNote({ ranges, locale }: { ranges: MinuteRange[]; locale: UiLocale }) {
  const t = useTranslations('branchOps');
  if (ranges.length === 0) return null;
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {t('deliveryHours.outsideOpening', { ranges: describeRanges(ranges, undefined, locale) })}
    </p>
  );
}
