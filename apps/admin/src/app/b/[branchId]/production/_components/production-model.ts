/* Pure rules of the production page (group spec §10.2): what the kitchen makes on a day, by
   station, and the sheets printed from it. No React and no database, so they can be unit-tested. */

import { hasFeature, type Entitlements } from '@favornoms/shared';
import { NO_STATION } from '@/lib/kitchen-stations';
import { parseComboContents } from '@/app/kitchen/[branchId]/_components/kitchen-model';

/** The page is for restaurants that cook group orders or catering events; every link to it asks this too. */
export function productionOpen(entitlements: Entitlements): boolean {
  return hasFeature(entitlements, 'group_ordering') || hasFeature(entitlements, 'catering');
}

/** One line of get_branch_production: a booked order's line, or a group pick not yet sent. */
export interface ProductionLine {
  source: 'order' | 'group';
  /** False only for a pick in a round still taking picks. */
  final: boolean;
  due_at: string;
  order_id: string | null;
  order_number: string | null;
  held: boolean;
  group_order_id: string | null;
  round_id: string | null;
  /** The group's title. */
  event: string | null;
  round_name: string | null;
  menu_item_id: string | null;
  combo_id: string | null;
  combo_contents: unknown;
  item_name: string;
  quantity: number;
  modifiers: unknown;
  notes: string | null;
  station: string | null;
  recipient_name: string | null;
  drop_point: string | null;
  allergens: string[];
}

export interface ProductionStock {
  menu_item_id: string;
  name: string;
  stock_quantity: number | null;
}

export interface ProductionData {
  lines: ProductionLine[];
  stock: ProductionStock[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** Plain code-unit order, so a sort never depends on the viewer's language (server and browser agree). */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Nulls last, then case-insensitive. */
function compareNullable(a: string | null, b: string | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return compareText(a.toLowerCase(), b.toLowerCase());
}

/**
 * get_branch_production's answer, read defensively. A group pick whose round already has its live
 * order is dropped: between place-order and the round's finish both are returned for a moment.
 * Without `groups` (the restaurant has no group ordering) no unsent pick is kept: nothing will send it.
 * A booked order always is, whatever is switched on now: it still has to be cooked.
 */
export function parseProduction(raw: unknown, groups = true): ProductionData {
  const o = (raw && typeof raw === 'object' ? raw : {}) as { lines?: unknown; stock?: unknown };
  const lines: ProductionLine[] = [];
  for (const entry of Array.isArray(o.lines) ? o.lines : []) {
    if (!entry || typeof entry !== 'object') continue;
    const x = entry as Record<string, unknown>;
    const quantity = Number(x.quantity);
    const due = text(x.due_at);
    if (!due || !Number.isInteger(quantity) || quantity < 1) continue;
    lines.push({
      source: x.source === 'group' ? 'group' : 'order',
      final: x.final !== false,
      due_at: due,
      order_id: text(x.order_id),
      order_number: text(x.order_number),
      held: x.held === true,
      group_order_id: text(x.group_order_id),
      round_id: text(x.round_id),
      event: text(x.event),
      round_name: text(x.round_name),
      menu_item_id: text(x.menu_item_id),
      combo_id: text(x.combo_id),
      combo_contents: x.combo_contents ?? null,
      item_name: text(x.item_name) ?? '',
      quantity,
      modifiers: x.modifiers ?? [],
      notes: text(x.notes),
      station: text(x.station),
      recipient_name: text(x.recipient_name),
      drop_point: text(x.drop_point),
      allergens: Array.isArray(x.allergens) ? x.allergens.filter((a): a is string => typeof a === 'string' && a !== '') : [],
    });
  }
  const sent = new Set(lines.filter((l) => l.source === 'order' && l.round_id).map((l) => l.round_id));
  const stock: ProductionStock[] = [];
  for (const entry of Array.isArray(o.stock) ? o.stock : []) {
    if (!entry || typeof entry !== 'object') continue;
    const x = entry as Record<string, unknown>;
    const id = text(x.menu_item_id);
    if (!id) continue;
    const qty = x.stock_quantity == null ? null : Number(x.stock_quantity);
    stock.push({ menu_item_id: id, name: text(x.name) ?? '', stock_quantity: qty !== null && Number.isFinite(qty) ? qty : null });
  }
  return { lines: lines.filter((l) => l.source === 'order' || (groups && !sent.has(l.round_id))), stock };
}

/** The ?event= value of a line: its order, or the round of a group pick not yet sent. */
export function eventKeyOf(line: ProductionLine): string {
  return (line.source === 'order' ? line.order_id : line.round_id) ?? '';
}

/** A line's options as printed: each pick's name, ×n above one unit, sorted so equal picks match. */
export function optionLabels(modifiers: unknown): string[] {
  if (!Array.isArray(modifiers)) return [];
  const out: string[] = [];
  for (const m of modifiers) {
    if (typeof m === 'string') {
      if (m.trim()) out.push(m.trim());
      continue;
    }
    if (!m || typeof m !== 'object') continue;
    const o = m as Record<string, unknown>;
    const option = text(o.option_name);
    const q = Number(o.quantity);
    // Pre-v12 entries have only `name`, which already says ×n.
    const label = option ? (Number.isInteger(q) && q > 1 ? `${option} ×${q}` : option) : (text(o.name) ?? text(o.label));
    if (label) out.push(label);
  }
  return out.sort(compareText);
}

/** What a pack list and a label say under the dish: an order's combo lists its dishes first. */
export function lineOptions(line: ProductionLine): string[] {
  const parts = line.menu_item_id ? [] : parseComboContents(line.combo_contents);
  return [...parts.map((p) => (p.quantity > 1 ? `${p.name} ×${p.quantity}` : p.name)), ...optionLabels(line.modifiers)];
}

interface Portion {
  station: string;
  id: string;
  name: string;
  options: string[];
  qty: number;
  final: boolean;
  notes: string | null;
}

/** What one line puts on the stations: a dish line itself; an order's combo, each dish inside it
 *  (its quantity times the line's). A group's combo stays one row: its picks carry no contents, so
 *  it also counts toward no dish's stock. */
function portionsOf(line: ProductionLine): Portion[] {
  const parts = line.source === 'order' && !line.menu_item_id ? parseComboContents(line.combo_contents) : [];
  if (parts.length > 0) {
    return parts.map((p) => ({
      station: p.station ?? NO_STATION,
      id: p.menu_item_id ?? `name:${p.name}`,
      name: p.name,
      options: [],
      qty: p.quantity * line.quantity,
      final: line.final,
      notes: line.notes,
    }));
  }
  return [{
    station: line.station ?? NO_STATION,
    id: line.menu_item_id ?? line.combo_id ?? `name:${line.item_name}`,
    name: line.item_name,
    options: optionLabels(line.modifiers),
    qty: line.quantity,
    final: line.final,
    notes: line.notes,
  }];
}

export interface SummaryRow {
  key: string;
  name: string;
  options: string[];
  final: number;
  notFinal: number;
  /** Each distinct note once, for the prep sheet. */
  notes: string[];
}

export interface StationSummary {
  station: string;
  rows: SummaryRow[];
  final: number;
  notFinal: number;
}

/** Station keys in the branch's order (`order`), then "No station", then keys the list does not hold. */
export function orderStations(keys: readonly string[], order: readonly string[]): string[] {
  const rank = (k: string) => {
    if (k === NO_STATION) return order.length;
    const i = order.indexOf(k);
    return i >= 0 ? i : order.length + 1;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b) || compareText(a, b));
}

/**
 * Quantities to make, by station, then dish and options. `event` keeps one order or round,
 * `station` one station (NO_STATION: dishes with none); `order` is the branch's station keys.
 */
export function productionSummary(
  lines: readonly ProductionLine[],
  opts: { station?: string | null; event?: string | null; order?: readonly string[] } = {},
): StationSummary[] {
  const byStation = new Map<string, Map<string, SummaryRow>>();
  for (const line of lines) {
    if (opts.event && eventKeyOf(line) !== opts.event) continue;
    for (const p of portionsOf(line)) {
      if (opts.station && p.station !== opts.station) continue;
      const key = [p.id, ...p.options].join('\u0000');
      let rows = byStation.get(p.station);
      if (!rows) byStation.set(p.station, (rows = new Map()));
      let row = rows.get(key);
      if (!row) rows.set(key, (row = { key, name: p.name, options: p.options, final: 0, notFinal: 0, notes: [] }));
      if (p.final) row.final += p.qty;
      else row.notFinal += p.qty;
      if (p.notes && !row.notes.includes(p.notes)) row.notes.push(p.notes);
    }
  }
  return orderStations([...byStation.keys()], opts.order ?? []).map((station) => {
    const rows = [...byStation.get(station)!.values()].sort(
      (a, b) => compareText(a.name.toLowerCase(), b.name.toLowerCase()) || compareText(a.key, b.key),
    );
    return {
      station,
      rows,
      final: rows.reduce((n, r) => n + r.final, 0),
      notFinal: rows.reduce((n, r) => n + r.notFinal, 0),
    };
  });
}

export interface StockWarning {
  menu_item_id: string;
  name: string;
  booked: number;
  stock: number;
}

/** Tracked dishes booked beyond their stock. Booked = held orders and group picks: an order sent to
 *  the kitchen already took its stock, so it is in the count on the shelf instead. */
export function stockWarnings(lines: readonly ProductionLine[], stock: readonly ProductionStock[]): StockWarning[] {
  const booked = new Map<string, number>();
  for (const line of lines) {
    if (line.source === 'order' && !line.held) continue;
    for (const p of portionsOf(line)) booked.set(p.id, (booked.get(p.id) ?? 0) + p.qty);
  }
  return stock.flatMap((s) => {
    const n = booked.get(s.menu_item_id) ?? 0;
    return s.stock_quantity !== null && n > s.stock_quantity
      ? [{ menu_item_id: s.menu_item_id, name: s.name, booked: n, stock: s.stock_quantity }]
      : [];
  });
}

export interface ProductionEvent {
  key: string;
  source: 'order' | 'group';
  due_at: string;
  title: string | null;
  round_name: string | null;
  order_number: string | null;
  /** Distinct names on its lines. */
  people: number;
  portions: number;
  final: boolean;
}

/** The day's orders and open or locked rounds, in the order the lines come (due time first). */
export function eventsOf(lines: readonly ProductionLine[]): ProductionEvent[] {
  const events = new Map<string, { ev: ProductionEvent; names: Set<string> }>();
  for (const line of lines) {
    const key = eventKeyOf(line);
    let e = events.get(key);
    if (!e) {
      e = {
        ev: {
          key,
          source: line.source,
          due_at: line.due_at,
          title: line.event,
          round_name: line.round_name,
          order_number: line.order_number,
          people: 0,
          portions: 0,
          final: true,
        },
        names: new Set(),
      };
      events.set(key, e);
    }
    e.ev.portions += line.quantity;
    if (!line.final) e.ev.final = false;
    if (line.recipient_name) e.names.add(line.recipient_name.toLowerCase());
  }
  return [...events.values()].map(({ ev, names }) => ({ ...ev, people: names.size }));
}

export interface PackPerson {
  name: string | null;
  lines: ProductionLine[];
}

export interface PackGroup {
  dropPoint: string | null;
  people: PackPerson[];
}

/** Drop point, then name, then that person's lines; no drop point and no name come last. */
export function packList(lines: readonly ProductionLine[], event: string | null): PackGroup[] {
  const groups = new Map<string, PackGroup>();
  for (const line of lines) {
    if (event && eventKeyOf(line) !== event) continue;
    const gk = line.drop_point?.toLowerCase() ?? '\u0000';
    let g = groups.get(gk);
    if (!g) groups.set(gk, (g = { dropPoint: line.drop_point, people: [] }));
    const nk = line.recipient_name?.toLowerCase() ?? null;
    let person = g.people.find((p) => (p.name?.toLowerCase() ?? null) === nk);
    if (!person) g.people.push((person = { name: line.recipient_name, lines: [] }));
    person.lines.push(line);
  }
  return [...groups.values()]
    .sort((a, b) => compareNullable(a.dropPoint, b.dropPoint))
    .map((g) => ({ ...g, people: [...g.people].sort((a, b) => compareNullable(a.name, b.name)) }));
}

export interface ProductionLabel {
  name: string | null;
  dish: string;
  options: string[];
  n: number;
  total: number;
  allergens: string[];
  dropPoint: string | null;
  event: string | null;
  round: string | null;
  orderNumber: string | null;
}

/** One label per portion, in pack-list order, each line's portions numbered n of total. */
export function labelsOf(lines: readonly ProductionLine[], event: string | null): ProductionLabel[] {
  // shortcut: no cap (a full round is at most 500 lines × 99); split the print by person if a real group ever stalls the window.
  const out: ProductionLabel[] = [];
  for (const g of packList(lines, event)) {
    for (const p of g.people) {
      for (const line of p.lines) {
        const options = lineOptions(line);
        for (let n = 1; n <= line.quantity; n++) {
          out.push({
            name: p.name,
            dish: line.item_name,
            options,
            n,
            total: line.quantity,
            allergens: line.allergens,
            dropPoint: g.dropPoint,
            event: line.event,
            round: line.round_name,
            orderNumber: line.order_number,
          });
        }
      }
    }
  }
  return out;
}
