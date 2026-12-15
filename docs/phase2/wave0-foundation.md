# Wave 0 spec: Phase 2 foundation

Status: ready to build. Written 2026-12-16 against the working tree of `owner-requests-2026-09-04` and the live database "122" (`ayyfczidnzxetndiijmv`, read-only checks). Code and `packages/database/src/types.ts` were treated as the truth; docs were not.

This wave builds the shared parts every Phase 2 feature needs. It ships no customer-facing feature.

1. The feature-key registry, end to end (§2).
2. Per-person language for customers, staff and drivers, and the notification language (§3).
3. Per-branch distance unit and the locked USD currency, the driver's own unit, and the shared formatters (§4).
4. The notification catalog in 4 languages with absolute links, and email through Brevo behind a switch that stays off (§5).
5. A small health card on `/platform` (§6).

## 0. Scope and decisions

Settled before this spec (not reopened): one platform key per Phase 2 feature; `digital_signage` and `ai_menu_import` are reused; keys are granted only through `restaurants.feature_overrides` for 3333 during rollout; setup features also get a per-branch opt-in in `branches.settings`; core improvements need no key; each person's language lives on the row that person already has; no new browser round trip on the menu, item sheet, checkout or kitchen; no new realtime; no new paid service; no price change; additive, idempotent migrations only.

Decisions taken in this spec:

| # | Decision | Why |
|---|---|---|
| F1 | No product in `billing_products` carries a new key. `private.billing_compute` therefore grants them to no one, and the only grant is `feature_overrides` on 3333. Nothing is written for any other restaurant. | "Off for everyone but 3333" with zero writes to other tenants. Shipping a feature to everyone later means adding its key to the `base` product (and removing it from `PREVIEW_FEATURES`). |
| F2 | New platform list `PREVIEW_FEATURES` (the 10 new keys plus `ai_menu_import` and `digital_signage`). Preview keys cannot be ticked on a plan and show a "Preview" badge in the per-restaurant switch grid. `ai_suite` and `ai_voice` stay withdrawn. | Stops a plan edit from switching an unbuilt feature on for every tenant. |
| F3 | Per-branch opt-in switches, read by one SQL function and one TS function (§2.2). Group ordering is opt-out (on unless the branch turns it off). Catering, meal plans, corporate, couriers, POS and signage are opt-in (off until the branch turns them on). | Q21: setup features are merchant opt-in; group ordering is not in that list. |
| F4 | Language is stored on the person's own row: `customers.preferred_language` (exists), new `staff_members.preferred_language`, new `drivers.preferred_language`. The driver's unit is `drivers.distance_unit`, on the same row. No new table. | Settled rule. `getMyDriver` already selects `drivers.*`, so the driver app gets both values with no new request and no change to the speed team's session file. The worker already reads these rows. |
| F5 | `branches.settings.distance_unit` (`'mi'` or `'km'`, absent = `'mi'`). Storage stays km and $/km. `branches.settings.currency` stays and is locked to `'USD'` by a CHECK constraint. | All 10 live branches are USD; Stripe US. A CHECK is the only lock that holds for every writer (staff with `branch.settings` can UPDATE `branches` directly). |
| F6 | Money keeps the en-US format in every language (`$1,234.50`), as `localeToBcp47()` already decides. Distances use the en-US short unit in every language (`2.3 mi`, `3.7 km`). | Same rule the app already applies to money. Mixed decimal commas next to `$12.50` read worse than an English unit abbreviation. |
| F7 | Email provider switch `EMAIL_PROVIDER` (`brevo` or unset). Unset, or `brevo` without `BREVO_API_KEY`, means off: email rows end `skipped` with `last_error = 'email_off'` and are never retried. The Resend code path is deleted. | Owner adds the key when ready. No paid service. Rows queued while off cannot blast out later (they are skipped, and the worker already retires anything older than 30 minutes). |
| F8 | Push links stay relative paths (the service worker opens them on its own origin). Only email links become absolute. | A push URL on another origin would break `notificationclick`. |
| F9 | Purge heartbeat: the daily purge job calls a new `private.purge_run_logs()` that truncates both log tables and then writes `private.app_settings('purge_run_logs_last_run')`. | The purge truncates `cron.job_run_details`, its own run record included, so "last run" can only come from a heartbeat. |
| F10 | No slice regenerates `packages/database/src/types.ts`. New RPCs are called with the repo's cast pattern (`supabase.rpc('fn' as never, {...} as never)`, see `callSection` in `apps/admin/src/app/b/[branchId]/reports/_components/report-queries.ts`). New columns are read through a narrow local type. One regeneration happens when Phase 2 wave 1 closes (slice Z in `wave1-modifiers-v2.md` §13). | Same rule in all three wave 0/1 specs (`wave1-favorites-links-units.md` D11, `wave1-modifiers-v2.md` §2.7). The speed team is editing `packages/database`. |
| F11 | Migrations: `supabase/migrations/20261217100000_phase2_foundation.sql` and `supabase/migrations/20261217100100_phase2_demo_feature_grants.sql`. Both sort before wave 1: `20261218090000_modifiers_v2.sql`, `20261218100000_customer_favorites.sql`, `20261218110000_link_tracking.sql`. | Wave 1 needs `link_tracking` in the allow-list, and `link_tracking.sql` calls `private.branch_feature_on`. |

Not in this wave (named, not built): a generic "features" card in branch settings (each feature's own setup card holds its switch); `branches.settings.default_language`; copying `distance_unit` in `copy_branch_setup`; renaming the 204 `formatCurrency` call sites; SMS (stays off); emailed alerts from the health card; counting auth emails toward the Brevo quota; the `gift_card_issued` email (see Risks).

## 1. Live facts this spec relies on (checked 2026-12-16)

| Fact | Where checked |
|---|---|
| `public.platform_set_feature_override(p_restaurant_id uuid, p_feature text, p_state text)` refuses any key outside `billing_products.features` keys ∪ `array['card_payment','ai_menu_import','delivery','ai_suite','digital_signage','ai_voice']` with `unknown_feature:%`. ACL: anon, authenticated, service_role. | live `pg_proc` |
| `restaurants_feature_overrides_recompute` (AFTER UPDATE OF `feature_overrides`) runs `private.restaurants_recompute_on_override()` → `private.billing_compute(new.id)`. `private.guard_restaurant_privileged_columns` lets only a platform admin write `feature_overrides`; migrations pass (no JWT). | live, `20261212100000_monthly_discounts_and_free_activation.sql` |
| `private.branch_has_feature(branch, key)` = `private.branch_entitled(branch)` and `private.branch_feature_granted(branch, key)`. Only `delivery` is per branch (`branch_addons`); other keys come from `billing_entitlements.features`. | `20261024100000_single_plan.sql` |
| `public.storefront_status(uuid)` live body equals the one in `20261212170000_pickup_hours.sql` (diffed). 19 keys; `supabase/tests/delivery_hours_outside_opening.sql` section 4 counts them. | live diff |
| Demo restaurant `33333333-3333-3333-3333-333333333333`: `feature_overrides = {}`, features `{card_payment, delivery}`, paid to 2099. | live |
| `customers.preferred_language` text not null default `'en'`, no check. Values: en 20, th 1. Only writer today: `place-order` (`preferred_language: 'en'` on insert). No app reads it. | live, `supabase/functions/place-order/index.ts` |
| `staff_members` and `drivers` have no language column. One user owns 2 staff rows; no user owns 2 driver rows. `drivers` has no `restaurant_id` (platform-wide). | live |
| Triggers: `customers` (moddatetime, platform-admin audit), `drivers` (moddatetime), `staff_members` (moddatetime, audit, `guard_staff_role_escalation`, `tg_staff_members_capability_denied`, `tg_staff_members_fill_invited_email`). Both staff guards let a user update their own row when role, status, branch, user, permissions and invited email are unchanged. | live `pg_trigger`, function bodies |
| `branches` CHECKs today: custom domain, public slug, tax rate, slug. All 10 branches have `settings.currency = 'USD'`; none has `distance_unit`. | live |
| `notifications_outbox` CHECKs: channel in (push, sms, email, in_app); recipient_type in (customer, staff, driver); status in (pending, sending, sent, failed, skipped). Rows: customer 117, driver 66, staff 41. | live |
| Email enqueuers: `issue_birthday_rewards` (`birthday_reward`), `sweep_abandoned_carts` (`abandoned_cart`), `issue_gift_card` (`gift_card_issued`, recipient_type `'walkin'`, which the CHECK refuses). | live `pg_proc` |
| `private.app_settings(key text primary key, value text, updated_at)`; key `notify_worker_url` exists. | live |
| Cron job 62 `purge-cron-and-net-logs`, `17 9 * * *`, `truncate cron.job_run_details; truncate net._http_response` (untracked migration `20261216100000_purge_cron_and_net_logs.sql`, applied). pg_cron 1.6.4, Postgres 17.6. | live |
| Database size 642 MB on 2026-12-16, over the 500 MB Free limit (wave 1 spec). | wave 1 spec §0 D8 |

## 2. Feature-key registry

### 2.1 Keys and labels

`FEATURE_KEYS` in `packages/shared/src/utils/entitlements.ts` grows from 6 to 16, in this order (new ones appended so existing UI order is unchanged):

`card_payment, ai_menu_import, delivery, ai_suite, digital_signage, ai_voice, group_ordering, catering, meal_plans, corporate, saved_cards, courier_delivery, ai_analyst, customer_map, link_tracking, pos_integration`

`FEATURE_LABELS` (same file) gains:

| Key | en | es | vi | th |
|---|---|---|---|---|
| group_ordering | Group ordering | Pedidos en grupo | Đặt món theo nhóm | สั่งอาหารแบบกลุ่ม |
| catering | Catering | Catering | Đặt tiệc (catering) | จัดเลี้ยง (Catering) |
| meal_plans | Meal plans | Planes de comidas | Gói bữa ăn | แพ็กเกจมื้ออาหาร |
| corporate | Corporate accounts | Cuentas corporativas | Tài khoản doanh nghiệp | บัญชีองค์กร |
| saved_cards | Saved cards | Tarjetas guardadas | Thẻ đã lưu | บัตรที่บันทึกไว้ |
| courier_delivery | Courier delivery | Entrega por mensajería | Giao qua đơn vị vận chuyển | ส่งผ่านบริษัทขนส่ง |
| ai_analyst | AI analyst | Analista IA | Trợ lý phân tích AI | ผู้ช่วยวิเคราะห์ AI |
| customer_map | Customer map | Mapa de clientes | Bản đồ khách hàng | แผนที่ลูกค้า |
| link_tracking | Link tracking | Seguimiento de enlaces | Theo dõi liên kết | ติดตามลิงก์ |
| pos_integration | POS integration | Integración con POS | Kết nối POS | เชื่อมต่อ POS |

Deno side, `supabase/functions/_shared/entitlements.ts`: the `FeatureKey` union becomes a runtime list so a test can compare it.

```ts
export const EDGE_FEATURE_KEYS = [ /* the same 16, same order */ ] as const;
export type FeatureKey = (typeof EDGE_FEATURE_KEYS)[number];
```

`RestaurantFeatureKey = Exclude<FeatureKey, 'delivery'>` is unchanged.

### 2.2 Per-branch opt-in switches

All live in `branches.settings`. Absent means the default.

| Key | Setting | Type | Default | Owner of the setup card |
|---|---|---|---|---|
| group_ordering | `group_orders_enabled` | boolean | on (on unless exactly `false`) | group ordering wave |
| catering | `catering_enabled` | boolean | off (on only if exactly `true`) | catering wave |
| meal_plans | `meal_plans_enabled` | boolean | off | meal plans wave |
| corporate | `corporate_enabled` | boolean | off | corporate wave |
| courier_delivery | `courier_mode` | `'off'` \| `'own_first'` \| `'courier_only'` \| `'manual'` | `'off'` (on when not `'off'`) | courier wave |
| pos_integration | `pos_integration_enabled` | boolean | off | POS wave |
| digital_signage | `signage_enabled` | boolean | off | signage wave |
| saved_cards, ai_analyst, customer_map, link_tracking, ai_menu_import, and the 5 older keys | none | | always on when the key is granted | |

`party_orders_enabled` (boolean) is reserved for the group ordering wave as a sub-switch. It is validated by the CHECK (§4.1) but is not part of the gate.

### 2.3 SQL resolvers (migration §7, part A)

| Function | Returns | Use |
|---|---|---|
| `private.branch_switch_on(p_settings jsonb, p_key text)` | boolean, immutable | The table in §2.2. Unknown key → true. |
| `private.branch_feature_on(p_branch_id uuid, p_key text)` | boolean | `private.branch_has_feature(branch, key)` and `private.branch_switch_on(branch settings, key)`. The live switch for anything a diner or driver can use. |
| `private.branch_features_on(p_branch_id uuid)` | jsonb `{key: bool}` for the 12 preview keys | Feeds `storefront_status.features`. Same answer as `branch_feature_on` per key, but reads the branch, its `billing_entitlements` row and `branch_entitled` once instead of 12 times (it runs on every `storefront_status` call: menu and checkout). Valid because none of the 12 keys is `delivery`, the only key `branch_feature_granted` resolves per branch. |
| `private.restaurant_has_feature(p_restaurant_id uuid, p_key text)` | boolean | `private.restaurant_entitled(r)` and `billing_entitlements.features ->> key = 'true'`. For restaurant-level tables (corporate accounts, saved cards) that have no branch. |

All four: `security definer`, `set search_path`, `revoke all … from public, anon, authenticated`, same as `private.branch_has_feature`. RLS policies cannot call them; features call them from their own `security definer` RPCs.

`public.storefront_status(uuid)` is re-created from the live body with one added key, `'features', private.branch_features_on(b.id)`, and `'features', '{}'::jsonb` in the not-found fallback object. Grants restated (`anon, authenticated, service_role`). Later waves then read their storefront switch with no new request and no further change to `storefront_status`.

`public.platform_set_feature_override` is re-created from its live body (`select pg_get_functiondef('public.platform_set_feature_override(uuid,text,text)'::regprocedure)` with the read-only CLI) with exactly one change: the literal allow-list array lists all 16 keys. Grants and `security definer` unchanged.

### 2.4 TypeScript helpers

In `packages/shared/src/utils/entitlements.ts`:

```ts
/** The merchant's per-branch switch for a feature (§2.2). Mirrors private.branch_switch_on. */
export function branchSwitchOn(settings: unknown, key: FeatureKey): boolean;
/** Granted to the restaurant, paid up, and switched on at this branch. Mirrors private.branch_feature_on. */
export function branchFeatureOn(e: Entitlements | null | undefined, settings: unknown, key: FeatureKey): boolean {
  return hasFeature(e, key) && branchSwitchOn(settings, key);
}
```

`branchSwitchOn` rules, exactly: `group_ordering` → `s.group_orders_enabled !== false`; the boolean opt-ins → `s.<setting> === true`; `courier_delivery` → `typeof s.courier_mode === 'string' && s.courier_mode !== 'off'`; any other key → `true`. A non-object `settings` is treated as `{}`.

In `supabase/functions/_shared/entitlements.ts`: `edgeBranchSwitchOn(settings: unknown, key: FeatureKey): boolean`, the same body (pure; the file keeps importing nothing). Edge functions combine it with the existing `edgeHasFeature` and the branch row they already read.

### 2.5 How later waves gate a feature

| Where | Check | Cost |
|---|---|---|
| SQL RPCs and triggers | `private.branch_feature_on(branch, key)`, or `private.restaurant_has_feature(restaurant, key)` for restaurant-level rows | in-database |
| Storefront (web) | `status.features[key] === true` from `getStorefrontStatus` (wave 0 slice S7 adds the field) | none: same RPC |
| Admin pages and sidebar | `hasFeature(ent, key)` to show the page (the owner can set it up before opting the branch in); `branchFeatureOn(ent, branch.settings, key)` for live behaviour. A page opened without the key renders the existing `LockedFeature` (`apps/admin/src/components/locked-feature.tsx`). Entitlements come from the existing `getEntitlementsForBranch`. | none: already loaded |
| Edge functions | `edgeHasFeature(...)` and `edgeBranchSwitchOn(settings, key)`; refuse with the existing `featureNotEntitledBody(key)` | none: rows already read |
| Driver app | No wave 0 helper (no driver-side preview feature yet). | |

### 2.6 Platform console

`apps/admin/src/app/platform/_components/platform-billing.ts`:

- `WITHDRAWN_FEATURES` becomes `['ai_suite', 'ai_voice']`.
- New `PREVIEW_FEATURES: readonly FeatureKey[]` = the 10 new keys + `ai_menu_import` + `digital_signage`, and `isPreviewFeature(key)`.
- `SOLD_FEATURES` = `FEATURE_KEYS` minus withdrawn minus preview.

`apps/admin/src/app/platform/plans/_components/plans-manager.tsx`: a preview key behaves like a withdrawn key on the plan form (button disabled while off, can only be switched off if a plan somehow carries it), with `title={t('plans.featurePreviewHint')}` instead of the withdrawn hint. `toggleFeature` refuses `isPreviewFeature(key)` as it refuses withdrawn keys.

`apps/admin/src/app/platform/subscriptions/_components/subscriptions-manager.tsx`, `FeatureSwitches`: for a preview key, a small `Badge` "Preview" after the label and `switches.previewHint` under the row (in place of `switches.withdrawnHint`). No confirm dialog for preview keys (the confirm stays for withdrawn keys). Switching calls the existing `setFeatureOverride` (`packages/database/src/queries/billing.ts` → `platform_set_feature_override`), which works for the new keys once the migration is applied.

### 2.7 Rollout grant for 3333 (exact SQL)

Separate migration `supabase/migrations/20261217100100_phase2_demo_feature_grants.sql`, applied by the orchestrator with the CLI (`--yes`) after the owner approves, never as an ad hoc edit:

```sql
-- Phase 2 preview keys for the demo store only. Idempotent. The AFTER UPDATE trigger
-- restaurants_feature_overrides_recompute recomputes billing_entitlements for it.
-- ai_menu_import and digital_signage are NOT granted here: on 3333 they would open the
-- old import-menu and signage screens. The wave that ships each new version grants it.
update public.restaurants
   set feature_overrides = coalesce(feature_overrides, '{}'::jsonb) || jsonb_build_object(
         'group_ordering', true, 'catering', true, 'meal_plans', true, 'corporate', true,
         'saved_cards', true, 'courier_delivery', true, 'ai_analyst', true,
         'customer_map', true, 'link_tracking', true, 'pos_integration', true)
 where id = '33333333-3333-3333-3333-333333333333'
   and not coalesce(feature_overrides, '{}'::jsonb) @> jsonb_build_object(
         'group_ordering', true, 'catering', true, 'meal_plans', true, 'corporate', true,
         'saved_cards', true, 'courier_delivery', true, 'ai_analyst', true,
         'customer_map', true, 'link_tracking', true, 'pos_integration', true);
```

Single-key form for a later wave (e.g. when signage v2 ships):

```sql
update public.restaurants
   set feature_overrides = coalesce(feature_overrides, '{}'::jsonb) || '{"digital_signage": true}'
 where id = '33333333-3333-3333-3333-333333333333'
   and coalesce(feature_overrides ->> 'digital_signage', '') <> 'true';
```

Check after applying (read-only): `select features from public.billing_entitlements where restaurant_id = '33333333-3333-3333-3333-333333333333';` must list the 10 keys plus `card_payment` and `delivery`.

The opt-in switches on 3333's branches (catering and so on) are set by staff in each feature's setup card, not by a migration.

The owner can also grant or remove any key for any restaurant at `/platform/subscriptions` → Feature switches.

## 3. Per-person language

### 3.1 Storage

| Person | Column | Values | Absent |
|---|---|---|---|
| Customer (per branch row) | `customers.preferred_language` (exists, not null, default `'en'`) | `en`, `es`, `vi`, `th` (new CHECK) | `'en'` |
| Staff member (per staff row) | `staff_members.preferred_language` (new, nullable) | same | `'en'` |
| Driver (one row per user) | `drivers.preferred_language` (new, nullable) | same | `'en'` |
| Driver unit | `drivers.distance_unit` (new, nullable) | `mi`, `km` | the branch's unit in branch-specific messages, else `'mi'` |

### 3.2 Writes

`public.set_my_language(p_scope text, p_language text) returns integer` (migration §7, part B). `security definer`, `authenticated` only. Raises `not_authenticated` (no `auth.uid()`), `invalid_language`, `invalid_scope`. Updates every row of the caller in one table (`'customer'` → `customers`, `'staff'` → `staff_members`, `'driver'` → `drivers`) where the value differs; returns the number of rows changed (0 is normal: a diner with no row yet, a platform admin with no staff row).

`public.set_my_distance_unit(p_unit text) returns integer`: same shape, `drivers` only, raises `invalid_unit`.

Callers (all fire-and-forget, never awaited by the UI, errors logged to the console only):

| App | Where | When |
|---|---|---|
| web | `apps/web/src/components/locale-switcher.tsx` `onChange` | After the cookie is written, if `getBrowserClient().auth.getSession()` (local, no network) has a session: `set_my_language('customer', next)`. |
| web | `supabase/functions/place-order/index.ts` (place-order lane, step LANE-2 of `wave1-modifiers-v2.md` §13) | Body field `customer_locale` (optional). On customer insert it replaces the hard-coded `'en'`; on an existing row it updates `preferred_language` when it differs. Validated against the 4 locales, otherwise ignored. Covers guests and a diner's first row with no browser request. `PlaceOrderInput.customer_locale` in `packages/database/src/queries/orders.ts` (lane step LANE-2); `checkout-view.tsx` passes `useLocale()` (slice W-CART, step 3). |
| admin | `apps/admin/src/components/locale-switcher.tsx` | `onChange`: `set_my_language('staff', next)` when signed in. On mount, once per device per user per language: if `localStorage['fn_lang_saved'] !== \`${uid}:${locale}\``, call it after `requestIdleCallback` (`setTimeout(…, 0)` where it is missing, e.g. iOS Safari) and store the flag on success. This captures staff who picked a language on the login page before signing in. |
| driver | `apps/driver/src/components/push-subscriber.tsx` | A separate effect keyed on `[driver?.id, locale]`, before any push-permission early return: if the session's driver row has `preferred_language !== locale`, call `set_my_language('driver', locale)` once per value (ref guard). `useLocale()` changes after the switcher's `router.refresh()`, so this one effect covers both first sign-in and later switches. The driver `locale-switcher.tsx` is not changed. |

Read of the driver row: `useDriverSession().driver` is `drivers.*`; until types are regenerated read it as `(driver as { preferred_language?: string | null; distance_unit?: string | null } | null)`.

### 3.3 Notification language (notify-worker)

`supabase/functions/notify-worker/index.ts` gets one cached recipient read per row, replacing the separate reads in `pushSubscriptionsFor`, `sendEmail` and `sendSms`:

```ts
interface RecipientProfile {
  userId: string | null;
  email: string | null;          // customers.email or drivers.email; staff via auth.admin.getUserById(user_id), as today
  phone: string | null;          // customers.phone / drivers.phone
  branchId: string | null;       // customers.branch_id (abandoned-cart check)
  language: NotifyLocale;        // the row's preferred_language when in NOTIFY_LOCALES, else 'en'
  unit: DistanceUnit | null;     // drivers.distance_unit; null for customers and staff
}
```

Selects: customers `'user_id, email, phone, branch_id, preferred_language'`; drivers `'user_id, email, phone, preferred_language, distance_unit'`; staff_members `'user_id, preferred_language'`. Cached in `Lookups.recipients: Map<string, Promise<RecipientProfile | null>>` keyed `${recipient_type}:${recipient_id}`. The existing push behaviour (customer subscriptions by `user_id` across branches; driver and staff subscriptions by recipient id and user) and the abandoned-cart address check in `customerEmail` / `abandonedCartEmail` are kept as they are, fed from the profile.

The unit for a distance in a message: driver → `profile.unit ?? branch unit ?? 'mi'`; customer and staff → branch unit ?? `'mi'`. The branch unit comes from `loadStorefrontIdentity`, which already reads the branch row: add `distanceUnit` (from `settings.distance_unit`) to `StorefrontIdentity`.

Fallback: a template with no entry in the recipient's language uses English (the test in §13 keeps this from happening).

## 4. Units and currency

### 4.1 Storage and the lock

`branches.settings.distance_unit`: `'mi'` | `'km'`, absent = `'mi'`. Display only; every stored distance and rate stays as it is today (km, $/km, and the two mile-keyed settings `delivery_surge_from_mi` and `batch_max_detour_mi`).

New CHECK `branches_settings_valid` via `private.branch_settings_valid(settings)` (immutable):

- `coalesce(settings->>'currency', 'USD') = 'USD'`
- `coalesce(settings->>'distance_unit', 'mi') in ('mi','km')`
- `coalesce(settings->>'courier_mode', 'off') in ('off','own_first','courier_only','manual')`
- each of `group_orders_enabled, party_orders_enabled, catering_enabled, meal_plans_enabled, corporate_enabled, pos_integration_enabled, signage_enabled` is absent or a JSON boolean.

All 10 live rows pass. Added `not valid`, then validated. `patch_branch_settings` is not re-created (it merges any key under the `branch.settings` capability; the CHECK validates the result). A later wave that adds a validated setting re-creates `private.branch_settings_valid` (the constraint keeps calling it; re-validate with `alter table … validate constraint` only if it adds a rule old rows might break).

### 4.2 Shared formatters

New `packages/shared/src/utils/format.ts`, exported from `packages/shared/src/utils/index.ts`:

```ts
export type DistanceUnit = 'mi' | 'km';
export const DISTANCE_UNITS: readonly DistanceUnit[] = ['mi', 'km'];
/** 'km' only when the value says so; anything else is the US default. */
export function parseDistanceUnit(value: unknown): DistanceUnit;
/** km → the unit's number. */
export function kmToUnit(km: number, unit: DistanceUnit): number;
/** the unit's number → km. */
export function unitToKm(value: number, unit: DistanceUnit): number;
/** "2.3 mi" / "3.7 km" via Intl unit style, en-US (F6). digits default 1. Non-finite → "—"; negative → 0. */
export function formatDistance(km: number, unit: DistanceUnit, opts?: { digits?: number }): string;
/** The canonical money formatter: the same function as formatCurrency (kept for its 204 callers).
 *  Declared in utils/index.ts, not here (import cycle, see below). */
// export { formatCurrency as formatMoney };   <- in utils/index.ts
/** "$" for USD. For labels such as "Base fee ($)". */
export function currencySymbol(currency?: string): string;
```

`formatDistance` uses `new Intl.NumberFormat('en-US', { style: 'unit', unit: unit === 'km' ? 'kilometer' : 'mile', unitDisplay: 'short', maximumFractionDigits: digits, minimumFractionDigits: digits })` (the value `localeToBcp47` always returns), cached per unit and digits like `formatCurrency`'s cache. Checked output: `2.3 mi`, `2.3 km`.

`format.ts` imports nothing from `./index`: `formatCurrency` and `localeToBcp47` live in `utils/index.ts`, which re-exports `./format`, and no utils module imports its own index today. So `formatMoney` is declared in `utils/index.ts` beside `formatCurrency` (`export { formatCurrency as formatMoney };`), and `currencySymbol` goes in `format.ts` with its own `Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).formatToParts(0)` lookup.

`packages/shared/src/types/index.ts` (slice F3): `BranchSettings.distanceUnit?: DistanceUnit` (**optional**, absent = `'mi'`: `packages/shared/src/mock/index.ts` and other `BranchSettings` literals keep compiling), and, for modifiers v2, the six optional `MenuItem` nutrition fields (`servingSize?: string; proteinG?: number; carbsG?: number; fatG?: number; sodiumMg?: number; sugarG?: number`, next to `calories`). Readers use `settings.distanceUnit ?? 'mi'`.

`packages/maps/src/geo.ts` `kmToMiles` and `formatMiles` are deleted with their export in `packages/maps/src/index.ts` once `counter-delivery.tsx` (their only user) moves to `formatDistance`. Both edits belong to the till slice A-TILL (`wave1-modifiers-v2.md` §13), which owns every counter file.

`packages/shared/src/utils/delivery-settings.ts`: `kmToMi`, `miToKm` and `KM_PER_MILE` stay (pricing code uses them). `previewDistancesMi(settings)` becomes `previewDistances(settings, unit)` returning sample distances in the branch's unit (the same rule as today, computed in that unit; km samples are capped by the radius in km).

Deno copy `supabase/functions/_shared/format.ts` (imports nothing): `DistanceUnit`, `parseDistanceUnit`, `formatDistance`, `formatMoney` (en-US currency formatter with the same options as `formatCurrency`). Pinned to the shared versions by a Vitest test (§13).

Admin `platform-billing.ts` keeps its own whole-dollar `formatMoney`. No file may import both; the platform console does not need the shared one.

### 4.3 Admin: "Units & currency" card

New `apps/admin/src/app/b/[branchId]/branch/_components/units-card.tsx`, mounted in `branch-settings.tsx` right after `LocationCard`. Props: `branchId`, `settings`. Saves through `patchBranchSettings(branchId, changedSettings(...))` from `patch-settings.ts`, with the Save button, "Saved" state and error mapping that `ServiceFeeCard` uses. Visible to whoever sees the other branch settings cards; disabled without `branch.settings` like them.

- Distance: a radiogroup of two tiles, "Miles (mi)" and "Kilometers (km)". Writes `distance_unit`.
- Currency: a disabled select showing "US dollar (USD)" with a lock icon and the note `units.currencyLocked` (`aria-describedby`). Never written.

`delivery-settings-card.tsx` follows the unit: `toDisplayUnit` / `toStoredUnit` take the unit. `dist` fields (km stored) show `kmToUnit`; `rate` fields ($/km stored) show $/mi or $/km; the two mile-stored fields (`delivery_surge_from_mi`, `batch_max_detour_mi`) get a new convert kind `distMi` (shown as stored for mi, `miToKm` for km, saved back to miles). Labels use `{unit}` and `{symbol}` (§11.3). The preview uses `previewDistances(parsed, unit)` and `formatDistance`.

### 4.4 Driver: own unit

`apps/driver/src/app/app/profile/_components/profile-view.tsx`: a "Distance unit" row under the existing Language row, a two-segment control Miles | Kilometers. Tap → optimistic local state → `set_my_distance_unit` → `refresh()` from `useDriverSession()`. On error: revert, show `profile.distanceUnit.saveFailed`.

Every driver screen reads `parseDistanceUnit(driver?.distance_unit)` from the session: `active-view.tsx`, `home-view.tsx`, `coverage-map-view.tsx`, `dispatch-sheet.tsx`. No localStorage copy: the session row is already in memory and is the cross-device store.

### 4.5 Sites to convert

Code (distance):

| File | Today | Becomes |
|---|---|---|
| `apps/admin/src/app/b/[branchId]/branch/_components/delivery-settings-card.tsx` | `kmToMi` / `miToKm` everywhere | branch unit (§4.3) |
| `apps/admin/src/app/counter/[branchId]/_components/counter-delivery.tsx` (slice A-TILL) | `kmToMiles(…).toFixed(1)` | `formatDistance(km, unit)` with the branch unit. The unit comes from the till page: `counter/[branchId]/page.tsx` already selects `settings`, passes `distanceUnit={parseDistanceUnit(settings.distance_unit)}` to `CounterView`, which hands it to `CounterDeliveryFields`. Those two files are the till slice's (modifiers v2), so A-TILL does this row too. |
| `apps/admin/src/app/b/[branchId]/deliveries/_components/dispatch-model.ts` | `{ online, miles: Math.round(radius_km / 1.609344) }` | The two builders of `outOfRangeMiles` (`describeDispatchFailure` and its helper `gateFromFunnel`) take an optional last parameter `unit: DistanceUnit = 'mi'`, threaded through the exported callers that reach them (`readDispatchAnswer`, `dispatchLine`'s input); values `{ online, distance: formatDistance(radius_km, unit, { digits: 0 }) }`. Callers: `live-ops-view.tsx` (`readDispatchAnswer`) and `live-ops-model.ts` (`dispatchLine`) get the unit from `deliveries/page.tsx`, which already reads `settings` (`distanceUnit={parseDistanceUnit(settings.distance_unit)}` on `LiveOpsView`; **seq**: speed team). The kitchen keeps the default until S7 passes its unit. |
| `apps/driver/src/app/app/active/_components/active-view.tsx` | `kmToMi(…).toFixed(1)` (trip summary, geofence) | `formatDistance(km, unit)` |
| `apps/driver/src/app/app/home/_components/home-view.tsx` | same | same |
| `apps/driver/src/app/app/map/_components/coverage-map-view.tsx` | same | same |
| `apps/driver/src/components/dispatch-sheet.tsx` | same | same |
| `apps/web/src/app/r/[restaurant]/[branch]/checkout/_components/checkout-view.tsx` (slice W-CART step 2, after S7's `tenant.ts`) | `kmToMi(quote.distance_km).toFixed(1)` | `formatDistance(km, tenant unit)` |
| `apps/web/src/app/r/[restaurant]/[branch]/orders/[orderNumber]/_components/order-tracking.tsx` (S7) | `kmToMi(...)` | same |

Code (money):

| File | Today | Becomes |
|---|---|---|
| `apps/admin/src/app/b/[branchId]/payouts/_components/withdrawal-actions.tsx` | `` `$${amount.toFixed(2)}` `` | `formatMoney(amount)` |
| `apps/driver/src/app/app/earnings/page.tsx`, `earnings/receipt/[withdrawalId]/page.tsx`, `history/page.tsx` | local `money = (n) => \`$${…}\`` | delete the helper, use `formatMoney` |
| `apps/admin/src/app/kitchen/[branchId]/_components/kitchen-model.ts` (S7) | `(+$${price.toFixed(2)})` | `(+${formatMoney(price)})` |
| `apps/admin/src/app/kitchen/[branchId]/page.tsx` + `kitchen-view.tsx` (S7) | the page selects `prep_time_min:settings->prep_time_min, …` only | add `distance_unit:settings->>distance_unit` to that select, pass `distanceUnit` to `KitchenView`, which passes it to `readDispatchAnswer` / `dispatchLine` |
| `supabase/functions/notify-worker/index.ts` (S5) | `money()`, `$${…}` | `_shared/format.ts` `formatMoney` |
| Left as is | `plan-view.tsx`, `apps/web/src/app/page.tsx` (FavorNoms' own USD prices), platform console files, `packages/ui/src/printer/escpos.ts` (already currency-aware), `apps/pos` (not deployed) | |

Message strings (found by the same regex as the guard test in §13; all 4 languages each):

| App / file | Keys | Slice |
|---|---|---|
| admin `branchOps.json` | `delivery.description`, `delivery.fields.baseFee.label`, `perMile.label`, `radius.label`, `radius.hint`, `surgeFrom.label`, `surgeFrom.hint`, `searchRadius.label`, `stackDetour.label`, `maxPay.label`, `delivery.preview.distance`, `delivery.surge.off/on/unreachable`, `serviceFee.previewOrder`, `tips.example` | S4b |
| admin `counter.json` | `delivery.quoted`, `delivery.outOfRangeMax` | A-TILL (owns `counter.json` this wave) |
| admin `deliveries.json`, `kitchen.json` | `dispatch.outOfRangeMiles` | S4b |
| admin `promos.json` | `describe.fixedOff`, `describe.minimum` | S4b |
| driver `active.json` | `map.tripSummary`, `arrival.tooFar.restaurant`, `arrival.tooFar.dropoff` | S4c |
| driver `coverage.json` | `withinRadius`, `distanceAndRange` | S4c |
| driver `dispatch.json` | `headline`, `distanceValue` | S4c |
| driver `home.json` | `recent.summary` | S4c |
| web `checkout.json` | `quote.distanceFee`, `quote.distanceFeeEta`, `quote.outOfRangeMax`, `card.belowMinimumTip` | W-CART step 2 |
| web `tracking.json` | `driver.distance` | S7 |
| web `errors.json` | `order.cardAmountTooSmall` | W-CART step 2 (owns `errors.json` this wave; same commit as the checkout change below) |
| admin `platformBilling.json` | 8 keys (platform defaults in $ and miles) | allowed: platform console, US-only by design |

Rule for every distance message: the number and unit become one pre-formatted placeholder. `{miles} mi`, `{distance} mi`, `{distance} ไมล์`, `{distance} dặm` all become `{distance}` (or `{radius}`, `{max}` where that is the existing name, now passed pre-formatted). Placeholder names `miles` are renamed to `distance` in all 4 languages at once (the catalog test in `packages/shared/src/i18n/catalog.test.ts` enforces the same placeholders). Rule for money: `${amount}` becomes `{amount}` with `formatMoney(amount)` passed; literal amounts (`$0.50`, `$10`, `$50`) become placeholders (`{minimum}`, `{tip}`, `{cap}`) filled with `formatMoney(...)`. Label suffixes `($)`, `(mi)` become `({symbol})`, `({unit})` filled with `currencySymbol(currency)` and the unit abbreviation (`'mi'`/`'km'`).

A placeholder added to a message must be passed by **every** caller of that key, or next-intl renders the key path. `errors.order.cardAmountTooSmall` has two callers in `checkout-view.tsx`: the card check (`t('errors.order.cardAmountTooSmall')` beside `checkout.card.belowMinimumTip`) and the generic refusal path (`setError(key ? t(key) : …)` after `orderErrorKey`). Both pass `{ minimum: formatMoney(0.5) }` (the generic call passes it for every key; ICU ignores unused values). The message change and these calls land in one commit.

## 5. Notification catalog and email

### 5.1 Catalog file

New `supabase/functions/_shared/notify-catalog.ts`. Pure data and pure functions; imports nothing (pinned by Vitest like `_shared/phone-display.ts`).

```ts
export const NOTIFY_LOCALES = ['en', 'es', 'vi', 'th'] as const;
export type NotifyLocale = (typeof NOTIFY_LOCALES)[number];
export function isNotifyLocale(v: unknown): v is NotifyLocale;

type Text = Record<NotifyLocale, string>;
export interface CatalogEntry {
  audience: 'customer' | 'driver' | 'staff' | 'any';
  title: Text;
  body: Text;
  /** Variant bodies chosen by renderNotification (e.g. body_eta when eta_minutes is present). */
  variants?: Record<string, Text>;
  cta: CtaKey;
}
export const CATALOG: Record<string, CatalogEntry>;
export const COMMON: { cta: Record<CtaKey, Text>; footer: {...}; fallback: {...} };

/** Fills {placeholders}; a missing var renders the entry's fallback text or '' — never "undefined". */
export function renderNotification(
  template: string,
  vars: Record<string, string | number | null | undefined>,
  locale: NotifyLocale,
): { title: string; body: string; cta: string; link: NotifyLink };

export type NotifyLink = { app: 'web' | 'driver' | 'admin'; path: string };
/** The same routing as today's renderUrl, plus admin paths for staff templates. */
export function notifyLink(template: string, vars: Record<string, unknown>, branchId: string | null): NotifyLink;
```

The worker formats money and distance before rendering (`earnings`, `subtotal`, `distance` arrive as strings), so the catalog needs no formatter.

Link routing (`notifyLink`), keeping today's push paths:

| Template | app | path |
|---|---|---|
| `order_*`, `driver_assigned` | web | `order_path ?? storefront_path ?? '/'` |
| `new_message`, sender `driver` | web | `order_path ?? storefront_path ?? '/'` |
| `new_message`, sender `customer` | driver | `/app/active` |
| `new_dispatch` | driver | `/app/home` |
| `promo` | web | `vars.url` when it starts with `/` or is an https URL, else `storefront_path ?? '/'` |
| `abandoned_cart` | web | `storefront_path ?? '/'` |
| `birthday_reward` | web | `${storefront_path}/account` or `/` |
| `order_released`, `dispatch_failed`, `delivery_failed_at_door`, `delivery_returned`, `low_stock` (staff) | admin | `/b/${branchId}/orders` (`/b/${branchId}/inventory` for `low_stock`), `/` with no branch |

Push uses `link.path` (relative, F8). Email uses `ORIGIN[link.app] + link.path` when the path starts with `/`.

Templates in wave 0 (the 15 in today's `renderTitle`/`renderTemplate` plus `birthday_reward`); strings in §11.6. Later waves add their own entries in their own file `supabase/functions/_shared/notify-catalog-<area>.ts`, spread into `CATALOG` with one import line, so parallel waves do not edit the same object. Reserved keys (variables are each wave's contract; listed so nobody reuses a name): `group_order_invite`, `group_order_reminder`, `group_order_locked`, `group_order_placed`, `catering_request_received`, `catering_quote_sent`, `catering_confirmed`, `meal_plan_upcoming`, `meal_plan_paused`, `corporate_invite`, `corporate_invoice_ready`, `courier_assigned`, `courier_failed`, `pos_sync_failed`.

### 5.2 notify-worker changes

`supabase/functions/notify-worker/index.ts`:

- Delete `renderTitle`, `renderTemplate`, `renderStorefrontPushBody`'s order-text part, `renderUrl`, `renderEmailHtml`'s per-template hero/lede text, `money()`, `KM_PER_MILE`, and the Resend constants and fetch.
- Before rendering: `vars.distance = formatDistance(Number(vars.distance_km), unit)` when `distance_km` is present; `vars.earnings`, `vars.subtotal`, `vars.total` through `formatMoney` when present and positive; `vars.storefront = storefrontLabel(vars) ?? COMMON.fallback.storefront[locale]`.
- Push: title and body from `renderNotification(row.template, vars, profile.language)`. The storefront rule stays: a customer push's title is the storefront name and its body the rendered body (for `promo`, `"{title}: {body}"` as today).
- Email: `renderEmailHtml(rendered, locale, storefront, links)` becomes one layout for every template: `<html lang="{locale}">`, header (storefront name or "FavorNoms"), `<h1>` title, `<p>` body, a CTA button to the absolute link, footer with absolute links (customers: "Your account" → `WEB_ORIGIN + storefront_path + '/account'`, "Privacy policy" → `WEB_ORIGIN + '/privacy'`, and the "why you get this" line; drivers and staff: privacy only). Every variable is escaped with the existing `escapeHtml`. Also send a `textContent` part (title, body, link).
- Brevo:

```ts
const EMAIL_PROVIDER = Deno.env.get('EMAIL_PROVIDER');          // 'brevo' or unset
const BREVO_API_KEY = Deno.env.get('BREVO_API_KEY');
const EMAIL_FROM_ADDRESS = Deno.env.get('EMAIL_FROM_ADDRESS') ?? 'noreply@mail.favornoms.com';
const ORIGIN = {
  web: Deno.env.get('WEB_ORIGIN') ?? 'https://app.favornoms.com',
  admin: Deno.env.get('ADMIN_ORIGIN') ?? 'https://admin.favornoms.com',
  driver: Deno.env.get('DRIVER_ORIGIN') ?? 'https://go.favornoms.com',
};
const emailOn = EMAIL_PROVIDER === 'brevo' && !!BREVO_API_KEY;

// POST https://api.brevo.com/v3/smtp/email
// headers: { 'api-key': BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' }
// body: { sender: { name: senderName, email: EMAIL_FROM_ADDRESS }, to: [{ email }], subject: title,
//         htmlContent, textContent, tags: [row.template] }
// 201 → sent. Otherwise throw `brevo_${status}:${(await res.text()).slice(0, 200)}` (retried as today).
```

  `senderName` = the storefront name for customer mail, "FavorNoms" otherwise.
- Email off: `sendEmail` throws `new SkipError('email_off')` before any lookup. `sendClaimed` catches `SkipError` and finishes the row `{ status: 'skipped', last_error: 'email_off' }`. Nothing else changes in claiming, leases or staleness.
- SMS: unchanged (Twilio, off without its env). Its text comes from `renderNotification` in the recipient's language.
- `in_app` rows: unchanged (no render).

Secrets the owner sets when ready (never handled by an agent): `BREVO_API_KEY`, then `EMAIL_PROVIDER=brevo`. Optional: `EMAIL_FROM_ADDRESS`, the three `*_ORIGIN` values.

## 6. Platform health card

### 6.1 RPC

`public.platform_health() returns jsonb` (migration §7, part D). `security definer`, `stable`, plpgsql. Raises `forbidden` (42501) unless `private.user_is_platform_admin()`. Execute granted to `authenticated` only.

```json
{
  "db_bytes": 673185792,
  "db_limit_bytes": 524288000,
  "largest": [{ "name": "public.notifications_outbox", "bytes": 123 }],
  "purge_last_run": "2026-12-17 09:17:00.12+00",
  "cron_failed": [{ "job": "notify-worker-tick", "count": 3, "last_at": "…", "last_message": "…" }],
  "cron_inactive": ["…"],
  "http_failed_24h": 0,
  "outbox_gave_up_24h": 0,
  "outbox_top_errors": [{ "error": "no_subscriptions", "count": 12 }],
  "email_sent_today": 0,
  "email_day_limit": 300
}
```

- `largest`: top 5 by `pg_total_relation_size` over ordinary tables and materialized views outside `pg_catalog` and `information_schema`.
- `cron_failed`: `cron.job_run_details` rows with `status = 'failed'` in the last 24 h, grouped by `cron.job.jobname`. The purge empties this table daily at 09:17 UTC, so the window is "since the last purge, at most 24 h".
- `http_failed_24h`: `net._http_response` rows in 24 h with `error_msg is not null or status_code >= 400 or timed_out`.
- `outbox_gave_up_24h`: `notifications_outbox` with `status = 'failed' and attempts >= 5` created in 24 h. `outbox_top_errors`: top 3 `last_error` among `failed` rows in 24 h.
- `email_sent_today`: `channel = 'email' and status = 'sent' and sent_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'`. Brevo's 300/day is shared with Supabase Auth mail, which is not counted (the label says so).

### 6.2 UI

New `apps/admin/src/app/platform/_components/platform-health.tsx`:

- `export function healthLevel(used: number, limit: number): 'ok' | 'warn' | 'danger'` (warn ≥ 60%, danger ≥ 80%).
- `export function purgeIsLate(lastRun: string | null, now: Date): boolean` (never, or older than 36 h).
- `export function PlatformHealthCard({ health, error }: { health: PlatformHealth | null; error: string | null })`.

`apps/admin/src/app/platform/page.tsx`: add `supabase.rpc('platform_health' as never)` to the existing `Promise.all`; its error goes to the card's own `error`, never into the page's `loadError`. `platform-dashboard.tsx` gets `health` and `healthError` props and renders the card right after the stat grid.

Card contents, top to bottom: the database meter (`role="meter"`, `aria-valuenow` percent, colour by `healthLevel`, text "Database 642 MB of 500 MB (128%)" plus the hint), the 5 largest tables (collapsed `<details>` on phone), then one row each for log purge (amber when `purgeIsLate`), cron failures (expandable list of job, count, last message), paused jobs (shown only when any), outgoing call failures, notifications that gave up (with top errors), and email sent today. Each row: a status dot with a text label (never colour alone), the sentence, and the number.

## 7. Migration `supabase/migrations/20261217100000_phase2_foundation.sql` (outline)

One transaction. Every statement idempotent. Header comment lists what it adds and how to remove it (drop the 6 functions, the constraint, the 3 columns; re-create `storefront_status`, `platform_set_feature_override` and the cron command from their previous migrations).

```sql
begin;

-- A. Feature registry ---------------------------------------------------------------------------

create or replace function private.branch_switch_on(p_settings jsonb, p_key text)
returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case p_key
    when 'group_ordering'   then coalesce(p_settings ->> 'group_orders_enabled', 'true') <> 'false'
    when 'catering'         then coalesce(p_settings ->> 'catering_enabled', 'false') = 'true'
    when 'meal_plans'       then coalesce(p_settings ->> 'meal_plans_enabled', 'false') = 'true'
    when 'corporate'        then coalesce(p_settings ->> 'corporate_enabled', 'false') = 'true'
    when 'pos_integration'  then coalesce(p_settings ->> 'pos_integration_enabled', 'false') = 'true'
    when 'digital_signage'  then coalesce(p_settings ->> 'signage_enabled', 'false') = 'true'
    when 'courier_delivery' then coalesce(p_settings ->> 'courier_mode', 'off') <> 'off'
    else true
  end;
$$;

create or replace function private.branch_feature_on(p_branch_id uuid, p_key text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(private.branch_has_feature(b.id, p_key) and private.branch_switch_on(b.settings, p_key), false)
    from public.branches b where b.id = p_branch_id;
$$;

-- Runs on every storefront_status call (menu, checkout): one branch read, one entitlement read,
-- one branch_entitled call, instead of branch_has_feature per key. Equals branch_feature_on for
-- each key because none of these keys is 'delivery' (the only per-branch key in
-- private.branch_feature_granted). Do not add 'delivery' to this list.
create or replace function private.branch_features_on(p_branch_id uuid)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(k, e.entitled
                                   and coalesce((be.features -> k) = to_jsonb(true), false)
                                   and private.branch_switch_on(b.settings, k)), '{}'::jsonb)
    from public.branches b
    left join public.billing_entitlements be on be.restaurant_id = b.restaurant_id
   cross join lateral (select coalesce(private.branch_entitled(b.id), false) as entitled) e
   cross join unnest(array['group_ordering','catering','meal_plans','corporate','saved_cards',
                           'courier_delivery','ai_analyst','customer_map','link_tracking',
                           'pos_integration','digital_signage','ai_menu_import']) as k
   where b.id = p_branch_id;
$$;

create or replace function private.restaurant_has_feature(p_restaurant_id uuid, p_key text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(private.restaurant_entitled(p_restaurant_id)
                  and (select (be.features ->> p_key) = 'true' from public.billing_entitlements be
                        where be.restaurant_id = p_restaurant_id), false);
$$;

revoke all on function private.branch_switch_on(jsonb, text), private.branch_feature_on(uuid, text),
                       private.branch_features_on(uuid), private.restaurant_has_feature(uuid, text)
  from public, anon, authenticated;

-- storefront_status: the live body (20261212170000_pickup_hours.sql §6) plus
--   'features', private.branch_features_on(b.id)            in the main object, and
--   'features', '{}'::jsonb                                  in the fallback object.
create or replace function public.storefront_status(p_branch_id uuid) … ;
grant execute on function public.storefront_status(uuid) to anon, authenticated, service_role;

-- platform_set_feature_override: the live body with the allow-list literal replaced by
--   array['card_payment','ai_menu_import','delivery','ai_suite','digital_signage','ai_voice',
--         'group_ordering','catering','meal_plans','corporate','saved_cards','courier_delivery',
--         'ai_analyst','customer_map','link_tracking','pos_integration']
create or replace function public.platform_set_feature_override(p_restaurant_id uuid, p_feature text, p_state text) … ;

-- B. Per-person language and driver unit ------------------------------------------------------------

alter table public.staff_members add column if not exists preferred_language text;
alter table public.drivers       add column if not exists preferred_language text;
alter table public.drivers       add column if not exists distance_unit text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'staff_members_preferred_language_check') then
    alter table public.staff_members add constraint staff_members_preferred_language_check
      check (preferred_language in ('en','es','vi','th'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'drivers_preferred_language_check') then
    alter table public.drivers add constraint drivers_preferred_language_check
      check (preferred_language in ('en','es','vi','th'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'drivers_distance_unit_check') then
    alter table public.drivers add constraint drivers_distance_unit_check
      check (distance_unit in ('mi','km'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'customers_preferred_language_check') then
    alter table public.customers add constraint customers_preferred_language_check
      check (preferred_language in ('en','es','vi','th')) not valid;
    alter table public.customers validate constraint customers_preferred_language_check;
  end if;
end $$;

create or replace function public.set_my_language(p_scope text, p_language text)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); v_n integer;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '42501'; end if;
  if p_language is null or p_language not in ('en','es','vi','th') then
    raise exception 'invalid_language' using errcode = '22023';
  end if;
  if p_scope = 'customer' then
    update public.customers set preferred_language = p_language
     where user_id = v_uid and preferred_language is distinct from p_language;
  elsif p_scope = 'staff' then
    update public.staff_members set preferred_language = p_language
     where user_id = v_uid and preferred_language is distinct from p_language;
  elsif p_scope = 'driver' then
    update public.drivers set preferred_language = p_language
     where user_id = v_uid and preferred_language is distinct from p_language;
  else
    raise exception 'invalid_scope' using errcode = '22023';
  end if;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function public.set_my_distance_unit(p_unit text)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := auth.uid(); v_n integer;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '42501'; end if;
  if p_unit is null or p_unit not in ('mi','km') then raise exception 'invalid_unit' using errcode = '22023'; end if;
  update public.drivers set distance_unit = p_unit where user_id = v_uid and distance_unit is distinct from p_unit;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke all on function public.set_my_language(text, text), public.set_my_distance_unit(text) from public, anon;
grant execute on function public.set_my_language(text, text), public.set_my_distance_unit(text) to authenticated;

-- C. Branch settings lock ---------------------------------------------------------------------------

create or replace function private.branch_settings_valid(s jsonb)
returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
  select s is not null and jsonb_typeof(s) = 'object'
     and coalesce(s ->> 'currency', 'USD') = 'USD'
     and coalesce(s ->> 'distance_unit', 'mi') in ('mi','km')
     and coalesce(s ->> 'courier_mode', 'off') in ('off','own_first','courier_only','manual')
     and not exists (
       select 1 from unnest(array['group_orders_enabled','party_orders_enabled','catering_enabled',
                                  'meal_plans_enabled','corporate_enabled','pos_integration_enabled',
                                  'signage_enabled']) k
        where s ? k and jsonb_typeof(s -> k) <> 'boolean');
$$;
-- NOT revoked, unlike the other private functions: a CHECK constraint calls its function with the
-- WRITER's rights, and Postgres re-checks every CHECK on every UPDATE of the row, not only when
-- settings changes. Staff update branches directly (location-card timezone, branding-card,
-- branch-settings, brands-manager brand_id); without EXECUTE every one of those saves would fail
-- with "permission denied for function branch_settings_valid". The function is pure and reveals
-- nothing.
grant execute on function private.branch_settings_valid(jsonb) to anon, authenticated, service_role;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'branches_settings_valid') then
    alter table public.branches add constraint branches_settings_valid
      check (private.branch_settings_valid(settings)) not valid;
    alter table public.branches validate constraint branches_settings_valid;
  end if;
end $$;

-- D. Health -------------------------------------------------------------------------------------------

create or replace function private.purge_run_logs()
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  truncate cron.job_run_details;
  truncate net._http_response;
  insert into private.app_settings (key, value, updated_at)
  values ('purge_run_logs_last_run', now()::text, now())
  on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;
end $$;
revoke all on function private.purge_run_logs() from public, anon, authenticated;

-- Same job name: cron.schedule updates job 62 in place (pg_cron >= 1.3).
select cron.schedule('purge-cron-and-net-logs', '17 9 * * *', $$select private.purge_run_logs()$$);

create or replace function public.platform_health()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not private.user_is_platform_admin() then raise exception 'forbidden' using errcode = '42501'; end if;
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'db_limit_bytes', 524288000,
    'largest', (select coalesce(jsonb_agg(jsonb_build_object('name', t.name, 'bytes', t.bytes) order by t.bytes desc), '[]'::jsonb)
                  from (select c.oid::regclass::text as name, pg_total_relation_size(c.oid) as bytes
                          from pg_class c join pg_namespace n on n.oid = c.relnamespace
                         where c.relkind in ('r','m') and n.nspname not in ('pg_catalog','information_schema')
                         order by 2 desc limit 5) t),
    'purge_last_run', (select value from private.app_settings where key = 'purge_run_logs_last_run'),
    'cron_failed', (select coalesce(jsonb_agg(jsonb_build_object('job', f.jobname, 'count', f.n,
                                   'last_at', f.last_at, 'last_message', f.last_message) order by f.n desc), '[]'::jsonb)
                      from (select j.jobname, count(*) as n, max(d.start_time) as last_at,
                                   (array_agg(left(d.return_message, 200) order by d.start_time desc))[1] as last_message
                              from cron.job_run_details d join cron.job j on j.jobid = d.jobid
                             where d.status = 'failed' and d.start_time > now() - interval '24 hours'
                             group by j.jobname) f),
    'cron_inactive', (select coalesce(jsonb_agg(jobname order by jobname), '[]'::jsonb) from cron.job where not active),
    'http_failed_24h', (select count(*) from net._http_response
                         where created > now() - interval '24 hours'
                           and (error_msg is not null or status_code >= 400 or timed_out)),
    'outbox_gave_up_24h', (select count(*) from public.notifications_outbox
                            where status = 'failed' and attempts >= 5 and created_at > now() - interval '24 hours'),
    'outbox_top_errors', (select coalesce(jsonb_agg(jsonb_build_object('error', e.err, 'count', e.n) order by e.n desc), '[]'::jsonb)
                            from (select left(coalesce(last_error, '?'), 80) as err, count(*) as n
                                    from public.notifications_outbox
                                   where status = 'failed' and created_at > now() - interval '24 hours'
                                   group by 1 order by 2 desc limit 3) e),
    'email_sent_today', (select count(*) from public.notifications_outbox
                          where channel = 'email' and status = 'sent'
                            and sent_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'),
    'email_day_limit', 300);
end $$;
revoke all on function public.platform_health() from public, anon;
grant execute on function public.platform_health() to authenticated;

commit;
```

RLS: no new table. The three new columns sit on tables whose existing policies already govern who reads and writes the row; writes from the apps go only through `set_my_language` / `set_my_distance_unit`. The worker reads with the service role. The only new function callable by app roles outside an RPC is `private.branch_settings_valid` (see the grant comment in part C).

Applying: the orchestrator applies it the way recent migrations were applied (`npx --yes supabase db query --linked --project-ref ayyfczidnzxetndiijmv --yes "<file contents>"`; `db push` does not work on this project) after the owner's go-ahead, and only after the database is back under 500 MB (Free turns read-only above it). Check afterwards (read-only): `select public.storefront_status('<a 3333 branch id>') ? 'features'`, `select jobid, command from cron.job where jobname = 'purge-cron-and-net-logs'`, `select conname from pg_constraint where conname = 'branches_settings_valid'`.

## 8. Files to create or change

| File | Change | Slice |
|---|---|---|
| `supabase/migrations/20261217100000_phase2_foundation.sql` | new, §7 | S1 |
| `supabase/migrations/20261217100100_phase2_demo_feature_grants.sql` | new, §2.7 | S1 |
| `supabase/tests/phase2_foundation.sql` | new, §13 | S1 |
| `supabase/tests/delivery_hours_outside_opening.sql` | section 4: storefront_status key count 19 → 20, `features` listed | S1 |
| `packages/shared/src/utils/entitlements.ts` | 10 keys, labels, `branchSwitchOn`, `branchFeatureOn` | S2 |
| `packages/shared/src/utils/entitlements.test.ts` | tests §13 | S2 |
| `supabase/functions/_shared/entitlements.ts` | `EDGE_FEATURE_KEYS`, `edgeBranchSwitchOn` | S2 |
| `apps/admin/src/lib/edge-entitlements.test.ts` | key and switch parity tests | S2 |
| `apps/admin/src/app/platform/_components/platform-billing.ts` | `PREVIEW_FEATURES`, `isPreviewFeature`, withdrawn list, sold list | S2 |
| `apps/admin/src/app/platform/_components/platform-billing.test.ts` | partition test: sold ∪ withdrawn ∪ preview = all | S2 |
| `apps/admin/src/app/platform/subscriptions/_components/subscriptions-manager.tsx` | Preview badge and hint | S2 |
| `apps/admin/src/app/platform/plans/_components/plans-manager.tsx` | preview keys locked on plans | S2 |
| `apps/admin/messages/{en,es,vi,th}/platformBilling.json` | `switches.previewBadge`, `switches.previewHint`, `plans.featurePreviewHint` | S2 |
| `apps/web/src/components/locale-switcher.tsx` | `set_my_language('customer')` on change | S3 |
| `apps/admin/src/components/locale-switcher.tsx` | `set_my_language('staff')` on change and one-time capture | S3 |
| `apps/driver/src/components/push-subscriber.tsx` | driver language sync effect | S3 |
| `packages/shared/src/utils/format.ts` | new, §4.2 | S4a |
| `packages/shared/src/utils/format.test.ts` | new | S4a |
| `packages/shared/src/utils/index.ts` | `export * from './format';` and `export { formatCurrency as formatMoney };` | S4a |
| `packages/shared/src/types/index.ts` | `BranchSettings.distanceUnit?`; the six optional `MenuItem` nutrition fields for modifiers v2 (§4.2) | S4a |
| `supabase/functions/_shared/format.ts` | new Deno copy | S4a |
| `packages/shared/src/utils/format-edge.test.ts` | new parity test | S4a |
| `apps/admin/src/app/b/[branchId]/branch/_components/units-card.tsx` | new | S4b |
| `apps/admin/src/app/b/[branchId]/branch/_components/branch-settings.tsx` | mount `UnitsCard` | S4b |
| `apps/admin/src/app/b/[branchId]/branch/_components/delivery-settings-card.tsx` | unit-aware fields, labels, preview | S4b |
| `apps/admin/src/app/b/[branchId]/branch/_components/service-fee-card.tsx`, `tip-settings-card.tsx` | pass formatted money to `previewOrder`, `tips.example` | S4b |
| `packages/shared/src/utils/delivery-settings.ts` and `.test.ts` | `previewDistances(settings, unit)` | S4b |
| `apps/admin/src/app/counter/[branchId]/_components/counter-delivery.tsx`, `counter-view.tsx`, `counter/[branchId]/page.tsx` | `formatDistance` with the branch unit threaded from the page | A-TILL (modifiers v2 till slice; it owns every counter file) |
| `packages/maps/src/geo.ts`, `packages/maps/src/index.ts` | delete `kmToMiles`, `formatMiles` | A-TILL (after `counter-delivery.tsx` stops using them) |
| `apps/admin/src/app/b/[branchId]/deliveries/_components/dispatch-model.ts`, `dispatch-model.test.ts`, `live-ops-model.ts`, `live-ops-model.test.ts`, `live-ops-view.tsx` | unit param, `{distance}` values; the live-ops view and model pass the branch unit | S4b |
| `apps/admin/src/app/b/[branchId]/deliveries/page.tsx` | pass `distanceUnit` to `LiveOpsView` | S4b (**seq**: speed team) |
| `apps/admin/src/app/b/[branchId]/payouts/_components/withdrawal-actions.tsx` | `formatMoney` | S4b |
| `apps/admin/src/app/b/[branchId]/promos/_components/promos-manager.tsx` (and the caller of `describe.minimum`) | pass `formatMoney(value)` | S4b |
| `apps/admin/messages/{en,es,vi,th}/branch.json` | `units.*` | S4b |
| `apps/admin/messages/{en,es,vi,th}/branchOps.json`, `deliveries.json`, `kitchen.json`, `promos.json` | §4.5 keys (`kitchen.json` changes with `dispatch-model.ts`, whose values it renders) | S4b |
| `apps/admin/messages/{en,es,vi,th}/counter.json` | §4.5 keys | A-TILL |
| `apps/driver/src/app/app/profile/_components/profile-view.tsx` | unit toggle | S4c |
| `apps/driver/src/app/app/active/_components/active-view.tsx`, `home/_components/home-view.tsx`, `map/_components/coverage-map-view.tsx`, `src/components/dispatch-sheet.tsx` | driver unit | S4c |
| `apps/driver/src/app/app/earnings/page.tsx`, `earnings/receipt/[withdrawalId]/page.tsx`, `history/page.tsx` | `formatMoney` | S4c |
| `apps/driver/messages/{en,es,vi,th}/profile.json`, `active.json`, `coverage.json`, `dispatch.json`, `home.json` | §4.5 keys, `distanceUnit.*` | S4c |
| `supabase/functions/_shared/notify-catalog.ts` | new | S5 |
| `supabase/functions/notify-worker/index.ts` | §3.3, §5.2 | S5 |
| `packages/shared/src/i18n/notify-catalog-edge.test.ts` | new | S5 |
| `apps/admin/src/app/platform/_components/platform-health.tsx` | new | S6 |
| `apps/admin/src/app/platform/_components/platform-health.test.ts` | new | S6 |
| `apps/admin/src/app/platform/page.tsx` | rpc in `Promise.all` | S6 (**seq**: the speed team has uncommitted edits in it) |
| `apps/admin/src/app/platform/_components/platform-dashboard.tsx` | render the card | S6 |
| `apps/admin/messages/{en,es,vi,th}/platform.json` | `dashboard.health.*` | S6 |
| `packages/database/src/queries/billing.ts` | `StorefrontStatus.features: Partial<Record<FeatureKey, boolean>>`, parsed in `getStorefrontStatus`; `STOREFRONT_UNKNOWN.features = {}` | S7 (seq: speed team) |
| `packages/database/src/queries/tenant.ts` | `parseSettings`: `distanceUnit: parseDistanceUnit(s.distance_unit)` | S7 (seq) |
| `apps/web/src/lib/tenant.ts` | cache key `'tenant-by-slug-v5'` | S7 (seq) |
| `apps/web/src/app/r/[restaurant]/[branch]/orders/[orderNumber]/_components/order-tracking.tsx` (and `orders/[orderNumber]/page.tsx` if the unit must be passed down) | distance unit from the tenant | S7 (seq) |
| `apps/web/messages/{en,es,vi,th}/tracking.json` | §4.5 keys | S7 |
| `apps/admin/src/app/kitchen/[branchId]/page.tsx` | select `distance_unit:settings->>distance_unit`, pass it to `KitchenView` | S7 |
| `apps/admin/src/app/kitchen/[branchId]/_components/kitchen-view.tsx` | pass branch unit to `readDispatchAnswer` / `dispatchLine` | S7 (seq) |
| `apps/admin/src/app/kitchen/[branchId]/_components/kitchen-model.ts` | `formatMoney` | S7 (seq) |
| `packages/database/src/queries/orders.ts` | `PlaceOrderInput.customer_locale?: string` | place-order lane, step LANE-2 (`wave1-modifiers-v2.md` §13) |
| `supabase/functions/place-order/index.ts` | `customer_locale` on insert and update | place-order lane, step LANE-2 |
| `apps/web/src/app/r/[restaurant]/[branch]/checkout/_components/checkout-view.tsx` | distances and `{minimum}` (step 2); `customer_locale: useLocale()` in the payload (step 3, after LANE-2) | W-CART (`wave1-modifiers-v2.md` §13) |
| `apps/web/messages/{en,es,vi,th}/checkout.json`, `errors.json` | §4.5 keys | W-CART step 2 |
| `packages/shared/src/i18n/message-units.test.ts` | new guard test, added once every listed message is converted (S4b, S4c, S7, A-TILL, W-CART) | Z (wave close) |

## 9. UI behaviour on phone and tablet

| Surface | Phone (≤ 640 px) | Tablet (768–1024 px) |
|---|---|---|
| Units & currency card | Full-width card. Distance tiles in a 2-column grid, each ≥ 44 px tall, label centred, selected tile with the primary border and `aria-checked`. Currency select below, full width, disabled, lock icon inside, note under it. Save button full width at the bottom like the sibling cards. | Same card in the settings column; tiles stay 2 columns at a fixed max width; Save right-aligned. |
| Delivery settings card | Labels read "Delivery radius (km)" / "Per km ($)" after a switch; number inputs keep `inputMode="decimal"`. Preview rows show "3.0 km · $6.10". | Same. |
| Driver profile unit row | Under Language: label left, a 2-segment control right (each segment ≥ 44 px, full-width row on narrow phones). Optimistic switch; inline error under the row on failure. Every driver screen updates on the next render (session refresh). | Same layout, centred column as the rest of the profile. |
| Platform feature switches | Each key one row: label + "Preview" badge on the first line, the existing Plan / On / Off control below it, hint text under that. 16 rows. | Label and control on one line; hint under. |
| Platform plan form | Preview keys show as dashed, disabled chips with the hint as `title` and under the grid. | Same. |
| Health card | One column: meter on top, then each row stacked (dot, sentence, number right). Largest tables and cron failures in `<details>` (collapsed). | Two columns: meter and largest tables on the left, the status rows on the right. |
| Language switchers | No visible change. Saving is silent; a failure is console-only (the cookie still applies in this app). | Same. |

All new text is translated; controls have labels; status is shown in words as well as colour.

## 10. Data flow for speed

| Path | New requests |
|---|---|
| Menu, item sheet | none |
| Checkout | none (`features` rides on `storefront_status`; `customer_locale` rides on `place-order`) |
| Kitchen | none (the admin one-time language capture runs at most once per device per user per language, after idle, unawaited) |
| Driver app | none on load (`drivers.*` already loaded); one RPC per unit tap; one RPC when the driver's row language differs from the app's |
| `/platform` | one RPC inside the existing `Promise.all` |
| notify-worker | fewer reads than today (one cached recipient read per row instead of one per channel function) |

No realtime channel is added.

## 11. i18n strings (all 4 languages)

### 11.1 Feature labels

See §2.1 (in `FEATURE_LABELS`, not in message files).

### 11.2 `apps/admin/messages/<locale>/platformBilling.json`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `switches.previewBadge` | Preview | Vista previa | Bản xem trước | ทดลองใช้ |
| `switches.previewHint` | Preview: not in any plan yet. Switching it on here opens it for this restaurant only. | Vista previa: todavía no está en ningún plan. Activarla aquí la abre solo para este restaurante. | Bản xem trước: chưa thuộc gói nào. Bật ở đây chỉ mở cho nhà hàng này. | ทดลองใช้: ยังไม่อยู่ในแพ็กเกจใด เปิดที่นี่จะเปิดให้เฉพาะร้านนี้ |
| `plans.featurePreviewHint` | Preview features cannot be added to a plan until they ship. | Las funciones en vista previa no se pueden añadir a un plan hasta su lanzamiento. | Chưa thể thêm tính năng xem trước vào gói cho đến khi phát hành. | ยังเพิ่มฟีเจอร์ทดลองใช้ลงในแพ็กเกจไม่ได้จนกว่าจะเปิดตัว |

### 11.3 `apps/admin/messages/<locale>/branch.json` → `units`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `title` | Units & currency | Unidades y moneda | Đơn vị và tiền tệ | หน่วยและสกุลเงิน |
| `description` | How distances and prices are shown for this branch. Distances are saved in kilometers, so switching only changes how they are shown. | Cómo se muestran las distancias y los precios en esta sucursal. Las distancias se guardan en kilómetros, así que cambiar la unidad solo cambia cómo se ven. | Cách hiển thị khoảng cách và giá tại chi nhánh này. Khoảng cách được lưu bằng ki-lô-mét, nên đổi đơn vị chỉ thay đổi cách hiển thị. | รูปแบบการแสดงระยะทางและราคาของสาขานี้ ระยะทางบันทึกเป็นกิโลเมตร การเปลี่ยนหน่วยจึงเปลี่ยนแค่การแสดงผล |
| `distance` | Distance | Distancia | Khoảng cách | ระยะทาง |
| `mi` | Miles (mi) | Millas (mi) | Dặm (mi) | ไมล์ (mi) |
| `km` | Kilometers (km) | Kilómetros (km) | Ki-lô-mét (km) | กิโลเมตร (km) |
| `currency` | Currency | Moneda | Tiền tệ | สกุลเงิน |
| `usd` | US dollar (USD) | Dólar estadounidense (USD) | Đô la Mỹ (USD) | ดอลลาร์สหรัฐ (USD) |
| `currencyLocked` | Locked to US dollars: card payments run on Stripe US. | Fijada en dólares estadounidenses: los pagos con tarjeta usan Stripe EE. UU. | Cố định là đô la Mỹ: thanh toán thẻ chạy qua Stripe Mỹ. | ล็อกไว้ที่ดอลลาร์สหรัฐ เพราะการชำระด้วยบัตรใช้ Stripe สหรัฐฯ |

Save, Saved and error texts reuse the keys `ServiceFeeCard` already uses.

Changed `branchOps.json` strings, all 4 languages (several change wording, not only the unit, so none is left to a mechanical swap):

| Key | en | es | vi | th |
|---|---|---|---|---|
| `delivery.description` | Distance-based pricing, delivery radius, and dispatch behavior for this branch. Distances and per-distance rates use the unit set under Units & currency. | Precios por distancia, radio de entrega y reglas de despacho de esta sucursal. Las distancias y las tarifas por distancia usan la unidad elegida en Unidades y moneda. | Giá theo khoảng cách, bán kính giao hàng và cách điều phối tài xế của chi nhánh này. Khoảng cách và giá theo khoảng cách dùng đơn vị đã chọn trong Đơn vị và tiền tệ. | ค่าส่งตามระยะทาง รัศมีจัดส่ง และการจ่ายงานให้คนขับของสาขานี้ ระยะทางและอัตราต่อระยะทางใช้หน่วยที่ตั้งไว้ใน หน่วยและสกุลเงิน |
| `delivery.fields.baseFee.label` | Base fee ({symbol}) | Tarifa base ({symbol}) | Phí cơ bản ({symbol}) | ค่าส่งเริ่มต้น ({symbol}) |
| `delivery.fields.perMile.label` | Per {unit} ({symbol}) | Por {unit} ({symbol}) | Mỗi {unit} ({symbol}) | ต่อ {unit} ({symbol}) |
| `delivery.fields.radius.label` | Delivery radius ({unit}) | Radio de entrega ({unit}) | Bán kính giao hàng ({unit}) | รัศมีจัดส่ง ({unit}) |
| `delivery.fields.radius.hint` | Orders beyond this distance are rejected at checkout. Above about {farRadius}, raise “Driver max pay” too or drivers are capped at {cap} no matter how far they drive. | Los pedidos más allá de esta distancia se rechazan al pagar. Por encima de unos {farRadius}, sube también “Pago máximo al repartidor” o los repartidores cobrarán como máximo {cap} sin importar cuánto manejen. | Đơn ở xa hơn khoảng cách này sẽ bị từ chối khi thanh toán. Trên khoảng {farRadius}, hãy tăng cả “Tiền công tối đa của tài xế”, nếu không tài xế chỉ nhận tối đa {cap} dù chạy xa đến đâu. | ออร์เดอร์ที่ไกลเกินระยะนี้จะถูกปฏิเสธตอนชำระเงิน หากเกินประมาณ {farRadius} ให้เพิ่ม “ค่าตอบแทนคนขับสูงสุด” ด้วย ไม่เช่นนั้นคนขับจะได้ไม่เกิน {cap} ไม่ว่าจะขับไกลแค่ไหน |
| `delivery.fields.surgeFrom.label` | Surge starts at ({unit}) | Recargo desde ({unit}) | Phụ phí bắt đầu từ ({unit}) | เริ่มคิดเพิ่มที่ ({unit}) |
| `delivery.fields.surgeFrom.hint` | Below this distance the multiplier is not applied at all. 0 surges every order, including a short hop. | Por debajo de esta distancia no se aplica el multiplicador. Con 0 se aplica a todos los pedidos, incluso a un trayecto corto. | Dưới khoảng cách này, hệ số hoàn toàn không được áp dụng. Đặt 0 thì mọi đơn đều tính phụ phí, kể cả chuyến rất ngắn. | ต่ำกว่าระยะนี้จะไม่ใช้ตัวคูณเลย ตั้งเป็น 0 จะคิดเพิ่มทุกออร์เดอร์ แม้แต่ระยะใกล้ๆ |
| `delivery.fields.searchRadius.label` | Driver search radius ({unit}) | Radio de búsqueda de repartidores ({unit}) | Bán kính tìm tài xế ({unit}) | รัศมีค้นหาคนขับ ({unit}) |
| `delivery.fields.stackDetour.label` | Stacked-order max detour ({unit}) | Desvío máx. de pedidos agrupados ({unit}) | Quãng đi vòng tối đa khi ghép đơn ({unit}) | ระยะอ้อมสูงสุดของงานพ่วง ({unit}) |
| `delivery.fields.maxPay.label` | Driver max pay ({symbol}) | Pago máximo al repartidor ({symbol}) | Tiền công tối đa của tài xế ({symbol}) | ค่าตอบแทนคนขับสูงสุด ({symbol}) |
| `delivery.preview.distance` | {distance} | {distance} | {distance} | {distance} |
| `delivery.surge.off` | Surge is off — every order is charged base + per-distance fee. | El recargo está desactivado: cada pedido paga tarifa base + tarifa por distancia. | Phụ phí đang tắt — mọi đơn tính phí cơ bản + phí theo khoảng cách. | ปิดการคิดเพิ่มอยู่ ทุกออร์เดอร์คิดค่าส่งเริ่มต้น + ค่าตามระยะทาง |
| `delivery.surge.on` | Under {distance}: base + per {unit}. From {distance}: ×{multiplier} on the whole fee. | Menos de {distance}: base + por {unit}. Desde {distance}: ×{multiplier} sobre toda la tarifa. | Dưới {distance}: phí cơ bản + theo {unit}. Từ {distance}: ×{multiplier} trên toàn bộ phí. | ต่ำกว่า {distance}: ค่าส่งเริ่มต้น + ต่อ {unit} ตั้งแต่ {distance}: ×{multiplier} จากค่าส่งทั้งหมด |
| `delivery.surge.unreachable` | This multiplier never applies: it starts at {distance}, and nothing past your {radius} delivery radius can be ordered. Lower the surge distance or raise the radius. | Este multiplicador nunca se aplica: empieza en {distance} y no se pueden hacer pedidos más allá de tu radio de entrega de {radius}. Baja la distancia del recargo o aumenta el radio. | Hệ số này không bao giờ được áp dụng: nó bắt đầu từ {distance}, trong khi không thể đặt đơn xa hơn bán kính giao hàng {radius} của bạn. Hãy giảm khoảng cách phụ phí hoặc tăng bán kính. | ตัวคูณนี้จะไม่มีผลเลย เพราะเริ่มที่ {distance} แต่สั่งเกินรัศมีจัดส่ง {radius} ของคุณไม่ได้ ให้ลดระยะเริ่มคิดเพิ่มหรือเพิ่มรัศมี |
| `serviceFee.previewOrder` | {amount} order | Pedido de {amount} | Đơn {amount} | ออร์เดอร์ {amount} |
| `tips.example` | {worker, select, driver {On a {tip} tip: driver {workerCut}, house {houseCut}.} other {On a {tip} tip: staff {workerCut}, house {houseCut}.}} | {worker, select, driver {Con una propina de {tip}: repartidor {workerCut}, casa {houseCut}.} other {Con una propina de {tip}: personal {workerCut}, casa {houseCut}.}} | {worker, select, driver {Với {tip} tiền tip: tài xế {workerCut}, nhà hàng {houseCut}.} other {Với {tip} tiền tip: nhân viên {workerCut}, nhà hàng {houseCut}.}} | {worker, select, driver {ทิป {tip}: คนขับ {workerCut} ร้าน {houseCut}} other {ทิป {tip}: พนักงาน {workerCut} ร้าน {houseCut}}} |

(`farRadius` = `formatDistance(80.47, unit, { digits: 0 })`, i.e. "50 mi" / "80 km"; `cap` = `formatMoney(50)`; `tip` = `formatMoney(10)`.)

Other admin files (checked 2026-12-16: in these the only change is the unit or `$` next to a placeholder, so each language keeps its wording and drops the unit word or `$`): `counter.json` `delivery.quoted` → "Delivery {fee} · {distance} · about {eta} min" (es "Envío {fee} · {distance} · unos {eta} min", vi "Phí giao {fee} · {distance} · khoảng {eta} phút", th "ค่าจัดส่ง {fee} · {distance} · ประมาณ {eta} นาที"), `delivery.outOfRangeMax` → "That pin is outside the delivery area (up to {max})." (es "(hasta {max})", vi "(tối đa {max})", th "(ไม่เกิน {max})"); `deliveries.json` and `kitchen.json` `dispatch.outOfRangeMiles` → replace `{miles} mi` / `{miles} dặm` / `{miles} ไมล์` with `{distance}` in all 4 (key name kept); `promos.json` `describe.fixedOff` → "{value} off" / "{value} de descuento" / "Giảm {value}" / "ลด {value}", `describe.minimum` → "min {amount}" / "mín. {amount}" / "tối thiểu {amount}" / "ขั้นต่ำ {amount}". The same rule covers the driver (§11.4) and web keys of §4.5: `$0.50` becomes `{minimum}` in all 4 languages.

### 11.4 `apps/driver/messages/<locale>/profile.json` → `distanceUnit`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `label` | Distance unit | Unidad de distancia | Đơn vị khoảng cách | หน่วยระยะทาง |
| `mi` | Miles | Millas | Dặm | ไมล์ |
| `km` | Kilometers | Kilómetros | Ki-lô-mét | กิโลเมตร |
| `hint` | Used on every screen and saved to your account. | Se usa en todas las pantallas y se guarda en tu cuenta. | Áp dụng cho mọi màn hình và được lưu vào tài khoản của bạn. | ใช้กับทุกหน้าจอและบันทึกไว้ในบัญชีของคุณ |
| `saveFailed` | Could not save the unit. Try again. | No se pudo guardar la unidad. Inténtalo de nuevo. | Không lưu được đơn vị. Hãy thử lại. | บันทึกหน่วยไม่สำเร็จ ลองอีกครั้ง |

Driver distance strings: in `active.json`, `coverage.json`, `dispatch.json`, `home.json` replace `{miles} mi` / `{distance} mi` / `{radius} mi` / `{x} ไมล์` with the bare placeholder, renaming `miles` → `distance` in all 4 languages. Example en: `map.tripSummary` "{distance} · {minutes} min"; `dispatch.headline` "{amount} · {distance}"; `coverage.withinRadius` "within {radius} to get orders".

### 11.5 `apps/admin/messages/<locale>/platform.json` → `dashboard.health`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `title` | System health | Estado del sistema | Tình trạng hệ thống | สถานะระบบ |
| `database` | Database {used} of {limit} ({percent}%) | Base de datos: {used} de {limit} ({percent} %) | Cơ sở dữ liệu: {used} / {limit} ({percent}%) | ฐานข้อมูล {used} จาก {limit} ({percent}%) |
| `databaseHint` | The Free plan turns the database read-only above 500 MB. Amber from 60%, red from 80%. | El plan gratuito deja la base de datos en solo lectura por encima de 500 MB. Ámbar desde el 60 %, rojo desde el 80 %. | Gói miễn phí chuyển cơ sở dữ liệu sang chỉ đọc khi vượt 500 MB. Vàng từ 60%, đỏ từ 80%. | แพ็กเกจฟรีจะทำให้ฐานข้อมูลอ่านได้อย่างเดียวเมื่อเกิน 500 MB สีเหลืองตั้งแต่ 60% สีแดงตั้งแต่ 80% |
| `largest` | Largest tables | Tablas más grandes | Bảng lớn nhất | ตารางที่ใหญ่ที่สุด |
| `purge` | Log purge last ran {when} | La limpieza de registros se ejecutó {when} | Lần dọn nhật ký gần nhất: {when} | ล้างบันทึกล่าสุด {when} |
| `purgeNever` | Log purge has not run yet (daily at 09:17 UTC) | La limpieza de registros aún no se ha ejecutado (diaria a las 09:17 UTC) | Chưa dọn nhật ký lần nào (hằng ngày lúc 09:17 UTC) | ยังไม่เคยล้างบันทึก (ทุกวันเวลา 09:17 UTC) |
| `cronFailures` | {count, plural, =0 {No failed cron runs} one {# failed cron run} other {# failed cron runs}} since the last purge | {count, plural, =0 {Ninguna ejecución de cron fallida} one {# ejecución de cron fallida} other {# ejecuciones de cron fallidas}} desde la última limpieza | {count, plural, =0 {Không có lần chạy cron nào lỗi} other {# lần chạy cron lỗi}} kể từ lần dọn gần nhất | {count, plural, =0 {ไม่มีงาน cron ที่ล้มเหลว} other {งาน cron ล้มเหลว # ครั้ง}} ตั้งแต่การล้างบันทึกครั้งล่าสุด |
| `inactiveJobs` | Paused jobs: {names} | Tareas en pausa: {names} | Tác vụ đang tạm dừng: {names} | งานที่หยุดไว้: {names} |
| `httpFailures` | {count, plural, =0 {No failed outgoing calls} one {# failed outgoing call} other {# failed outgoing calls}} in 24 h | {count, plural, =0 {Ninguna llamada saliente fallida} one {# llamada saliente fallida} other {# llamadas salientes fallidas}} en 24 h | {count, plural, =0 {Không có lệnh gọi ra ngoài nào lỗi} other {# lệnh gọi ra ngoài bị lỗi}} trong 24 giờ | {count, plural, =0 {ไม่มีการเรียกออกที่ล้มเหลว} other {การเรียกออกล้มเหลว # ครั้ง}} ใน 24 ชม. |
| `notificationsFailed` | {count, plural, =0 {No notifications gave up} one {# notification gave up} other {# notifications gave up}} in 24 h | {count, plural, =0 {Ninguna notificación se abandonó} one {# notificación se abandonó} other {# notificaciones se abandonaron}} en 24 h | {count, plural, =0 {Không có thông báo nào bị bỏ} other {# thông báo bị bỏ}} trong 24 giờ | {count, plural, =0 {ไม่มีการแจ้งเตือนที่ส่งไม่สำเร็จ} other {การแจ้งเตือนส่งไม่สำเร็จ # รายการ}} ใน 24 ชม. |
| `email` | Email sent today: {sent} of {limit} (sign-in emails share this limit) | Correos enviados hoy: {sent} de {limit} (los correos de inicio de sesión comparten este límite) | Email đã gửi hôm nay: {sent} / {limit} (email đăng nhập dùng chung hạn mức này) | อีเมลที่ส่งวันนี้: {sent} จาก {limit} (อีเมลเข้าสู่ระบบใช้โควตานี้ร่วมกัน) |
| `statusOk` | OK | Bien | Ổn | ปกติ |
| `statusWarn` | Watch | Atención | Cần chú ý | เฝ้าระวัง |
| `statusDanger` | Act now | Actuar ya | Cần xử lý ngay | ต้องจัดการด่วน |
| `loadFailed` | System health could not be read: {message} | No se pudo leer el estado del sistema: {message} | Không đọc được tình trạng hệ thống: {message} | อ่านสถานะระบบไม่ได้: {message} |

Sizes are formatted with `Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })` + " MB" (1 MB = 1,048,576 bytes; 500 MB limit = 524,288,000). `{when}` uses the existing `formatRelativeTime`.

### 11.6 Notification catalog strings (`supabase/functions/_shared/notify-catalog.ts`)

| Template · part | en | es | vi | th |
|---|---|---|---|---|
| order_confirmed · title | Order confirmed | Pedido confirmado | Đã xác nhận đơn hàng | ยืนยันคำสั่งซื้อแล้ว |
| order_confirmed · body | Order {order_number} confirmed. ETA {eta_minutes} min. | Pedido {order_number} confirmado. Llega en unos {eta_minutes} min. | Đơn {order_number} đã được xác nhận. Dự kiến {eta_minutes} phút. | ยืนยันคำสั่งซื้อ {order_number} แล้ว คาดว่าประมาณ {eta_minutes} นาที |
| order_ready_pickup · title | Order ready for pickup | Pedido listo para recoger | Đơn hàng sẵn sàng để lấy | คำสั่งซื้อพร้อมให้รับแล้ว |
| order_ready_pickup · body | Order {order_number} is ready for pickup at {storefront}. | El pedido {order_number} está listo para recoger en {storefront}. | Đơn {order_number} đã sẵn sàng để lấy tại {storefront}. | คำสั่งซื้อ {order_number} พร้อมให้รับที่ {storefront} แล้ว |
| order_out_for_delivery · title | On the way | En camino | Đang giao | กำลังจัดส่ง |
| order_out_for_delivery · body | Order {order_number} is on the way! | ¡El pedido {order_number} va en camino! | Đơn {order_number} đang trên đường giao! | คำสั่งซื้อ {order_number} กำลังเดินทางไปหาคุณ! |
| order_delivered · title | Delivered | Entregado | Đã giao | จัดส่งแล้ว |
| order_delivered · body | Order {order_number} delivered. Enjoy! | Pedido {order_number} entregado. ¡Buen provecho! | Đơn {order_number} đã được giao. Chúc ngon miệng! | จัดส่งคำสั่งซื้อ {order_number} แล้ว ขอให้อร่อย! |
| driver_assigned · title | Driver assigned | Repartidor asignado | Đã có tài xế | มีคนขับรับงานแล้ว |
| driver_assigned · body | A driver has taken your order {order_number}. | Un repartidor tomó tu pedido {order_number}. | Đã có tài xế nhận đơn {order_number} của bạn. | มีคนขับรับคำสั่งซื้อ {order_number} ของคุณแล้ว |
| driver_assigned · body_eta | A driver has taken your order {order_number} — about {eta_minutes} min away. | Un repartidor tomó tu pedido {order_number}; está a unos {eta_minutes} min. | Đã có tài xế nhận đơn {order_number} — còn khoảng {eta_minutes} phút. | มีคนขับรับคำสั่งซื้อ {order_number} แล้ว อีกประมาณ {eta_minutes} นาที |
| order_arriving · title | Arriving now | Llegando | Sắp đến | ใกล้ถึงแล้ว |
| order_arriving · body | Your driver is arriving with order {order_number} — time to meet them! | Tu repartidor está llegando con el pedido {order_number}. ¡Sal a recibirlo! | Tài xế sắp đến với đơn {order_number} — hãy ra nhận nhé! | คนขับกำลังมาถึงพร้อมคำสั่งซื้อ {order_number} ออกไปรับได้เลย! |
| new_dispatch · title | New delivery offer | Nueva oferta de entrega | Có đơn giao mới | มีงานส่งใหม่ |
| new_dispatch · body | New delivery offer: {distance} · {earnings}. Open the Driver app. | Nueva oferta de entrega: {distance} · {earnings}. Abre la app de repartidor. | Đơn giao mới: {distance} · {earnings}. Mở ứng dụng Tài xế. | งานส่งใหม่: {distance} · {earnings} เปิดแอปคนขับ |
| new_message · title_from_driver | Message from your driver | Mensaje de tu repartidor | Tin nhắn từ tài xế | ข้อความจากคนขับ |
| new_message · title_from_customer | Message from the customer | Mensaje del cliente | Tin nhắn từ khách hàng | ข้อความจากลูกค้า |
| new_message · body | {sender}: {preview} | {sender}: {preview} | {sender}: {preview} | {sender}: {preview} |
| new_message · sender driver / customer | Driver / Customer | Repartidor / Cliente | Tài xế / Khách hàng | คนขับ / ลูกค้า |
| new_message · preview photo / empty | 📷 Photo / New message | 📷 Foto / Mensaje nuevo | 📷 Ảnh / Tin nhắn mới | 📷 รูปภาพ / ข้อความใหม่ |
| delivery_failed_at_door · title | Delivery failed at the door | La entrega falló en la puerta | Giao hàng thất bại tại cửa | ส่งไม่สำเร็จที่หน้าประตู |
| delivery_failed_at_door · body | Delivery for order failed: {reason}. Open Orders to resolve. | La entrega del pedido falló: {reason}. Abre Pedidos para resolverlo. | Giao đơn thất bại: {reason}. Mở Đơn hàng để xử lý. | การส่งคำสั่งซื้อไม่สำเร็จ: {reason} เปิดหน้าคำสั่งซื้อเพื่อจัดการ |
| delivery_returned · title | Delivery cancelled after pickup | Entrega cancelada después de recoger | Tài xế hủy sau khi lấy hàng | ยกเลิกการส่งหลังรับของแล้ว |
| delivery_returned · body | Driver cancelled after pickup: {reason}. The order needs attention. | El repartidor canceló después de recoger: {reason}. El pedido necesita atención. | Tài xế hủy sau khi lấy hàng: {reason}. Đơn hàng cần được xử lý. | คนขับยกเลิกหลังรับของ: {reason} คำสั่งซื้อนี้ต้องได้รับการดูแล |
| fallback · reason | unknown reason | motivo desconocido | không rõ lý do | ไม่ทราบสาเหตุ |
| order_released · title | Scheduled order due | Pedido programado para ahora | Đơn đặt trước đến giờ làm | ถึงเวลาทำคำสั่งซื้อล่วงหน้า |
| order_released · body | Scheduled order {order_number} is due — start preparing. | El pedido programado {order_number} ya toca: empieza a prepararlo. | Đơn đặt trước {order_number} đã đến giờ — bắt đầu chuẩn bị. | คำสั่งซื้อล่วงหน้า {order_number} ถึงเวลาแล้ว เริ่มเตรียมได้เลย |
| dispatch_failed · title | No driver found | No se encontró repartidor | Không tìm được tài xế | ไม่พบคนขับ |
| dispatch_failed · body | No driver found for a delivery — open Orders to re-dispatch. | No se encontró repartidor para una entrega: abre Pedidos para reasignarla. | Không tìm được tài xế cho một đơn giao — mở Đơn hàng để điều phối lại. | ไม่พบคนขับสำหรับงานส่ง เปิดหน้าคำสั่งซื้อเพื่อจ่ายงานใหม่ |
| low_stock · title | Low stock alert | Alerta de existencias bajas | Cảnh báo sắp hết hàng | แจ้งเตือนสต็อกใกล้หมด |
| low_stock · body | Low stock: {name} — {remaining} left (threshold {threshold}). | Existencias bajas: {name}, quedan {remaining} (umbral {threshold}). | Sắp hết: {name} — còn {remaining} (ngưỡng {threshold}). | สต็อกใกล้หมด: {name} เหลือ {remaining} (เกณฑ์ {threshold}) |
| promo · title (when `vars.title` is empty) | New promotion | Nueva promoción | Khuyến mãi mới | โปรโมชันใหม่ |
| promo · body | {body} (merchant text, not translated) | {body} | {body} | {body} |
| abandoned_cart · title | You left something in your cart | Dejaste algo en tu carrito | Bạn còn món trong giỏ hàng | คุณยังมีของค้างในตะกร้า |
| abandoned_cart · body | Your cart at {storefront} is still waiting. Come back and finish your order. | Tu carrito en {storefront} te sigue esperando. Vuelve y termina tu pedido. | Giỏ hàng của bạn tại {storefront} vẫn đang chờ. Quay lại để hoàn tất đơn nhé. | ตะกร้าของคุณที่ {storefront} ยังรออยู่ กลับมาสั่งให้เสร็จได้เลย |
| abandoned_cart · body_subtotal | Your cart at {storefront} is still waiting ({subtotal}). Come back and finish your order. | Tu carrito en {storefront} te sigue esperando ({subtotal}). Vuelve y termina tu pedido. | Giỏ hàng của bạn tại {storefront} vẫn đang chờ ({subtotal}). Quay lại để hoàn tất đơn nhé. | ตะกร้าของคุณที่ {storefront} ยังรออยู่ ({subtotal}) กลับมาสั่งให้เสร็จได้เลย |
| birthday_reward · title | Happy birthday! | ¡Feliz cumpleaños! | Chúc mừng sinh nhật! | สุขสันต์วันเกิด! |
| birthday_reward · body | {storefront} added {points} points to your account. Enjoy your day! | {storefront} añadió {points} puntos a tu cuenta. ¡Disfruta tu día! | {storefront} đã tặng {points} điểm vào tài khoản của bạn. Chúc bạn một ngày vui! | {storefront} เพิ่ม {points} คะแนนให้บัญชีของคุณแล้ว ขอให้เป็นวันที่ดี! |
| fallback · storefront | the restaurant | el restaurante | nhà hàng | ร้าน |
| cta · view_order | View order | Ver pedido | Xem đơn hàng | ดูคำสั่งซื้อ |
| cta · open_driver_app | Open driver app | Abrir app de repartidor | Mở ứng dụng tài xế | เปิดแอปคนขับ |
| cta · view_offer | View offer | Ver oferta | Xem ưu đãi | ดูข้อเสนอ |
| cta · finish_order | Finish your order | Terminar mi pedido | Hoàn tất đơn hàng | สั่งให้เสร็จ |
| cta · open_orders | Open Orders | Abrir Pedidos | Mở Đơn hàng | เปิดหน้าคำสั่งซื้อ |
| cta · open_account | Open your account | Abrir tu cuenta | Mở tài khoản | เปิดบัญชีของคุณ |
| cta · generic | Open FavorNoms | Abrir FavorNoms | Mở FavorNoms | เปิด FavorNoms |
| footer · account | Your account | Tu cuenta | Tài khoản của bạn | บัญชีของคุณ |
| footer · privacy | Privacy policy | Política de privacidad | Chính sách quyền riêng tư | นโยบายความเป็นส่วนตัว |
| footer · why | You get this email because you ordered from {storefront}. | Recibes este correo porque pediste en {storefront}. | Bạn nhận email này vì đã đặt món tại {storefront}. | คุณได้รับอีเมลนี้เพราะเคยสั่งอาหารจาก {storefront} |

CTA per template: `order_*`, `driver_assigned`, `new_message` to a customer → view_order; `new_dispatch`, `new_message` to a driver → open_driver_app; `promo` → view_offer; `abandoned_cart` → finish_order; staff templates → open_orders; `birthday_reward` → open_account. The worker's unknown-template fallback stays English: title = template key, body as today, logged once.

## 12. Edge cases

| Case | Behaviour |
|---|---|
| Owner switches a new key on in `/platform` before the migration is applied | `unknown_feature:<key>` shown by the existing error path. Deploy order (§14) prevents it. |
| Forced-on key on a lapsed restaurant | Stays off (`entitled_through` still rules), as for every key today. 3333 is paid to 2099. |
| A plan carries a preview key (set by SQL by mistake) | The plan chip shows in the danger style like a withdrawn key and can only be switched off. |
| Branch switch present but the key not granted | Off. Key granted but switch off | off (for opt-in features), on for `group_ordering` unless `false`. |
| `courier_mode` set by a branch before the courier wave ships | Validated by the CHECK; gate on only when the key is also granted. |
| Write of `currency: 'EUR'` or `distance_unit: 'miles'` by any writer | Refused by `branches_settings_valid` (23514). The units card only writes valid values. |
| A diner orders before having any `customers` row | `place-order` creates the row with `customer_locale` (lane step LANE-2 + W-CART step 3). Before they land: `'en'` as today. |
| A diner with rows at several branches switches language | All their rows change (one choice per person). |
| Guest (no login) | No push possible; email (if any) uses the row language set by `place-order`. |
| Staff member with two rows; platform admin with no staff row | Both rows updated; 0 rows is fine. |
| Staff picks Thai on the admin login page, then signs in | The one-time capture saves `th` on the next page after sign-in. |
| Driver on two devices with different app languages | The last device to sync wins; notifications follow the last choice. |
| `drivers.distance_unit` null | Driver screens show miles; driver notifications use the branch unit, else miles. |
| Branch switched mi → km | Only display changes; stored km values, quotes, dispatch and pay are unchanged. Inputs round for display only and save only changed keys (`changedSettings`). |
| `formatDistance(NaN)`, negative | "—" / clamps to 0. |
| Negative money | `formatMoney(-5)` → "-$5.00" (the old template literals printed "$-5.00"). |
| Notification var missing (`reason`, `storefront`, `eta_minutes`) | The fallback text or the variant without it (`body` instead of `body_eta`); never "undefined". |
| Merchant text (`promo` body, `low_stock` name) | Not translated; HTML-escaped in email. |
| Email off | Row `skipped`, `last_error = 'email_off'`, not counted as a failure on the health card. |
| Email switched on later | Only new rows are sent; old rows are already skipped or retired as stale (> 30 min). |
| Brevo 401/402/429/5xx | Row `failed` with `brevo_<status>:…`, retried up to 5 attempts within the 30-minute window, then "gave up" on the health card. |
| Brevo daily quota hit by auth mail first | Brevo refuses; rows fail and show on the health card. Auth mail keeps priority only by arriving first. |
| Customer has no real email (phone sign-in, synthetic `@…favornoms.local`) | `recipient_no_email`, as today. |
| Push link vs email link | Push keeps relative paths (F8); email uses the absolute origin of the app that owns the path. |
| notify-worker deployed before the migration | Selecting `preferred_language` from `staff_members`/`drivers` fails (42703) and every row fails. Deploy order prevents it. |
| Purge job has not run since deploy | Card says "has not run yet"; amber after 36 h. |
| `cron.job_run_details` emptied by the purge | Cron failure count resets daily at 09:17 UTC; the label says "since the last purge". |
| `platform_health` called by a non-admin | `forbidden`; the card shows `loadFailed`; the rest of the dashboard renders. |
| Database over 500 MB (as on 2026-12-16) | The card shows red and > 100%. Migrations must wait until the size is under the limit. |

## 13. Tests

Vitest (run in CI with the existing `pnpm test`):

- `packages/shared/src/utils/entitlements.test.ts` (S2): `FEATURE_KEYS` has 16 unique keys; every key has a label in all 4 locales; `branchSwitchOn` table (each key × absent / true / false / wrong type; `courier_mode` off / own_first / missing / null); `branchFeatureOn` is false when not entitled, when the key is missing, and when the switch is off.
- `apps/admin/src/lib/edge-entitlements.test.ts` (S2): `EDGE_FEATURE_KEYS` deep-equals `FEATURE_KEYS`; `edgeBranchSwitchOn` equals `branchSwitchOn` on the same case table.
- `apps/admin/src/app/platform/_components/platform-billing.test.ts` (S2): withdrawn is `['ai_suite','ai_voice']`; sold, withdrawn and preview are disjoint and together equal `FEATURE_KEYS`.
- `packages/shared/src/utils/format.test.ts` (S4a): `formatDistance(3.70149, 'mi')` = "2.3 mi"; `formatDistance(3.7, 'km')` = "3.7 km"; digits 0; NaN → "—"; negative → "0.0 mi"; `kmToUnit`/`unitToKm` round-trip; `parseDistanceUnit` ('km' → km; 'KM', null, 'miles' → mi); `formatMoney === formatCurrency`; `currencySymbol('USD')` = "$".
- `packages/shared/src/utils/format-edge.test.ts` (S4a): the Deno copy gives the same strings for a table of inputs (both units, digits 0–2, NaN, negatives, money 0, 0.5, 1234.5, -5).
- `packages/shared/src/utils/delivery-settings.test.ts` (S4b): `previewDistances` in km and mi.
- `apps/admin/src/app/b/[branchId]/deliveries/_components/dispatch-model.test.ts` and `live-ops-model.test.ts` (S4b): `outOfRangeMiles` values become `{ online, distance: '5 mi' }` / `'8 km'` with the unit.
- `packages/shared/src/i18n/notify-catalog-edge.test.ts` (S5): every catalog entry has non-empty title and body (and variants) in all 4 locales; every locale uses the same `{placeholders}` as English; `renderNotification` never returns "undefined" or a left-over `{…}` with an empty vars object; `notifyLink` paths start with `/`; staff templates route to `admin`; customer order templates route to `web` with `order_path`.
- `apps/admin/src/app/platform/_components/platform-health.test.ts` (S6): `healthLevel` at 59.9 / 60 / 79.9 / 80 / 128 %; `purgeIsLate` for null, 35 h, 37 h.
- `packages/shared/src/i18n/message-units.test.ts` (slice Z, added last so it does not fail while A-TILL and W-CART still convert their keys): scans every `apps/{web,admin,driver}/messages/*/*.json` value and fails on `/\$\{|\$\d|\(\$\)|\{\w+\} ?(mi|km)\b|\d ?(mi|km)\b|\((mi|km)\)|\bmiles?\b|\bmillas?\b|ไมล์|dặm/i`, except the allow-list: `admin/platformBilling.json` (all keys), `admin/branch.json` `units.mi` / `units.km`, `driver/profile.json` `distanceUnit.*`.
- The existing `packages/shared/src/i18n/catalog.test.ts` checks every message change keeps the same placeholders in all 4 languages.

SQL (`supabase/tests/phase2_foundation.sql`, S1). Local stack only (`supabase start` + `supabase db reset` + `psql -f`), never against 122 (memory: rolled-back suites bloated the live WAL):

- `platform_set_feature_override` accepts each of the 16 keys for a platform admin, refuses `nope` with `unknown_feature:nope`.
- With a branch whose restaurant has `catering` forced on: `branch_feature_on` false until `catering_enabled = true`, then true; false again after `entitled_through` passes. `group_ordering` true with no setting, false with `false`.
- `storefront_status(…) -> 'features'` has the 12 keys; the not-found fallback has `features = {}`.
- `branches_settings_valid` refuses `currency 'EUR'`, `distance_unit 'miles'`, `catering_enabled 'yes'`, `courier_mode 'fast'`; accepts the defaults and `{}`.
- As an `authenticated` staff member with `branch.settings` (not the owner role): a direct `update public.branches set timezone = …` and a `patch_branch_settings` call both succeed (the CHECK's function is executable by the writer).
- `private.branch_features_on(b)` equals `jsonb_object_agg(k, private.branch_feature_on(b, k))` over the 12 keys for an entitled branch, a lapsed one and one with switches set.
- `set_my_language`: as a customer with 2 rows → 2; again → 0; `'fr'` → `invalid_language`; `'boss'` → `invalid_scope`; anon → `not_authenticated`; as a staff member passes both staff guards; as a demo login with `staff.manage` denied still updates its own row.
- `set_my_distance_unit('km')` updates the caller's driver row only.
- `private.purge_run_logs()` writes `purge_run_logs_last_run`; `platform_health()` returns all keys for a platform admin and `forbidden` otherwise.
- `delivery_hours_outside_opening.sql` section 4 expects 20 keys.

Manual checks after deploy (browser, test accounts, no live data edits): `/platform` shows the health card and the Preview badges; the 3333 branch settings show the units card and switching km changes the delivery card labels; the driver test account toggles km and the home screen shows km.

## 14. Slices, ownership and order

The single ownership map and order for waves 0 and 1 together is `wave1-modifiers-v2.md` §13; it wins where this section differs. There the slices below are renamed: S1 = F1, S2 = F2, S3 = F5, S4a = F3, S4b = F6, S4c = F7, S5 = F8, S6 = F4, S7 = F9. Compared with the first draft of this spec: S4a also owns `packages/shared/src/types/index.ts`; the counter files, `counter.json` and `packages/maps` moved to the till slice A-TILL; `checkout-view.tsx`, web `checkout.json` and `errors.json` moved to W-CART; `place-order/index.ts` and `orders.ts` moved to the place-order lane (LANE); `message-units.test.ts` moved to Z.

No two slices in the same wave write the same file. **seq** = touches a file the speed team (or the place-order lane) holds; edit only after that holder lands, by function name. The speed team's work landed in commit `25d31f7` on 2026-12-16, so its **seq** files are free now.

**Wave 0-A (parallel)**

- **S1 Database** (M): both migrations, `supabase/tests/phase2_foundation.sql`, `supabase/tests/delivery_hours_outside_opening.sql`. Applied by the orchestrator (the only CLI user), foundation migration first, grant migration after the owner's go-ahead. No `types.ts` regeneration (F10).
- **S2 Registry and platform console** (S): `packages/shared/src/utils/entitlements.ts` + test, `supabase/functions/_shared/entitlements.ts`, `apps/admin/src/lib/edge-entitlements.test.ts`, `platform-billing.ts` + test, `subscriptions-manager.tsx`, `plans-manager.tsx`, `apps/admin/messages/*/platformBilling.json`.
- **S4a Formatters and shared types** (S): `packages/shared/src/utils/format.ts` + test, `packages/shared/src/utils/index.ts`, `supabase/functions/_shared/format.ts`, `packages/shared/src/utils/format-edge.test.ts`, `packages/shared/src/types/index.ts`.
- **S6 Health card** (S): `platform-health.tsx` + test, `apps/admin/src/app/platform/page.tsx` (**seq**: speed team; do the other three files first), `platform-dashboard.tsx`, `apps/admin/messages/*/platform.json`.

**Wave 0-B (parallel; after S4a is merged, and S3/S4c after S1 is merged for the RPC names; deploy only after S1 is applied)**

- **S3 Language** (S): `apps/web/src/components/locale-switcher.tsx`, `apps/admin/src/components/locale-switcher.tsx`, `apps/driver/src/components/push-subscriber.tsx`.
- **S4b Admin units and money** (M): every admin and shared file marked S4b in §8, including `packages/shared/src/utils/delivery-settings.ts` + test and `deliveries/page.tsx` (**seq**). Not the counter files, `counter.json` or `packages/maps` (A-TILL).
- **S4c Driver units and money** (S): every driver file marked S4c in §8.
- **S5 Notifications** (M): `supabase/functions/_shared/notify-catalog.ts`, `supabase/functions/notify-worker/index.ts`, `packages/shared/src/i18n/notify-catalog-edge.test.ts`. Deploy the function only after S1 is applied.

**Wave 0-C (after the speed team lands)**

- **S7 Speed-team files** (S, all **seq**; needs S2 for `FeatureKey`, S4a, and S4b for the `unit` parameter of `readDispatchAnswer`/`dispatchLine`): `packages/database/src/queries/billing.ts`, `packages/database/src/queries/tenant.ts`, `apps/web/src/lib/tenant.ts`, `order-tracking.tsx` (and its page if the unit must be passed down), web `tracking.json`, `apps/admin/src/app/kitchen/[branchId]/page.tsx`, `kitchen-view.tsx`, `kitchen-model.ts`.

Done elsewhere (wave 1 slices of `wave1-modifiers-v2.md` §13): `customer_locale` in `place-order/index.ts` and `orders.ts` (lane step LANE-2); checkout distances, `{minimum}` and the locale field (W-CART); counter distances (A-TILL); the guard test (Z).

Deploy order: S1 migration → S2 and S6 (admin) → S5 notify-worker → S3/S4b/S4c (apps) → S7 → grant migration whenever the owner says go (it can also go right after S1; nothing is visible until a feature wave ships UI). Place-order v12.1 (`customer_locale`) follows the lane's order in `wave1-modifiers-v2.md` §13.

Not touched by any wave 0 slice: `apps/admin/src/components/sidebar.tsx`, the admin layouts and capability files, `apps/driver/src/components/driver-session.tsx`, `packages/database/src/queries/driver.ts`, `packages/database/src/types.ts`, the menu and item sheet.

## 15. Open risks

1. **Database over the Free limit.** 642 MB on 2026-12-16 against 500 MB. Free turns read-only above the limit, so neither migration (nor any write) can land until the purge or a cleanup brings it under. Check `pg_database_size` first.
2. **`platform_set_feature_override` allow-list.** It is a literal in the function body. Until §7 part A is applied, the new keys cannot be switched in `/platform`, and wave 1's `link_tracking` depends on it.
3. **Speed-team overlap.** `billing.ts`, `tenant.ts`, `orders.ts`, checkout, order tracking, the kitchen, the till page and `deliveries/page.tsx` are held by the speed team, and `place-order/index.ts` by the place-order lane. Until S7 lands: `storefront_status.features` is not parsed (no feature uses it yet), web tracking distances stay in miles and kitchen out-of-range text uses miles. Until W-CART and lane step LANE-2 land: checkout distances stay in miles and a diner's first row stays `'en'`. Until A-TILL lands: till distances stay in miles.
12. **CHECK functions run with the writer's rights.** `private.branch_settings_valid` keeps EXECUTE for app roles (part C). A later wave that re-creates it must keep that grant, or every staff save of a branch row fails.
4. **The purge truncates its own run record.** Without the heartbeat (F9) the card could never say when it last ran. The re-schedule changes job 62's command; if the other team re-applies `20261216100000_purge_cron_and_net_logs.sql`, the heartbeat is lost (run order: theirs, then ours).
5. **Brevo quota is shared.** 300/day covers auth emails and notifications together, and the card counts only notification mail. Abandoned-cart and birthday mail can crowd out sign-in links on a busy day once the owner turns email on.
6. **CHECK on `branches.settings`.** Any writer that sets a non-USD currency or an invalid unit now gets 23514. None does today; a future multi-currency change must replace `private.branch_settings_valid` first.
7. **No regenerated types.** New RPCs and columns are cast (F10). A typo in an RPC name is only caught at runtime; the SQL tests and manual checks cover the four new RPCs.
8. **Language capture gaps.** A web diner who never switches language and orders before lane step LANE-2 and W-CART step 3 land keeps `'en'`. Staff and drivers who never open the app after deploy keep `null` (English).
9. **SQL tests need the local stack.** They must not run on 122 (WAL and index bloat near the size limit). If no local stack is available, the functions ship tested only by the Vitest parity tests and the manual checks.
10. **Pre-existing bug found, not fixed here:** `public.issue_gift_card` queues `gift_card_issued` with `recipient_type = 'walkin'`, which the outbox CHECK refuses, so issuing a gift card with a recipient email should fail the whole call. Needs its own fix (recipient type and a catalog entry) before gift-card email can work.
11. **`ai_menu_import` and `digital_signage` move to Preview.** They stop showing the "withdrawn" confirm in the switch grid. Forcing either on for a restaurant still opens the old v1 screens until their Phase 2 versions ship.
