// The POS page's rules (docs/phase2/wave5-couriers-pos.md §4.4, §4.7): what it shows of the connection, and
// Square's menu as a draft for the import review. Pure: no React, no database.
//
// The extraction types mirror supabase/functions/_shared/pos-core.ts; copied, not imported, so the admin
// build never reaches into the edge folder. pos-model.test.ts checks them against the real thing.

import {
  MAX_PLAN_ITEMS,
  categoryFinder,
  findDuplicates,
  type ExistingCategory,
  type ExistingDish,
  type ExtractedGroup,
  type ReviewDraft,
} from '../../menu/import/_components/ai-import-model';

export interface PosOption {
  key: string;
  name: string;
  /** Dollars. In a size group: above the dish's price. Else the extra charge. */
  price_delta: number;
  max_quantity: number;
  is_default: boolean;
}
export interface PosGroup {
  key: string;
  name: string;
  kind: 'options' | 'size';
  required: boolean;
  min: number;
  /** null is no maximum. */
  max: number | null;
  options: PosOption[];
}
export interface PosItem {
  key: string;
  name: string;
  description: string | null;
  /** null when Square asks for the price at the till. */
  price: number | null;
  groups: PosGroup[];
}
export interface PosExtraction {
  currency: string | null;
  categories: { key: string; name: string; items: PosItem[] }[];
}

function draftGroup(g: PosGroup, dishPrice: number): ExtractedGroup {
  const picks = g.options.reduce((n, o) => n + o.max_quantity, 0);
  return {
    key: g.key,
    name: g.name,
    kind: g.kind,
    required: g.required,
    min: g.min,
    // The plan reads "no maximum" as each option once.
    max: g.max ?? (picks > g.options.length ? picks : null),
    free_quantity: 0,
    options: g.options.map((o) => ({
      key: o.key,
      name: o.name,
      // The review shows the whole price of a size.
      price: g.kind === 'size' ? Math.round((dishPrice + o.price_delta) * 100) / 100 : o.price_delta,
      max_quantity: o.max_quantity,
      is_default: o.is_default,
    })),
    shown_when: [],
    limits_when: [],
  };
}

/**
 * Accepts what one import may hold (import_menu_batch's caps, as planTooLarge). The rest starts rejected and
 * comes again with the next import: with it accepted, a big menu could only be added by unticking dishes one by one.
 */
function fitOneImport(draft: ReviewDraft): ReviewDraft {
  const categories = new Set<string>();
  const groups = new Set<string>();
  let dishes = 0;
  let options = 0;
  return {
    ...draft,
    categories: draft.categories.map((c) => ({
      ...c,
      items: c.items.map((it) => {
        if (!it.accepted) return it;
        const added = it.groups.filter((g) => !groups.has(g.key));
        const picks = added.reduce((n, g) => n + g.options.length, 0);
        if (
          dishes === MAX_PLAN_ITEMS || groups.size + added.length > 200 || options + picks > 1500 ||
          (!categories.has(c.key) && categories.size === 50)
        ) return { ...it, accepted: false };
        categories.add(c.key);
        added.forEach((g) => groups.add(g.key));
        dishes++;
        options += picks;
        return it;
      }),
    })),
  };
}

/** Square's menu for the import review: the keys kept, matched against the categories and dishes here. */
export function posExtractionToDraft(
  extraction: PosExtraction,
  existingCategories: ExistingCategory[],
  existingItems: ExistingDish[],
): ReviewDraft {
  const existingId = categoryFinder(existingCategories);
  return fitOneImport(findDuplicates(
    {
      currency: extraction.currency,
      notes: [],
      keepKeys: true,
      categories: extraction.categories.map((c) => ({
        key: c.key,
        name: c.name,
        existingId: existingId(c.name),
        station: null,
        items: c.items.map((it) => ({
          key: it.key,
          accepted: true,
          name: it.name,
          description: it.description,
          price: it.price,
          priceConfidence: 'high',
          confidence: 'high',
          calories: null,
          dietaryTags: [],
          groups: it.groups.map((g) => draftGroup(g, it.price ?? 0)),
          duplicateOf: null,
          similarTo: null,
          sourceUnit: 0,
        })),
      })),
    },
    existingItems,
  ));
}

// ---------------------------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------------------------

/** The keys of pos.errors. */
export const POS_ERRORS = [
  'oauth_denied', 'oauth_expired', 'token_revoked', 'square_unreachable', 'try_again', 'square_refused', 'sync_failed',
  'no_location', 'location_not_found', 'nothing_to_import', 'push_not_available', 'order_access_missing',
  'square_not_configured', 'worker_not_configured', 'feature_off', 'test_off', 'stale',
] as const;
export type PosError = (typeof POS_ERRORS)[number];

const isPosError = (code: string): code is PosError => (POS_ERRORS as readonly string[]).includes(code);

/** What pos-connect's refusals are called here, where the name differs. */
const RENAMED: Record<string, PosError> = {
  // Nothing retries a button press.
  square_unreachable: 'try_again',
  feature_not_entitled: 'feature_off',
  not_connected: 'stale',
  already_connected: 'stale',
  job_not_found: 'stale',
};

/** The pos.errors key for a refusal of pos-connect; null when it has no sentence there. */
export const posErrorKey = (code: string): PosError | null => RENAMED[code] ?? (isPosError(code) ? code : null);

/** The keys of pos.jobs.kind and pos.jobs.reason. */
export const JOB_KINDS = ['pos_catalog_pull', 'pos_reconcile', 'pos_order_push', 'pos_order_status'] as const;
export const JOB_REASONS = [
  'token_revoked', 'square_unreachable', 'square_refused', 'worker_stopped', 'integration_inactive', 'order_moved', 'other',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export type JobReason = (typeof JOB_REASONS)[number];

/** The row of public.integrations. */
export interface PosIntegration {
  config: unknown;
  last_error: string | null;
  last_synced_at: string | null;
}
/** A failed row of public.sync_jobs. */
export interface PosJob {
  id: string;
  kind: string;
  last_error: string | null;
  finished_at: string | null;
}

export interface PosStatus {
  /** none: never connected, or on the way to Square for the first time. */
  status: 'none' | 'needs_location' | 'active' | 'error';
  /** The demo's test account. */
  test: boolean;
  merchant: string | null;
  location: string | null;
  /** Dishes that follow Square. */
  linked: number;
  /** Dishes in Square that are not on the menu. */
  newItems: number;
  orderPush: boolean;
  /** Square was asked for order access, which is only while the platform allows sending orders. */
  orderAccess: boolean;
  lastSync: string | null;
  /** Why the last sync did not finish. */
  problem: PosError | null;
  jobs: { id: string; kind: JobKind; at: string | null; reason: JobReason; detail: string | null }[];
}

/** last_error is a code, `square_refused: <what Square said>`, or a message for the logs. */
function lastError(error: string): { code: string; detail: string | null } {
  const [, code = error, detail = null] = /^([a-z_]+): (.+)$/s.exec(error) ?? [];
  return { code, detail };
}

/** What the browser gets of the connection: never the config itself, which holds the trip's hashes. */
export function posStatusView(
  row: PosIntegration | null,
  failed: PosJob[],
  linked: number,
  when: (iso: string) => string,
): PosStatus {
  const c = (row?.config ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const status = c.status === 'needs_location' || c.status === 'active' || c.status === 'error' ? c.status : 'none';
  const code = row?.last_error ? lastError(row.last_error).code : null;
  return {
    status,
    test: c.environment === 'stub',
    merchant: text(c.merchant_name),
    location: text(c.location_name),
    linked,
    newItems: typeof c.unlinked_count === 'number' ? c.unlinked_count : 0,
    orderPush: c.order_push === true,
    orderAccess: c.order_access === true,
    lastSync: row?.last_synced_at ? when(row.last_synced_at) : null,
    problem: status === 'error' ? 'token_revoked'
      : status !== 'active' || !code ? null
      : code === 'square_unreachable' || code === 'square_refused' ? code
      : 'sync_failed',
    jobs: failed.flatMap((j) => {
      const kind = JOB_KINDS.find((k) => k === j.kind);
      if (!kind) return [];
      const { code: why, detail } = lastError(j.last_error ?? '');
      const reason = JOB_REASONS.find((r) => r === why) ?? 'other';
      return [{ id: j.id, kind, at: j.finished_at && when(j.finished_at), reason, detail: reason === 'square_refused' ? detail : null }];
    }),
  };
}
