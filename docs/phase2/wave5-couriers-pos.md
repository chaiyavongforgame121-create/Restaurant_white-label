# Phase 2, wave 5: outside couriers and POS integration

Spec, 2026-12-16. Area B of `docs/PHASE-2-ANALYSIS-2026-12-16.md` (couriers B1 core, B2 Uber Direct,
B3 DoorDash Drive, plus Nash from Q16) and the POS area (Q18). It builds on waves 0 to 4 by their
names (`wave0-foundation.md`, `wave1-modifiers-v2.md`, `wave2-ai-import-signage.md`,
`wave2-group-ordering.md`, `wave2-money-core.md`, `wave4-catering-meal-plans.md`) and edits none of
their files before they land. The cross-check (2026-12-16) assigned the versions
(`20261224110000_couriers`, `20261224130000_pos_integration`), the lane slot (v12.6, after corporate's
v12.5), new slice names (CR*, POS*; C1-C3 and Z were already taken) and one owner per file:
`wave4-catering-meal-plans.md` §18 wins over this spec where they differ.

Code is the truth. Every fact below was read from the repo on 2026-12-16 (`types.ts`, migrations,
functions, app code). Vendor facts that the docs did not settle are marked **verify at build**.

---

## 0. Scope and decisions

| # | Decision | Source |
|---|---|---|
| D1 | Couriers: a provider-neutral core with **Uber Direct and Nash** adapters on the merchant's own account, and **DoorDash Drive** on the FavorNoms developer account, **sandbox and demo only** (enforced by a CHECK). | Q16 ★ก |
| D2 | The merchant pays the provider through its own account. FavorNoms carries no courier cost, takes no commission and builds no cost recovery or statements. | Q6 ★ก, Q15–Q19 ★ก |
| D3 | Fee rule: on `courier_only` the customer pays the provider's real price, plus or minus the store's fixed amount, capped by the store's cap (defaults +$0, no cap). If the booking price rises after checkout, or a job moves from own riders to a courier, the customer pays nothing more and the store absorbs the difference. | Q17 ★ก |
| D4 | Tips go 100% to the courier (`tip_cents` = the order's whole tip). | Q17 ★ก |
| D5 | Default mode is own riders first, with a courier booked when no rider accepts within 5 min. The store can change this (`courier_mode`, `courier_fallback_min`). | Q17 ★ก |
| D6 | POS: **Square first** (menu, prices, options and sold-out pulled automatically). Order push is built but sits behind the platform switch `platform_settings.features.pos_order_push`, which defaults **off** (1% Orders API fee, payer unknown). Clover and Toast come after their approval, as adapters behind the same `PosAdapter` interface. No adapter code is written for them now, and no Toast keys are accepted. | Q18 ★ก |
| D7 | Linked items follow the POS for name, price, options and sold-out. FavorNoms keeps photos, descriptions, translations, station, visibility and channel flags. | Q18 default |
| D8 | Both features are previews (`courier_delivery`, `pos_integration`), granted only to demo restaurant 3333 by wave 0 (`20261217100100`), and are merchant opt-in per branch (`courier_mode`, `pos_integration_enabled`). Money stays off for real stores until the owner turns it on. | wave 0, Q20, Q21 |
| D9 | There is no lawyer yet. The authorization text in the connect form is a **placeholder** and is labelled as one. | Q20 |
| D10 | No new paid service. Secrets go in Supabase Vault. Email goes through Brevo only. No SMS. No AI calls in this wave, since the Square mapping is deterministic. | Q1, Q14 |
| D11 | Every vendor call has a stub mode (`COURIER_STUB=1`, `POS_STUB=1`). Stub connections work only while the env switch is on and only for connections created by a platform admin with `environment = 'stub'`. Real connections never touch the stub. | task |

Not built (named so nobody adds them): courier cost recovery or statements (Q6), any POS brand
beyond Square/Clover/Toast, Clover/Toast adapter code, Square images import, a courier photo or
phone shown to the customer (the provider's tracking link has contact), pushing till (counter) sales
to Square, and a "linked to Square" chip in the menu editor (§13).

---

## 1. Live facts this relies on

| Fact | Where |
|---|---|
| `FEATURE_KEYS` includes `courier_delivery`, `pos_integration`. Both are preview and granted to 3333. `branchSwitchOn`: `courier_delivery` is on when `courier_mode` is a string ≠ `'off'`, and `pos_integration` is on when `pos_integration_enabled === true`. SQL `private.branch_feature_on(branch, key)`. Edge `edgeHasFeature` + `edgeBranchSwitchOn` + `featureNotEntitledBody`. | `wave0-foundation.md` §1–2, `_shared/entitlements.ts` 225–283 |
| `branches_settings_valid` already checks `courier_mode in (off, own_first, courier_only, manual)` and that `pos_integration_enabled` is a boolean. `patch_branch_settings` merges any key under `branch.settings`. | `wave0-foundation.md` 252, 255 |
| "Delivery work in flight is finished because the row exists": an entitlement gates new work, never work already running. | `_shared/entitlements.ts` comment |
| `deliveries` columns (see `types.ts`). `status` is `delivery_status` (pending, dispatching, assigned, picked_up, in_transit, delivered, failed, cancelled). `dispatch_state` is in (searching, waiting, no_rider_found). | `types.ts`, `20261005100000` 65 |
| `public.orders_after_ready_dispatch()`: on order → `ready` (delivery, not held), `delivery_mode='self'` sets the delivery to `assigned`. Otherwise it starts a round (`dispatching`, `searching`) and calls `private.dispatch_delivery_safely(id,'auto')`. | `20261006100000` 1131 |
| `private.orders_unready_withdraws_dispatch()` acts only when a round or a driver exists. | `20261006100000` 1180–1300 |
| `public.deliveries_sync_order_status()`: delivery `picked_up` → order `out_for_delivery`, and `delivered` → order `completed`. `public.orders_cancel_syncs_delivery()`: order cancelled/refunded → deliveries in (pending, dispatching, assigned, failed) → `cancelled`. | `20260918200000`, `20260908111000` |
| `public.accrue_driver_earnings()` returns early when `driver_id` is null, so courier deliveries never reach the rider ledger. | `20260901123000` |
| `public.staff_dispatch_delivery(uuid, boolean)` → `private.dispatch_delivery(id, 'staff'|'staff_restart')`. The `'staff'` mode starts a round when none is running. | `20261005100000` 1541 |
| Deliveries RLS: `deliveries_customer_read` (the diner's own orders, all columns), `deliveries_staff_read`, and `deliveries_staff_write` (`delivery.manage`, for all). | `20260904150000` 241, `20261016110000` 271 |
| The kitchen and the live board subscribe to `deliveries` realtime by `branch_id`. The tracking page subscribes per order and merges `TRACKED_DELIVERY_FIELDS`. | `kitchen-view.tsx` 715, `order-tracking.tsx` 159 |
| Staff notices are `notifications_outbox(recipient_type 'staff', recipient_id = branch_id, channel 'in_app')`. | `20261025100000` 113 |
| `integrations(branch_id, provider, config, is_active, last_error, last_synced_at)`, RLS `integrations_owner_only` (for all). `sync_jobs(integration_id, kind, payload, status, attempts, scheduled_for, started_at, finished_at, last_error, result)`, RLS `sync_jobs_read`. `integration-sync` is a scaffold with no POS logic and no cron, and it accepts any POST. No app code reads either table. | `types.ts`, `20260916070000`, `20260918100000` 1488, `functions/integration-sync` |
| `platform_settings.features` is parsed by `parsePlatformSettings` and written back by `serializePlatformSettings` with **only the typed keys**. A key not in `FeatureFlags` is lost on the next save of the platform settings page. | `packages/shared/src/utils/platform-settings.ts` |
| No phone column on `branches` or `restaurants`. `orders.customer_phone` exists. | `types.ts` |
| place-order: payment methods are `card`, `cash`, `transfer`. The fee comes from `quote_delivery`. The order is inserted, then the `deliveries` row in a separate request (not one transaction). | `place-order/index.ts` 124, 265, 1297 |
| Checkout calls `quoteDelivery(supabase, branchId, lat, lng)` (RPC) 350 ms after the coordinates are known. | `checkout-view.tsx` 1154–1175 |
| `FUNCTION_REGION_QUERY = 'forceFunctionRegion=us-east-1'`. | `packages/database/src/env.ts` 28 |
| Cron-to-edge pattern: `private.get_setting(key)` from `private.app_settings(key, value, updated_at)` plus `net.http_post` with `x-worker-secret`. `cron.job_run_details` and `net._http_response` are truncated daily. | `wave2-money-core.md` §2, `20261217100000` 400 |
| Wave 2 AI import: `menu_import_jobs.source_kind` in (photos, pdf, rows, url). `import_menu_batch` gates on `ai_menu_import`, returns counts only and keeps its key→id maps internal. Plan items carry no `key`. Rows carry `import_job_id`. `menu_import_usage` counts only jobs with billed units. | `wave2-ai-import-signage.md` §3.3, §3.8 |
| Wave 2 group: `orders.prep_minutes`, `private.order_lead_min(p_prep, settings)`. Held orders are released at `scheduled_for − lead`. `scheduled_for` is the time the food is handed over. | `wave2-group-ordering.md` §2 |
| Wave 4 catering and meal-plan delivery orders are inserted in SQL with a `deliveries` row. | `wave4-catering-meal-plans.md` |
| Notify catalog: later waves add `notify-catalog-<area>.ts`, spread in with one import line. Reserved keys: `courier_assigned`, `courier_failed`, `pos_sync_failed`. `notifyLink` sends unknown templates to web `/`. | `_shared/notify-catalog.ts` 11–15, 384 |

### 1.1 Vendor facts (checked 2026-12-16) and what to verify at build

| Vendor | Settled | Verify at build (sandbox, fixtures) |
|---|---|---|
| Uber Direct | OAuth client_credentials (`customer_id`, `client_id`, `client_secret`, scope `eats.deliveries`), token about 30 days. `POST /v1/customers/{cid}/delivery_quotes` (quote expires after 15 min). `POST …/deliveries` takes `quote_id`, `pickup_ready_dt`, `tip`. `GET …/deliveries/{id}`, `POST …/deliveries/{id}/cancel`. Response has `tracking_url` and courier {name, vehicle_type, location}. Webhooks `event.delivery_status` and `event.courier_update` (about every 20 s), signed `x-uber-signature` = hex HMAC-SHA256(signing key, body). About $5 cancel fee after a courier is matched. Tips can only be raised after booking. Terms: written Third Party Platform authorization, no key sharing, tips remitted, Uber attribution shown. Robo Courier test mode. | Idempotency field name on create; a one-line `street_address` plus coordinates accepted; POD field path (`dropoff.verification.picture.image_url`); the status list. |
| Nash | `https://api.usenash.com/v1` (sandbox `api.sandbox.usenash.com`), `Authorization: Bearer <key>`, optional `Nash-Org-Id`. `POST /v1/order` (with `externalId`, create-or-update, safe to retry), `POST /v1/order/{id}/get_quotes`, select quote, `autodispatch`. Quotes carry `expireTime`. `deliveryMode` is `scheduled` or `now`. Svix-signed webhooks (`svix-id`, `svix-timestamp`, `svix-signature`). Statuses run created → assigned_driver → pickup_enroute → pickup_arrived → dropoff_enroute → dropoff_arrived → dropoff_complete; terminal canceled_*, returned, expired, failed. Events repeat and can arrive out of order. 20 req/s per org. Nash bills the merchant. | Order-less quote (else quote by creating the order with `externalId = q_<courier_quote_id>`); cancel path; tip field and units; courier and POD fields; the fleet name field. Read `docs.usenash.com/llms.txt` or `/api-reference/openapi.json`. |
| DoorDash Drive v2 | JWT HS256 (`developer_id`, `key_id`, `signing_secret`, header `dd-ver: DD-JWT-V1`). `POST /drive/v2/quotes` + `/quotes/{id}/accept` within 5 min (only `tip` and `dropoff_phone_number` can change). Deliveries, cancel. Tips in integer cents. Webhook `Authorization` header compared to a value we set, payload unsigned. Events DASHER_CONFIRMED, DASHER_PICKED_UP, DASHER_DROPPED_OFF, DELIVERY_CANCELLED, DELIVERY_RETURN_INITIALIZED, DELIVERY_RETURNED. `dropoff_verification_image_url` valid 7 days. Production access is closed (no timeline). Sandbox has a Delivery Simulator. The support ID must be shown. | Nothing for production (not used). Event field names on a sandbox run. |
| Square | OAuth `connect.squareup.com/oauth2/authorize` + `/oauth2/token` (sandbox `connect.squareupsandbox.com`). Access token 30 days, refresh grant, revoke. Webhook `x-square-hmacsha256-signature` = base64 HMAC-SHA256(signature key, notification URL + raw body). Catalog search with `begin_time`, `catalog.version.updated` (timestamp only), `inventory.count.updated`, variation `location_overrides[].sold_out`. Modifier lists with min/max. Orders API with fulfillments; the order shows in the POS only once paid (external payment). Scopes `ITEMS_READ INVENTORY_READ MERCHANT_PROFILE_READ`, plus `ORDERS_READ ORDERS_WRITE PAYMENTS_WRITE` only if push is on. 1% Orders API fee for non-Square payments. | `CatalogModifier` sold-out per location; whether a second OAuth for the same seller keeps older tokens valid; exact fulfillment states on a sandbox order. |

---

## 2. Couriers: settings, data model, migration

### 2.1 Branch settings keys (`branches.settings`, written through `patch_branch_settings`)

| Key | Type | Default | Read as (pure `courierSettings`, mirrored in SQL) |
|---|---|---|---|
| `courier_mode` | `'off'\|'own_first'\|'courier_only'\|'manual'` | `'off'` | wave 0 CHECK already validates it |
| `courier_fallback_min` | int | 5 | clamp 0..30; `own_first` only |
| `courier_fee_adjust` | number ($) | 0 | clamp −20..20, round to cents |
| `courier_fee_cap` | number ($) or null | null | null, or clamp 0..100 |
| `courier_provider` | `'cheapest'\|'uber_direct'\|'nash'\|'doordash_drive'` | `'cheapest'` | unknown value → `'cheapest'` |
| `courier_pickup_phone` | string | none | E.164 (`^\+[1-9][0-9]{7,14}$`), else null. Providers require it, so the card refuses to save a mode other than `off` without it. |
| `courier_pickup_notes` | string | none | trimmed, ≤ 200 chars |

The keys are clamped on read, not checked in `branches_settings_valid`. This avoids re-creating wave
0's function: a bad value can only fall back to a default, never break a write.

### 2.2 Tables

All new tables have RLS on. `courier_connections` has one read policy. The others are service-role
only (wave 2 D9 pattern). Money is **integer cents** in the courier tables, because the vendors
speak cents.

**`public.courier_connections`**: one per restaurant and provider. It is shared by all branches,
and the pickup address is the branch's.

| Column | Type | Notes |
|---|---|---|
| id | uuid pk default gen_random_uuid() | Also the webhook query param `c`. |
| restaurant_id | uuid not null → restaurants on delete cascade | |
| provider | text not null | check in (`uber_direct`, `nash`, `doordash_drive`) |
| account | text not null default `merchant` | check in (`merchant`, `platform`); `(provider = 'doordash_drive') = (account = 'platform')` |
| environment | text not null default `production` | check in (`production`, `sandbox`, `stub`); `provider <> 'doordash_drive' or environment in ('sandbox','stub')` (D1 in the database) |
| status | text not null default `active` | check in (`active`, `failing`) |
| label | text | e.g. "Uber Direct · …4f2a" (the last 4 characters of the customer id). Never a secret. |
| has_webhook | boolean not null default false | true when a signing key was given |
| token_expires_at | timestamptz | Uber token cache expiry |
| last_tested_at | timestamptz not null | |
| last_error | text | |
| terms_accepted_at | timestamptz not null | D9 placeholder text, accepted in the connect form |
| terms_accepted_by | uuid not null | |
| created_at, updated_at | timestamptz not null default now() | |
| | | unique (`restaurant_id`, `provider`) |

The secrets are in Vault, found **by name** (`courier:<id>:creds`, `courier:<id>:token`). No column
points at a secret, so a readable row can never be redirected to someone else's secret.

**`public.courier_quotes`**: the chosen quote for one checkout or booking. Purged after 1 day.

| Column | Type | Notes |
|---|---|---|
| id | uuid pk | sent to place-order as `courier_quote_id` |
| branch_id | uuid not null → branches on delete cascade | |
| connection_id | uuid → courier_connections on delete cascade | |
| provider | text not null | |
| dropoff_key | text not null | `dropoffKey(lat, lng, line1)`: 4-decimal coordinates + the normalized first address line |
| pickup_at | timestamptz not null | ASAP: now + lead; booked: `scheduled_for` |
| external_quote_id, external_order_id | text | Nash may need the order id |
| fee_cents | int not null ≥ 0 | provider price |
| customer_fee_cents | int not null ≥ 0 | `courierCustomerFee(fee, adjust, cap)` at quote time |
| eta_min | int | dropoff ETA in minutes from quote time |
| expires_at | timestamptz not null | min(provider expiry, now + 10 min) |
| created_at | timestamptz not null default now() | |

Indexes `(branch_id, dropoff_key, created_at desc)` and `(created_at)`.

**`public.courier_jobs`**: one row per booking attempt. This is the source of truth; the delivery
fields are derived from it.

| Column | Type | Notes |
|---|---|---|
| id | uuid pk | also the idempotency key / `external_delivery_id` (`cj_<id>`) |
| delivery_id | uuid not null → deliveries on delete cascade | |
| order_id | uuid not null → orders on delete cascade | |
| branch_id | uuid not null → branches on delete cascade | |
| connection_id | uuid → courier_connections on delete set null | |
| provider | text not null | |
| attempt | smallint not null default 1 | |
| reason | text not null | check in (`courier_only`, `own_fallback`, `staff`, `rebook`) |
| status | text not null default `booking` | §2.5 |
| provider_status | text | raw status, last seen |
| external_id | text | provider delivery id |
| external_ref | text | support id to show (DoorDash rule) |
| quote_id | uuid → courier_quotes on delete set null | |
| pickup_ready_at | timestamptz not null | |
| pickup_eta, dropoff_eta | timestamptz | |
| fee_cents | int | price at booking |
| customer_fee_cents | int not null | `round(orders.delivery_fee*100)` at claim |
| tip_cents | int not null default 0 | `round(orders.tip_amount*100)` (D4) |
| cancel_fee_cents | int not null default 0 | |
| courier_name, courier_vehicle, tracking_url, pod_url | text | |
| last_error | text | |
| cancel_requested_at | timestamptz | |
| cancel_reason | text | `order_cancelled`, `staff`, `use_own` |
| next_poll_at | timestamptz | worker due time |
| booked_at, finished_at, created_at, updated_at | timestamptz | |

Indexes:

- unique `courier_jobs_one_active (delivery_id) where status not in ('cancelled','failed','returned')`
- unique `(provider, external_id) where external_id is not null`
- `courier_jobs_due (next_poll_at) where status in ('booking','searching','assigned','at_pickup','picked_up','at_dropoff','cancel_requested')`
- `(branch_id, created_at)`

**`public.courier_events`**: webhook dedupe only, with no payload. Purged after 30 days.
Columns: `provider text`, `event_key text` (svix-id, Uber `event_id`, or a DoorDash hash of
id + type + time), `job_id uuid → courier_jobs on delete cascade`, `status text`,
`received_at timestamptz default now()`. Primary key `(provider, event_key)`, index `(received_at)`.
Location events are never stored.

**`public.deliveries`**: new columns, all customer-safe. The diner can already read their own row.

| Column | Type | Shown |
|---|---|---|
| courier_job_id | uuid → courier_jobs on delete set null | the active job; null = own riders |
| courier_quote_id | uuid → courier_quotes on delete set null | written by place-order |
| courier_provider | text check in the three providers | "Delivered by …" |
| courier_fleet | text | the company actually delivering (Nash partner name); null = from the provider |
| courier_name | text | first name as the provider gives it |
| courier_vehicle | text | |
| courier_tracking_url | text | provider link |
| courier_ref | text | support reference |
| courier_pickup_eta | timestamptz | kitchen "courier in X min" |

The courier location reuses `driver_lat`, `driver_lng`, `driver_location_updated_at` and
`current_eta_min`. The POD reuses `pod_photo_url` and `pod_uploaded_at`. Courier money never goes on
`deliveries`.

### 2.3 Migration outline `20261224110000_couriers.sql` (slice CR0)

```sql
-- 0. Vault must exist (Supabase installs it by default; the dry run proves it).
do $$ begin
  if not exists (select 1 from pg_extension where extname = 'supabase_vault') then
    raise exception 'supabase_vault missing';
  end if;
end $$;

-- 1. Secret helpers, shared with POS. Service role only. Names are validated, never free text.
create or replace function public.integration_secret_put(p_name text, p_secret text) returns void
language plpgsql security definer set search_path = public, vault, pg_temp as $$
declare v_id uuid;
begin
  if p_name !~ '^(courier|pos):[0-9a-f-]{36}:(creds|token)$' then
    raise exception 'bad_secret_name' using errcode = '22023';
  end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(p_secret, p_name);
  else perform vault.update_secret(v_id, p_secret); end if;
end $$;
create or replace function public.integration_secret_get(p_name text) returns text
language sql stable security definer set search_path = public, vault, pg_temp as $$
  select decrypted_secret from vault.decrypted_secrets where name = p_name $$;
create or replace function public.integration_secret_drop(p_prefix text) returns int
language plpgsql security definer set search_path = public, vault, pg_temp as $$
declare n int;
begin
  if p_prefix !~ '^(courier|pos):[0-9a-f-]{36}$' then raise exception 'bad_secret_name' using errcode = '22023'; end if;
  delete from vault.secrets where name like p_prefix || ':%';
  get diagnostics n = row_count; return n;
end $$;
revoke all on function public.integration_secret_put(text,text), public.integration_secret_get(text),
  public.integration_secret_drop(text) from public, anon, authenticated;
grant execute on function public.integration_secret_put(text,text), public.integration_secret_get(text),
  public.integration_secret_drop(text) to service_role;

-- 2. Tables (2.2): courier_connections, courier_quotes, courier_jobs, courier_events, with checks and indexes.
alter table public.courier_connections enable row level security;
create policy courier_connections_read on public.courier_connections for select to authenticated
  using (private.user_owns_restaurant(restaurant_id)
         or exists (select 1 from public.branches b
                     where b.restaurant_id = courier_connections.restaurant_id
                       and private.staff_has_capability(b.id, 'branch.settings')));
grant select on public.courier_connections to authenticated;
alter table public.courier_quotes enable row level security;   -- no policies
alter table public.courier_jobs   enable row level security;   -- no policies
alter table public.courier_events enable row level security;   -- no policies

-- 3. deliveries columns (2.2) + indexes
alter table public.deliveries add column if not exists courier_job_id uuid
  references public.courier_jobs(id) on delete set null;  -- … the other eight columns
create index if not exists deliveries_courier_job_idx on public.deliveries (courier_job_id)
  where courier_job_id is not null;
create index if not exists deliveries_courier_candidates on public.deliveries (branch_id)
  where courier_job_id is null and driver_id is null and status in ('pending','dispatching');

-- 4. Guard: only trusted code writes courier columns, and no rider or round while a courier is on it.
create or replace function private.tg_deliveries_courier_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' and num_nonnulls(new.courier_job_id, new.courier_quote_id, new.courier_provider,
         new.courier_fleet, new.courier_name, new.courier_vehicle, new.courier_tracking_url,
         new.courier_ref, new.courier_pickup_eta) > 0
       or tg_op = 'UPDATE' and (new.courier_job_id, new.courier_quote_id, new.courier_provider,
         new.courier_fleet, new.courier_name, new.courier_vehicle, new.courier_tracking_url,
         new.courier_ref, new.courier_pickup_eta) is distinct from (old.courier_job_id,
         old.courier_quote_id, old.courier_provider, old.courier_fleet, old.courier_name,
         old.courier_vehicle, old.courier_tracking_url, old.courier_ref, old.courier_pickup_eta) then
      raise exception 'courier_fields_read_only' using errcode = '42501';
    end if;
  end if;
  if tg_op = 'UPDATE' and new.courier_job_id is not null
     and new.courier_job_id is not distinct from old.courier_job_id
     and ((new.driver_id is not null and old.driver_id is null)
          or (new.dispatch_state is not null and new.dispatch_state is distinct from old.dispatch_state)) then
    raise exception 'courier_active' using errcode = '55000';
  end if;
  return new;
end $$;
create trigger deliveries_courier_guard before insert or update on public.deliveries
  for each row execute function private.tg_deliveries_courier_guard();

-- 5. orders_after_ready_dispatch: 20261006100000 body, plus two early returns after the
--    v_delivery_id lookup, before the 'self' branch:
--      if exists (select 1 from public.deliveries where id = v_delivery_id and courier_job_id is not null)
--        then return new; end if;
--      if coalesce((select settings->>'courier_mode' from public.branches where id = new.branch_id), 'off') = 'courier_only'
--         and private.branch_feature_on(new.branch_id, 'courier_delivery') then return new; end if;
--    Grants kept as in 20261006100000 (revoke public/anon/authenticated, grant service_role).

-- 6. Order cancel reaches the courier: deliveries → cancelled marks the job for the worker.
create or replace function private.tg_deliveries_courier_cancel() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.courier_jobs
     set status = 'cancel_requested', cancel_requested_at = now(),
         cancel_reason = coalesce(cancel_reason, 'order_cancelled'), next_poll_at = now(), updated_at = now()
   where id = new.courier_job_id and status in ('booking','searching','assigned','at_pickup');
  return new;
end $$;
create trigger deliveries_courier_cancel after update of status on public.deliveries for each row
  when (new.status = 'cancelled' and old.status is distinct from new.status and new.courier_job_id is not null)
  execute function private.tg_deliveries_courier_cancel();
revoke all on function private.tg_deliveries_courier_cancel() from public, anon, authenticated;

-- 7. What is due (one predicate, read by the tick and by the claim).
create or replace function private.courier_due(p_limit int) returns table (delivery_id uuid, reason text)
language sql stable security definer set search_path = public, private, pg_temp as $$
  select d.id, case when coalesce(b.settings->>'courier_mode','off') = 'courier_only' then 'courier_only' else 'own_fallback' end
    from public.deliveries d
    join public.orders o on o.id = d.order_id
    join public.branches b on b.id = d.branch_id
   where d.courier_job_id is null and d.driver_id is null and d.accepted_at is null
     and d.status in ('pending','dispatching')
     and o.channel = 'delivery' and not o.held and not o.awaiting_payment
     and o.status in ('confirmed','preparing','ready')
     and exists (select 1 from public.payments p where p.order_id = o.id and p.method = 'card' and p.status = 'completed')
     and private.branch_feature_on(d.branch_id, 'courier_delivery')
     and ( coalesce(b.settings->>'courier_mode','off') = 'courier_only'
        or ( coalesce(b.settings->>'courier_mode','off') = 'own_first'
             and o.status = 'ready'
             and (d.offer_expires_at is null or d.offer_expires_at < now())
             and ( d.dispatch_state = 'no_rider_found'
                or d.dispatch_round_started_at <= now() - make_interval(mins =>
                     least(30, greatest(0, coalesce((b.settings->>'courier_fallback_min')::int, 5))))) ) )
   order by o.created_at
   limit p_limit $$;
-- shortcut: (b.settings->>'courier_fallback_min')::int raises on a non-integer string; use the safe
-- int reader wave 0 uses for settings (private.dispatch_setting pattern) when writing the real file.

-- 8. Claim: insert the job ('booking'), hand the delivery to it, end any own-rider round.
create or replace function public.courier_claim(p_delivery_id uuid default null, p_reason text default null,
                                                p_limit int default 10) returns setof jsonb
language plpgsql security definer set search_path = public, private, pg_temp as $$
-- p_delivery_id null: the due set (7). Given: staff "Book courier" for that delivery, any payment
-- method, refused with rider_assigned (driver_id or accepted_at set), courier_active (a live job),
-- delivery_closed (delivered/cancelled). Rows are locked "for update of d skip locked".
-- Per row: insert courier_jobs (status 'booking', reason = coalesce(p_reason, due reason),
--   attempt = 1 + count(prior jobs of the delivery),
--   pickup_ready_at = coalesce(o.scheduled_for,
--     greatest(now(), coalesce(o.confirmed_at, o.created_at) + make_interval(mins => private.order_lead_min(o.prep_minutes, b.settings)))),
--   customer_fee_cents = round(coalesce(o.delivery_fee,0)*100), tip_cents = round(coalesce(o.tip_amount,0)*100),
--   quote_id = d.courier_quote_id, next_poll_at = now() + interval '2 minutes');
-- update deliveries set courier_job_id = job, status = 'dispatching', dispatch_state = null,
--   dispatch_round_started_at = null where id = d.id;
-- return next jsonb {job_id, delivery_id, order_id, order_number, branch_id, restaurant_id, reason,
--   attempt, pickup_ready_at, tip_cents, customer_fee_cents, quote_id, scheduled: o.scheduled_for is not null,
--   pickup: {name: b.name, address: b.address, lat: b.geo_lat, lng: b.geo_lng,
--            phone: b.settings->>'courier_pickup_phone', notes: b.settings->>'courier_pickup_notes'},
--   dropoff: {name: o.customer_name, phone: o.customer_phone, address: o.delivery_address,
--             lat: d.dropoff_lat, lng: d.dropoff_lng, notes: o.customer_notes},
--   paid_by_card: bool, courier_mode, courier_provider_pref, fee_adjust, fee_cap}
$$;

-- 9. Back to own riders (fallback, or staff "Use our riders").
create or replace function public.courier_release_to_own(p_delivery_id uuid) returns jsonb
language plpgsql security definer set search_path = public, private, pg_temp as $$
-- update deliveries set courier_job_id = null, courier_* = null, driver_lat/lng/driver_location_updated_at/
--   current_eta_min = null, status = case when branch delivery_mode = 'self' then 'assigned' else 'pending' end
--   where id = p_delivery_id and driver_id is null and status in ('pending','dispatching','assigned','failed')
-- if the order is 'ready' and the mode is not 'self': return private.dispatch_delivery_safely(p_delivery_id, 'staff');
-- else return {result:'waiting_for_ready'} (orders_after_ready_dispatch starts the round at ready).
$$;
revoke all on function public.courier_claim(uuid,text,int), public.courier_release_to_own(uuid),
  private.courier_due(int) from public, anon, authenticated;
grant execute on function public.courier_claim(uuid,text,int), public.courier_release_to_own(uuid) to service_role;

-- 10. Report (2.9).
create or replace function public.get_branch_courier_report(p_branch_id uuid, p_from date, p_to date) returns jsonb ...;
revoke all on function public.get_branch_courier_report(uuid,date,date) from public, anon;
grant execute on function public.get_branch_courier_report(uuid,date,date) to authenticated;

-- 11. Tick (inert until both settings exist; posts only when work is due) and the daily purge.
create or replace function private.courier_tick(p_task text default 'run') returns void
language plpgsql security definer set search_path = public, private, extensions, pg_temp as $$
declare v_url text := private.get_setting('courier_worker_url');
        v_secret text := private.get_setting('courier_worker_secret');
begin
  if v_url is null or v_secret is null then return; end if;
  if p_task = 'run'
     and not exists (select 1 from public.courier_jobs where next_poll_at <= now()
                       and status in ('booking','searching','assigned','at_pickup','picked_up','at_dropoff','cancel_requested'))
     and not exists (select 1 from private.courier_due(1)) then return; end if;
  perform net.http_post(url := v_url, body := jsonb_build_object('task', p_task),
    headers := jsonb_build_object('content-type','application/json','x-worker-secret', v_secret),
    timeout_milliseconds := 5000);
end $$;
revoke all on function private.courier_tick(text) from public, anon, authenticated;
select cron.schedule('courier-tick', '30 seconds', $$select private.courier_tick('run')$$);
select cron.schedule('courier-purge', '23 9 * * *', $$   -- 09:17 is purge-cron-and-net-logs
  select private.courier_tick('purge');
  delete from public.courier_events where received_at < now() - interval '30 days';
  delete from public.courier_quotes where created_at < now() - interval '1 day' $$);
```

### 2.4 Pure core `supabase/functions/_shared/courier-core.ts` (imports nothing)

| Function | Rule |
|---|---|
| `courierSettings(raw)` | §2.1 clamps → `{mode, fallbackMin, adjustCents, capCents, provider, pickupPhone, pickupNotes}` |
| `courierCustomerFee(feeCents, adjustCents, capCents)` | `max(0, fee + adjust)`, then `min(·, cap)` when cap is not null. Integer cents. |
| `pickQuote(quotes, {preferred, pickupAt, slackMin = 10})` | Drop quotes whose pickup ETA is later than `pickupAt + slack`. If the preferred provider has one, take it. Otherwise the cheapest; ties go to the earlier dropoff. None → null. |
| `requoteOutcome(shownCents \| null, newCents, absorbCents = 100)` | `same` (equal), `lower` (charge new), `absorb` (rise ≤ 100 cents: charge shown, store absorbs), `changed` (rise > 100, or shown null) → 409 |
| `quoteUsable(row, {branchId, dropoffKey, now})` | same branch, same `dropoff_key`, `expires_at > now + 60 s` |
| `dropoffKey(lat, lng, line1)` | `lat.toFixed(4),lng.toFixed(4),` + line1 lower-cased with spaces collapsed |
| `courierPickupAt({scheduledFor, confirmedAt, createdAt, now, leadMin})` | Mirrors the SQL in claim (8): `scheduledFor ?? max(now, (confirmedAt ?? createdAt) + lead)` |
| `JOB_RANK` / `nextJobStatus(current, incoming)` | Ranks booking 0, searching 1, assigned 2, at_pickup 3, picked_up 4, at_dropoff 5, delivered 6. Terminal (delivered, cancelled, failed, returned) never changes. A lower rank is dropped (out of order). `cancel_requested` is left only by cancelled, or by picked_up and later (too late to cancel). |
| `deliveryPatchFor(job)` | §2.5 mapping → `{status, courier_* fields, pod?}` |
| `endAction({status, pickedUp, attempts, mode, otherProvider})` | §2.5 end-action table → `'rebook' \| 'own_riders' \| 'staff'` |
| `mapUberStatus(s)`, `mapNashStatus(s)`, `mapDoorDashEvent(e)` | provider → job status (§2.5). Unknown → null (stored raw, ignored) |
| `shouldWriteLocation(prev, next, nowMs)` | write when there is no previous point, 30 s have passed, or the courier moved ≥ 30 m (haversine) |
| `canCancelFree(status)` | true for booking and searching. Otherwise the UI warns about a fee. |

### 2.5 State machines

**Courier job (`courier_jobs.status`)**

| From | Event | To | Who | Side effects |
|---|---|---|---|---|
| (none) | `courier_claim` (due, or staff Book) | booking | SQL | delivery: `courier_job_id`, `dispatching`, round ended |
| booking | provider accepts the booking | searching | worker / action | delivery: provider, ref, tracking URL, `courier_pickup_eta` |
| booking | refused, no usable quote, or 3 network failures over ≥ 3 min | failed | worker | end action |
| searching | courier matched | assigned | webhook / poll | delivery `assigned`, name, vehicle; customer gets `courier_assigned` |
| assigned | arrived at pickup | at_pickup | webhook / poll | kitchen shows "Courier is here" |
| assigned, at_pickup | picked up | picked_up | webhook / poll | delivery `picked_up` (existing trigger: order `out_for_delivery`) |
| picked_up | near dropoff | at_dropoff | webhook / poll | delivery `in_transit` |
| picked_up, at_dropoff | delivered | delivered | webhook / poll | delivery `delivered` (order `completed`), POD copied |
| searching, assigned, at_pickup | provider cancels, or no courier found | failed | webhook / poll | end action |
| picked_up, at_dropoff | failure, or a return starts | failed / returned | webhook / poll | delivery `failed`; staff get `courier_failed`; board: remake or refund |
| booking … at_pickup | order cancelled (trigger 6), or staff Cancel / Use our riders | cancel_requested | SQL / action | |
| cancel_requested | provider confirms the cancel | cancelled | worker / action | `cancel_fee_cents` stored if billed; then `use_own` → release to own riders |
| cancel_requested | provider refuses (already picked up) | picked_up | worker | staff get `courier_failed` |
| any | event with a lower rank, or after terminal | unchanged | webhook | dropped, still deduped |

**Delivery mapping (`deliveryPatchFor`)**: booking and searching → `dispatching`; assigned and
at_pickup → `assigned`; picked_up → `picked_up`; at_dropoff → `in_transit`; delivered → `delivered`;
failed after pickup and returned → `failed`. Failed before pickup goes through the end action.
Cancelled with `order_cancelled` leaves the delivery `cancelled`.

**End actions (`endAction`)**

| Case | Action |
|---|---|
| Failed before pickup, this delivery's attempts < 2 | `rebook` (new job, reason `rebook`, the other provider first if connected) |
| Failed before pickup, attempts ≥ 2, mode `own_first` or `manual` | `own_riders` (`courier_release_to_own`), plus a staff notice |
| Failed before pickup, attempts ≥ 2, mode `courier_only` | `staff`: delivery `failed`, `courier_failed`; the board offers Book again or a refund |
| Failed or returned after pickup | `staff`: delivery `failed`, `courier_failed`; the board shows "Remake and send again, or refund" with the provider ref |
| Staff "Use our riders" | `own_riders` after the cancel is confirmed |

**Connection (`courier_connections.status`)**

| From | Event | To |
|---|---|---|
| (none) | connect, and the test passes | active (row + Vault secret written; nothing is written when the test fails) |
| active | the provider answers 401/403 during use, or a re-test fails | failing (`last_error`; failing connections are skipped when quoting) |
| failing | re-test passes | active |
| active, failing | disconnect with no live jobs | row deleted, `integration_secret_drop('courier:<id>')` |
| active, failing | disconnect with live jobs | refused `courier_jobs_active` |

### 2.6 Adapters and stub

`_shared/courier-adapters.ts` exports one interface, with I/O through an injected `fetch`:

```ts
export interface CourierAdapter {
  provider: 'uber_direct' | 'nash' | 'doordash_drive';
  test(): Promise<void>;                                   // authenticated read; throws CourierError
  quote(req: QuoteReq): Promise<ProviderQuote>;            // {feeCents, pickupEta, dropoffEta, expiresAt, externalQuoteId, externalOrderId?}
  book(req: BookReq): Promise<ProviderJob>;                // idempotent on req.jobId
  get(externalId: string): Promise<ProviderJob>;           // poll
  cancel(externalId: string): Promise<{ cancelled: boolean; feeCents: number }>;
}
export class CourierError extends Error { code: 'credentials_rejected' | 'provider_unreachable' | 'no_coverage' | 'refused'; }
export function adapterFor(conn, creds, fetchImpl, nowMs): CourierAdapter;   // stub when conn.environment === 'stub' && COURIER_STUB === '1'
```

- **Uber**: token via `POST https://auth.uber.com/oauth/v2/token`, cached in Vault (`courier:<id>:token`) with `token_expires_at`, and refreshed once on 401. Tip is set at create (D4). `pickup_ready_dt` = `pickup_ready_at`.
- **Nash**: `Authorization: Bearer`, plus `Nash-Org-Id` when given. `externalId = cj_<job_id>` (`q_<quote_id>` for quotes). `deliveryMode` is `scheduled` when the pickup is ≥ 20 min away, else `now`.
- **DoorDash**: JWT from `DOORDASH_DEVELOPER_ID`, `DOORDASH_KEY_ID`, `DOORDASH_SIGNING_SECRET` (function secrets, sandbox keys). `external_delivery_id = cj_<job_id>`. Quote, then accept within 5 min with `tip` and `dropoff_phone_number`.
- **Stub** (`_shared/courier-stub.ts`): fee = 650 + 80 × km (cents). A dropoff line containing `FAIL` refuses the booking. `CANCEL` cancels at assigned. `RETURN` returns after pickup. Status follows minutes since booking: 0–1 searching, 1–3 assigned, 3–5 at_pickup, 5–10 picked_up, 10–14 at_dropoff, then delivered. The location is interpolated between branch and dropoff. The same job id always gives the same result.

### 2.7 Edge functions

All are `Deno.serve`, service-role client, JSON errors `{error: code}`. Browser calls append
`?${FUNCTION_REGION_QUERY}`.

| Function | Auth | Does |
|---|---|---|
| `courier-quote` | user JWT (gateway), or the service-role key (place-order) | Body `{branch_id, lat, lng, address_line, scheduled_for?}`. Gate: `edgeHasFeature(ent,'courier_delivery') && edgeBranchSwitchOn(settings,'courier_delivery')` and mode `courier_only`, else 403 `featureNotEntitledBody`. Rate limit (users only): `check_rate_limit('courier_quote:'+uid, 20, 600)` and `('courier_quote_branch:'+branch, 500, 86400)` → 429. Cache: a `courier_quotes` row for the same branch and `dropoff_key`, under 4 min old and still usable, is returned as is. Otherwise all active connections (DoorDash only when `features.doordash_drive`) quote in parallel, 6 s timeout each; `pickQuote`; insert; return `{courier_quote_id, provider, delivery_fee, eta_min, expires_at}`. Nothing usable → 409 `courier_unavailable`. |
| `courier-action` | user JWT | `connect {provider, environment, creds, terms: true}`: owner of the restaurant (`user_owns_restaurant`), or a platform admin for `stub` and `doordash_drive`. Runs `adapter.test()`; on pass writes the Vault secret and the row (`active`, `last_tested_at`, `label`, `has_webhook`) and returns the row plus the webhook URL. Failures: 422 `credentials_rejected`, 502 `provider_unreachable`, 403 `owner_only`. `retest {connection_id}`. `disconnect {connection_id}` (409 `courier_jobs_active`). `book {delivery_id}` (`delivery.manage`): `courier_claim(id,'staff')` then books inline. `cancel {delivery_id}`: job → `cancel_requested`, cancel inline. `use_own {delivery_id}`: cancel, then `courier_release_to_own`. `rebook {delivery_id}`: cancel if live, then claim `rebook`. |
| `courier-webhook` | none (verify_jwt false); signature per provider | Path `/courier-webhook/{provider}?c=<connection_id>&forceFunctionRegion=us-east-1`. Read the raw body and verify: Uber `verifyUberSignature` with the connection's key; Nash `verifySvix` (5 min tolerance); DoorDash `verifyDoorDashAuth` against `DOORDASH_WEBHOOK_AUTH`. A bad signature → 401, nothing written. Dedupe with an insert into `courier_events` (conflict → 200). Find the job by `(provider, external_id)`. Location events: `shouldWriteLocation`, then update `driver_lat/lng/driver_location_updated_at/current_eta_min` only. Status events: `nextJobStatus` → optimistic update `courier_jobs … where status = <read>` → `deliveryPatchFor` → update `deliveries` → notifications → end action. Delivered with POD: copy the image (≤ 512 KB, jpeg/png/webp) to `branch-assets/courier-pod/<yyyy-mm>/<delivery_id>.<ext>` and set `pod_photo_url`, `pod_uploaded_at`; bigger or failing → keep the provider URL in `courier_jobs.pod_url` only. Always 200 after verifying (the provider must not retry our bugs); errors go to `courier_jobs.last_error`. |
| `courier-worker` | `x-worker-secret` = `COURIER_WORKER_SECRET` (503 `worker_not_configured` when unset, 401 on mismatch) | `{task:'run'}`, budget 40 vendor calls and 50 s: (1) `courier_claim(null,null,10)` → book each: reuse the quote when `quoteUsable` and the provider matches, otherwise quote again and `pickQuote`; `fee_cents` is stored and any rise is absorbed (D3). (2) `cancel_requested` jobs → `cancel`. (3) Jobs with `next_poll_at` due → `get` → the same apply path as the webhook. Next poll in 60 s without a webhook, 3 min with one, 30 s while booking. (4) End actions. Before booking, the entitlement is re-checked; running jobs always finish. `{task:'purge'}`: list `branch-assets/courier-pod/` month folders older than 4 months and remove them through the Storage API. |

Function secrets: `COURIER_WORKER_SECRET`, optional `COURIER_STUB`, and `DOORDASH_DEVELOPER_ID`,
`DOORDASH_KEY_ID`, `DOORDASH_SIGNING_SECRET`, `DOORDASH_WEBHOOK_AUTH` (sandbox). Merchant
credentials never go in env.

`_shared/webhook-verify.ts` (pure, WebCrypto only, also used by POS): `timingSafeEqual`,
`verifyUberSignature(raw, header, key)`, `verifySvix(raw, {id, timestamp, signature}, secret, nowSec)`,
`verifyDoorDashAuth(header, expected)`, `verifySquareSignature(raw, header, key, notificationUrl)`,
`doordashJwt(devId, keyId, secret, nowSec)`.

### 2.8 Place-order lane slot (v12.6, "LANE-CR")

This goes in the single place-order lane, after LANE-CO (v12.5, `wave5-corporate.md` §8). Files:
`supabase/functions/place-order/index.ts`, `CHANGELOG.md`, and
`packages/database/src/queries/orders.ts`. The deploy file list gains `_shared/courier-core.ts`.

Payload adds `courier_quote_id?: string` and `courier_fee_shown?: number` (the dollars the customer
saw). After `quote_delivery` succeeds for a delivery order (the radius and `delivery` entitlement
checks stay):

```ts
const courierOnly = edgeHasFeature(ent, 'courier_delivery') && edgeBranchSwitchOn(settings, 'courier_delivery')
  && courierSettings(settings).mode === 'courier_only';
if (payload.channel === 'delivery' && courierOnly && !staffPlaced) {
  if (payload.payment_method !== 'card') return json(400, { error: 'courier_needs_card' });
  if (!payload.customer_phone) return json(400, { error: 'courier_needs_phone' });
  let q = await readCourierQuote(admin, payload.courier_quote_id);       // one select by id, null if absent
  if (!q || !quoteUsable(q, { branchId, dropoffKey: dropoffKey(lat, lng, line1), now })) {
    q = await requote(branchId, lat, lng, line1, payload.scheduled_for);  // fetch courier-quote with the service key
    if (!q) return json(409, { error: 'courier_unavailable' });
  }
  const o = requoteOutcome(q.id === payload.courier_quote_id ? q.customer_fee_cents : toCents(payload.courier_fee_shown), q.customer_fee_cents);
  if (o.kind === 'changed') return json(409, { error: 'courier_price_changed', delivery_fee: q.customer_fee_cents / 100, courier_quote_id: q.id, eta_min: q.eta_min });
  deliveryFee = o.chargeCents / 100; etaMin = q.eta_min ?? etaMin; courierQuoteId = q.id;
}
// deliveries insert adds { courier_quote_id: courierQuoteId ?? null }
```

The usual path (a valid quote id) adds one primary-key select and no external call. The re-quote
runs only when the quote expired (over 10 min on the checkout page) or the address changed.
Staff-placed delivery orders at a `courier_only` branch keep the own fee and are booked by hand
(the board shows Book courier).

`orders.ts` (`getOrderByNumber`): the `deliveries(…)` embed adds `courier_provider, courier_fleet,
courier_name, courier_vehicle, courier_tracking_url, courier_ref, courier_pickup_eta, pod_photo_url`.

Corporate orders (v12.5 body `corporate`): `courier_needs_card` applies to the employee's card part only; an order
the company pays in full passes and is auto-booked like a card order (`courier_due`, 20261224140000_wave5_close).

CHANGELOG v12.6: courier-only branches charge the courier quote (Q17), refuse cash/transfer and a
missing phone, and add the price-change 409.

### 2.9 Courier report RPC

`public.get_branch_courier_report(p_branch_id, p_from, p_to) returns jsonb`, security definer,
stable. Errors follow `sectionErrorCode`: `private.staff_has_capability(p_branch_id,'reports.view')`
else 42501; null dates → `range_required`; more than 366 days → `range_too_wide`. Days use
`branches.timezone`, as `get_branch_delivery_report` does. Over the jobs created in range:

```json
{ "totals": { "deliveries": 0, "delivered": 0, "failed": 0, "cancelled": 0,
              "customer_paid": 0, "courier_cost": 0, "cancel_fees": 0, "tips": 0, "store_net": 0 },
  "by_provider": [ { "provider": "uber_direct", "delivered": 0, "courier_cost": 0, "avg_minutes": 0 } ] }
```

- `customer_paid` = the sum of `customer_fee_cents` over delivered jobs, one per delivery.
- `courier_cost` = the sum of `fee_cents` over delivered jobs, plus all `cancel_fee_cents`.
- `tips` = the sum of `tip_cents` over delivered jobs (pass-through, not in `store_net`).
- `store_net` = customer_paid − courier_cost.
- `avg_minutes` = booked → delivered.

Values are dollars, numeric(10,2).

### 2.10 Notifications

`supabase/functions/_shared/notify-catalog-couriers.ts` exports `COURIER_CATALOG` (the wave 0
`CatalogEntry` shape):

| Key | Audience | Title / body (en) | CTA | Link |
|---|---|---|---|---|
| `courier_assigned` | customer | "Courier on the way" / "{courier_name} from {provider} is picking up order {order_number}." | view_order | the order page (`order_path`) |
| `courier_failed` | staff | "Courier problem" / "Order {order_number} needs a look on Live deliveries." | open_orders | admin `admin_path` = `/b/<branch>/deliveries` |

Enqueued by the worker or webhook with the service role into `notifications_outbox`:
`courier_assigned` → `recipient_type 'customer'` (the order's customer, as `driver_assigned` does
today); `courier_failed` → `('staff', branch_id, 'in_app')`, to which `notifications_staff_email`
(20261224140000_wave5_close) adds an email to each manager, as to the POS notices. The existing `order_out_for_delivery`
and `order_delivered` fire unchanged through `deliveries_sync_order_status`. Texts in 4 languages:
§5.4.

---

## 3. Couriers: UI (phone and tablet)

### 3.1 Admin, branch settings: "Outside couriers" card (`courier-card.tsx`)

The card goes after `DeliveryModeCard` in `branch-settings.tsx`. It is wrapped in
`LockedFeature feature="courier_delivery"` when the restaurant is not entitled (every store but 3333),
and it is hidden entirely when `delivery` is off. It follows the `delivery-mode-card.tsx` pattern:
`useSettingsPatch`, `ChoiceTiles`, `Card`, `errors.noPermission`/`errors.generic`, `router.refresh()`.

- **Phone** (single column):
  - mode tiles (4, stacked);
  - under `own_first`, a minutes stepper (0–30);
  - "Add to or take off the courier price" (number input with a minus allowed) and "Most a customer pays" (empty = no cap);
  - a live example line using `courierCustomerFee` with a $9.75 sample;
  - "Which courier" select;
  - pickup phone and pickup notes;
  - Save (disabled until a phone is valid when the mode ≠ off).
- **Tablet** (≥ md): the tiles go 2 × 2 and the fee inputs sit side by side.
- **Courier accounts** list below (`courier_connections` read by the page server component, in
  parallel with its other reads): one row per provider with its status ("Connected · tested 2 h ago",
  or red "Not working: …"), Test again, and Disconnect (confirm). A not-connected provider shows
  Connect.
  - Connect opens `courier-connect-sheet.tsx`: a bottom sheet on phone, a right drawer on tablet.
  - The sheet has the provider fields (Uber: customer id, client id, client secret, signing key;
    Nash: API key, org id, signing secret), the webhook URL to paste (copy button), the D9
    placeholder authorization checkbox (required), and "Test and save".
  - Only the owner sees Connect and Disconnect. Others see the list read-only, with "Only the
    restaurant owner can change courier accounts".
  - Platform admins also see "Test courier (stub)" and "DoorDash Drive (demo)" when the env switch
    or platform flag is on.
- Secrets are typed into password inputs, sent once to `courier-action`, and never returned.

### 3.2 Admin, Live deliveries board (`live-ops-view.tsx`, `live-ops-model.ts`)

`LIVE_DELIVERY_SELECT` adds the nine courier columns (no new request; realtime already carries
them). A courier delivery card shows:

- a provider chip ("Uber Direct", "Nash · {fleet}", "DoorDash (demo)");
- the state: "Finding a … courier", "{name} · {vehicle}", "Pickup 12:40";
- "Open tracking" (the provider URL, new tab) and "Ref …".

Actions come from `courierActions(delivery, mode, canManage)` in `live-ops-model.ts`:

| State | Actions |
|---|---|
| no courier, mode `manual`, or own round with no rider, or delivery `failed` before pickup | Book courier (a cash/transfer order shows the "not paid by card" warning in the confirm) |
| booking, searching | Cancel courier, Use our riders (no fee warning: `canCancelFree`) |
| assigned, at_pickup | Cancel courier, Use our riders (confirm with fee warning) |
| failed before pickup (courier_only) | Book again |
| failed or returned after pickup | Text "Remake and send again, or refund", Book again, a link to the order (refund flow) |

The rider buttons (Find rider, Assign) are hidden while `courier_job_id` is set. The database guard
refuses them anyway (`courier_active`). Phone: the actions sit in the card's overflow sheet.
Tablet: they are inline buttons. The component is `courier-actions.tsx`, which calls `courier-action`
with `FUNCTION_REGION_QUERY` and maps its error codes to `couriers.errors.*`.

### 3.3 Kitchen (`kitchen-model.ts`, `kitchen-view.tsx`)

`KITCHEN_ORDER_SELECT`'s `deliveries(…)` adds `courier_provider, courier_name,
courier_pickup_eta, courier_job_id`. On a delivery ticket with a courier, one line in place of the
rider name: "Uber courier in 8 min" (from `courier_pickup_eta`, re-rendered by the board's
existing clock), "Finding courier", or "Courier is here" (status `assigned` with
`courier_pickup_eta` ≤ now). There is no new subscription, since the kitchen already listens to
`deliveries`.

### 3.4 Admin, Reports: "Couriers" section (`section-couriers.tsx`)

One RPC (`get_branch_courier_report`) through `report-queries.ts`, using the `SectionResult`
pattern. KPIs: Deliveries, Customers paid, Courier cost, You paid or kept, Tips passed, Cancel fees,
Failed. A "By company" table follows. The section renders only when `courier_delivery` is on for
the branch (prop from the reports page). Phone: KPIs 2 per row with the table scrolling sideways.
Tablet: 4 per row.

### 3.5 Storefront checkout (`checkout-view.tsx`: CK-3; `courier-quote.ts`: CR3)

- `tenant.branch.settings.courierMode` (from parsed settings, §8) decides. For `courier_only`, the
  350 ms quote effect calls `quoteCourier(branchId, coords, addressLine, scheduledFor)` (new
  `apps/web/src/lib/courier-quote.ts`: `supabase.functions.invoke('courier-quote?' + FUNCTION_REGION_QUERY)`)
  **instead of** `quoteDelivery`. This replaces a round trip; it does not add one.
- The fee row reads "Delivery $8.40 · about 28 min", with "Delivered by Uber" under it. Quoting
  shows "Getting a courier price…".
- `courier_unavailable` → an inline error and Place order disabled for delivery (pickup is still
  possible).
- Payment methods: only card is shown for delivery at a `courier_only` branch, with the note
  "Courier delivery is paid by card".
- Place order sends `courier_quote_id` and `courier_fee_shown`. On 409 `courier_price_changed`:
  update the fee, quote id and ETA, show "The delivery price changed to {fee}. Tap Place order to
  accept." and wait for a second tap. On 409 `courier_unavailable`: the same inline error.
- Phone and tablet use the same layout as today's fee row.

### 3.6 Storefront order tracking (`order-tracking.tsx`: CK-3; the courier card as `courier-status-card.tsx`: CR3)

- `TRACKED_DELIVERY_FIELDS` gains the eight courier columns and `pod_photo_url`.
- The map and driver card show when `driver_id || courier_provider` (today it is `driver_id` only).
- With a courier:
  - title "Delivered by Uber" (fleet name for Nash, "DoorDash" for the demo);
  - "{name} · {vehicle}" once assigned;
  - the live pin from `driver_lat/lng` (existing map code);
  - "Open live tracking" (provider URL, new tab, `rel="noopener noreferrer"`);
  - "Support reference …" when `courier_ref` exists (required for DoorDash);
  - "Finding a courier for your order" while searching.
- After delivery, the POD photo ("Delivery photo") when `pod_photo_url` exists.
- `get_delivery_driver_contact` is not called for couriers.
- Phone: one card under the status. Tablet: beside the map.

---

## 4. POS: data model and migration

### 4.1 Data

- `integrations` (existing) holds one row per branch and provider. `provider` is `square` (later
  `clover`, `toast`). `config` (non-secret):
  - `status`: `pending`, `needs_location`, `active`, `error`
  - `environment`: `production`, `sandbox`, `stub`
  - `merchant_id`, `merchant_name`, `location_id`, `location_name`
  - `state_hash`, `state_expires_at` (OAuth, cleared at callback)
  - `token_expires_at`, `catalog_cursor_at`, `unlinked_count`
  - `order_push` (bool, default false)

  Tokens are in Vault: `pos:<integration_id>:token` (JSON `{access, refresh}`).
- **`public.pos_links`** (new): `id uuid pk`, `integration_id uuid not null → integrations on
  delete cascade`, `branch_id uuid not null → branches on delete cascade`, `external_type text`
  (check in `item`, `variation`, `modifier_list`, `modifier`, `category`, `order`), `external_id
  text not null`, `local_table text` (check in `menu_items`, `modifier_groups`, `modifier_options`,
  `menu_categories`, `orders`), `local_id uuid not null`, `external_version bigint`, `updated_at`.
  Unique `(integration_id, external_type, external_id)`, index `(local_table, local_id)`.
  - A single-variation item links both `item` and `variation` to its `menu_items` row.
  - A multi-variation item links `item` → `menu_items` and each `variation` → an option of its size
    group (`modifier_options`).
- **`sync_jobs`** (existing) is the retry queue. New `kind` values: `pos_catalog_pull`,
  `pos_reconcile`, `pos_order_push`. Statuses as the scaffold uses them: `queued`, `running`,
  `done`, `failed`.

### 4.2 Migration outline `20261224130000_pos_integration.sql` (slice POS0)

```sql
-- 1. integrations: one row per branch and provider; staff read, edge functions write.
do $$ begin
  if exists (select 1 from public.integrations group by branch_id, provider having count(*) > 1) then
    raise exception 'duplicate integrations rows: resolve before this migration';
  end if;
end $$;
create unique index if not exists integrations_branch_provider on public.integrations (branch_id, provider);
drop policy if exists integrations_owner_only on public.integrations;   -- was FOR ALL; no app writes it
create policy integrations_read on public.integrations for select to authenticated
  using (exists (select 1 from public.branches b where b.id = integrations.branch_id
                   and (private.user_owns_restaurant(b.restaurant_id)
                        or private.staff_has_capability(b.id, 'branch.settings'))));

-- 2. pos_links (4.1)
alter table public.pos_links enable row level security;
create policy pos_links_staff_read on public.pos_links for select to authenticated
  using (branch_id in (select private.user_branch_ids()));
grant select on public.pos_links to authenticated;

-- 3. sync_jobs: dedupe and the due index
create unique index if not exists sync_jobs_one_queued on public.sync_jobs (integration_id, kind)
  where status = 'queued' and kind in ('pos_catalog_pull', 'pos_reconcile');
create unique index if not exists sync_jobs_order_push_once on public.sync_jobs ((payload->>'order_id'))
  where kind = 'pos_order_push';
create index if not exists sync_jobs_due on public.sync_jobs (scheduled_for) where status = 'queued';

-- 4. Only if wave 2 did not fold it in (4.3): menu_import_jobs.source_kind accepts 'pos'.
alter table public.menu_import_jobs drop constraint if exists menu_import_jobs_source_kind_check;
alter table public.menu_import_jobs add constraint menu_import_jobs_source_kind_check
  check (source_kind in ('photos','pdf','rows','url','pos'));
-- and import_menu_batch re-created from its then-live body with the 4.3 changes.

-- 5. Order push enqueue, inert while platform_settings.features.pos_order_push is not true (D6).
create or replace function private.tg_orders_pos_push() returns trigger
language plpgsql security definer set search_path = public, private, pg_temp as $$
begin
  if coalesce((select (features->>'pos_order_push')::boolean from public.platform_settings where id = 1), false) is not true
    then return new; end if;
  insert into public.sync_jobs (integration_id, kind, payload)
  select i.id, 'pos_order_push', jsonb_build_object('order_id', new.id)
    from public.integrations i
   where i.branch_id = new.branch_id and i.is_active and i.provider = 'square'
     and coalesce((i.config->>'order_push')::boolean, false)
     and private.branch_feature_on(new.branch_id, 'pos_integration')
  on conflict do nothing;
  return new;
end $$;
create trigger orders_pos_push after update of status on public.orders for each row
  when (new.status = 'confirmed' and old.status is distinct from new.status and not new.awaiting_payment)
  execute function private.tg_orders_pos_push();
revoke all on function private.tg_orders_pos_push() from public, anon, authenticated;

-- 6. Tick every 5 min (posts only when a POS job is due), nightly reconcile and prune.
create or replace function private.pos_tick(p_task text default 'run') returns void
language plpgsql security definer set search_path = public, private, extensions, pg_temp as $$
declare v_url text := private.get_setting('pos_worker_url'); v_secret text := private.get_setting('pos_worker_secret');
begin
  if v_url is null or v_secret is null then return; end if;
  if p_task = 'run' and not exists (select 1 from public.sync_jobs where status = 'queued'
       and scheduled_for <= now() and kind like 'pos\_%') then return; end if;
  perform net.http_post(url := v_url, body := jsonb_build_object('task', p_task),
    headers := jsonb_build_object('content-type','application/json','x-worker-secret', v_secret),
    timeout_milliseconds := 5000);
end $$;
revoke all on function private.pos_tick(text) from public, anon, authenticated;
select cron.schedule('pos-tick', '*/5 * * * *', $$select private.pos_tick('run')$$);
select cron.schedule('pos-reconcile', '47 9 * * *', $$   -- 09:41 is group-orders-purge
  select private.pos_tick('reconcile');
  delete from public.sync_jobs where status in ('done','failed')
     and coalesce(finished_at, created_at) < now() - interval '14 days' $$);
```

### 4.3 Seam with wave 2 AI import (answered by the cross-check)

The POS menu import uses wave 2's review screen and commit. It needs five small additive changes.
**Answer:** not folded into wave 2 (its spec is frozen and AI1/AI3 may already be built). POS0's migration step 4
makes items 1-3 (re-creating `import_menu_batch` from its live body), and slice **POS3** makes items 4-5 in
`ai-import-review.tsx`, `ai-import-model.ts` and `ai-import-model.test.ts` (AI3's files, passed to POS3 for waves 4-5).

1. `menu_import_jobs.source_kind` also accepts `'pos'`.
2. `import_menu_batch` gate: `private.branch_feature_on(branch,'ai_menu_import') or (job.source_kind = 'pos' and private.branch_feature_on(branch,'pos_integration'))`.
3. Plan items may carry `key` (same uniqueness rule as the other keys). The return adds `maps: {categories, groups, options, items}` (plan key → new uuid), built from the jsonb variables it already has.
4. `buildImportPlan` keeps the draft's own keys for categories, groups, options and items when they are present. When groups merge by signature, the first group's key wins.
5. `AiImportReview` accepts `initialDraft`, `jobId` and `source: 'pos'`. It skips the upload and extraction steps, shows the POS banner (`pos.import.banner`), and calls `onCommitted(result)` with the RPC result.

A POS job has no units, so it is never counted by `menu_import_usage` (no AI cost; D10).

### 4.4 Pure core `supabase/functions/_shared/pos-core.ts` (imports nothing)

| Function | Rule |
|---|---|
| `PosAdapter` (type) | `{provider; authorizeUrl(state, scopes); exchangeCode(code); refresh(refreshToken); revoke(token); listLocations(); listCatalog(sinceIso?); pushOrder(order); getOrder(id)}`. Square now; Clover and Toast later (D6). |
| `squareToExtraction(objects, locationId)` | Builds `PosExtraction {categories:[{key:'sq:cat:<id>', name, items:[…]}]}`, where each item has `key 'sq:item:<id>'`, name, description, a price in dollars (the lowest variation), and groups. Several variations become a size group `sq:size:<item>` with options `sq:var:<id>` and `price_delta` = variation − lowest. Modifier lists become groups `sq:list:<id>` (single when `max == 1`; min/max from the list; options `sq:mod:<id>`). Items without a category go under "Square". Deleted objects and items not present at the location are skipped. |
| `soldOutChanges(objects, links, locationId)` | Per linked item: sold out when every linked variation has `location_overrides[location].sold_out`, or tracked inventory ≤ 0. Returns `{menuItemId, soldOut}` and `{optionId, active}` changes only. |
| `catalogChanges(objects, links)` | For linked rows: name, price and option changes (D7), and deleted → `is_active=false`. Unlinked items → the `unlinked` count. |
| `fulfillmentToOrderStatus(state, current, channel)` | RESERVED → preparing (from confirmed); PREPARED → ready (from confirmed/preparing); COMPLETED → completed for pickup/dine-in only; CANCELED → `notice` (no auto-cancel); otherwise null. Never moves an order backwards. |
| `orderToSquare(order, lines, links, locationId)` | Line items use the linked variation (`catalog_object_id`) with the base price overridden to ours, or an ad-hoc name and price. Modifiers go the same way. Delivery and service fees become service charges. Tax is an order-level ad hoc percentage. Fulfillment is PICKUP or DELIVERY with the recipient. Payment is EXTERNAL for Square's computed total; a ±1 cent difference is recorded in `sync_jobs.result`. |
| `retryDelayMin(attempts)` | 1, 5, 15, 60; after 5 attempts → failed |
| `squareScopes(push)` | read scopes, plus the order scopes only when push is on |

Admin `pos-model.ts`: `posExtractionToDraft(extraction, existingCategories, existingItems)` builds a
wave 2 `ReviewDraft` (keys kept, `existingId` by normalized category name, then wave 2's
`findDuplicates`). It also has `posStatusView(integration, failedJobs)`.

### 4.5 Edge functions

| Function | Auth | Does |
|---|---|---|
| `pos-connect` | verify_jwt false; user JWT checked in code for every action except `callback` | `start {branch_id}` (`branch.settings`, `pos_integration` on): upsert `integrations` (pending, `state_hash` = SHA-256 of a random 32-byte state, 15 min expiry), return the Square authorize URL (`SQUARE_APP_ID`, scopes, `state`). `callback` (GET from Square `?code&state`, or `error`): find the pending row by `state_hash`, check expiry, exchange the code (`SQUARE_APP_SECRET`), store the token in Vault, set `needs_location`, read the merchant name, and redirect (302) to `https://admin.favornoms.com/b/<branch>/pos?connected=1` (`ADMIN_BASE_URL` env); failure → `?error=oauth_denied\|oauth_expired`. `locations`: list them. `set_location {location_id}` → active, `is_active` true. `import`: create the `menu_import_jobs` row (`source_kind 'pos'`, `created_by` = caller), pull the catalog, return `{job_id, extraction}`. `link {job_id, maps}`: check the job is `pos`, committed, and on this branch; every uuid in `maps` must belong to the job (`import_job_id`, or an option of a job group); the external id comes from the key prefix itself (`sq:item:`, `sq:var:`, `sq:list:`, `sq:mod:`, `sq:cat:`); upsert `pos_links`; enqueue `pos_catalog_pull` (sets sold-out now). `sync_now`: enqueue `pos_catalog_pull` and kick the worker. `retry {job_id}`: failed → queued, `attempts=0`. `set_push {on}`: refused while the platform switch is off. `disconnect`: revoke at Square (best effort), `integration_secret_drop('pos:<id>')`, delete the row (links cascade). |
| `pos-webhook` | verify_jwt false; `verifySquareSignature(raw, header, SQUARE_WEBHOOK_SIGNATURE_KEY, SQUARE_WEBHOOK_URL)` | Event `merchant_id` → active integrations of that merchant. `catalog.version.updated` → enqueue `pos_catalog_pull` (deduped by index) and kick the worker (fire and forget). `inventory.count.updated` → `soldOutChanges` inline from `pos_links` (no Square call). `order.fulfillment.updated` → enqueue a status apply when push is on. `oauth.authorization.revoked` → `error`, `is_active` false, `pos_sync_failed`. Always 200 after verifying. |
| `integration-sync` (rewritten) | `x-worker-secret` = `POS_WORKER_SECRET` (503/401 as couriers) | `{task:'run'}`: first re-queue `running` jobs older than 10 min, then take up to 20 due jobs (the scaffold's query and entitlement cache, kept). Per kind: `pos_catalog_pull` (search since `catalog_cursor_at` → `catalogChanges` + `soldOutChanges` → direct updates as service role → cursor), `pos_reconcile` (full list, the same diff, token refresh when < 7 days left), `pos_order_push` (only while the platform switch is on; `orderToSquare` → `pos_links` order row). Failure: `retryDelayMin`, then failed + `pos_sync_failed` (at most one per integration per day). `{task:'reconcile'}`: enqueue `pos_reconcile` for every active integration whose branch still has the feature. The old non-POS provider switch stays as a no-op for other kinds. |

Function secrets: `SQUARE_APP_ID`, `SQUARE_APP_SECRET`, `SQUARE_ENV` (`sandbox` until the owner says
otherwise), `SQUARE_WEBHOOK_SIGNATURE_KEY`, `SQUARE_WEBHOOK_URL` (exactly as registered, including
`?forceFunctionRegion=us-east-1`), `POS_WORKER_SECRET`, `ADMIN_BASE_URL`, and optional `POS_STUB`.
**Stub** (`_shared/pos-stub.ts`): OAuth skips straight to a callback with a fake token; one location
"Demo Location"; a fixed catalog of 8 items (2 with sizes, 1 "Add-ons" list) in which
"Mango Sticky Rice" is always sold out; `pushOrder` returns `stub_<order_id>`.

`_shared/notify-catalog-pos.ts` exports `POS_CATALOG`: `pos_sync_failed` (staff) "POS sync
problem" / "{provider} needs a look on the POS page.", CTA generic, link admin
`/b/<branch>/pos`.

### 4.6 State machines

**Integration (`integrations.config.status`)**

| From | Event | To |
|---|---|---|
| (none) | start | pending (`is_active` false) |
| pending | callback, valid state, code exchanged | needs_location |
| pending | denied, expired or wrong state | row deleted |
| needs_location | location chosen | active (`is_active` true) |
| active | refresh fails, or `oauth.authorization.revoked` | error (`is_active` false), `pos_sync_failed` |
| error | start again | pending → … (same row) |
| any | disconnect | row deleted (links cascade, secret dropped) |

**Sync job (`sync_jobs.status`)**

| From | Event | To |
|---|---|---|
| (none) | webhook, sync now, link, reconcile, order push | queued |
| queued | worker takes it | running (`attempts`+1) |
| running | ok | done (`result`) |
| running | error, attempts < 5 | queued, `scheduled_for = now + retryDelayMin` |
| running | error, attempts = 5 | failed, `pos_sync_failed` |
| running | older than 10 min (worker died) | queued |
| failed | staff Retry | queued, `attempts = 0` |

**Order push (only while `pos_order_push` is on and `config.order_push` is true)**: order confirmed
and paid → job queued → done with a `pos_links(order)` row. Then Square fulfillment states follow
`fulfillmentToOrderStatus`. A cancel in Square only alerts staff, since refunds stay in FavorNoms.

### 4.7 POS UI (phone and tablet)

**Page `/b/[branchId]/pos`** (`page.tsx` server component + `pos-view.tsx`):

- Capability `branch.settings`; `LockedFeature feature="pos_integration"` when not entitled.
- When `pos_integration_enabled` is off, a switch card turns it on (`patch_branch_settings`), the same
  as the other opt-ins.
- Sections:
  - **Square**:
    - Not connected: "Connect Square".
    - Connected: "Connected to {merchant}".
    - `needs_location`: a select plus "Use this location".
    - Active:
      - "{count} items linked", "Last sync …", Sync now.
      - "Import menu from Square" (with "{n} new items in Square" when `unlinked_count` > 0).
      - A "Send paid orders to Square" switch, disabled with the waiting note while the platform
        switch is off.
      - Disconnect (confirm).
  - **Problems**: failed `sync_jobs` with kind label, time, `last_error` and Retry.
  - **Clover and Toast**: an info line only.
- Import: the action returns the extraction. The view builds the draft (`posExtractionToDraft`) and
  renders wave 2's `AiImportReview` inline with `initialDraft`, `jobId` and `source='pos'`. On commit,
  it calls `link` with `result.maps`, then shows the wave 2 done screen.
- Phone: sections are stacked cards, and the review uses wave 2's phone layout. Tablet: Square and
  Problems sit side by side above the review.
- Reads: the integrations row, failed jobs, and the links count, in parallel in the server
  component (not a hot path).

**Sidebar**: `{ href: `${base}/pos`, label: t('nav.pos'), icon: Plug, feature: 'pos_integration',
capability: 'branch.settings' }` in the settings group.

**Platform settings** (`/platform/settings`): `FeatureFlags` gains `posOrderPush` (`pos_order_push`,
default false) and `doordashDrive` (`doordash_drive`, default false), parsed and serialized so that
saving the page never drops them. Two more checkboxes go in the existing flags card.

---

## 5. i18n keys (en / es / vi / th)

New namespaces: admin `couriers`, admin `pos`, web `courier`. Registry step R5-1 registers them in
`scripts/i18n/namespaces.json` (then `node scripts/i18n/scaffold.mjs` regenerates both `messages.ts`) and
`sections.ts` (`couriers` and `pos` in `BACKOFFICE_NAMESPACES`; `couriers` also in `KITCHEN_NAMESPACES` for the
ticket line). `{x}` placeholders are ICU.

### 5.1 Admin `couriers`

| Key | en | es | vi | th |
|---|---|---|---|---|
| card.title | Outside couriers | Repartidores externos | Tài xế bên ngoài | ไรเดอร์ภายนอก |
| card.hint | Book Uber Direct or Nash couriers for delivery orders. Your own account pays them. | Reserva repartidores de Uber Direct o Nash para pedidos a domicilio. Tu propia cuenta los paga. | Đặt tài xế Uber Direct hoặc Nash cho đơn giao hàng. Tài khoản của quán trả tiền. | เรียกไรเดอร์ Uber Direct หรือ Nash ให้ออเดอร์จัดส่ง บัญชีของร้านเป็นผู้จ่าย |
| mode.off | Off | Desactivado | Tắt | ปิด |
| mode.own_first | Own riders first | Primero mis repartidores | Ưu tiên tài xế của quán | ไรเดอร์ของร้านก่อน |
| mode.own_firstHint | If no rider accepts within {minutes} min, a courier is booked. | Si ningún repartidor acepta en {minutes} min, se reserva uno externo. | Nếu không tài xế nào nhận trong {minutes} phút, hệ thống đặt tài xế bên ngoài. | ถ้าไม่มีไรเดอร์รับงานใน {minutes} นาที ระบบจะเรียกไรเดอร์ภายนอก |
| mode.courier_only | Couriers only | Solo repartidores externos | Chỉ tài xế bên ngoài | ใช้ไรเดอร์ภายนอกเท่านั้น |
| mode.courier_onlyHint | Customers pay the courier's real price at checkout. Card only. | El cliente paga el precio real del repartidor al pagar. Solo tarjeta. | Khách trả đúng giá của tài xế khi thanh toán. Chỉ nhận thẻ. | ลูกค้าจ่ายค่าส่งตามราคาจริงตอนชำระเงิน รับเฉพาะบัตร |
| mode.manual | Staff book by hand | El personal reserva a mano | Nhân viên tự đặt | พนักงานเรียกเอง |
| mode.manualHint | A Book courier button appears on Live deliveries. | Aparece el botón Reservar repartidor en Entregas en vivo. | Nút Đặt tài xế xuất hiện ở Giao hàng trực tiếp. | ปุ่มเรียกไรเดอร์ภายนอกจะอยู่ในหน้าการจัดส่งสด |
| fallback.label | Wait for own riders (minutes) | Esperar a mis repartidores (minutos) | Chờ tài xế của quán (phút) | รอไรเดอร์ของร้าน (นาที) |
| fee.adjustLabel | Add to or take off the courier price ($) | Sumar o restar al precio del repartidor ($) | Cộng hoặc trừ vào giá tài xế ($) | บวกหรือลดจากราคาไรเดอร์ ($) |
| fee.adjustHint | Use a minus sign to pay part of the fee for the customer. | Usa un signo menos para pagar parte del envío por el cliente. | Dùng dấu trừ để quán trả bớt phí cho khách. | ใส่เครื่องหมายลบถ้าร้านช่วยจ่ายค่าส่งบางส่วน |
| fee.capLabel | Most a customer pays ($, empty = no limit) | Máximo que paga el cliente ($, vacío = sin límite) | Khách trả tối đa ($, để trống = không giới hạn) | ลูกค้าจ่ายสูงสุด ($ เว้นว่าง = ไม่จำกัด) |
| fee.example | Courier price {price} → customer pays {customer}, you pay {store}. | Precio del repartidor {price} → el cliente paga {customer}, tú pagas {store}. | Giá tài xế {price} → khách trả {customer}, quán trả {store}. | ราคาไรเดอร์ {price} → ลูกค้าจ่าย {customer} ร้านจ่าย {store} |
| provider.label | Which courier | Qué repartidor | Đơn vị nào | เลือกบริษัท |
| provider.cheapest | Cheapest that is on time | El más barato que llega a tiempo | Rẻ nhất mà kịp giờ | ถูกที่สุดที่ทันเวลา |
| provider.uber_direct | Uber Direct | Uber Direct | Uber Direct | Uber Direct |
| provider.nash | Nash | Nash | Nash | Nash |
| provider.doordash_drive | DoorDash Drive (demo) | DoorDash Drive (demo) | DoorDash Drive (thử nghiệm) | DoorDash Drive (ทดลอง) |
| provider.stub | Test courier | Repartidor de prueba | Tài xế thử nghiệm | ไรเดอร์ทดสอบ |
| pickup.phone | Pickup phone for couriers | Teléfono de recogida para repartidores | Số điện thoại lấy hàng cho tài xế | เบอร์โทรจุดรับของสำหรับไรเดอร์ |
| pickup.phoneHint | With country code, e.g. +1 555 123 4567. Required. | Con código de país, p. ej. +1 555 123 4567. Obligatorio. | Kèm mã quốc gia, ví dụ +1 555 123 4567. Bắt buộc. | ใส่รหัสประเทศ เช่น +1 555 123 4567 จำเป็นต้องกรอก |
| pickup.notes | Pickup notes for couriers | Notas de recogida para repartidores | Ghi chú lấy hàng cho tài xế | หมายเหตุจุดรับของสำหรับไรเดอร์ |
| connections.title | Courier accounts | Cuentas de repartidores | Tài khoản giao hàng | บัญชีบริษัทขนส่ง |
| connections.hint | Shared by every branch of {restaurant}. Only the owner can connect one. | Se comparten entre todas las sucursales de {restaurant}. Solo el dueño puede conectarlas. | Dùng chung cho mọi chi nhánh của {restaurant}. Chỉ chủ quán mới kết nối được. | ทุกสาขาของ {restaurant} ใช้ร่วมกัน เฉพาะเจ้าของร้านเชื่อมต่อได้ |
| connections.connect | Connect | Conectar | Kết nối | เชื่อมต่อ |
| connections.connected | Connected · tested {when} | Conectada · probada {when} | Đã kết nối · kiểm tra {when} | เชื่อมต่อแล้ว · ทดสอบเมื่อ {when} |
| connections.failing | Not working: {error} | No funciona: {error} | Không hoạt động: {error} | ใช้งานไม่ได้: {error} |
| connections.retest | Test again | Probar de nuevo | Kiểm tra lại | ทดสอบอีกครั้ง |
| connections.disconnect | Disconnect | Desconectar | Ngắt kết nối | ยกเลิกการเชื่อมต่อ |
| connections.disconnectConfirm | Disconnect {provider}? | ¿Desconectar {provider}? | Ngắt kết nối {provider}? | ยกเลิกการเชื่อมต่อ {provider} ไหม |
| connect.title | Connect {provider} | Conectar {provider} | Kết nối {provider} | เชื่อมต่อ {provider} |
| connect.customerId | Customer ID | ID de cliente | Mã khách hàng | Customer ID |
| connect.clientId | Client ID | ID de cliente de la app | Client ID | Client ID |
| connect.clientSecret | Client secret | Secreto de la app | Client secret | Client secret |
| connect.apiKey | API key | Clave de API | Khóa API | API key |
| connect.orgId | Organization ID (optional) | ID de organización (opcional) | Mã tổ chức (không bắt buộc) | Organization ID (ไม่บังคับ) |
| connect.webhookSecret | Webhook signing key (optional) | Clave de firma del webhook (opcional) | Khóa ký webhook (không bắt buộc) | Webhook signing key (ไม่บังคับ) |
| connect.webhookUrl | Paste this webhook address in your {provider} dashboard: | Pega esta dirección de webhook en tu panel de {provider}: | Dán địa chỉ webhook này vào trang quản lý {provider}: | วางที่อยู่ webhook นี้ในหน้าจัดการ {provider} |
| connect.copy | Copy | Copiar | Sao chép | คัดลอก |
| connect.terms | I authorize FavorNoms to request deliveries with my {provider} account, and my account pays for them. (Placeholder terms) | Autorizo a FavorNoms a pedir entregas con mi cuenta de {provider}, y mi cuenta las paga. (Términos provisionales) | Tôi cho phép FavorNoms đặt giao hàng bằng tài khoản {provider} của tôi, và tài khoản của tôi trả phí. (Điều khoản tạm) | ฉันอนุญาตให้ FavorNoms เรียกการจัดส่งด้วยบัญชี {provider} ของฉัน และบัญชีของฉันเป็นผู้จ่าย (ข้อความชั่วคราว) |
| connect.testAndSave | Test and save | Probar y guardar | Kiểm tra và lưu | ทดสอบและบันทึก |
| connect.testing | Testing… | Probando… | Đang kiểm tra… | กำลังทดสอบ… |
| errors.credentials_rejected | {provider} did not accept these details. Check them and try again. | {provider} no aceptó estos datos. Revísalos e inténtalo de nuevo. | {provider} không chấp nhận thông tin này. Kiểm tra rồi thử lại. | {provider} ไม่ยอมรับข้อมูลนี้ ตรวจสอบแล้วลองใหม่ |
| errors.provider_unreachable | Couldn't reach {provider}. Try again in a minute. | No se pudo contactar con {provider}. Inténtalo en un minuto. | Không kết nối được {provider}. Thử lại sau một phút. | ติดต่อ {provider} ไม่ได้ ลองใหม่ในอีกหนึ่งนาที |
| errors.owner_only | Only the restaurant owner can change courier accounts. | Solo el dueño puede cambiar las cuentas de repartidores. | Chỉ chủ quán mới đổi được tài khoản giao hàng. | เฉพาะเจ้าของร้านเปลี่ยนบัญชีบริษัทขนส่งได้ |
| errors.phone_required | Add a pickup phone first. | Agrega primero un teléfono de recogida. | Hãy thêm số điện thoại lấy hàng trước. | ใส่เบอร์โทรจุดรับของก่อน |
| errors.no_connection | Connect a courier account first. | Conecta primero una cuenta de repartidores. | Hãy kết nối tài khoản giao hàng trước. | เชื่อมต่อบัญชีบริษัทขนส่งก่อน |
| errors.courier_unavailable | No courier can take this delivery right now. | Ningún repartidor puede tomar esta entrega ahora. | Hiện không có tài xế nhận chuyến này. | ตอนนี้ไม่มีไรเดอร์รับงานนี้ |
| errors.rider_assigned | A rider already has this delivery. | Un repartidor ya tiene esta entrega. | Đã có tài xế nhận chuyến này. | มีไรเดอร์รับงานนี้แล้ว |
| errors.courier_active | A courier is already booked for this delivery. | Ya hay un repartidor reservado para esta entrega. | Chuyến này đã đặt tài xế. | งานนี้เรียกไรเดอร์ภายนอกไว้แล้ว |
| errors.courier_jobs_active | Couriers are still on deliveries for this account. Try again when they finish. | Aún hay repartidores en entregas con esta cuenta. Inténtalo cuando terminen. | Vẫn còn chuyến đang giao bằng tài khoản này. Thử lại khi xong. | ยังมีไรเดอร์กำลังส่งงานด้วยบัญชีนี้ ลองใหม่เมื่อส่งเสร็จ |
| board.searching | Finding a {provider} courier | Buscando repartidor de {provider} | Đang tìm tài xế {provider} | กำลังหาไรเดอร์ {provider} |
| board.courier | {name} · {vehicle} | {name} · {vehicle} | {name} · {vehicle} | {name} · {vehicle} |
| board.pickupEta | Pickup {time} | Recogida {time} | Lấy hàng {time} | รับของ {time} |
| board.book | Book courier | Reservar repartidor | Đặt tài xế | เรียกไรเดอร์ภายนอก |
| board.cancel | Cancel courier | Cancelar repartidor | Hủy tài xế | ยกเลิกไรเดอร์ภายนอก |
| board.cancelConfirm | Cancel the courier? {provider} may charge a cancel fee now that a courier is on the way. | ¿Cancelar el repartidor? {provider} puede cobrar una tarifa porque ya va en camino. | Hủy tài xế? {provider} có thể tính phí hủy vì tài xế đang đến. | ยกเลิกไรเดอร์ไหม {provider} อาจเก็บค่ายกเลิกเพราะไรเดอร์กำลังมา |
| board.rebook | Book again | Reservar otra vez | Đặt lại | เรียกใหม่ |
| board.useOwn | Use our riders | Usar nuestros repartidores | Dùng tài xế của quán | ใช้ไรเดอร์ของร้าน |
| board.track | Open tracking | Abrir seguimiento | Mở theo dõi | เปิดติดตาม |
| board.ref | Ref {ref} | Ref. {ref} | Mã {ref} | รหัส {ref} |
| board.failed | The courier could not finish this delivery. | El repartidor no pudo terminar esta entrega. | Tài xế không hoàn tất được chuyến này. | ไรเดอร์ส่งงานนี้ไม่สำเร็จ |
| board.failedAfterPickup | The food was picked up. Remake and send again, or refund the customer. | La comida ya se recogió. Rehazla y envíala otra vez, o reembolsa al cliente. | Món đã được lấy. Làm lại và giao lại, hoặc hoàn tiền cho khách. | อาหารถูกรับไปแล้ว ทำใหม่แล้วส่งอีกครั้ง หรือคืนเงินลูกค้า |
| board.notCardPaid | This order is not paid by card. The courier will not collect money. | Este pedido no está pagado con tarjeta. El repartidor no cobra. | Đơn này không trả bằng thẻ. Tài xế sẽ không thu tiền. | ออเดอร์นี้ไม่ได้จ่ายด้วยบัตร ไรเดอร์ภายนอกจะไม่เก็บเงิน |
| kitchen.arriving | {provider} courier in {minutes} min | Repartidor de {provider} en {minutes} min | Tài xế {provider} đến sau {minutes} phút | ไรเดอร์ {provider} จะถึงใน {minutes} นาที |
| kitchen.searching | Finding courier | Buscando repartidor | Đang tìm tài xế | กำลังหาไรเดอร์ |
| kitchen.here | Courier is here | El repartidor llegó | Tài xế đã đến | ไรเดอร์มาถึงแล้ว |
| report.title | Couriers | Repartidores externos | Tài xế bên ngoài | ไรเดอร์ภายนอก |
| report.deliveries | Deliveries | Entregas | Chuyến giao | งานจัดส่ง |
| report.customerPaid | Customers paid | Pagaron los clientes | Khách đã trả | ลูกค้าจ่าย |
| report.courierCost | Courier cost | Costo de repartidores | Chi phí tài xế | ค่าไรเดอร์ |
| report.storeNet | You paid (−) or kept (+) | Pagaste (−) o te quedaste (+) | Quán trả (−) hoặc giữ (+) | ร้านจ่าย (−) หรือได้ (+) |
| report.tips | Tips passed to couriers | Propinas para repartidores | Tiền boa chuyển cho tài xế | ทิปที่ส่งให้ไรเดอร์ |
| report.cancelFees | Cancel fees | Tarifas de cancelación | Phí hủy | ค่ายกเลิก |
| report.failed | Failed or returned | Fallidas o devueltas | Thất bại hoặc trả lại | ส่งไม่สำเร็จหรือตีกลับ |
| report.byProvider | By company | Por empresa | Theo đơn vị | แยกตามบริษัท |
| report.avgMinutes | Average minutes | Minutos promedio | Số phút trung bình | นาทีเฉลี่ย |

### 5.2 Admin `pos`

| Key | en | es | vi | th |
|---|---|---|---|---|
| page.title | POS | POS | POS | ระบบ POS |
| page.hint | Bring your menu, prices, options and sold-out status from your POS. | Trae tu menú, precios, opciones y agotados desde tu POS. | Lấy thực đơn, giá, tùy chọn và tình trạng hết hàng từ POS. | ดึงเมนู ราคา ตัวเลือก และสถานะของหมดจาก POS ของร้าน |
| enable.label | Use a POS at this branch | Usar un POS en esta sucursal | Dùng POS ở chi nhánh này | ใช้ POS ที่สาขานี้ |
| square.connect | Connect Square | Conectar Square | Kết nối Square | เชื่อมต่อ Square |
| square.connected | Connected to {merchant} | Conectado a {merchant} | Đã kết nối {merchant} | เชื่อมต่อกับ {merchant} แล้ว |
| location.label | Square location for this branch | Ubicación de Square para esta sucursal | Địa điểm Square cho chi nhánh này | สาขาใน Square ที่ตรงกับสาขานี้ |
| location.save | Use this location | Usar esta ubicación | Dùng địa điểm này | ใช้สาขานี้ |
| import.button | Import menu from Square | Importar menú de Square | Nhập thực đơn từ Square | นำเข้าเมนูจาก Square |
| import.newItems | {count, plural, one {# new item in Square} other {# new items in Square}} | {count, plural, one {# plato nuevo en Square} other {# platos nuevos en Square}} | {count} món mới trong Square | มีรายการใหม่ใน Square {count} รายการ |
| import.banner | From Square. Names, prices, options and sold-out will keep following Square. | De Square. Nombres, precios, opciones y agotados seguirán a Square. | Từ Square. Tên, giá, tùy chọn và hết hàng sẽ luôn theo Square. | มาจาก Square ชื่อ ราคา ตัวเลือก และสถานะของหมดจะอัปเดตตาม Square เสมอ |
| sync.now | Sync now | Sincronizar ahora | Đồng bộ ngay | ซิงก์ตอนนี้ |
| sync.last | Last sync {when} | Última sincronización {when} | Lần đồng bộ cuối {when} | ซิงก์ล่าสุด {when} |
| sync.linked | {count} items linked | {count} platos vinculados | {count} món đã liên kết | เชื่อมแล้ว {count} รายการ |
| jobs.title | Problems | Problemas | Sự cố | ปัญหา |
| jobs.retry | Retry | Reintentar | Thử lại | ลองใหม่ |
| jobs.kind.pos_catalog_pull | Menu update | Actualización del menú | Cập nhật thực đơn | อัปเดตเมนู |
| jobs.kind.pos_reconcile | Nightly check | Revisión nocturna | Kiểm tra hằng đêm | ตรวจทุกคืน |
| jobs.kind.pos_order_push | Send order | Enviar pedido | Gửi đơn | ส่งออเดอร์ |
| push.label | Send paid orders to Square | Enviar pedidos pagados a Square | Gửi đơn đã thanh toán sang Square | ส่งออเดอร์ที่จ่ายแล้วเข้า Square |
| push.waiting | Off until FavorNoms confirms who pays Square's 1% order fee. | Desactivado hasta que FavorNoms confirme quién paga la tarifa del 1% de Square. | Tắt cho đến khi FavorNoms xác nhận ai trả phí 1% của Square. | ปิดไว้จนกว่า FavorNoms จะยืนยันว่าใครจ่ายค่าธรรมเนียม 1% ของ Square |
| others.title | Clover and Toast | Clover y Toast | Clover và Toast | Clover และ Toast |
| others.hint | Coming after Clover and Toast approve FavorNoms. | Llegarán cuando Clover y Toast aprueben FavorNoms. | Sẽ có sau khi Clover và Toast duyệt FavorNoms. | จะเปิดใช้หลัง Clover และ Toast อนุมัติ FavorNoms |
| disconnect | Disconnect Square | Desconectar Square | Ngắt kết nối Square | ยกเลิกการเชื่อมต่อ Square |
| disconnectConfirm | Disconnect Square? Dishes stay on your menu but stop following Square. | ¿Desconectar Square? Los platos siguen en tu menú pero dejan de seguir a Square. | Ngắt Square? Món vẫn còn trên thực đơn nhưng không còn theo Square. | ยกเลิก Square ไหม เมนูยังอยู่ แต่จะไม่อัปเดตตาม Square อีก |
| errors.oauth_denied | The Square connection was cancelled. | Se canceló la conexión con Square. | Đã hủy kết nối Square. | การเชื่อมต่อ Square ถูกยกเลิก |
| errors.oauth_expired | That link expired. Start again. | Ese enlace caducó. Empieza de nuevo. | Liên kết đã hết hạn. Hãy bắt đầu lại. | ลิงก์หมดอายุ เริ่มใหม่อีกครั้ง |
| errors.token_revoked | Square access was removed. Connect again. | Se quitó el acceso a Square. Conéctalo otra vez. | Quyền truy cập Square đã bị gỡ. Hãy kết nối lại. | สิทธิ์เข้าถึง Square ถูกถอน เชื่อมต่อใหม่ |
| errors.square_unreachable | Couldn't reach Square. We'll retry. | No se pudo contactar con Square. Lo reintentaremos. | Không kết nối được Square. Hệ thống sẽ thử lại. | ติดต่อ Square ไม่ได้ ระบบจะลองใหม่ |
| errors.no_location | Pick a Square location first. | Elige primero una ubicación de Square. | Hãy chọn địa điểm Square trước. | เลือกสาขาใน Square ก่อน |
| errors.push_not_available | Sending orders to Square is not available yet. | Enviar pedidos a Square aún no está disponible. | Chưa thể gửi đơn sang Square. | ยังส่งออเดอร์เข้า Square ไม่ได้ |

### 5.3 Web `courier`

| Key | en | es | vi | th |
|---|---|---|---|---|
| checkout.deliveredBy | Delivered by {provider} | Entregado por {provider} | Giao bởi {provider} | จัดส่งโดย {provider} |
| checkout.fee | Delivery {fee} · about {minutes} min | Envío {fee} · unos {minutes} min | Phí giao {fee} · khoảng {minutes} phút | ค่าส่ง {fee} · ประมาณ {minutes} นาที |
| checkout.quoting | Getting a courier price… | Consultando el precio del repartidor… | Đang lấy giá giao hàng… | กำลังเช็กราคาค่าส่ง… |
| checkout.unavailable | No courier can deliver here right now. Try pickup or another address. | Ningún repartidor puede entregar aquí ahora. Prueba recoger o con otra dirección. | Hiện không có tài xế giao tới đây. Hãy chọn tự đến lấy hoặc địa chỉ khác. | ตอนนี้ไม่มีไรเดอร์ส่งถึงที่นี่ ลองรับเองหรือใช้ที่อยู่อื่น |
| checkout.cardOnly | Courier delivery is paid by card. | La entrega con repartidor se paga con tarjeta. | Giao bằng tài xế bên ngoài chỉ trả bằng thẻ. | การจัดส่งโดยไรเดอร์ภายนอกชำระด้วยบัตรเท่านั้น |
| checkout.priceChanged | The delivery price changed to {fee}. Tap Place order to accept. | El precio del envío cambió a {fee}. Toca Realizar pedido para aceptarlo. | Phí giao đã đổi thành {fee}. Nhấn Đặt hàng để đồng ý. | ค่าส่งเปลี่ยนเป็น {fee} แตะสั่งอาหารเพื่อยืนยัน |
| checkout.phoneRequired | Add a phone number so the courier can reach you. | Agrega un teléfono para que el repartidor pueda contactarte. | Thêm số điện thoại để tài xế liên lạc với bạn. | ใส่เบอร์โทรเพื่อให้ไรเดอร์ติดต่อคุณได้ |
| tracking.deliveredBy | Delivered by {provider} | Entregado por {provider} | Giao bởi {provider} | จัดส่งโดย {provider} |
| tracking.courier | {name} · {vehicle} | {name} · {vehicle} | {name} · {vehicle} | {name} · {vehicle} |
| tracking.searching | Finding a courier for your order | Buscando un repartidor para tu pedido | Đang tìm tài xế cho đơn của bạn | กำลังหาไรเดอร์ให้ออเดอร์ของคุณ |
| tracking.openLive | Open live tracking | Abrir seguimiento en vivo | Mở theo dõi trực tiếp | เปิดติดตามสด |
| tracking.support | Support reference {ref} | Referencia de soporte {ref} | Mã hỗ trợ {ref} | รหัสอ้างอิงสำหรับติดต่อ {ref} |
| tracking.proof | Delivery photo | Foto de entrega | Ảnh giao hàng | รูปยืนยันการส่ง |
| provider.uber_direct | Uber | Uber | Uber | Uber |
| provider.doordash_drive | DoorDash | DoorDash | DoorDash | DoorDash |
| provider.partner | a delivery partner | un socio de entrega | đối tác giao hàng | พาร์ทเนอร์จัดส่ง |

### 5.4 Other keys

| Key (file) | en | es | vi | th |
|---|---|---|---|---|
| nav.pos (admin `shell`) | POS | POS | POS | ระบบ POS |
| settings.flags.posOrderPush (admin `platformBilling`) | Send orders to POS (Square) | Enviar pedidos al POS (Square) | Gửi đơn sang POS (Square) | ส่งออเดอร์เข้า POS (Square) |
| settings.flags.doordashDrive (admin `platformBilling`) | DoorDash Drive demo (sandbox) | Demo de DoorDash Drive (sandbox) | DoorDash Drive thử nghiệm (sandbox) | DoorDash Drive ทดลอง (sandbox) |
| courier_assigned.title (catalog) | Courier on the way | Repartidor en camino | Tài xế đang đến | ไรเดอร์กำลังมา |
| courier_assigned.body | {courier_name} from {provider} is picking up order {order_number}. | {courier_name} de {provider} recogerá el pedido {order_number}. | {courier_name} của {provider} đang đến lấy đơn {order_number}. | {courier_name} จาก {provider} กำลังไปรับออเดอร์ {order_number} |
| courier_failed.title | Courier problem | Problema con el repartidor | Sự cố tài xế | ไรเดอร์ภายนอกมีปัญหา |
| courier_failed.body | Order {order_number} needs a look on Live deliveries. | El pedido {order_number} necesita revisión en Entregas en vivo. | Đơn {order_number} cần xem lại ở Giao hàng trực tiếp. | ออเดอร์ {order_number} ต้องตรวจในหน้าการจัดส่งสด |
| pos_sync_failed.title | POS sync problem | Problema de sincronización del POS | Lỗi đồng bộ POS | ซิงก์ POS มีปัญหา |
| pos_sync_failed.body | {provider} needs a look on the POS page. | {provider} necesita revisión en la página POS. | {provider} cần xem lại ở trang POS. | {provider} ต้องตรวจในหน้า POS |

---

## 6. Speed, caps and the free tier

| Rule | How this wave keeps it |
|---|---|
| No new browser round trips on hot paths | Checkout: `courier-quote` **replaces** the `quote_delivery` RPC call on `courier_only` branches only. Menu, item sheet, till: untouched. Kitchen and board: columns added to existing selects and realtime. Tracking: columns added to the existing select. place-order: one extra primary-key select, plus an external re-quote only when the quote expired. |
| Browser edge calls append `FUNCTION_REGION_QUERY` | `courier-quote`, `courier-action`, `pos-connect`. Cron and webhook URLs carry `?forceFunctionRegion=us-east-1`. |
| No `getUser()` in middleware | No middleware change. |
| Heavy reports in SQL, one RPC per screen | `get_branch_courier_report` is one RPC for its section. |
| Realtime only where needed | No new channel. Courier location writes are throttled to one per 30 s / 30 m per delivery. |

| Cap (all included in the $49 plan) | Value |
|---|---|
| Courier quotes | 20 per customer per 10 min, 500 per branch per day, 4 min cache per address |
| Automatic re-books | 1 per delivery; staff can always book again |
| Worker runs | posts only when work is due; ≤ 40 vendor calls and 50 s per run |
| POS catalog pulls | one queued per integration at a time; reconcile once a day |
| POS imports | uncapped (no AI cost, not counted in the AI import cap) |
| Storage | POD copies ≤ 512 KB each, removed after about 4 months |
| Rows | quotes 1 day, webhook dedupe 30 days, `sync_jobs` 14 days; no location history |

Rough growth: 1,000 courier deliveries a month ≈ 1 MB of rows and ≤ 0.5 GB of POD storage at the
worst case (512 KB each, usually ~100 KB). Edge invocations: about one worker run per minute while
any courier job is live, plus webhooks. Well within the free 500k a month.

---

## 7. Edge cases

1. **Entitlement lapses mid-delivery.** New bookings and quotes stop. Live jobs are still polled, cancelled and finished (the "row exists" rule).
2. **Courier-only branch, cash or transfer order** (staff till, catering, meal plan): not auto-booked (`courier_due` needs a completed card payment, a company that pays all of it, or a total of 0 that is not a meal plan's). The board shows Book courier with the "not paid by card" warning.
3. **place-order on a courier-only branch without a quote id** (old tab, or the address changed): re-quote; a price rise over $1 → 409 `courier_price_changed`; ≤ $1 absorbed; lower → charged lower.
4. **Quote expired between checkout and booking:** the worker quotes again and books. The customer paid the checkout fee, and the store absorbs any rise (D3), visible in the report's `store_net`.
5. **No provider quotes (out of coverage):** checkout 409 `courier_unavailable`, delivery blocked, pickup offered.
6. **`own_first` and a rider accepts in the same second the worker claims:** `courier_claim` locks the row (`skip locked`) and requires `driver_id` and `accepted_at` null and no offer out. The guard refuses `driver_id` once `courier_job_id` is set (`courier_active`), so the rider app shows its normal "taken" error.
7. **Staff press Find rider on a courier delivery:** the button is hidden; the database refuses with `courier_active` anyway.
8. **The order is marked ready while a courier is booked:** `orders_after_ready_dispatch` returns early. `orders_unready_withdraws_dispatch` does nothing (no round, no driver).
9. **Kitchen recalls the order after the courier arrived:** the courier waits at pickup (provider wait fees are the provider's terms). The board shows the state.
10. **Order cancelled before pickup:** trigger 6 marks the job; the worker cancels within ≤ 30 s plus a run. A fee after matching is stored in `cancel_fee_cents`.
11. **Order cancelled after pickup:** `orders_cancel_syncs_delivery` leaves `picked_up` deliveries alone. The courier finishes. Staff see it on the board.
12. **Provider cancels before pickup:** rebook once (other provider first), then own riders (`own_first`/`manual`) or staff (`courier_only`).
13. **Courier fails after pickup or returns the food:** delivery `failed`, staff notice, board shows "Remake and send again, or refund" with the ref for a provider claim.
14. **Webhooks out of order or repeated (Nash):** `courier_events` dedupe and `nextJobStatus` rank guard.
15. **Webhook arrives before the booking response is stored** (no `external_id` yet): answer 200 without applying; the next poll (30 s while booking) catches up.
16. **Webhook never configured (no signing key):** polling every 60 s while live, so locations lag by about a minute. The card says to paste the webhook URL.
17. **Bad or forged webhook signature:** 401, nothing written. `c` only picks the key; it proves nothing by itself.
18. **Square signature URL mismatch** (the query string differs from the registered URL): every webhook gets 401. `SQUARE_WEBHOOK_URL` must be byte-identical to the dashboard entry. The dry run of `pos-webhook` uses a stub signature vector.
19. **Uber token expired:** refreshed once on 401. A second 401 → connection `failing`, booking falls to the other provider, staff see it on the card.
20. **Disconnect while jobs are live:** refused (`courier_jobs_active`), because the secrets are needed to cancel or poll.
21. **The courier's location is written while `driver_id` is null:** today's `delivery_customer_tracking` view nulls coordinates without a driver. The app does not use the view; the tracking page reads the table. The view is left as is.
22. **Customer phone missing:** checkout requires it for `courier_only` (`courier_needs_phone`). Staff-booked orders without a phone send the branch pickup phone as a fallback, with a note in the dropoff instructions.
23. **Scheduled courier order:** held until `scheduled_for − lead` (wave 2 release), then claimed with `pickup_ready_at = scheduled_for`. Providers book ahead.
24. **Tip mode splits tips with staff (platform `tips`):** courier deliveries pass the whole order tip (D4). `order_tip_splits` is not touched (no writer found in the repo); the report lists tips passed.
25. **Tip changed after booking:** Uber can only raise tips; we never change them after booking.
26. **DoorDash outside 3333 / outside sandbox:** impossible by the CHECK (`environment in ('sandbox','stub')`), by the `doordash_drive` platform flag, and by platform-admin-only connect.
27. **Stub left on in production:** only `environment='stub'` connections (platform-admin created) use it. Real connections ignore `COURIER_STUB`.
28. **POD image too large or the URL expired (DoorDash 7 days):** not copied; `pod_url` keeps the link.
29. **Square: a second OAuth for the same seller** (two branches): each branch row has its own token. If Square invalidates the older one, the first branch goes to `error` and asks to connect again (verify at build).
30. **Square catalog edits during review:** the import uses the snapshot it pulled. The post-link catalog pull applies newer names and prices (Square is master, D7).
31. **Import undone (wave 2 undo):** the items are deleted. `pos_links` rows pointing to missing rows are deleted by the next pull, and the items count as unlinked again.
32. **Staff 86 a linked item by hand:** the next Square change overwrites it (D7). This is noted in the import banner text.
33. **Square item without a price** (variable pricing): imported with no price, so wave 2's `importProblems` blocks it until a size or price is set. Later pulls leave the local price alone while Square has none.
34. **Square deletes a linked item:** `is_active=false` locally, never deleted (orders reference it).
35. **The platform switch is turned off while push jobs are queued:** the worker skips them as `done` with `result.skipped='push_off'`.
36. **Duplicate `integrations` rows on live:** migration step 1 stops with a clear error. No app writes them today, so none are expected.
37. **Saving the platform settings page drops unknown feature keys:** the new flags are typed, so they survive.
38. **Square OAuth callback hit twice** (refresh): the second finds no pending `state_hash` → `oauth_expired` redirect, and the stored token is untouched.

---

## 8. Tests

**Deno unit tests** (isolated config, no network, as `order-pricing.test.ts`):

- `courier-core.test.ts`:
  - `courierCustomerFee`: adjust + and −, the floor at 0, the cap, cap null.
  - `pickQuote`: late quote dropped, preferred wins, tie on dropoff, empty.
  - `requoteOutcome`: all four outcomes, plus `shown` null.
  - `quoteUsable`: other branch, other key, expiring in 59 s.
  - `courierPickupAt`: ASAP before and after the lead, scheduled.
  - `nextJobStatus`: every pair in the table, plus out of order and terminal.
  - `deliveryPatchFor`: each status.
  - `endAction`: the five rows.
  - The three status maps, using doc samples.
  - `shouldWriteLocation`: 29 s and 31 s; 29 m and 31 m.
  - `courierSettings`: clamp table, including bad types.
- `webhook-verify.test.ts`: a known HMAC vector per scheme (Uber hex, Square base64 over URL + body, Svix `v1,` with a `whsec_` secret and the timestamp tolerance), wrong key, tampered body, `timingSafeEqual` on different lengths, and a `doordashJwt` header and payload shape.
- `courier-adapters.test.ts`: request building and response parsing per provider from recorded fixtures (written from the docs and replaced by sandbox captures at build), plus stub determinism (same job id → same timeline; `FAIL`, `CANCEL`, `RETURN`).
- `pos-core.test.ts`:
  - `squareToExtraction` on a fixture (one-variation item, 3-size item, modifier list min/max, uncategorized, deleted, other location).
  - `soldOutChanges` (all variations sold out, one of two, inventory ≤ 0).
  - `catalogChanges`.
  - `fulfillmentToOrderStatus`, including no backwards moves.
  - `orderToSquare` totals, with the ±1 cent case.
  - `retryDelayMin`, `squareScopes`.

**Vitest:**

- `courier-settings-model.test.ts`: the card's example line and save guard (phone required).
- `live-ops-model.test.ts`: the `courierActions` table and rider buttons hidden with a courier.
- `pos-model.test.ts`: `posExtractionToDraft` keeps keys, matches existing categories, and runs `findDuplicates`.
- `platform-settings.test.ts`: the new flags parse with defaults and survive `serializePlatformSettings`.
- The existing i18n parity test covers the new namespace files in four locales.

**One rolled-back dry run per migration on live** (a `begin … rollback` script in
`supabase/tests/couriers.sql` and `supabase/tests/pos_integration.sql`, run once through the CLI;
no suites left behind, and no live rows changed):

- **couriers**:
  - Vault present.
  - Tables and the CHECKs (a DoorDash `production` insert fails).
  - As `authenticated` staff: an update of `courier_name` → `courier_fields_read_only`.
  - On a demo-3333 delivery inside the transaction: `courier_claim` → job `booking`, delivery `dispatching` with no round; setting `driver_id` → `courier_active`; order → ready leaves the delivery alone; order → cancelled marks the job `cancel_requested`; `courier_release_to_own` clears the courier fields.
  - `courier_due(5)` runs; `get_branch_courier_report` returns zeros; `private.courier_tick('run')` returns without posting when settings are absent.
  - `accrue_driver_earnings` and `deliveries_sync_driver_count` survive a `delivered` status with a null `driver_id`.
- **pos_integration**:
  - No duplicate integrations.
  - The policy swap: the owner reads and cannot insert.
  - `pos_links` read by staff.
  - The `sync_jobs` unique indexes reject a second queued pull.
  - `tg_orders_pos_push` inserts nothing while the flag is off, and one job when the flag is set inside the transaction.
  - `pos_tick` is inert.
  - When step 4 runs: `source_kind 'pos'` accepted, and `import_menu_batch` returns `maps`.

**Browser checks on demo 3333 with the stubs** (after deploy; no live edits beyond the demo's own
settings, made in the UI by the owner):

- Courier-only checkout → order → stub timeline on the tracking page, kitchen and board, then the
  report.
- `own_first` with no rider online → courier after the fallback.
- Square stub connect → import review → commit → link → the sold-out item shows sold out on the
  storefront.

---

## 9. Every file to create or change

Moved by the cross-check (2026-12-16) into the one file → slice table for waves 4-5:
`wave4-catering-meal-plans.md` §18.3. Renames: C0 → **CR0**, C1 → **CR1**, C2 → **CR2**, C3 → **CR3**, C4a →
**CR4a**, C4b → **CR4b**, P0 → **POS0**, P1 → **POS1**, P2 → **POS2**, P3 → **POS3**; the registration slice "Z" →
registry steps **R5-1** (namespaces) and **R5-3** (catalog, sidebar, `shell.json`); "Gate 0" → **GATE-5**. Moved files:

- `checkout-view.tsx` and `order-tracking.tsx` → storefront slice **CK**, step **CK-3** (wave 4 MP3 and corporate
  change the same files). CR3 builds `apps/web/src/lib/courier-quote.ts` and a new
  `orders/[orderNumber]/_components/courier-status-card.tsx` (the §3 tracking card) that CK-3 renders.
- `packages/shared/src/types/index.ts` (`BranchSettings.courierMode?`) → **R5-1** (CT3's types land in R4-1).
- `branch-settings.tsx` and `branch/page.tsx` (card element, the parallel `courier_connections` read, props) →
  **R5-3** (wave 4's catering cards go in the same file). CR4a keeps the card, sheet, model and `couriers.json`.
- `packages/database/src/queries/orders.ts` stays with the lane (LANE-CR).

---

## 10. Slices

In `wave4-catering-meal-plans.md` §18 (rules, batches, waits and live order). POS0 is applied after CR0 (it calls
`integration_secret_*`); deploys follow the same order. Edge functions get `verify_jwt=false` for `courier-webhook`,
`pos-webhook` and `pos-connect` only.

---

## 11. Owner steps (เจ้าของทำเอง)

ทุกอย่างในเวฟนี้ปิดอยู่สำหรับร้านจริง เปิดให้เห็นได้เฉพาะร้านเดโม 3333 ("Demo-FavorNoms")
ห้ามต่ออายุ เปลี่ยนราคา หรือเปลี่ยนชื่อร้านเดโม ลิงก์ทั้งหมดด้านล่างเป็นโปรเจกต์ Supabase จริง "122"
(ayyfczidnzxetndiijmv) ถ้าเบราว์เซอร์เปิดโปรเจกต์ 121 อยู่ ให้ใช้ลิงก์ตรงนี้แทน

**เรื่องธุรกิจ (ทำได้เลย ไม่ต้องรอโค้ด)**

1. **DoorDash Drive**: ยื่นขอเปิดใช้งานจริง (production) ระหว่างรอ ระบบจะใช้แค่ sandbox ในร้านเดโมเท่านั้น และระบบไม่เก็บค่าบริการคืนจากร้าน (Q6)
2. **Uber Direct**: ขอจดหมายอนุญาตแบบ Third Party Platform จาก Uber เป็นลายลักษณ์อักษร ก่อนให้ร้านจริงเชื่อมบัญชี
3. **Square**: ถาม Square ว่าค่าธรรมเนียม 1% ของ Orders API ใครเป็นคนจ่าย ระหว่างที่ยังไม่ได้คำตอบ การส่งออเดอร์เข้า Square จะปิดไว้
4. **ข้อความทางกฎหมาย**: ข้อความยินยอมในฟอร์มเชื่อมบัญชีเป็นข้อความชั่วคราว ต้องให้ทนายตรวจก่อนเปิดให้ร้านจริงใช้ (Q20)

**ตั้งค่า Square (ฟรี ทำครั้งเดียว)**

5. สมัคร Square Developer ที่ developer.squareup.com แล้วสร้าง Application ใหม่ชื่อ FavorNoms
6. ในแท็บ OAuth (โหมด Sandbox ก่อน) ใส่ Redirect URL:
   `https://ayyfczidnzxetndiijmv.supabase.co/functions/v1/pos-connect/callback`
7. ในแท็บ Webhooks สร้าง subscription ใส่ URL นี้ (ต้องตรงทุกตัวอักษร):
   `https://ayyfczidnzxetndiijmv.supabase.co/functions/v1/pos-webhook?forceFunctionRegion=us-east-1`
   เลือกเหตุการณ์ `catalog.version.updated`, `inventory.count.updated`, `order.fulfillment.updated`, `oauth.authorization.revoked`
8. คัดลอก Application ID, Application secret และ Signature key ไว้ใช้ข้อ 9

**ใส่ค่าลับใน Supabase**

9. เปิด https://supabase.com/dashboard/project/ayyfczidnzxetndiijmv/functions/secrets แล้วเพิ่มค่าเหล่านี้ทีละตัว:
   - `SQUARE_APP_ID`, `SQUARE_APP_SECRET`, `SQUARE_WEBHOOK_SIGNATURE_KEY`: จากข้อ 8
   - `SQUARE_ENV` = `sandbox`
   - `SQUARE_WEBHOOK_URL` = URL เดียวกับข้อ 7
   - `ADMIN_BASE_URL` = `https://admin.favornoms.com`
   - `COURIER_WORKER_SECRET` และ `POS_WORKER_SECRET`: ตัวอักษรสุ่มยาวอย่างน้อย 32 ตัวคนละค่า (ใช้ตัวสร้างรหัสผ่าน)
   - `COURIER_STUB` = `1` และ `POS_STUB` = `1`: ให้ร้านเดโมทดลองได้โดยยังไม่มีคีย์จริง (ไม่มีผลกับร้านจริง)
   - (เมื่อได้บัญชี DoorDash sandbox) `DOORDASH_DEVELOPER_ID`, `DOORDASH_KEY_ID`, `DOORDASH_SIGNING_SECRET`, `DOORDASH_WEBHOOK_AUTH` (ค่าสุ่มที่ตั้งเอง แล้วใส่ค่าเดียวกันในหน้า webhook ของ DoorDash)
10. เปิด SQL Editor https://supabase.com/dashboard/project/ayyfczidnzxetndiijmv/sql/new แล้ววางคำสั่งนี้
    แก้สองบรรทัดที่เขียนว่า "ใส่รหัสลับเดียวกัน" ให้ตรงกับข้อ 9 แล้วกด Run

```sql
insert into private.app_settings (key, value) values
  ('courier_worker_url', 'https://ayyfczidnzxetndiijmv.supabase.co/functions/v1/courier-worker?forceFunctionRegion=us-east-1'),
  ('courier_worker_secret', 'ใส่รหัสลับเดียวกันกับ COURIER_WORKER_SECRET'),
  ('pos_worker_url', 'https://ayyfczidnzxetndiijmv.supabase.co/functions/v1/integration-sync?forceFunctionRegion=us-east-1'),
  ('pos_worker_secret', 'ใส่รหัสลับเดียวกันกับ POS_WORKER_SECRET')
on conflict (key) do update set value = excluded.value, updated_at = now();
```

**ลองในร้านเดโม**

11. เข้าระบบหลังร้านของร้านเดโม → ตั้งค่าสาขา → การ์ด "ไรเดอร์ภายนอก" → ใส่เบอร์โทรจุดรับของ
    → เชื่อมต่อ "ไรเดอร์ทดสอบ" → เลือกโหมด "ใช้ไรเดอร์ภายนอกเท่านั้น" → บันทึก
12. สั่งอาหารแบบจัดส่งจากหน้าร้านเดโมด้วยบัตร แล้วดูหน้าติดตามออเดอร์ หน้าครัว และหน้าการจัดส่งสด
13. เมนู "ระบบ POS" → เปิดใช้ POS → เชื่อมต่อ Square (ทดสอบ) → นำเข้าเมนู → ตรวจรายการ → บันทึก
14. หน้า Platform → Settings: อย่าเปิด "ส่งออเดอร์เข้า POS (Square)" จนกว่า Square จะตอบเรื่องค่าธรรมเนียม 1%

**เปิดให้ร้านจริง (ภายหลัง หลังเดโมและร้านนำร่อง ตาม Q21)**

15. ร้านต้องสมัครบัญชี Uber Direct หรือ Nash ของตัวเอง แล้วเชื่อมเองในการ์ด "ไรเดอร์ภายนอก" ร้านเป็นคนจ่ายค่าไรเดอร์เองทั้งหมด
16. ก่อนเปิดให้ร้านจริง ให้เปลี่ยน `SQUARE_ENV` เป็น `production` และเปลี่ยน Redirect URL และ Webhook ในหน้า Square ไปเป็นโหมด Production ด้วย

---

## 12. Risks

| Risk | Mitigation |
|---|---|
| Vendor fields not confirmed (Uber idempotency and POD path, all of Nash's cancel/tip/courier fields, Square modifier sold-out) | Adapters are fixture-tested and marked verify; the stub carries the demo; real adapters go on only after a sandbox run per provider. |
| The wave 2 seam (§4.3) is made after wave 2 shipped | POS0 re-creates `import_menu_batch` from the live body; there is drift risk if someone edited it by hand. The dry run asserts the counts and `maps`. |
| Re-creating `orders_after_ready_dispatch` drifts from live if it was changed outside migrations | Written from the `20261006100000` body with two added lines; the dry run checks the ready → dispatch path for an own-rider delivery too. |
| ASAP `own_first` with no riders: the courier is booked ≥ fallback minutes after ready, so food waits | The owner's default (Q17) is 5 min; stores can set 0. Booking at round start when nobody is online was skipped (a later improvement). |
| Courier checkout quote is slower than the RPC (~1 s, parallel providers) | Only on `courier_only` branches, 4 min cache, quoted while the customer fills the form. |
| Merchants must paste webhook URLs and keys into their provider dashboard | Polling fallback (60 s) works without it; the card shows the URL with a copy button. |
| Uber Direct terms (written authorization, attribution, no key sharing) | Owner step 2; per-merchant keys only; "Delivered by Uber" text shown; placeholder consent stored with time and user. |
| Square tokens per branch for one seller may invalidate each other | Verify at build; the `error` state asks to connect again. |
| Free-tier limits (500 MB DB, 1 GB storage, 500k invocations) | Purges and caps in §6; no location history; POD size limit. |
| `tenant-by-slug` cache key bumps collide with other waves | Checked: CR3's v5 → v6 is the only bump in waves 4-5 (no other wave 4-5 slice changes `parseSettings`). |
