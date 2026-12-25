/**
 * Group Order helpers the storefront's group pages share (wave2-group-ordering.md §9.6). Pure: no
 * clock, no storage, no network. Money arrives as numbers (or PostgREST strings) and is compared and
 * summed in whole cents.
 */

import { sumMoney } from './money';
import { wallTimeToUtc } from './zoned-time';

/** The cutoff a round may take: create_group_order refuses one earlier than now + 5 min (cutoff_past). */
export const GROUP_CUTOFF_MARGIN_MIN = 5;

/** Minutes before the food time offered in "Picks close"; the branch floor and default are added. */
const CUTOFF_STEPS = [15, 30, 45, 60, 90, 120, 180, 240, 360, 720, 1440, 2880];

export interface CutoffChoice {
  /** Minutes before the food time. */
  minutes: number;
  /** The cutoff instant, UTC ISO. */
  at: string;
  /** The one to preselect. */
  isDefault: boolean;
}

/**
 * The "Picks close" options for a food time: never later than service − floor (cutoff_too_late),
 * never before now + 5 min (cutoff_past). The branch default is preselected, or the latest-closing
 * choice that still fits when the default would already be past. Empty when nothing fits.
 */
export function cutoffChoices(
  serviceAt: string | Date,
  setup: { cutoff_default_min: number; floor_min: number },
  now: Date,
): CutoffChoice[] {
  const serviceMs = new Date(serviceAt).getTime();
  if (!Number.isFinite(serviceMs)) return [];
  const floor = Math.max(0, Math.ceil(Number(setup.floor_min) || 0));
  const wanted = Math.max(floor, Math.round(Number(setup.cutoff_default_min) || 0));
  const earliestMs = now.getTime() + GROUP_CUTOFF_MARGIN_MIN * 60_000;
  const fits = [...new Set([floor, wanted, ...CUTOFF_STEPS])]
    .filter((m) => m >= floor && serviceMs - m * 60_000 >= earliestMs)
    .sort((a, b) => a - b);
  if (fits.length === 0) return [];
  // A past default falls back to the latest cutoff, as create_group_order's own fallback does.
  const chosen = fits.includes(wanted) ? wanted : fits[0];
  return fits.map((minutes) => ({
    minutes,
    at: new Date(serviceMs - minutes * 60_000).toISOString(),
    isDefault: minutes === chosen,
  }));
}

/**
 * The "Office lunch" preset's time: the first 12:00 (branch wall time) the slot list offers. The
 * list already leaves out past slots, the lead time and closed days, so the first day holding a
 * 12:00 slot is today's when it is still bookable, else the next day that offers one. null when no
 * day does.
 */
export function nextOfficeLunch(
  days: ReadonlyArray<{ date: string; slots: ReadonlyArray<{ iso: string }> }>,
  now: Date,
  timezone: string,
): string | null {
  for (const day of days) {
    const [y, m, d] = day.date.split('-').map(Number);
    if (!y || !m || !d) continue;
    const noon = wallTimeToUtc(y, m, d, 12, 0, timezone);
    if (noon <= now.getTime()) continue;
    const slot = day.slots.find((s) => new Date(s.iso).getTime() === noon);
    if (slot) return slot.iso;
  }
  return null;
}

export type BudgetState = 'none' | 'under' | 'at' | 'over';

/** Where a person's (or the group's) food total stands against a budget, compared in cents. */
export function budgetState(spent: number | string, budget: number | string | null | undefined): BudgetState {
  const budgetCents = Math.round(Number(budget ?? 0) * 100);
  if (!Number.isFinite(budgetCents) || budgetCents <= 0) return 'none';
  const spentCents = Math.round(Number(spent) * 100) || 0;
  return spentCents < budgetCents ? 'under' : spentCents === budgetCents ? 'at' : 'over';
}

/** The group.errors key for a round's stored submit_error (`code` or `code:item_id`). */
export function submitErrorKey(code: string | null | undefined): string {
  const c = (code ?? '').split(':')[0];
  switch (c) {
    case 'branch_closed_at_scheduled_time':
    case 'outside_scheduling_window':
      return 'closed_at_service_time';
    case 'payment_method_not_accepted':
      return 'pay_at_pickup_off';
    case 'feature_not_entitled':
      return 'group_ordering_off';
    case 'item_unavailable':
    case 'item_inactive':
    case 'out_of_stock':
    case 'combo_unavailable':
      return 'item_unavailable';
    case 'modifier_selection_invalid':
    // A dish whose own rules, or the round's cutoff, changed after it was picked.
    case 'below_min_qty':
    case 'needs_lead_time':
    case 'below_minimum':
    case 'empty':
      return c;
    default:
      return 'generic';
  }
}

/** "2× Pad Thai, Iced tea": one entry per dish name, quantities added, in first-picked order. */
export function itemsSummary(lines: ReadonlyArray<{ item_name: string; quantity: number }>): string {
  const counts = new Map<string, number>();
  for (const l of lines) counts.set(l.item_name, (counts.get(l.item_name) ?? 0) + Number(l.quantity));
  return [...counts].map(([name, n]) => (n > 1 ? `${n}× ${name}` : name)).join(', ');
}

export interface RosterForCsv {
  rounds: ReadonlyArray<{ id: string; position: number; name: string | null }>;
  participants: ReadonlyArray<{
    id: string;
    display_name: string;
    drop_point: string | null;
    status: string;
    paid_at: string | null;
  }>;
  lines: ReadonlyArray<{
    round_id: string;
    participant_id: string;
    item_name: string;
    quantity: number;
    line_total: number | string;
  }>;
}

export interface RosterCsvWords {
  name: string;
  dropPoint: string;
  round: string;
  items: string;
  total: string;
  paid: string;
}

function csvCell(value: string, text = true): string {
  // A cell a spreadsheet would run as a formula (a Participant typed the name) is read as text.
  const safe = text && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * The Organizer's "Download list": UTF-8 BOM (so Excel reads Thai names), one row per person per
 * round, removed people left out. Columns Name, Drop point, Round, Items, Food total, Paid.
 */
export function rosterCsv(roster: RosterForCsv, words: RosterCsvWords): string {
  const rows: string[] = [
    [words.name, words.dropPoint, words.round, words.items, words.total, words.paid].map((w) => csvCell(w)).join(','),
  ];
  const rounds = [...roster.rounds].sort((a, b) => a.position - b.position);
  for (const round of rounds) {
    for (const p of roster.participants) {
      if (p.status === 'removed') continue;
      const mine = roster.lines.filter((l) => l.round_id === round.id && l.participant_id === p.id);
      const total = sumMoney(mine.map((l) => Number(l.line_total)));
      rows.push(
        [
          csvCell(p.display_name),
          csvCell(p.drop_point ?? ''),
          csvCell(round.name ?? String(round.position)),
          csvCell(itemsSummary(mine)),
          csvCell(total.toFixed(2), false),
          csvCell(p.paid_at ? words.paid : ''),
        ].join(','),
      );
    }
  }
  return `﻿${rows.join('\r\n')}\r\n`;
}

/** A saved group line as get_group_order / get_group_roster return it. */
export interface GroupLineSnapshot {
  id: string;
  menu_item_id: string | null;
  combo_id: string | null;
  item_name: string;
  quantity: number;
  notes: string | null;
  unit_price: number | string;
  /** order_items.modifiers' shape (PricedPick). */
  modifiers: ReadonlyArray<{
    group_id: string;
    option_id: string;
    option_name: string;
    unit_price_delta: number | string;
    quantity: number;
    free_quantity: number;
  }> | null;
}

/** The storefront CartLine's shape (apps/web/src/store/cart.ts), which this package cannot import. */
export interface GroupCartLine {
  id: string;
  branchId: string;
  menuItemId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  imageUrl: string | null;
  notes?: string;
  modifiers?: Array<{
    group_id: string;
    group_name: string;
    option_id: string;
    option_name: string;
    price_delta: number;
    quantity?: number;
    free_quantity?: number;
  }>;
  comboId?: string;
}

/**
 * Saved picks as cart lines, to seed the group picker's own cart: the same units and free units
 * the server priced, so orderLinesFromCart sends back exactly what was saved.
 */
export function cartLinesFromGroupLines(lines: readonly GroupLineSnapshot[], branchId: string): GroupCartLine[] {
  return lines.map((l) => {
    const base = {
      id: `group-${l.id}`,
      branchId,
      name: l.item_name,
      unitPrice: Number(l.unit_price),
      quantity: l.quantity,
      imageUrl: null,
      ...(l.notes ? { notes: l.notes } : {}),
    };
    if (l.combo_id) return { ...base, menuItemId: l.combo_id, comboId: l.combo_id };
    const modifiers = (l.modifiers ?? []).map((m) => ({
      group_id: m.group_id,
      group_name: '',
      option_id: m.option_id,
      option_name: m.option_name,
      price_delta: Number(m.unit_price_delta),
      quantity: m.quantity,
      free_quantity: m.free_quantity,
    }));
    return { ...base, menuItemId: l.menu_item_id ?? '', ...(modifiers.length ? { modifiers } : {}) };
  });
}
