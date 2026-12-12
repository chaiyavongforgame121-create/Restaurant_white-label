'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Plus, Save, ShoppingBag, Trash2 } from 'lucide-react';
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
import { ChoiceTiles } from './choice-tiles';
import {
  CHANNEL_HOURS,
  channelHoursOn,
  countWindows,
  outsideOpening,
  prefillWeek,
  weekFromWindows,
  windowsFromWeek,
  type DayWindow,
  type HoursChannel,
  type WeekHours,
} from './channel-hours-model';
import { useSettingsPatch } from './patch-settings';
import { ROW_REMOVE_CLS, ROW_TIME_CLS } from './window-row-classes';

/**
 * Pickup hours and Delivery hours: one card, shown twice under Opening hours. When customers can
 * collect an order, or get it delivered, for now and booked for a time alike. The one place a
 * merchant sets each channel's times (owner decisions of 2026-12-12: the Scheduled orders card's
 * separate booking windows for delivery were retired, two settings for one question were "very
 * hard and confusing"; and pickup times are set separately, like Delivery hours, under Opening
 * hours).
 *
 * Separate from opening hours on purpose: a kitchen open 09:00–22:00 may only want to run its own
 * deliveries over lunch and dinner, and a shop open 09:00–17:30 may want to deliver only
 * 08:00–09:00 and 18:00–19:00 (owner report, 2026-11-16), or hand over collections from 07:00
 * before the doors open. With "Set … hours" chosen (settings.pickup_hours_enabled /
 * settings.delivery_hours_enabled) these windows ARE that channel's hours
 * (public.is_branch_open_for(branch, channel, at)): opening hours no longer gate it, so a window
 * may lie before opening or after closing. Dine-in and the counter still follow opening hours, and
 * a closure or a pause still stops both channels. With "Same as opening hours" the channel follows
 * opening hours.
 *
 * Fail-CLOSED, unlike branch_hours where "no rows" means always open. The windows do nothing until
 * "Set … hours" is saved, and once it is, a day with no window is a day with none of that channel.
 * Copying the fail-open default would invert the merchant's intent the first time they saved an
 * empty day. That is also why picking "Set … hours" on an empty grid fills it from opening hours
 * (prefillWeek) instead of starting from a week with nothing at all.
 *
 * Who delivers (settings.delivery_mode) used to share the delivery card; it is DeliveryModeCard
 * now, next to the other delivery settings.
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

type DbError = { message: string; code?: string };

/**
 * The slice of the Supabase client this card uses, without the generated types:
 * packages/database/src/types.ts is regenerated centrally and does not know branch_pickup_hours or
 * set_branch_pickup_hours yet. Both channels go through it so they share one code path; a
 * deployment that predates the pickup ones answers with an error, which the card already handles
 * (the read shows loadFailed and Save leaves the windows alone).
 */
type HoursClient = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => PromiseLike<{ data: unknown[] | null; error: DbError | null }>;
    };
  };
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ error: DbError | null }>;
};
const hoursClient = () => getBrowserClient() as unknown as HoursClient;

const INPUT_CLS =
  'h-10 rounded-lg border border-border bg-background px-2 text-sm outline-none transition-colors focus-visible:border-primary';

type Choice = 'same' | 'custom';

export function ChannelHoursCard({
  channel,
  branchId,
  settings,
  openingHours,
}: {
  channel: HoursChannel;
  branchId: string;
  settings: Record<string, unknown>;
  /**
   * Opening hours as saved, read by the page (so a save in the Opening hours card, which refreshes
   * the page, reaches this card). Used to say which windows fall outside them and to fill an empty
   * grid when "Set … hours" is picked. Null when the read failed: the note is then left out and
   * nothing is filled in, rather than guessed.
   */
  openingHours: WeekdayWindow[] | null;
}) {
  const t = useTranslations('branchOps');
  const { settingsKey, table, rpc, copy } = CHANNEL_HOURS[channel];
  // This card's own copy (pickupHours.* or deliveryHours.*); the two namespaces hold the same keys.
  const c = (key: string) => t(`${copy}.${key}`);
  const rawLocale = useLocale();
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE;
  const intlLocale = intlLocaleFor(locale);
  const days = React.useMemo(() => weekdayNames(intlLocale), [intlLocale]);
  const router = useRouter();
  // Sends only what changed since this card was rendered or last saved.
  const savePatch = useSettingsPatch(branchId, settings);
  const [choice, setChoice] = React.useState<Choice>(() =>
    channelHoursOn(settings, channel) ? 'custom' : 'same',
  );
  const enabled = choice === 'custom';
  // The grid stays in state whichever tile is picked, so going to "Same as opening hours" and back
  // brings the windows back; only the settings key decides what customers get.
  const [week, setWeek] = React.useState<WeekHours>({});
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const loaded = status === 'ready';
  const [saving, setSaving] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // "Set … hours" picked before the saved grid arrived: fill it from opening hours once it does,
  // if it turns out empty. The latest opening hours, not those of the first render.
  const prefillOnLoad = React.useRef(false);
  const openingRef = React.useRef(openingHours);
  React.useEffect(() => {
    openingRef.current = openingHours;
  }, [openingHours]);

  React.useEffect(() => {
    let cancelled = false;
    void hoursClient()
      .from(table)
      .select('day_of_week, opens_at, closes_at')
      .eq('branch_id', branchId)
      .then(({ data, error: readError }) => {
        if (cancelled) return;
        // A failed read is not an empty week: saving that would replace the saved windows with
        // nothing. The grid stays unloaded, and Save leaves the windows alone.
        if (readError) {
          console.error(`Reading ${channel} hours failed`, readError);
          setStatus('failed');
          return;
        }
        const saved = weekFromWindows((data ?? []) as Parameters<typeof weekFromWindows>[0]);
        setWeek(prefillOnLoad.current ? prefillWeek(saved, openingRef.current) : saved);
        setStatus('ready');
      });
    return () => {
      cancelled = true;
    };
  }, [branchId, channel, table]);

  const choose = (next: Choice) => {
    setChoice(next);
    if (!loaded) {
      prefillOnLoad.current = next === 'custom';
      return;
    }
    if (next === 'custom') setWeek((w) => prefillWeek(w, openingHours));
  };

  const setWindow = (day: number, idx: number, patch: Partial<DayWindow>) =>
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

  const armedButEmpty = enabled && loaded && countWindows(week) === 0;
  const windows = windowsFromWeek(week);
  // "Set … hours" is never saved over a grid nobody has seen: while the read is pending or after
  // it failed, switching it on could arm the branch with no windows (none of this channel at all)
  // while the card later shows a filled week. "Same as opening hours" is safe to save any time.
  const canSave = loaded || !enabled;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);

    // Windows first: if the settings write lands and this one fails, the branch is armed with no
    // windows, which is "closed all week" for this channel. The grid as it stands is sent whichever
    // tile is picked (the RPC replaces the rows); with "Same as opening hours" saved they do
    // nothing. Only once the grid has actually been read: sending the empty grid of a read that
    // has not returned, or failed, would wipe a week the merchant never saw.
    if (loaded) {
      const { error: rpcErr } = await hoursClient().rpc(rpc, { p_branch_id: branchId, p_windows: windows });
      if (rpcErr) {
        setSaving(false);
        console.error(`Saving ${channel} hours failed`, rpcErr);
        setError(t(saveErrorKey(rpcErr)));
        return;
      }
    }

    // Only the key this card owns, and only when it changed (patch_branch_settings merges it into
    // the row as it is now, not as it was when the page loaded).
    const { error: upErr } = await savePatch({ [settingsKey]: enabled });
    setSaving(false);
    if (upErr) {
      console.error(`Saving the ${channel} hours choice failed`, upErr);
      setError(t(saveErrorKey(upErr)));
      // The windows above were saved.
      router.refresh();
      return;
    }
    setSavedAt(Date.now());
    // The Scheduled orders card says which hours a booked pickup or delivery follows from the
    // saved setting.
    router.refresh();
  };

  const Icon = channel === 'pickup' ? ShoppingBag : RiderIcon;

  return (
    <Card className="p-5">
      <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
        <Icon className="h-5 w-5 text-primary" /> {c('title')}
      </h2>
      <p className="text-sm text-muted-foreground">{c('intro')}</p>

      <div className="mt-4">
        <ChoiceTiles<Choice>
          label={c('title')}
          value={choice}
          onChange={choose}
          options={[
            { value: 'same', title: c('sameTitle'), body: c('sameBody') },
            { value: 'custom', title: c('customTitle'), body: c('customBody') },
          ]}
        />
      </div>

      {enabled && (
        <>
          {status === 'failed' ? (
            <p role="status" className="mt-4 rounded-xl bg-warning/10 px-4 py-3 text-sm">
              {c('loadFailed')}
            </p>
          ) : !loaded ? (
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
                    <p className="mt-1 text-xs text-muted-foreground">{c('emptyDay')}</p>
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
                      still runs the morning tail of the previous evening's window. */}
                  {/* Information, never a block on saving: running before opening or after
                      closing is exactly what this choice is for. */}
                  <OutsideOpeningNote
                    ranges={openingHours ? outsideOpening(openingHours, windows, day) : []}
                    locale={locale}
                    copy={copy}
                  />
                </div>
              ))}
            </div>
          )}

          {armedButEmpty && (
            <p role="status" className="mt-3 rounded-xl bg-warning/10 px-4 py-3 text-sm">
              {c('armedButEmpty')}
            </p>
          )}
        </>
      )}

      <p className="mt-3 text-xs text-muted-foreground">{c('closures')}</p>

      {error && (
        <p className="mt-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>
      )}
      <div className="mt-4 flex items-center gap-3">
        <Button onClick={save} loading={saving} disabled={!canSave} leftIcon={<Save className="h-4 w-4" />}>
          {c('save')}
        </Button>
        {savedAt && !saving && <span className="text-sm text-success">{t('common.saved')}</span>}
      </div>
    </Card>
  );
}

function OutsideOpeningNote({
  ranges,
  locale,
  copy,
}: {
  ranges: MinuteRange[];
  locale: UiLocale;
  copy: (typeof CHANNEL_HOURS)[HoursChannel]['copy'];
}) {
  const t = useTranslations('branchOps');
  if (ranges.length === 0) return null;
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {t(`${copy}.outsideOpening`, { ranges: describeRanges(ranges, undefined, locale) })}
    </p>
  );
}
