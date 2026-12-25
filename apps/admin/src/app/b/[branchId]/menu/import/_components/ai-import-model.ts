// The review draft of an AI menu import and its plan for import_menu_batch
// (docs/phase2/wave2-ai-import-signage.md §3.7, §3.8). Pure: no React, no database.
//
// The extraction types mirror supabase/functions/import-menu/extract.ts (what the edge stores on each
// unit after validateExtraction); they are copied, not imported, so the admin build never reaches
// into the edge folder.

export type Confidence = 'high' | 'medium' | 'low';
export type AiDietaryTag = 'vegan' | 'halal' | 'spicy' | 'gluten-free';

export interface ExtractedOption {
  key: string;
  name: string;
  /** Size group: the full price of that size. Other groups: the extra charge. */
  price: number;
  max_quantity: number;
  is_default: boolean;
}

export interface ShowRef {
  group_key: string;
  option_key: string;
}

export interface LimitRef extends ShowRef {
  min: number | null;
  max: number;
}

export interface ExtractedGroup {
  key: string;
  name: string;
  kind: 'options' | 'size';
  required: boolean;
  min: number;
  max: number | null;
  free_quantity: number;
  options: ExtractedOption[];
  /** Rules aimed at this group: shown while that option (of another group of the dish) is picked. */
  shown_when: ShowRef[];
  /** Rules aimed at this group: its max (and min) while that option is picked. */
  limits_when: LimitRef[];
}

export interface ExtractedItem {
  name: string;
  description: string | null;
  price: number | null;
  price_confidence: Confidence;
  confidence: Confidence;
  calories: number | null;
  dietary_tags: AiDietaryTag[];
  groups: ExtractedGroup[];
}

export interface Extraction {
  page_count: number | null;
  currency: string | null;
  notes: string[];
  categories: { name: string; items: ExtractedItem[] }[];
}

export interface UnitResult {
  idx: number;
  result: Extraction;
}

/** A unit row as the admin reads it (RLS: menu.manage at the branch); text sources are left out. */
export interface UnitRow {
  idx: number;
  status: 'pending' | 'running' | 'done' | 'failed';
  attempts: number;
  error: string | null;
  updated_at: string;
  kind: 'image' | 'pdf' | 'text' | null;
  path: string | null;
  page_from: number | null;
  page_to: number | null;
  label: string | null;
}

export const UNIT_COLUMNS =
  'idx, status, attempts, error, updated_at, kind:source->>kind, path:source->>path, page_from:source->from, page_to:source->to, label:source->>label';

export type DraftGroup = ExtractedGroup;

export interface ExistingDish {
  id: string;
  name: string;
  price: number;
}

export interface ExistingCategory {
  id: string;
  name: string;
}

export interface DraftItem {
  key: string;
  accepted: boolean;
  name: string;
  description: string | null;
  price: number | null;
  priceConfidence: Confidence;
  confidence: Confidence;
  calories: number | null;
  dietaryTags: AiDietaryTag[];
  groups: DraftGroup[];
  /** Same normalized name as a dish already on the menu: starts rejected. */
  duplicateOf: ExistingDish | null;
  /** A close name on the menu: a badge only. */
  similarTo: ExistingDish | null;
  sourceUnit: number;
}

export interface DraftCategory {
  key: string;
  name: string;
  /** Adds to this existing category instead of making a new one. */
  existingId: string | null;
  /** kitchen_stations.key for every dish of the category, or none. */
  station: string | null;
  items: DraftItem[];
}

export interface ReviewDraft {
  currency: string | null;
  notes: string[];
  categories: DraftCategory[];
  /** The keys name rows of an outside menu (a POS): the plan keeps them, so what it adds can be linked. */
  keepKeys?: boolean;
}

/** import_menu_batch caps (§3.8). */
export const MAX_PLAN_ITEMS = 300;
export const PRICE_MAX = 9999.99;
/** A show chain may be at most this many edges (group > group > group > group), as the v2 guard. */
const MAX_SHOW_DEPTH = 3;

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

/**
 * For matching only: lower case, accents off, leading menu numbering ("12.", "A3)", "#5") off,
 * punctuation to spaces.
 */
export function normalizeName(s: string): string {
  return s
    .normalize('NFKD')
    // Accents off Latin letters only: Thai and other scripts spell with their marks (ข้าว is not ขาว).
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .toLowerCase()
    .trim()
    // Followed by a space, so "1.5 L Coke" and "2-Piece" keep their numbers.
    .replace(/^(?:#\s*\d{1,3}[a-z]?|[a-z]{0,2}\d{1,3}[a-z]?[.):])\s+/u, '')
    // A symbol goes with the marks on it (an emoji's variation selector).
    .replace(/(?:[^\p{L}\p{M}\p{N}]\p{M}*)+/gu, ' ')
    .trim();
}

/** Levenshtein distance ≤ max, in a band of width 2·max + 1 (names run to 120 characters). */
function withinDistance(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(max + 1);
    cur[0] = i;
    let best = cur[0];
    for (let j = Math.max(1, i - max); j <= Math.min(b.length, i + max); j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      best = Math.min(best, cur[j]!);
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length]! <= max;
}

/** Fuzzy matching starts at this many normalized characters: "pho" is not like "pho ga". */
const FUZZY_MIN = 8;

// ---------------------------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------------------------

/** The existing category with a name, compared as dish names are; of two with the same one, the first. */
export function categoryFinder(existing: ExistingCategory[]): (name: string) => string | null {
  const byName = new Map<string, string>();
  for (const c of existing) {
    const n = normalizeName(c.name);
    if (n && !byName.has(n)) byName.set(n, c.id);
  }
  return (name) => byName.get(normalizeName(name)) ?? null;
}

/**
 * Units in idx order into one draft. Categories merge by normalized name (first seen order) and
 * match an existing category the same way. A dish read twice in one category (overlapping photos)
 * with the same price is kept once: the copy with more option groups.
 */
export function mergeUnits(
  units: UnitResult[],
  existingCategories: ExistingCategory[],
  existingItems: ExistingDish[],
): ReviewDraft {
  const existingId = categoryFinder(existingCategories);
  const cats = new Map<string, DraftCategory>();
  const notes = new Set<string>();
  let currency: string | null = null;
  let itemCount = 0;

  for (const u of [...units].sort((a, b) => a.idx - b.idx)) {
    currency ??= u.result.currency;
    for (const n of u.result.notes) notes.add(n);
    for (const c of u.result.categories) {
      const norm = normalizeName(c.name) || c.name.trim().toLowerCase();
      let cat = cats.get(norm);
      if (!cat) {
        cat = { key: `c${cats.size + 1}`, name: c.name, existingId: existingId(c.name), station: null, items: [] };
        cats.set(norm, cat);
      }
      for (const it of c.items) {
        const item: DraftItem = {
          key: `i${++itemCount}`,
          accepted: true,
          name: it.name,
          description: it.description,
          price: it.price,
          priceConfidence: it.price_confidence,
          confidence: it.confidence,
          calories: it.calories,
          dietaryTags: it.dietary_tags,
          groups: dropBadRules(it.groups),
          duplicateOf: null,
          similarTo: null,
          sourceUnit: u.idx,
        };
        const n = normalizeName(item.name);
        const twin = cat.items.findIndex((x) => normalizeName(x.name) === n && x.price === item.price);
        if (twin < 0) cat.items.push(item);
        else if (item.groups.length > cat.items[twin]!.groups.length) cat.items[twin] = item;
      }
    }
  }
  return findDuplicates({ currency, notes: [...notes], categories: [...cats.values()] }, existingItems);
}

/**
 * Exact normalized name on the menu (on sale or not) → duplicate, rejected until "Add anyway".
 * Otherwise a name of 8+ characters within 2 edits, or containing the other → similar (badge).
 */
export function findDuplicates(draft: ReviewDraft, existingItems: ExistingDish[]): ReviewDraft {
  const exact = new Map<string, ExistingDish>();
  const fuzzy: { n: string; dish: ExistingDish }[] = [];
  for (const d of existingItems) {
    const n = normalizeName(d.name);
    if (!exact.has(n)) exact.set(n, d);
    if (n.length >= FUZZY_MIN) fuzzy.push({ n, dish: d });
  }
  return {
    ...draft,
    categories: draft.categories.map((c) => ({
      ...c,
      items: c.items.map((it) => {
        const n = normalizeName(it.name);
        const dup = exact.get(n);
        if (dup) return { ...it, duplicateOf: dup, similarTo: null, accepted: false };
        const similar =
          n.length >= FUZZY_MIN
            ? fuzzy.find((f) => withinDistance(n, f.n, 2) || f.n.includes(n) || n.includes(f.n))?.dish ?? null
            : null;
        return { ...it, duplicateOf: null, similarTo: similar };
      }),
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------------------------

export function sizeGroupOf(item: { groups: DraftGroup[] }): DraftGroup | undefined {
  return item.groups.find((g) => g.kind === 'size' && g.options.length >= 2);
}

const priceOk = (p: number | null): p is number => p !== null && Number.isFinite(p) && p >= 0 && p <= PRICE_MAX;

/** What the dish card shows, and what importProblems counts. */
export function itemFlags(item: DraftItem): { needsPrice: boolean; checkPrice: boolean; unsure: boolean } {
  const sized = !!sizeGroupOf(item);
  return {
    needsPrice: !sized && !priceOk(item.price),
    checkPrice: item.priceConfidence !== 'high',
    unsure: item.confidence === 'low',
  };
}

/** "Reject unsure ones": the AI said it was unsure of the dish or of its price. */
export function isUnsure(item: DraftItem): boolean {
  return item.confidence === 'low' || item.priceConfidence === 'low';
}

/** The currency the AI saw is not US dollars (null: it saw none). */
export function foreignCurrency(currency: string | null): boolean {
  return currency !== null && !/^(usd|us\$|\$|us dollars?|dollars?)$/i.test(currency.trim());
}

export type BlockingCode = 'missing_price' | 'empty_name' | 'empty_category_name' | 'too_many' | 'nothing_accepted';
export type WarningCode = 'check_price' | 'unsure' | 'currency';

export interface ImportProblems {
  blocking: { code: BlockingCode; key?: string }[];
  warnings: { code: WarningCode; key?: string }[];
  /** Accepted dishes. */
  accepted: number;
  /** Accepted dishes with a blocking problem or a warning of their own. */
  attention: number;
}

export function importProblems(draft: ReviewDraft): ImportProblems {
  const blocking: ImportProblems['blocking'] = [];
  const warnings: ImportProblems['warnings'] = [];
  let accepted = 0;
  let attention = 0;
  for (const c of draft.categories) {
    const kept = c.items.filter((it) => it.accepted);
    if (kept.length && !c.existingId && !c.name.trim()) blocking.push({ code: 'empty_category_name', key: c.key });
    for (const it of kept) {
      accepted++;
      const f = itemFlags(it);
      let flagged = false;
      if (!it.name.trim()) {
        blocking.push({ code: 'empty_name', key: it.key });
        flagged = true;
      }
      if (f.needsPrice) {
        blocking.push({ code: 'missing_price', key: it.key });
        flagged = true;
      }
      if (f.checkPrice) {
        warnings.push({ code: 'check_price', key: it.key });
        flagged = true;
      }
      if (f.unsure) {
        warnings.push({ code: 'unsure', key: it.key });
        flagged = true;
      }
      if (flagged) attention++;
    }
  }
  if (accepted === 0) blocking.push({ code: 'nothing_accepted' });
  if (accepted > MAX_PLAN_ITEMS) blocking.push({ code: 'too_many' });
  if (foreignCurrency(draft.currency)) warnings.push({ code: 'currency' });
  return { blocking, warnings, accepted, attention };
}

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

/**
 * The rules the commit would refuse, dropped (mirrors the modifiers v2 guard, so AI output cannot
 * fail the whole commit): self rules, rules naming a missing group or option, rules aimed at a size
 * group, and show rules that would close a loop or make a chain deeper than 3. Show rules are kept
 * first come, first kept.
 */
export function dropBadRules(groups: DraftGroup[]): DraftGroup[] {
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const edges = new Map<string, Set<string>>(); // kept show edges, group → groups it reveals
  const out = (k: string) => edges.get(k) ?? new Set<string>();
  const into = (k: string) => [...edges].filter(([, to]) => to.has(k)).map(([from]) => from);
  const down = (k: string): number => Math.max(0, ...[...out(k)].map((t) => 1 + down(t)));
  const up = (k: string): number => Math.max(0, ...into(k).map((f) => 1 + up(f)));
  const reaches = (from: string, to: string): boolean => from === to || [...out(from)].some((n) => reaches(n, to));

  return groups.map((g) => {
    const valid = (r: ShowRef) =>
      g.kind !== 'size' &&
      r.group_key !== g.key &&
      !!byKey.get(r.group_key)?.options.some((o) => o.key === r.option_key);
    const shown: ShowRef[] = [];
    for (const r of g.shown_when) {
      if (!valid(r)) continue;
      if (!out(r.group_key).has(g.key)) {
        if (reaches(g.key, r.group_key) || up(r.group_key) + 1 + down(g.key) > MAX_SHOW_DEPTH) continue;
        edges.set(r.group_key, out(r.group_key).add(g.key));
      }
      shown.push(r);
    }
    return { ...g, shown_when: shown, limits_when: g.limits_when.filter(valid) };
  });
}

// ---------------------------------------------------------------------------------------------
// Plan (§3.8)
// ---------------------------------------------------------------------------------------------

export interface PlanCategory {
  key: string;
  existing_id: string | null;
  name: string;
}

export interface PlanOption {
  key: string;
  name: string;
  price_delta: number;
  max_quantity: number;
  is_default: boolean;
}

export interface PlanGroup {
  key: string;
  name: string;
  kind: 'options' | 'size';
  selection_type: 'single' | 'multiple';
  is_required: boolean;
  min_select: number;
  max_select: number;
  free_quantity: number;
  options: PlanOption[];
}

export interface PlanRule {
  option_key: string;
  target_group_key: string;
  effect: 'show' | 'limit';
  min_select: number | null;
  max_select: number | null;
}

export interface PlanItem {
  /** Only with keepKeys: import_menu_batch answers which row it became. */
  key?: string;
  category_key: string;
  name: string;
  description: string | null;
  price: number;
  calories: number | null;
  dietary_tags: AiDietaryTag[];
  station: string | null;
  group_keys: string[];
}

export interface ImportPlan {
  categories: PlanCategory[];
  groups: PlanGroup[];
  rules: PlanRule[];
  items: PlanItem[];
}

/**
 * Past import_menu_batch's other caps (§3.8: 50 categories, 200 groups, 1,500 options, 400 rules),
 * which the commit would refuse as invalid_plan.
 */
export function planTooLarge(plan: ImportPlan): boolean {
  return (
    plan.categories.length > 50 ||
    plan.groups.length > 200 ||
    plan.rules.length > 400 ||
    plan.groups.reduce((n, g) => n + g.options.length, 0) > 1500
  );
}

/** The dish's price: the smallest size when it is sold in sizes, else its own. */
export function dishPrice(item: DraftItem): number | null {
  const size = sizeGroupOf(item);
  if (size) return round2(Math.min(...size.options.map((o) => o.price)));
  return priceOk(item.price) ? round2(item.price) : null;
}

/** A plan group before it has keys. */
type GroupShape = Omit<PlanGroup, 'key' | 'options'> & { options: Omit<PlanOption, 'key'>[] };

/** The modifiers v2 group a draft group becomes (§3.7 mapping). */
function planGroupOf(g: DraftGroup): GroupShape {
  if (g.kind === 'size' && g.options.length >= 2) {
    const lowest = Math.min(...g.options.map((o) => o.price));
    return {
      name: g.name.trim(),
      kind: 'size',
      selection_type: 'single',
      is_required: true,
      min_select: 1,
      max_select: 1,
      free_quantity: 0,
      options: g.options.map((o) => ({
        name: o.name.trim(),
        price_delta: round2(clamp(o.price - lowest, 0, PRICE_MAX)),
        max_quantity: 1,
        is_default: o.is_default,
      })),
    };
  }
  const single = g.max === 1;
  const min = clamp(g.required ? Math.max(1, g.min) : g.min, 0, 20);
  // No max on the menu: every option may be picked (null would read as 1 in v2).
  const max = clamp(Math.max(g.max ?? g.options.length, min, 1), 1, 40);
  return {
    name: g.name.trim(),
    kind: 'options',
    selection_type: single && max === 1 ? 'single' : 'multiple',
    is_required: g.required,
    min_select: min,
    max_select: max,
    free_quantity: clamp(g.free_quantity, 0, 99),
    options: g.options.map((o) => ({
      name: o.name.trim(),
      price_delta: round2(clamp(o.price, -1000, 1000)),
      max_quantity: single && max === 1 ? 1 : clamp(o.max_quantity, 1, 20),
      is_default: o.is_default,
    })),
  };
}

/**
 * The key that makes two groups one library group: the group as written (kind, name, limits, free
 * picks, options) plus its rules out, each naming the plan group it points at. Because targets are
 * resolved first, a shared group's whole show chain is the same on every dish that has it, so the
 * guard's loop and depth checks pass across dishes as they pass on each.
 */
export function groupSignature(group: GroupShape, rulesOut: string[]): string {
  return JSON.stringify([
    group.kind,
    normalizeName(group.name),
    group.selection_type,
    group.is_required,
    group.min_select,
    group.max_select,
    group.free_quantity,
    group.options.map((o) => [normalizeName(o.name), o.price_delta, o.max_quantity, o.is_default]),
    [...rulesOut].sort(),
  ]);
}

/**
 * The plan import_menu_batch takes: accepted dishes only, categories that keep at least one,
 * every option group a library group shared by the dishes that have the same one.
 *
 * With keepKeys "the same" is the same key: two POS lists that read alike today are two groups, or a
 * price or a sold-out size of one dish would later change the other's.
 */
export function buildImportPlan(draft: ReviewDraft): ImportPlan {
  const keep = draft.keepKeys === true;
  const plan: ImportPlan = { categories: [], groups: [], rules: [], items: [] };
  const bySignature = new Map<string, string[]>();
  const optionKeys = new Map<string, string[]>(); // plan group key → its option keys by position
  let optionCount = 0;

  for (const c of draft.categories) {
    const kept = c.items.filter((it) => it.accepted);
    if (!kept.length) continue;
    plan.categories.push({ key: c.key, existing_id: c.existingId, name: c.name.trim() });

    for (const it of kept) {
      const groups = dropBadRules(it.groups);
      const byKey = new Map(groups.map((g) => [g.key, g]));
      // Rules out of each group: its option → the group the rule is written on.
      const out = new Map<string, { optionKey: string; target: string; effect: 'show' | 'limit'; min: number | null; max: number | null }[]>();
      const addOut = (from: string, r: { optionKey: string; target: string; effect: 'show' | 'limit'; min: number | null; max: number | null }) =>
        out.set(from, [...(out.get(from) ?? []), r]);
      for (const g of groups) {
        for (const r of g.shown_when) addOut(r.group_key, { optionKey: r.option_key, target: g.key, effect: 'show', min: null, max: null });
        for (const r of g.limits_when) {
          const max = clamp(r.max, 1, 20);
          addOut(r.group_key, { optionKey: r.option_key, target: g.key, effect: 'limit', min: r.min === null ? null : clamp(r.min, 0, max), max });
        }
      }

      const planKeyOf = new Map<string, string>();
      const usedHere = new Set<string>();
      const created: string[] = [];
      const visiting = new Set<string>();
      // Targets first. A group in a loop of limit rules is never shared (null signature).
      const resolve = (gk: string): string | null => {
        const known = planKeyOf.get(gk);
        if (known) return known;
        if (visiting.has(gk)) return null;
        visiting.add(gk);
        const g = byKey.get(gk)!;
        let loop = false;
        const rulesOut: string[] = [];
        for (const r of out.get(gk) ?? []) {
          const t = resolve(r.target);
          if (t === null) loop = true;
          else rulesOut.push(`${g.options.findIndex((o) => o.key === r.optionKey)}:${r.effect}:${r.min}:${r.max}:${t}`);
        }
        visiting.delete(gk);
        const shape = planGroupOf(g);
        const sig = keep ? gk : loop ? null : groupSignature(shape, rulesOut);
        let key = sig ? bySignature.get(sig)?.find((k) => !usedHere.has(k)) : undefined;
        if (!key) {
          key = keep ? gk : `g${plan.groups.length + 1}`;
          const options = shape.options.map((o, i) => ({ key: keep ? g.options[i]!.key : `o${++optionCount}`, ...o }));
          plan.groups.push({ ...shape, key, options });
          optionKeys.set(key, options.map((o) => o.key));
          if (sig) bySignature.set(sig, [...(bySignature.get(sig) ?? []), key]);
          created.push(gk);
        }
        usedHere.add(key);
        planKeyOf.set(gk, key);
        return key;
      };
      const groupKeys = [...new Set(groups.map((g) => resolve(g.key)!))];

      // A shared group's rules were written by the dish that created it, to the same targets.
      for (const gk of created) {
        const g = byKey.get(gk)!;
        for (const r of out.get(gk) ?? []) {
          plan.rules.push({
            option_key: optionKeys.get(planKeyOf.get(gk)!)![g.options.findIndex((o) => o.key === r.optionKey)]!,
            target_group_key: planKeyOf.get(r.target)!,
            effect: r.effect,
            min_select: r.min,
            max_select: r.max,
          });
        }
      }

      plan.items.push({
        ...(keep && { key: it.key }),
        category_key: c.key,
        name: it.name.trim(),
        description: it.description?.trim() || null,
        price: dishPrice({ ...it, groups }) ?? 0,
        calories: it.calories,
        dietary_tags: it.dietaryTags,
        station: c.station,
        group_keys: groupKeys,
      });
    }
  }
  return plan;
}
