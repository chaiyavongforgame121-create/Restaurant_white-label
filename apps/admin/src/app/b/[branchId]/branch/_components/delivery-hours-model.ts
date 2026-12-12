// What the Delivery hours and Scheduled orders cards work out about when delivery runs. Both
// follow the rule public.is_branch_open_for(branch, 'delivery', at) enforces (owner report,
// 2026-11-16): with "Set delivery hours" chosen (settings.delivery_hours_enabled) the Delivery
// hours card's windows ARE the delivery hours, for ordering now and for booking a time, and may lie
// before opening or after closing; with "Same as opening hours" delivery follows opening hours
// exactly as pickup does. Pickup, for now or booked, always follows opening hours.
//
// There used to be a second, narrower list for booked deliveries only ("Limit the times customers
// can book a delivery", settings.schedule_hours_enabled and branch_schedule_hours), intersected with
// the delivery hours. The owner found two delivery-time settings very hard to follow (2026-12-12:
// he set 06:00 there and customers saw 07:00, because delivery hours started at 07:00), so it was
// retired: the Scheduled orders card writes schedule_hours_enabled false on every save and no longer
// shows the windows. Kept out of the components so the cases can be tested.

import {
  deliveryRangesForDay,
  mergeRanges,
  openRangesForDay,
  type MinuteRange,
  type WeekdayWindow,
} from '@favornoms/shared';

/** One 'HH:MM'–'HH:MM' window of a day in an hours editor. */
export interface DayWindow {
  opens_at: string;
  closes_at: string;
}

/** An hours editor's week: day_of_week (0 = Sunday) to that day's windows. */
export type WeekHours = Record<number, DayWindow[]>;

/** The parts of `from` that `minus` does not cover, both against the same calendar day. */
export function subtractRanges(from: MinuteRange[], minus: MinuteRange[]): MinuteRange[] {
  let out = mergeRanges(from);
  for (const [cutStart, cutEnd] of mergeRanges(minus)) {
    out = out.flatMap(([start, end]): MinuteRange[] => {
      if (cutEnd <= start || cutStart >= end) return [[start, end]];
      const parts: MinuteRange[] = [];
      if (cutStart > start) parts.push([start, cutStart]);
      if (cutEnd < end) parts.push([cutEnd, end]);
      return parts;
    });
  }
  return out;
}

/** Delivery windows on `dow` that fall outside opening hours, such as 08:00-09:00 at a shop
 *  that opens at 09:00. They are allowed; the card only says so, because those are the minutes
 *  in which delivery can be ordered and pickup cannot. */
export function deliveryOutsideOpening(
  opening: WeekdayWindow[],
  delivery: WeekdayWindow[],
  dow: number,
): MinuteRange[] {
  return subtractRanges(deliveryRangesForDay(opening, delivery, dow), openRangesForDay(opening, dow));
}

/** Saved rows as an editor's week: grouped by day, each day earliest first. Postgres `time`
 *  ('HH:MM:SS') is cut to the 'HH:MM' an <input type="time"> wants; rows with no valid day are
 *  dropped. */
export function weekFromWindows(rows: ReadonlyArray<{ day_of_week: unknown; opens_at: unknown; closes_at: unknown }>): WeekHours {
  const week: WeekHours = {};
  for (const row of rows) {
    // Number(null) and Number('') are 0, Sunday: a missing day is no day.
    const day = row.day_of_week == null || row.day_of_week === '' ? NaN : Number(row.day_of_week);
    if (!Number.isInteger(day) || day < 0 || day > 6) continue;
    (week[day] ??= []).push({
      opens_at: String(row.opens_at).slice(0, 5),
      closes_at: String(row.closes_at).slice(0, 5),
    });
  }
  for (const wins of Object.values(week)) wins.sort((a, b) => a.opens_at.localeCompare(b.opens_at));
  return week;
}

/** The week as the rows set_branch_delivery_hours takes. A window with either time cleared is
 *  left out rather than sent half empty. */
export function windowsFromWeek(week: WeekHours): WeekdayWindow[] {
  return Object.entries(week).flatMap(([day, wins]) =>
    (wins ?? [])
      .filter((w) => w.opens_at && w.closes_at)
      .map((w) => ({ day_of_week: Number(day), opens_at: w.opens_at, closes_at: w.closes_at })),
  );
}

/** How many windows the week holds, filled in or not. */
export function countWindows(week: WeekHours): number {
  return Object.values(week).reduce((n, wins) => n + (wins?.length ?? 0), 0);
}

/**
 * The grid to show when the merchant picks "Set delivery hours". An empty grid would be a week
 * with no delivery at all, so it starts from the saved opening hours instead (the merchant then
 * trims or widens the day that differs). A grid that already has windows — saved earlier, or
 * edited before switching to "Same as opening hours" and back — is kept as it is. Opening hours
 * that could not be read (null) or are not set (empty, which means always open) give nothing to
 * copy, so the grid stays empty.
 */
export function prefillWeek(current: WeekHours, openingHours: WeekdayWindow[] | null): WeekHours {
  if (countWindows(current) > 0 || !openingHours || openingHours.length === 0) return current;
  return weekFromWindows(openingHours);
}

/** Whether "Set delivery hours" is saved, read as is_branch_open_for reads it
 *  ((settings->>'delivery_hours_enabled')::boolean): a JSON true or the string "true". */
export function deliveryHoursOn(settings: Record<string, unknown> | null | undefined): boolean {
  const value = settings?.delivery_hours_enabled;
  return value === true || value === 'true';
}

/**
 * Which hours a booked delivery follows, read from the SAVED settings (the storefront and
 * place-order read the saved ones): the Delivery hours card's own windows when "Set delivery
 * hours" is saved, opening hours otherwise. The same hours decide a delivery for now, so the
 * Scheduled orders card says the same thing whether or not ASAP delivery is ticked.
 */
export function bookedDeliveryFollows(
  settings: Record<string, unknown> | null | undefined,
): 'deliveryHours' | 'openingHours' {
  return deliveryHoursOn(settings) ? 'deliveryHours' : 'openingHours';
}
