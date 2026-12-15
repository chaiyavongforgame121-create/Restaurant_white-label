# Wave 1 — Modifiers v2 and the place-order pricing lane

Status: spec, ready to build. Written 2026-12-16 from the code on branch `owner-requests-2026-09-04`
(place-order v11.14, last migration `20261216100000_purge_cron_and_net_logs.sql`).
Source decisions: `docs/PHASE-2-DECISIONS-2026-12-16.md` (Q2 = demo-first, Q3 = speed first then
modifiers v2 before group/catering, Q5 = all in the $49 plan) and `docs/PHASE-2-ANALYSIS-2026-12-16.md`
(Area C M1–M5, the critic's "one place-order lane").

Settled, not reopened here: modifiers v2 is a core improvement with no money risk, so it has **no
entitlement key and no per-branch switch**. Every new column defaults to today's behaviour, so nothing
changes for any restaurant until its merchant sets a stepper max, free picks, a size group or a rule.
The one change every restaurant gets is that place-order now checks min/max/required on the server,
which the storefront and the till already check in the browser (section 9 lists who could be refused).

What the owner asked for, and where each lands:

| Owner ask | Built as | Section |
|---|---|---|
| +/- stepper per option with a merchant max (2 fried eggs, 3 sauce cups) | `modifier_options.max_quantity` (1..20), quantities on the wire and on order lines | 2, 4, 6 |
| "How many free" (2 sauces free, 3rd onward $0.50) | `modifier_groups.free_quantity` | 2, 3 |
| Nested conditional groups (Bowl or Burrito → tortilla / rice) | `modifier_option_rules` effect `show` | 2, 3 |
| Size first, size changes other groups' counts (large tray 2 meats, small 1) | `modifier_groups.kind = 'size'` + rule effect `limit` | 2, 3 |
| Server checks every rule | place-order v12 `checkSelection` | 4, 5 |
| Optional nutrition: serving size, protein, carbs, fat, sodium, sugar | six `menu_items` columns, admin editor, item sheet | 2, 7 |
| Pricing extracted once | `supabase/functions/_shared/order-pricing.ts` | 5 |
| Pre-flight | read-only SQL | 10 |
| Item sheet stays fast | branch option tree in the menu page's existing `Promise.all`; the per-tap read is deleted | 6 |

Out of scope (named so nobody builds them): options on combos (combos stay option-less, as
`combo-sheet.tsx` says); a "from $X" size price on menu cards (the admin hint tells the merchant to
price the dish at its smallest size); an admin live preview of the sheet; rules authored per dish for
library options without a copy (the dish editor copies first, as today); catering sell units and
"serves N" (Area G, wave 3); nutrition in CSV/AI import; nutrition on menu cards.

---

## 1. Glossary for this spec

- **Dish group**: a group shown on a dish through `menu_item_modifiers`. It is either a **library
  group** (`owner_menu_item_id is null`) or the dish's **own group** (`owner_menu_item_id = dish`),
  which is either a **copy** of a library group (`source_group_id` set; made by
  `customize_item_modifier_group`) or **dish-only** (made in the dish editor). Background:
  `docs/ITEM-MODIFIER-COPIES-2026-10-30.md`.
- **Pick**: one option chosen on a line, with a **quantity** (units) of 1..`max_quantity`.
- **Units in a group**: the sum of the quantities of its picks. `min_select`/`max_select` count units.
  With every `max_quantity = 1` (all data today) units equal distinct options, so nothing changes.
- **Active group**: a dish group that is visible for the current picks (section 3), carrying its
  effective min/max.

---

## 2. Data model and migration

New file: `supabase/migrations/20261218090000_modifiers_v2.sql` (sorts after the foundation's
`20261217100000_phase2_foundation.sql` and before `20261218100000_customer_favorites.sql`; the first
draft reused the foundation's version number, which Supabase refuses). One transaction, additive and
idempotent (`if not exists`, `drop … if exists` + `create`, `create or replace`). No data rewrite, no
backfill: defaults are today's behaviour.

### 2.1 Columns

```sql
begin;

alter table public.modifier_groups
  add column if not exists kind          text    not null default 'options',
  add column if not exists free_quantity integer not null default 0;

alter table public.modifier_options
  add column if not exists max_quantity  integer not null default 1;

alter table public.menu_items
  add column if not exists serving_size text,
  add column if not exists protein_g    numeric(6,1),
  add column if not exists carbs_g      numeric(6,1),
  add column if not exists fat_g        numeric(6,1),
  add column if not exists sodium_mg    integer,
  add column if not exists sugar_g      numeric(6,1);

-- Named checks, added only when missing (re-runnable).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'modifier_groups_kind_check') then
    alter table public.modifier_groups add constraint modifier_groups_kind_check
      check (kind in ('options', 'size'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'modifier_groups_free_quantity_check') then
    alter table public.modifier_groups add constraint modifier_groups_free_quantity_check
      check (free_quantity between 0 and 99);
  end if;
  -- A size is one required pick: Small / Medium / Large. Nothing is free in it.
  if not exists (select 1 from pg_constraint where conname = 'modifier_groups_size_shape_check') then
    alter table public.modifier_groups add constraint modifier_groups_size_shape_check
      check (kind <> 'size' or (selection_type = 'single' and is_required and min_select = 1
                                and coalesce(max_select, 1) = 1 and free_quantity = 0));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'modifier_options_max_quantity_check') then
    alter table public.modifier_options add constraint modifier_options_max_quantity_check
      check (max_quantity between 1 and 20);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'menu_items_nutrition_check') then
    alter table public.menu_items add constraint menu_items_nutrition_check
      check (coalesce(protein_g, 0) >= 0 and coalesce(carbs_g, 0) >= 0 and coalesce(fat_g, 0) >= 0
             and coalesce(sodium_mg, 0) between 0 and 99999 and coalesce(sugar_g, 0) >= 0
             and (serving_size is null or char_length(serving_size) <= 60));
  end if;
end $$;
```

`menu_items.calories` already exists (integer, nullable) and is already copied by
`copy_branch_setup` and `duplicate_menu_item`; it only gains an admin input (section 7).

The storefront reads `menu_items` as anon with **column grants**, so the new columns need:

```sql
grant select (serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g)
  on public.menu_items to anon, authenticated;
```

### 2.2 Rules table

```sql
create table if not exists public.modifier_option_rules (
  id              uuid primary key default gen_random_uuid(),
  option_id       uuid not null references public.modifier_options(id) on delete cascade,
  target_group_id uuid not null references public.modifier_groups(id)  on delete cascade,
  effect          text not null check (effect in ('show', 'limit')),
  min_select      integer check (min_select between 0 and 99),
  max_select      integer check (max_select between 1 and 99),
  created_at      timestamptz not null default now(),
  unique (option_id, target_group_id, effect),
  check (   (effect = 'show'  and min_select is null and max_select is null)
         or (effect = 'limit' and max_select is not null and coalesce(min_select, 0) <= max_select))
);
create index if not exists modifier_option_rules_target_idx
  on public.modifier_option_rules (target_group_id);
comment on table public.modifier_option_rules is
  'While option_id is picked (in a visible group): show = target_group_id becomes visible; limit = target''s min/max become this row''s. Read by place-order v12 and the storefront/till item sheets.';
```

(`option_id` is covered by the unique index's leading column.)

### 2.3 Rule guard trigger

`private.tg_modifier_option_rules_guard()`, `BEFORE INSERT OR UPDATE ON public.modifier_option_rules
FOR EACH ROW`, `security definer`, `set search_path to 'public', 'pg_temp'` (the pattern of
`private.tg_modifier_groups_ownership`; no custom GUC in `SET`). It raises `errcode '23514'` with these
messages, which the admin maps to sentences (section 7):

| Message | When |
|---|---|
| `modifier_rule_branch_mismatch` | the option's group and the target group are in different branches |
| `modifier_rule_self` | the target is the option's own group |
| `modifier_rule_scope` | a library option (group owner null) targets a dish's own group; or a dish's own option targets another dish's own group; or the target is a `kind = 'size'` group |
| `modifier_rule_cycle` | a `show` rule would let groups reveal each other in a loop |
| `modifier_rule_depth` | a `show` chain would be deeper than 3 (group → group → group → group) |

Outline:

```sql
-- v_src: the option's group (id, branch_id, owner_menu_item_id); v_tgt: the target group.
if v_src.branch_id is distinct from v_tgt.branch_id then raise exception 'modifier_rule_branch_mismatch' using errcode = '23514'; end if;
if v_src.id = new.target_group_id then raise exception 'modifier_rule_self' using errcode = '23514'; end if;
if v_tgt.kind = 'size'
   or (v_src.owner_menu_item_id is null and v_tgt.owner_menu_item_id is not null)
   or (v_src.owner_menu_item_id is not null and v_tgt.owner_menu_item_id is not null
       and v_src.owner_menu_item_id <> v_tgt.owner_menu_item_id)
then raise exception 'modifier_rule_scope' using errcode = '23514'; end if;

if new.effect = 'show' then
  -- Two editors adding opposite edges at once must not both pass the cycle check.
  perform pg_advisory_xact_lock(hashtext('modifier_rules:' || v_src.branch_id::text));
  -- edges(from_group, to_group): every other show rule of the branch, as group -> group.
  -- down: longest show path starting at new.target_group_id (recursion capped at depth 4).
  -- up:   longest show path ending at v_src.id (capped at depth 4).
  -- cycle when v_src.id is reachable from new.target_group_id;
  -- depth error when up + 1 + down > 3.
end if;
return new;
```

The cap keeps the recursion finite even if bad data already holds a loop. The trigger is a guard for
merchants; the engine (section 3) is loop-safe on its own, so a loop that slips in (for example through
copy resolution) only leaves those groups hidden, it never hangs or crashes.

Not guarded (no UI path does it): moving an option to another group, moving a group to another branch
(already refused by `tg_modifier_groups_ownership`).

### 2.4 RLS and grants for the rules table

Read access follows the option's own visibility, so it is exactly as open as `modifier_options` is on
live (the storefront reads options signed out; that anon policy exists on live but is **not in any
migration**, see section 10, query P0):

```sql
alter table public.modifier_option_rules enable row level security;

drop policy if exists modifier_option_rules_read on public.modifier_option_rules;
create policy modifier_option_rules_read on public.modifier_option_rules
  for select to anon, authenticated
  using (exists (select 1 from public.modifier_options o where o.id = modifier_option_rules.option_id));

-- Writes: menu.manage at the option's branch, the modifier_options pattern
-- (20260918110000_tenant_isolation_hardening.sql).
drop policy if exists modifier_option_rules_staff_insert on public.modifier_option_rules;
create policy modifier_option_rules_staff_insert on public.modifier_option_rules
  for insert to authenticated
  with check (exists (select 1 from public.modifier_options o
                        join public.modifier_groups mg on mg.id = o.group_id
                       where o.id = modifier_option_rules.option_id
                         and private.staff_has_capability(mg.branch_id, 'menu.manage')));
-- modifier_option_rules_staff_update: the same expression in USING and WITH CHECK.
-- modifier_option_rules_staff_delete: the same expression in USING.

revoke all on public.modifier_option_rules from anon;
grant select on public.modifier_option_rules to anon;
grant select, insert, update, delete on public.modifier_option_rules to authenticated;
```

### 2.5 Storefront refresh on option changes

Today no modifier table bumps `storefront_versions`, which was fine while the item sheet read options
per tap. Section 6 moves the options into the menu page's server render, so an open storefront and an
open till must refresh when the merchant edits options, as they do for dishes. In the same migration:

1. Re-create `private.bump_storefront_version()` **from live** (`pg_get_functiondef`; the newest copy
   in the repo is in `20261024100000_single_plan.sql`) and add three branches before the `else`:
   ```sql
   elsif tg_table_name = 'modifier_options' then
     select array_agg(g.branch_id) into v_branch_ids from public.modifier_groups g where g.id = r.group_id;
   elsif tg_table_name = 'menu_item_modifiers' then
     select array_agg(i.branch_id) into v_branch_ids from public.menu_items i where i.id = r.menu_item_id;
   elsif tg_table_name = 'modifier_option_rules' then
     select array_agg(g.branch_id) into v_branch_ids
       from public.modifier_options o join public.modifier_groups g on g.id = o.group_id
      where o.id = r.option_id;
   ```
   `modifier_groups` carries `branch_id` and falls into the existing `else`. Mid-cascade lookups that
   find nothing bump nothing; the parent row's own trigger already bumped.
2. `drop trigger if exists trg_bump_storefront_version on public.<t>` + `create trigger … after insert
   or update or delete … for each row execute function private.bump_storefront_version()` for
   `modifier_groups`, `modifier_options`, `menu_item_modifiers`, `modifier_option_rules`.
3. Re-create `trg_bump_storefront_version on public.menu_items` **from live**
   (`pg_get_triggerdef`), adding `serving_size, protein_g, carbs_g, fat_g, sodium_mg, sugar_g` to its
   `update of` column list.

The storefront (`useLiveStorefront` in `menu-view.tsx`) and the till (`use-live-counter.ts`) already
debounce refreshes, so an editing session costs open phones at most one refresh per few seconds.

### 2.6 Copy functions (re-create from live)

Each of these must be re-created starting from the live `pg_get_functiondef` (older bodies differ from
the repo), changing only what is listed:

| Function | Newest body in repo | Change |
|---|---|---|
| `public.customize_item_modifier_group(uuid, uuid)` | `20261030100000_item_modifier_copies.sql` | Copy `kind`, `free_quantity` into the copy group; `max_quantity` into the copy options. After the options are copied, copy their rules with the option map it already builds (`options: {libOptId: copyOptId}`): `insert into modifier_option_rules (option_id, target_group_id, effect, min_select, max_select) select (v_map ->> r.option_id::text)::uuid, r.target_group_id, r.effect, r.min_select, r.max_select from modifier_option_rules r where v_map ? r.option_id::text`. Targets stay as they are (library groups); the scope rule allows a dish's own option to target a library group. |
| `public.reset_item_modifier_group(uuid, uuid)` | same | No change: the copy's options and their rules cascade away. Rules from *other* dish-own options that targeted the copy also cascade away (edge case E14). |
| `public.copy_branch_setup(...)` | `20261212170000_pickup_hours.sql` | Copy the six nutrition columns in the `menu_items` insert. Copy `kind`, `free_quantity` in both `modifier_groups` inserts. Mint an option map up front like `v_group_map` (`select jsonb_object_agg(o.id::text, gen_random_uuid()) into v_option_map from modifier_options o join modifier_groups g on g.id = o.group_id where g.branch_id = p_source_branch_id`), insert options with explicit `id` and `max_quantity`, then copy rules whose option and target both map: `(v_option_map ->> r.option_id::text)::uuid, (v_group_map ->> r.target_group_id::text)::uuid`. Add `'modifier_rules_copied'` to the result object only if the admin reads it (it does not today: skip). |
| `public.duplicate_menu_item(uuid)` | `20261111100000_duplicate_menu_item_option_groups.sql` | Copy the six nutrition columns. In `src`, carry `kind`, `free_quantity`; insert them in `own_groups`. Mint option ids in a materialized CTE (`own_opt_src: … gen_random_uuid() as new_id`) so `own_options` inserts explicit ids and `max_quantity`, and collect `jsonb_object_agg(old_id, new_id)` into `v_opt_map` in the same statement. In a **separate** statement after it (so the rule trigger sees the new groups/options), copy the rules of those options, remapping a target that is one of the source dish's own groups to its `copy_id` and keeping a library target. |

Keep each function's existing `revoke`/`grant` lines.

### 2.7 Types

`packages/database/src/types.ts` is **not** edited by this spec (same rule as foundation F10 and
favorites D11: one regeneration when wave 1 closes, slice Z in section 13). Until then the code reads
the new columns and table through narrow local types, the repo's cast pattern:

- Reads whose select string names a new column or embeds `modifier_option_rules`
  (`listBranchModifierTree`, `listMenuItems`, the admin modifiers page, `modifiers-manager.tsx`'s
  re-read, `item-modifier-editor.tsx`): `const { data, error } = await …select(…)`, then
  `(data ?? []) as unknown as RawGroupRow[]`, where `RawGroupRow` is a local interface next to the
  normalizer. The normalizer already turns raw rows into `ModifierGroup`, so only one cast per query.
- Writes with new columns (`kind`, `free_quantity`, `max_quantity`, the nutrition columns in
  `menu-manager.tsx`'s save `payload`): `.update(patch as never)` / `.insert(row as never)`.
- The new table: `supabase.from('modifier_option_rules' as never)`.
- place-order (Deno) uses an untyped client; nothing to do there.

The regeneration in slice Z lets these casts go later; leaving them is harmless.

---

## 3. Rule semantics (one definition, two copies of the code)

This logic lives in `supabase/functions/_shared/order-pricing.ts` (server) and is mirrored by hand in
`packages/shared/src/utils/modifiers.ts` (clients), as `consolidateLines`/`consolidateOrderLines` are
today. A shared case table (section 8) runs through both, so the copies cannot drift unnoticed.

Inputs: the dish's groups in **link order** (`menu_item_modifiers.display_order`, then the group's
`display_order`, `created_at`, `id`, the `compareByPosition` order of
`packages/database/src/queries/menu.ts`), each with its **active** options in position order
(`display_order`, `created_at`, `id`), each option with its rules; and the picks
(`option id → units`).

### 3.1 Which rules apply to a dish

A rule's `target_group_id` resolves, on this dish, to the dish group whose `id` equals it **or whose
`source_group_id` equals it** (the dish shows its own copy of that library group). A rule whose target
is not shown on the dish is ignored on that dish. `limit` rules aimed at a `kind = 'size'` group are
ignored (the trigger also refuses new ones).

### 3.2 Visibility

1. A dish group that is the resolved target of **any** `show` rule on this dish is hidden to start
   with. Every other dish group is visible.
2. Repeat until nothing changes: a hidden group becomes visible when some `show` rule targeting it
   belongs to an option that is **picked** (units ≥ 1) and whose own group is **visible**. Several show
   rules on one group act as OR.
3. The loop ends because each pass can only add groups (at most one pass per group). Groups in a loop
   that nothing outside reveals stay hidden.

Picks in hidden groups do not count, do not reveal anything, and are not priced. The **clients keep
them in their selection state** (so Bowl → Burrito → Bowl brings the diner's rice back) but never send
them. The **server refuses** a sent pick in a hidden group (`hidden_group`).

### 3.3 Effective limits

For each visible group: `min = min_select`, `max = coalesce(max_select, 1)` (null reads as 1, exactly
as `listItemModifierGroups` reads it today). For every `limit` rule whose option is picked in a
visible group and whose resolved target is this group: `max = least(max, rule.max_select)` over all
such rules and `min = greatest(min, coalesce(rule.min_select, 0))`, then `min = least(min, max)`.
`is_required` is always the group's own (a limit rule's min is enforced only on a required group, as
`min_select` is today; the admin shows the rule min only when the target is required).

`max_quantity` of an option is read as 1 in a `single` group and in a size group.

### 3.4 Check order (first failure wins)

For each visible group in order (size group first, then link order):

1. any pick with units > its effective `max_quantity` → `over_max_quantity` (with `option_id`)
2. `single` group with more than one distinct picked option → `above_max`
3. `is_required and units < min` → `below_min`
4. `units > max` → `above_max`

Then: any sent pick whose group is a dish group but hidden → `hidden_group` (with `option_id`).
A sent option that is on no dish group was already refused before this step by `optionNotOnItem`
(`place-order/item-options.ts`, unchanged: `modifier_inactive` with `reason: 'not_on_item'`).

Steps 3–4 are today's `validateSelections` rules, now counting units. Step 2 is what the clients'
radio buttons already guarantee.

### 3.5 Price and free units

For each visible group with `free_quantity = F > 0`: take the units of its picks whose
`price_delta > 0`, sort them by `price_delta` ascending, ties by option position, and mark the first
`F` as free. Units with `price_delta <= 0` are neither counted toward nor given the free allowance
(a free $0 ketchup must not use up a free sauce; a "no onion −$0.25" stays a discount).

Each pick becomes one **entry**:

| Field | Value |
|---|---|
| `option_name` | the option's name |
| `unit_price_delta` | the option's `price_delta` |
| `quantity` | units |
| `free_quantity` | how many of its units were marked free |
| `price_delta` | `unitPrice4(unit_price_delta × (quantity − free_quantity))`: what it adds to **one dish** |
| `name` | `option_name` when quantity is 1, else `` `${option_name} ×${quantity}` `` (U+00D7; receipt printers already map it to `x` in `printerText`) |

The dish's option delta is the sum of its entries' `price_delta`; the line is
`lineTotal(unit, delta, line quantity)` as today (rounded once, in ten-thousandths). The cheapest-first
choice only decides which entry shows the free units when prices tie; the charged total is the same
either way.

Worked example (owner's): Sauces, `free_quantity = 2`, every sauce $0.50, `max_quantity = 3`.
Ranch ×3 → `price_delta 0.50` ("Ranch ×3 (+$0.50)"). Ranch + BBQ + Honey → Ranch $0, BBQ $0,
Honey $0.50. Large tray (`limit` Meats max 2) → two meats allowed; Small tray (`limit` Meats max 1) →
a second meat is `above_max`.

---

## 4. Wire format, place-order v12

### 4.1 Request

`PlaceOrderRequest.items[]` gains one optional field:

```ts
items: Array<{
  menu_item_id: string;
  quantity: number;
  notes?: string;
  modifier_option_ids?: string[];                                  // legacy: each is quantity 1
  modifier_selections?: Array<{ option_id: string; quantity: number }>; // v12
}>;
```

- When `modifier_selections` is present (even `[]`), `modifier_option_ids` is ignored for that line.
- Otherwise the ids are read as quantity 1 each, deduplicated as today.
- `400 { error: 'invalid_modifiers', item_id }` when `modifier_selections` is not an array, an
  element is not an object, `option_id` is not a non-empty string, `quantity` is not an integer
  1..20, or one `option_id` appears twice on the line.
- **New clients send both fields** for one release (ids = the distinct option ids). If place-order v11
  were ever still live behind a new client, it bills each option once instead of dropping them; with
  the deploy order below that window does not open. The ids are removed from clients one release
  later (tracked in the CHANGELOG entry).

`packages/database/src/queries/orders.ts` `PlaceOrderInput.items[]` gains the same optional field.

### 4.2 New refusal

```json
400 { "error": "modifier_selection_invalid", "item_id": "<dish>", "group_id": "<group>",
      "option_id": "<option, for over_max_quantity / hidden_group>",
      "reason": "below_min" | "above_max" | "over_max_quantity" | "hidden_group",
      "hint": "modifier_inactive" }
```

`hint` contains `modifier_inactive`, so a storefront that predates v12 (it matches codes by substring)
still says "Something in your cart is no longer available". Existing codes are unchanged:
`modifier_inactive` (inactive or deleted option; `reason: 'not_on_item'` with `item_id`),
`modifier_branch_mismatch`, `invalid_modifiers`, `invalid_quantity`.

### 4.3 What a line stores (`order_items.modifiers`)

One entry per pick, groups in check order, options in position order:

```json
{ "group_id": "…", "option_id": "…", "name": "Fried egg ×2", "price_delta": 2.00,
  "option_name": "Fried egg", "unit_price_delta": 1.00, "quantity": 2, "free_quantity": 0 }
```

The four existing keys keep their meaning (`name` = what to print, `price_delta` = what it adds to one
dish), so **every existing reader works unchanged**: the kitchen (`kitchen-model.ts` `parseMods`,
batching), admin order lines (`order-lines.ts` `parseLineModifiers`, `modifierLabel`), receipts
(`receipt-input.ts`), the table bill and tax invoice SQL (`private.order_line_option_rows`,
`order_line_options_key`, `order_line_options`, used by `get_table_session_bill`, `get_driver_order`,
`issue_tax_invoice`), the driver app, the storefront order page. "Egg ×2" and "Egg" are different food,
so batching and the line key keep them apart, which is right. Rows written before v12 have no new
keys; every new reader defaults `quantity` to 1, `free_quantity` to 0, `option_name` to `name`.

`order_items.modifier_total = r2(dish option delta × line quantity)`, as today.

### 4.4 Deploy order

1. Migration `20261218090000_modifiers_v2.sql` (live, by the foundation designer, after the
   foundation migration).
2. place-order v12, once pre-flight query P1 of section 10 returns no rows or the owner has been told
   which dishes it lists (Management API/MCP deploy must pass `place-order/index.ts`, `card.ts`,
   `kitchen-lead.ts`, `asap-delivery.ts`, `item-options.ts`, `closed-refusal.ts`, `order-timing.ts`,
   `../_shared/entitlements.ts` **and the new `../_shared/order-pricing.ts`**).
3. Web and admin (they read the new columns, so they go after step 1; they send selections, so after
   step 2).

---

## 5. The pricing core: `supabase/functions/_shared/order-pricing.ts`

New file. **Imports nothing** (so Node/vitest can import it, the `item-options.ts` pattern). Every later
feature (link attribution, group order, catering, meal plans, couriers, a taxable service charge) adds
to this file rather than to `index.ts`.

### 5.1 Moved verbatim from `place-order/index.ts` (behaviour unchanged)

`roundHalfUp`, `r2`, `unitPrice4`, `lineTotal(unit, modDelta, quantity)`, `sumMoney`, `lineNotes`, and
`consolidateLines` with its `ItemLine`/`ComboLine` shapes (exported as `OrderItemLine`,
`OrderComboLine`). `clip` stays in `index.ts` (not pricing).

`consolidateLines` change: an item line's key is
`${menu_item_id}|${tokens.sort().join(',')}|${notes ?? ''}` where a token is `option_id` for quantity 1
and `${option_id}*${quantity}` otherwise. For quantity-1 lines the key is byte-for-byte today's, so
lines built by old and new clients still fold together. The merged line carries
`modifier_selections` (normalized from either input field).

### 5.2 Order arithmetic (extracted, same results)

```ts
/** The till's discount: min(subtotal, r2(subtotal × pct / 100)); 0 when pct <= 0. */
export function staffDiscountOf(subtotal: number, percent: number): number;
/** Card service fee: r2(max(0, subtotal − staffDiscount) × pct / 100); 0 when not card. */
export function cardServiceFeeOf(subtotal: number, staffDiscount: number, percent: number, isCard: boolean): number;
/** Tax step: taxableBase = max(0, subtotal − loyaltyOff − promoOff − staffDiscount); tax = r2(base × rate);
 *  discountAmount = r2(loyaltyOff + promoOff + staffDiscount). */
export function taxOf(i: { subtotal: number; loyaltyOff: number; promoOff: number; staffDiscount: number; taxRate: number }):
  { taxableBase: number; tax: number; discountAmount: number };
/** r2(min(balance, taxableBase)). */
export function giftCardCreditOf(balance: number, taxableBase: number): number;
/** r2(max(0, taxableBase + deliveryFee + serviceFee + tip + tax − giftCardCredit)). */
export function orderTotalOf(i: { taxableBase: number; deliveryFee: number; serviceFee: number; tip: number; tax: number; giftCardCredit: number }): number;
```

`index.ts` keeps every I/O step (promo RPC, loyalty reward read, gift card check) in its current place
and calls these between them. The loyalty switch stays in `index.ts` (it returns refusals);
`free_item` keeps pricing the base unit only (`lineTotal(unitPrice, 0, 1)`), so paid options stay paid.
`serviceFeePercentOf` and the other card rules stay in `card.ts`.

### 5.3 Modifier engine (new)

```ts
export const MAX_OPTION_QUANTITY = 20;
export interface RuleRow { target_group_id: string; effect: 'show' | 'limit'; min_select: number | null; max_select: number | null }
export interface CoreOption { id: string; name: string; price_delta: number; max_quantity: number; rules: RuleRow[] }
export interface CoreGroup {
  id: string; name: string; source_group_id: string | null; kind: 'options' | 'size';
  selection_type: 'single' | 'multiple'; is_required: boolean;
  min_select: number; max_select: number | null; free_quantity: number;
  options: CoreOption[];            // active only, position order
}
export type Picks = ReadonlyMap<string, number>;            // option id -> units >= 1
export interface ActiveGroup { group: CoreGroup; min: number; max: number }
export type SelectionReason = 'below_min' | 'above_max' | 'over_max_quantity' | 'hidden_group';
export interface SelectionRefusal { group_id: string; option_id?: string; reason: SelectionReason }
export interface PricedPick {
  group_id: string; option_id: string; option_name: string; name: string;
  unit_price_delta: number; quantity: number; free_quantity: number; price_delta: number;
}

/** Section 3.2 + 3.3: the visible groups (size first, then link order) with effective limits. */
export function activeGroups(groups: readonly CoreGroup[], picks: Picks): ActiveGroup[];
/** Section 3.4. Null when the picks are good to order. */
export function checkSelection(groups: readonly CoreGroup[], picks: Picks): SelectionRefusal | null;
/** Section 3.5. Picks in hidden groups are left out. Call after checkSelection passed. */
export function priceSelection(groups: readonly CoreGroup[], picks: Picks): PricedPick[];
/** Normalizes a request line to picks: selections, else ids at quantity 1. 'invalid' per 4.1. */
export function picksOf(line: { modifier_selections?: unknown; modifier_option_ids?: unknown }): Picks | 'invalid';
```

### 5.4 Changes in `supabase/functions/place-order/index.ts` (v11.14 → v12.0)

- Header comment: `// Current: v12.0 — …`; imports from `../_shared/order-pricing.ts`; delete the
  moved helpers.
- **Quantities block** (the `for (const line of payload.items)` that checks 1..99): replace the
  `modifier_option_ids` array check with `picksOf(line)`; `'invalid'` → `400 invalid_modifiers`.
- **Dish groups read**: next to the `menu_items` lookup (`admin.from('menu_items').select(…).in('id',
  menuItemIds)`), run in the same `Promise.all` (no new sequential round trip):
  ```ts
  admin.from('menu_item_modifiers')
    .select(`menu_item_id, display_order,
      modifier_groups!inner(id, branch_id, name, source_group_id, kind, selection_type, is_required,
        min_select, max_select, free_quantity, display_order, created_at,
        modifier_options(id, name, price_delta, is_active, max_quantity, display_order, created_at,
          modifier_option_rules(target_group_id, effect, min_select, max_select)))`)
    .in('menu_item_id', dishLineItemIds)
  ```
  for the dish lines' item ids (combo parts excluded: combos carry no options). Build
  `CoreGroup[]` per dish (groups of another branch skipped; inactive options dropped; `price_delta`
  via `Number()`; sorted as section 3). Error → `500 modifier_lookup_failed`.
  This read runs for **every** dish line, not only lines with options: a line with no options on a
  dish with a required group must now be refused.
- **Option lookup block** (`// Look up modifier options for all lines…`): unchanged refusals for
  branch mismatch, inactive and deleted options, but over the ids of all picks; its own
  `menu_item_modifiers` read is deleted, `optionNotOnItem` gets its links from the dish groups read.
- Then, per consolidated line: `checkSelection(groupsOf(dish), picks)`; a refusal →
  `400 { error: 'modifier_selection_invalid', item_id, …refusal, hint: 'modifier_inactive' }`.
- **`lineComputations`**: `entries = priceSelection(...)`, `modDelta = sum of entries' price_delta`,
  `lineSubtotal = lineTotal(unitPrice, modDelta, qty)`.
- **orderItems insert**: `modifiers: c.entries.map(e => ({ group_id, option_id, name, price_delta,
  option_name, unit_price_delta, quantity, free_quantity }))`; `modifier_total: r2(c.modDelta * qty)`.
- **Totals**: replace the inline formulas with the section 5.2 functions, in the same order.

`supabase/functions/place-order/CHANGELOG.md`: a `v12.0 (2026-12-xx)` entry in the existing format:
the owner's request (quote the decisions doc line), the migration name, the new wire field, the new
refusal and its `hint`, the stored entry keys, the extraction (file list), "clients send both ids and
selections for one release; drop ids one release after every client sends selections" (not v12.1:
the lane uses v12.1 for the foundation's `customer_locale` and the link-tracking attribution), the
DEPLOY ORDER, and the Management API file list
with `../_shared/order-pricing.ts` added.

### 5.5 Later slots in the lane (step LANE-2, v12.1)

The lane owner adds two non-pricing order facts after v12.0, in one version:

- **Link attribution** (`wave1-favorites-links-units.md` §3.4): the pure part goes into
  `order-pricing.ts` under a `// Order attribution (not money)` heading: `ATTRIBUTION_WINDOW_MS`,
  `CLOCK_SKEW_MS`, `MarketingClick`, `isUuid`, `attributedLinkId`. The one `link_clicks` read stays in
  `index.ts` (I/O stays in `index.ts`, as in 5.2). There is no separate `_shared/link-attribution.ts`,
  so the Management API file list does not grow.
- **Diner language** (`wave0-foundation.md` §3.2): `customer_locale` on the customers insert and
  update in `index.ts`. No pricing change.

`PlaceOrderInput` (`packages/database/src/queries/orders.ts`) gains `customer_locale?` and
`marketing_click_id?` in the same step.

---

## 6. Clients: one option tree per branch, no per-tap read

### 6.1 Loader — `packages/database/src/queries/menu.ts`

```ts
export interface ModifierTree {
  /** Linked groups of the branch by id; active options only, position order; rules only when present. */
  groups: Record<string, ModifierGroup>;
  /** Menu item id -> its group ids in link order (link display_order, then compareByPosition). */
  links: Record<string, string[]>;
}
export async function listBranchModifierTree(supabase: FavornomsClient, branchId: string): Promise<ModifierTree>;
```

One PostgREST query, throws on error like `listItemModifierGroups`:

```ts
supabase.from('modifier_groups')
  .select(`id, name, min_select, max_select, is_required, selection_type, display_order, created_at,
           kind, free_quantity, source_group_id,
           modifier_options(id, name, price_delta, is_default, is_active, display_order, created_at, max_quantity,
             modifier_option_rules(target_group_id, effect, min_select, max_select)),
           menu_item_modifiers(menu_item_id, display_order)`)
  .eq('branch_id', branchId)
```

Normalized as `listItemModifierGroups` does (`max_select ?? 1`, `Number(price_delta)`, inactive
options dropped, `compareByPosition`); groups with no link are left out; `rules` omitted when empty.
Normalized (not nested per dish) so a library group shown on 30 dishes is sent once.
`listItemModifierGroups` stays until W-MENU and A-TILL (section 13) remove its only two callers (the
storefront and till item sheets). M-CORE, which owns `menu.ts`, deletes it as its last step once both
have merged.

`listMenuItems`/`mapItem`: add the six nutrition columns to both select strings and map them to
`servingSize`, `proteinG`, `carbsG`, `fatG`, `sodiumMg`, `sugarG` (`Number()` for numerics,
`?? undefined`). `packages/shared/src/types/index.ts` `MenuItem` gains the same six optional fields
next to `calories`; the foundation's formatter slice F3 adds them (it owns that file in wave 0, see
`wave0-foundation.md` §4.2), so they exist before this spec's slices start.

### 6.2 Shared client logic — `packages/shared/src/utils/modifiers.ts`

Type changes (all new fields optional, so every current caller still compiles):

```ts
export interface OptionRule { target_group_id: string; effect: 'show' | 'limit'; min_select: number | null; max_select: number | null }
export interface ModifierOption { /* existing */ max_quantity?: number; rules?: OptionRule[] }
export interface ModifierGroup  { /* existing */ kind?: 'options' | 'size'; free_quantity?: number; source_group_id?: string | null }
export interface SelectedModifier { /* existing; price_delta stays the UNIT delta */ quantity?: number; free_quantity?: number }
```

Selections keep their type, `Record<groupId, Set | string[]>`; **a repeated id is a unit** (`['egg',
'egg']` = 2 eggs). A `Set` (quantity 1 only) still works.

Functions:

| Function | Change |
|---|---|
| `activeGroups(groups, selections)` | new: the mirror of 5.3, returns the visible groups with `min_select`/`max_select` replaced by the effective limits, size group first. Sheets render this. |
| `selectionProblem(groups, selections)` | new: the mirror of `checkSelection`, `{ group_id, option_id?, reason } \| null`. Hidden-group picks are ignored here (clients never send them). |
| `validateSelections(groups, selections, locale)` | same signature; message from `selectionProblem` over active groups; counts units. Existing copy reused (`atLeast`/`atMost`). |
| `defaultSelections` | unchanged (defaults are one unit each; hidden groups keep their defaults until revealed). |
| `modifierDelta(groups, selections)` | units and free units (mirror of 5.3 `priceSelection`), active groups only. |
| `flattenSelections(groups, selections)` | one entry per distinct picked option in active groups, with `quantity` and `free_quantity`. |
| `toggleOption(group, selections, id)` | unchanged behaviour; removing an option removes all its units. Callers pass the active group (effective max). |
| `stepOption(group, selections, id, step: 1 \| -1)` | new: adds/removes one unit, stopping at `max_quantity` and at the group's effective max (returns the selection unchanged, like `toggleOption` at its limit). |
| `entryDelta(m)` / `entryLabel(m)` | new: `unitPrice4(price_delta × ((quantity ?? 1) − (free_quantity ?? 0)))` and `option_name` + `×q` when q > 1. Used by every cart/till display and total. |
| `lineSignature(menuItemId, modifiers, notes)` | tokens `id` or `id*q` (5.1). Unchanged for quantity 1, so stored cart keys stay valid. |
| `optionLineSignature` / `distinctOptionIds` | unchanged (legacy ids). |
| `consolidateOrderLines` | `OrderItemLineInput` gains `modifier_selections?`; key as 5.1; output lines carry both `modifier_option_ids` (distinct) and `modifier_selections`. |
| `dishGroups(tree, itemId)` | new one-liner: `(tree.links[itemId] ?? []).map(id => tree.groups[id]).filter(Boolean)`. |

### 6.3 Storefront item sheet (phone first, tablet)

Files: `apps/web/src/app/r/[restaurant]/[branch]/page.tsx`, `_components/menu-view.tsx`,
`_components/menu-item-sheet.tsx`.

- `page.tsx` (`MenuPage`): add `listBranchModifierTree(supabase, tenant.branch.id).catch(() => null)`
  to the existing `Promise.all`; pass `modifierTree` to `MenuView`.
- `menu-view.tsx`: new prop `modifierTree: ModifierTree | null`, passed to `MenuItemSheet`. Delete the
  `clearItemSheetCache()` effect and its import (the cache goes away). `router.refresh()` on a
  storefront bump brings a fresh tree (section 2.5).
- `menu-item-sheet.tsx`:
  - Delete the per-tap `listItemModifierGroups` read, `groupsCache`, `cacheGeneration`,
    `clearItemSheetCache`. Groups come from `dishGroups(modifierTree, item.id)` synchronously when the
    sheet opens. `recommendations_for_item` stays as is.
  - Selection state becomes `Record<string, string[]>` (the counter's shape) seeded by
    `defaultSelections`.
  - Render `activeGroups(groups, selections)`. Header per group: name, `menu.required` when required,
    then `menu.pickOne` (max 1), `menu.pickExactly {n}` (required, min = max > 1), `menu.pickRange
    {min, max}` (required, 1 < min < max), else `menu.pickUpTo {max}`; plus a `menu.firstFree {n}` chip
    when `free_quantity > 0`. The label is computed from the **effective** limits, so choosing Large
    changes "Pick 1" to "Pick 2" in place.
  - Option rows: `single` groups keep radios; `multiple` groups keep checkboxes for options with
    `max_quantity` 1; an option with `max_quantity > 1` shows the house `QuantityStepper`
    (`@favornoms/ui`, size `md`: 44 px touch targets; `min 0`, `max` = the units it can still take)
    wired to `stepOption`, wrapped in `role="group" aria-label={option name}`. Price text stays the
    option's unit delta (`+$0.50`).
  - A group revealed by a pick appears in its link position with the sheet's existing motion; a
    group hidden again keeps its picks in state (not sent, not priced).
  - Add button: `unitPrice4(item.price + modifierDelta(groups, selections))` as today; disabled with
    the `validateSelections` message when it fails (for example after switching Large → Small with 2
    meats picked: "Pick at most 1 option for Meats"; nothing is dropped silently).
  - `chosen` = `flattenSelections(...)` (carries `quantity`, `free_quantity`); cart key and
    `stashPendingAdd` unchanged otherwise.
  - Nutrition: under the existing calories chip row, one `text-xs text-muted-foreground` line with a
    `menu.nutrition.title` label and only the present values joined by ` · `: serving, protein, carbs,
    fat, sugar, sodium. Nothing rendered when all are empty.
  - `modifierTree === null` (the read failed): no options, as today on a failed read; place-order is
    the judge.
- Layout: the house `Sheet` (`@favornoms/ui`) stays a full-width bottom sheet on both. Phone = single
  column, sticky Add bar as today. Tablet (`sm:` and up): option lists with more than 4 options use
  `sm:grid-cols-2`; steppers keep size `md`.

### 6.4 Cart, reprice, checkout, Order again

| File | Change |
|---|---|
| `apps/web/src/store/cart.ts` | `CartLineModifier` gains `quantity?`, `free_quantity?` (unit `price_delta` unchanged). `cartLineTotal` passes `line.modifiers.map(entryDelta)` to `lineTotal`. `cartLineKey` uses the quantity-aware `lineSignature`. `reprice(…)` gains a 5th optional argument `lineOptions?: ReadonlyMap<lineId, CartLineModifier[] \| null>`: `null` removes the line (counted in `removed`), an array replaces the line's modifiers (counted in `changed` when any `price_delta`/`free_quantity` moved). Persisted carts with no `quantity` read as 1: no storage version bump. |
| `cart/_components/use-cart-reprice.ts` | In its `Promise.all`, replace the `modifier_options` and `menu_item_modifiers` reads with one `listBranchModifierTree` (one fewer request). Derive the existing `unavailableOptionIds`, `optionPrices`, `optionsOffDish` from the tree, and build `lineOptions`: for each dish line, rebuild selections from its modifiers (`option_id` × `quantity`), `selectionProblem` → `null`, else `flattenSelections` with the tree's current prices and free units. |
| `cart/_components/cart-view.tsx` | Option text via `entryLabel(m)` and `entryDelta(m)` (shows "Ranch ×3 (+$0.50)"). |
| `checkout/_components/cart-order-lines.ts` | `orderLinesFromCart` sends `modifier_selections: modifiers.map(m => ({ option_id, quantity: m.quantity ?? 1 }))` and the distinct `modifier_option_ids` (4.1). |
| `checkout/_components/order-errors.ts` | `ORDER_ERRORS`: `['modifier_selection_invalid', 'errors.order.selectionChanged']` **above** the `modifier_inactive` row (substring match; the body carries `hint: modifier_inactive`). `refusedCartPart`: `modifier_selection_invalid` → `{ kind: 'item', id: item_id }` so that dish's lines leave the cart. |
| `orders/_components/reorder-lines.ts` | `PastOption` gains `option_name?`, `quantity?`, `unit_price_delta?`. Matching a copy by name uses `option_name ?? name`; quantities carry over; the live price is the live unit delta. `planReorder` takes the tree's dish groups and drops a dish whose rebuilt picks fail `selectionProblem` (the treatment it already gives an unmet required copy). |
| `orders/_components/orders-list.tsx` | Order again: replace its `modifier_options` and `menu_item_modifiers` reads with `listBranchModifierTree` in the same `Promise.all`. |
| `apps/web/src/lib/pending-cart.ts`, `components/pending-cart-replay.tsx` | No change (they store and replay `CartLineModifier[]` as is). |
| `checkout/_components/checkout-view.tsx` (**seq**: speed team) | Nothing for modifiers v2 (lines go through `cart-order-lines.ts`). The same slice (W-CART) owns it this wave and makes the other specs' changes in it: foundation §4.5 (distances via `formatDistance`, `{minimum}` passed on both `cardAmountTooSmall` calls, step 2) and, after lane step LANE-2, `customer_locale: useLocale()` (foundation §3.2) and `marketing_click_id` + `clearClickId()` (favorites §3.4, step 3). |
| `apps/web/messages/<lang>/errors.json`, `checkout.json` | `order.selectionChanged` (11.2); the foundation's `order.cardAmountTooSmall` and `checkout.json` unit/money keys (`wave0-foundation.md` §4.5) in the same slice. |

### 6.5 Counter (till, tablet first)

| File | Change |
|---|---|
| `apps/admin/src/app/counter/[branchId]/page.tsx` (**seq**: speed team) | Add `listBranchModifierTree(supabase, branchId).catch(() => null)` to its `Promise.all`; pass to `CounterView`. Also (foundation §4.5) pass `distanceUnit={parseDistanceUnit(settings.distance_unit)}`; the page already reads `settings`. |
| `_components/counter-view.tsx` | Pass the tree to `CounterItemSheet`; the place-order payload builder sends `modifier_selections` and the distinct `modifier_option_ids`; option text in the ticket/cart list via `entryLabel`/`entryDelta`. Pass `distanceUnit` on to `CounterDeliveryFields`. |
| `_components/counter-delivery.tsx` | Foundation §4.5: `kmToMiles(…).toFixed(1)` becomes `formatDistance(km, distanceUnit)` (new prop); `delivery.quoted` / `delivery.outOfRangeMax` take the pre-formatted `{distance}` / `{max}`. Then delete `kmToMiles`/`formatMiles` from `packages/maps/src/geo.ts` and their export in `packages/maps/src/index.ts` (no other user). |
| `_components/counter-item-sheet.tsx` | Delete the per-tap `listItemModifierGroups` effect and `loading`; `loadError` = tree is null. Render `activeGroups`. Legend: `item.required`/`item.optional`/`item.requiredUpTo`/`item.optionalUpTo` as today, plus `item.requiredExactly {n}` and `item.requiredRange {min, max}`, plus `item.firstFree {n}`. For an option with `max_quantity > 1` in a multiple group: tapping the option button adds one unit (`stepOption +1`, fast for a cashier); when units > 0 the button shows a `×n` badge and a separate 44 px `−` button (`aria-label` `item.removeOne {name}`) steps down. Enter-to-add unchanged. |
| `_components/counter-pricing.ts` | `unitPrice(base, modifiers)` sums `entryDelta`; `counterLineKey` uses the quantity-aware `lineSignature`. |
| `_components/counter-errors.ts` | `CODES.modifier_selection_invalid = 'selectionInvalid'`. |

### 6.6 Kitchen, receipts, admin orders, driver

No change (4.3). Kitchen files are being edited by the speed team; this spec does not touch them.

---

## 7. Admin (back office)

### 7.1 Shared fields component (new)

`apps/admin/src/app/b/[branchId]/menu/_components/modifier-v2-fields.tsx`, using
`useTranslations('menuExtras.modifiers.v2')` (both pages are under the back office layout, whose
`BACKOFFICE_NAMESPACES` include `menuExtras`):

- `GroupV2Fields({ group, onChange })`: a **Size group** checkbox (sets `kind 'size'`,
  `selection_type 'single'`, `is_required true`, `min_select 1`, `max_select 1`, `free_quantity 0` in
  one patch and disables those inputs while on); a **Free picks** number input (0..99, shown for
  `multiple` groups only) with its hint.
- `OptionMaxQuantityField({ option, onChange })`: **Max each** (1..20), shown for `multiple`,
  non-size groups only, with its hint.
- `OptionRulesEditor({ option, targets, onAdd, onRemove })`: under an option, "When this option is
  picked": a list of its rules and an **Add rule** row: effect select (**Show group** / **Change how
  many in**), target select (`targets`: the candidate groups, excluding the option's own group and
  size groups), and for `limit` the **Min**/**Max** inputs (Min shown only when the target is
  required). Writes go straight to `modifier_option_rules` (`insert` / `delete` by id). Errors map by
  message: `modifier_rule_cycle` → `ruleCycle`, `modifier_rule_depth` → `ruleDepth`,
  `modifier_rule_scope` / `_branch_mismatch` / `_self` → `ruleScope`, else the page's generic error.
  Small pure helper `ruleErrorKey(err)` in the same file, with a test.
- `unsatisfiable(group)`: `is_required && min_select > (active options with max_quantity summed)` →
  a warning line (`unsatisfiable`) on the group card. Uses data already loaded; no query.
- A group targeted by show rules shows "Hidden until {options} is picked" (`hiddenUntil`), computed
  from the loaded rules.

Phone: fields stack in one column; rule rows wrap (effect, target, min/max on separate lines).
Tablet/desktop: `GroupSettings` grid gains the two fields (`sm:grid-cols-4` already); a rule row is
one line.

### 7.2 Library page

- `apps/admin/src/app/b/[branchId]/menu/modifiers/page.tsx`: the groups select adds `kind,
  free_quantity` and `modifier_options(…, max_quantity, modifier_option_rules(id, target_group_id,
  effect, min_select, max_select))`.
- `modifiers/_components/modifiers-manager.tsx`: `Group`/`Option` types gain the fields; the client
  re-read after create (the `.from('modifier_groups').select(…)` near the top) selects the same;
  `GroupSettings` renders `GroupV2Fields`; each option row renders `OptionMaxQuantityField` and
  `OptionRulesEditor` with `targets` = the other library groups of the branch (the scope rule:
  library options target library groups only); group updates include `kind`, `free_quantity`; option
  updates include `max_quantity`.

### 7.3 Dish editor

- `menu/_components/item-modifier-model.ts`: `OptionRow`/`MOption` gain `max_quantity`, `rules`;
  `GroupRow`/`MGroup` gain `kind`, `free_quantity`; `GroupPatch` adds `'kind' | 'free_quantity'`,
  `OptionPatch` adds `'max_quantity'`; `groupFromRow` and `showCopy` carry them (copied rules keep
  their targets; the option ids are remapped by the copy map the RPC already returns). `GroupWrites`
  gains rule writes on the same copy-first path as an option edit: a rule added or removed on an
  option of a **library** group first customizes the group (`customize_item_modifier_group`, which now
  copies existing rules), then writes the rule on the copy's option.
- `menu/_components/item-modifier-editor.tsx` (**seq**: the speed team has uncommitted edits in it):
  its link/group select adds the same columns and the rules embed; renders `GroupV2Fields`, `OptionMaxQuantityField`, `OptionRulesEditor` with `targets`
  = the groups shown on this dish (a dish's own option may target a library group or this dish's own
  group).

### 7.4 Nutrition in the item editor

`menu/_components/menu-manager.tsx` `ItemEditor`: a collapsed `<details>` section **Nutrition
(optional)** after allergens with seven inputs: serving size (text, max 60), calories (int), protein,
carbs, fat, sugar (number, step 0.1, min 0), sodium (int, min 0). Blank saves `null`. The save
`payload` adds `calories`, `serving_size`, `protein_g`, `carbs_g`, `fat_g`, `sodium_mg`, `sugar_g`.
Initial values come from `listMenuItems` (6.1). Phone: 2 columns; tablet: 3.

### 7.5 Favorite counts on the menu cards (from the favorites spec)

The same slice (M-ADMIN) owns `menu-manager.tsx` and `menu/page.tsx` this wave, so it also builds
`wave1-favorites-links-units.md` §2.4: `menu/page.tsx` adds
`supabase.rpc('get_item_favorite_counts' as never, { p_branch_id: branchId } as never)` to its
`Promise.all` (error: log `[menu] favorite counts read failed`, use `{}`; the RPC exists once the
favorites migration is live) and passes `favoriteCounts: Record<string, number>`; `MenuManager` takes
the optional prop (default `{}`) and, after `StockBadge`, renders
`<Badge variant="muted" title={t('card.favoritesBadge', { count })} aria-label={…same}><Heart className="h-3 w-3" /> {count}</Badge>`
when the count is above 0. The string lives in admin `menu.json` (11.5), which this slice owns, not in
the favorites spec's `marketing` namespace.

---

## 8. Tests

Run Deno with an isolated config (an in-repo `deno check`/`deno test` writes `workspaces` into
`package.json`): `deno test --config <scratchpad>/deno.json supabase/functions/_shared/order-pricing.test.ts`.
SQL tests run on a **local stack only**, never on live.

| File (new unless noted) | What it pins |
|---|---|
| `supabase/functions/_shared/order-pricing.cases.ts` | `ORDER_PRICING_CASES`: named vectors `{ groups, picks, expect: { refusal } \| { entries, delta } }` plus money/consolidation/totals vectors. Imports nothing. |
| `supabase/functions/_shared/order-pricing.test.ts` | Deno: every case through `checkSelection`/`priceSelection`; `consolidateLines`; `staffDiscountOf`/`cardServiceFeeOf`/`taxOf`/`giftCardCreditOf`/`orderTotalOf` against today's numbers. |
| `packages/shared/src/utils/order-pricing-parity.test.ts` | vitest: imports the cases **and** `../../../../supabase/functions/_shared/order-pricing` (the `kitchen-lead.test.ts` pattern) and asserts the shared mirror (`selectionProblem`, `flattenSelections`/`modifierDelta`, `consolidateOrderLines` keys, `lineTotal`) gives the same answer for every case. |
| `packages/shared/src/utils/modifiers.test.ts` (extend) | `stepOption` limits; `toggleOption` removes all units; `lineSignature` unchanged for q = 1 and differs for q = 2; `entryDelta`/`entryLabel`; hidden picks kept in state but not flattened. |
| `apps/web/src/store/cart.test.ts` (extend) | `cartLineTotal` with quantity/free; legacy line without `quantity`; `reprice` with `lineOptions` (null removes, array replaces). |
| `.../checkout/_components/order-errors.test.ts` (extend) | `modifier_selection_invalid` → `selectionChanged` and `{ kind: 'item', id }`. |
| `.../orders/_components/reorder-lines.test.ts` (extend) | `option_name` fallback, quantity carried, dish dropped when the rules now refuse it. |
| `apps/admin/.../counter/_components/counter-pricing.test.ts` (extend) | `unitPrice` with quantity/free entries; `counterLineKey` unchanged for q = 1. |
| `apps/admin/.../menu/_components/item-modifier-model.test.ts` (extend) | `changedFields` with the new patch keys; `showCopy` carries `max_quantity` and rules. |
| `apps/admin/.../menu/_components/modifier-v2-fields.test.ts` | `ruleErrorKey` mapping; `unsatisfiable`. |
| `supabase/tests/modifiers_v2.sql` | Rolled back, local stack: the checks (size shape, ranges); guard trigger (each of the five errors, incl. a two-editor cycle A→B then B→A); RLS (anon reads a rule of a readable option; a staff member without `menu.manage` cannot insert; another branch's staff cannot write); `customize_item_modifier_group` copies `kind`/`free_quantity`/`max_quantity` and the rules with mapped option ids; `copy_branch_setup` copies rules with both ids mapped and the nutrition columns; `duplicate_menu_item` copies own-group rules with remapped own targets; a `modifier_options` update bumps `storefront_versions`; anon can select the six nutrition columns. |

Required case vectors (each both engines):

1. Legacy: no rules, all quantity 1 → today's delta (egg +1.00, bacon +2.00 → 3.00), entries' `name` =
   option name.
2. Egg ×2 at 1.00 → entry `price_delta 2.00`, `name "Fried egg ×2"`.
3. Ranch ×3 at 0.50, free 2 → 0.50.
4. Ranch, BBQ, Honey at 0.50, free 2 → only Honey charged (position tie-break).
5. Guac 2.00 + Cheese 1.00, free 1 → Cheese free, 2.00.
6. "No onion" −0.25 and Ketchup 0.00 do not use the free allowance; Ranch 0.50 with free 1 → −0.25.
7. Burrito picked → Tortilla (required) visible; nothing picked in it → `below_min`.
8. Bowl picked → Tortilla hidden, its requirement not enforced; a sent Tortilla pick → `hidden_group`.
9. Large (`limit` Meats max 2): 2 meats ok; Small (`limit` max 1): 2 meats → `above_max`.
10. Two limit rules on one group → smallest max, largest min (clamped).
11. Rule targets library T, dish shows its copy T′ (`source_group_id = T`) → T′ hidden until picked.
12. Egg quantity 3 with `max_quantity 2` → `over_max_quantity`.
13. Single group, two distinct options → `above_max`.
14. `max_select null` reads as 1.
15. Required group, line sends no options → `below_min` (new for the server).
16. Loop A→B, B→A with no outside reveal → both hidden, terminates.
17. Consolidation: egg×1 by ids and egg×1 by selections fold into one line; egg×2 stays apart.
18. Totals: staff 10 % of 23.50, card fee 3 %, tax 8.875 %, gift balance 5.00 → today's figures.

---

## 9. Edge cases

- **E1 Old carts** in localStorage: modifiers without `quantity` read as 1; keys unchanged; no
  migration of storage.
- **E2 Old clients after v12** (a phone still on the old bundle): they send ids only (quantity 1).
  Accepted unless the dish's rules or limits refuse it, then `modifier_selection_invalid`, which they
  show as "no longer available" (`hint`).
- **E3 A rule changes under an open cart** (group turned into a size, a max lowered): the cart page's
  reprice drops the line before checkout (`lineOptions` null) and says so with its existing
  removed-lines notice; if it happens between cart and Place order, the refusal removes the dish
  (`refusedCartPart`).
- **E4 Required group with no active option** (or fewer than `min_select`): every order of that dish is
  refused. Found beforehand by the pre-flight (P1); the admin card shows the warning.
- **E5 Required group with `min_select = 0`**: never enforced, as today (P2 lists them).
- **E6 `max_quantity > 1` in a single or size group**: read as 1 by both engines; the admin hides the
  field there.
- **E7 Free picks on a single group**: allowed and harmless (the one pick is free); the admin shows the
  field for multiple groups only.
- **E8 Switching Large → Small with 2 meats**: the sheet shows the at-most message and blocks Add; it
  never drops a pick by itself.
- **E9 Hidden group's defaults**: kept in state; they appear (and count) when the group is revealed.
- **E10 Rule target unlinked from a dish**: ignored on that dish.
- **E11 Size group plus other groups' rules**: limit rules may come from size options (the main use);
  rules may not target a size group.
- **E12 Line maximum**: 99 dishes × 20 units per option is fine for `numeric` money.
- **E13 Loyalty `free_item`**: unchanged, base price only.
- **E14 Reset of a dish copy**: dish-own rules that targeted that copy are deleted with it (the target
  cascades). The dish editor reloads after reset and shows the rules that remain.
- **E15 Many bumps from one edit**: `customize_item_modifier_group` writes many rows in one
  transaction; open storefronts refresh once per debounce window.
- **E16 `apps/pos`** (legacy, not in the deployed app list) sends dish lines with **no options**: v12
  refuses those lines for dishes with a required group. Confirm it is not deployed before step 2.
- **E17 Tree read fails** on the menu or till page: the sheet shows no options (storefront) or the
  existing load-error note (till); place-order decides.
- **E18 Payload size**: the tree holds linked groups and active options of one branch, normalized; a
  large menu (60 groups, 400 options, 600 links) is roughly 60–80 KB of RSC JSON before compression,
  against one network round trip saved on every dish tap.

---

## 10. Read-only queries for the foundation designer

Run one at a time with the read-only CLI. None writes.

**P0 — live policies the rules policy relies on**

```sql
select tablename, policyname, roles, cmd, qual
  from pg_policies
 where schemaname = 'public'
   and tablename in ('modifier_groups', 'modifier_options', 'menu_item_modifiers')
 order by tablename, policyname;
```

Expect an anon/public `select` policy on each (the storefront reads them signed out). If
`modifier_options` has none for anon, the rules read policy must be written the same way as whatever
lets anon read options today.

**P0b — live bodies to start from (one per call)**: `select pg_get_functiondef('public.customize_item_modifier_group(uuid,uuid)'::regprocedure);`,
the same for `public.copy_branch_setup` (look up its signature with
`select oid::regprocedure from pg_proc where proname = 'copy_branch_setup';`),
`public.duplicate_menu_item(uuid)`, `private.bump_storefront_version()`, and
`select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_bump_storefront_version' and tgrelid = 'public.menu_items'::regclass;`.

**P1 — required groups a diner cannot satisfy (the pre-flight)**

```sql
select r.id as restaurant_id, r.name as restaurant, b.id as branch_id, b.name as branch,
       i.id as menu_item_id, i.name as dish, g.id as group_id, g.name as option_group,
       g.min_select, g.max_select,
       count(o.id) filter (where o.is_active) as active_options
  from public.menu_item_modifiers l
  join public.menu_items i on i.id = l.menu_item_id and i.is_active
  join public.modifier_groups g on g.id = l.modifier_group_id
  join public.branches b on b.id = i.branch_id
  join public.restaurants r on r.id = b.restaurant_id
  left join public.modifier_options o on o.group_id = g.id
 where g.is_required and g.min_select >= 1
 group by r.id, r.name, b.id, b.name, i.id, i.name, g.id, g.name, g.min_select, g.max_select
having count(o.id) filter (where o.is_active) < g.min_select
    or g.min_select > coalesce(g.max_select, 1)
 order by r.name, b.name, i.name, g.name;
```

Every row is a dish that v12 will refuse on every order (and that the storefront already blocks).
Fix the menu (or tell the merchant) before deploying v12.

**P2 — informational: "required" groups that require nothing, and multiple groups capped at 1**

```sql
select b.name as branch, g.name as option_group, g.selection_type, g.is_required, g.min_select, g.max_select
  from public.modifier_groups g join public.branches b on b.id = g.branch_id
 where (g.is_required and g.min_select = 0)
    or (g.selection_type = 'multiple' and g.max_select is null)
 order by b.name, g.name;
```

Neither changes behaviour (both are read today exactly as v12 reads them); listed so nobody mistakes
them for v12 regressions.

---

## 11. i18n keys (all four languages)

Merchant- and diner-entered names are never translated. The shared `SELECTION_COPY` in
`modifiers.ts` is reused as is.

### 11.1 `apps/web/messages/<lang>/menu.json`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `pickExactly` | Pick {n} | Elige {n} | Chọn {n} | เลือก {n} |
| `pickRange` | Pick {min} to {max} | Elige de {min} a {max} | Chọn từ {min} đến {max} | เลือก {min} ถึง {max} |
| `firstFree` | First {n} free | Los primeros {n} gratis | {n} phần đầu miễn phí | ฟรี {n} ชิ้นแรก |
| `nutrition.title` | Nutrition | Nutrición | Dinh dưỡng | โภชนาการ |
| `nutrition.serving` | Serving {size} | Porción {size} | Khẩu phần {size} | หนึ่งที่ {size} |
| `nutrition.protein` | Protein {n} g | Proteína {n} g | Đạm {n} g | โปรตีน {n} ก. |
| `nutrition.carbs` | Carbs {n} g | Carbohidratos {n} g | Tinh bột {n} g | คาร์โบไฮเดรต {n} ก. |
| `nutrition.fat` | Fat {n} g | Grasa {n} g | Chất béo {n} g | ไขมัน {n} ก. |
| `nutrition.sugar` | Sugar {n} g | Azúcar {n} g | Đường {n} g | น้ำตาล {n} ก. |
| `nutrition.sodium` | Sodium {n} mg | Sodio {n} mg | Natri {n} mg | โซเดียม {n} มก. |

### 11.2 `apps/web/messages/<lang>/errors.json` (under `order`)

| Key | en | es | vi | th |
|---|---|---|---|---|
| `selectionChanged` | The choices for a dish in your cart changed, so we took it out. Please add it again. | Cambiaron las opciones de un plato de tu carrito, así que lo quitamos. Agrégalo de nuevo. | Lựa chọn của một món trong giỏ đã thay đổi nên chúng tôi đã bỏ món đó ra. Vui lòng thêm lại. | ตัวเลือกของเมนูในตะกร้ามีการเปลี่ยนแปลง เราจึงนำเมนูนั้นออก โปรดเพิ่มใหม่อีกครั้ง |

### 11.3 `apps/admin/messages/<lang>/counter.json`

| Key | en | es | vi | th |
|---|---|---|---|---|
| `item.requiredExactly` | Required · {n} | Obligatorio · {n} | Bắt buộc · {n} | บังคับ · {n} |
| `item.requiredRange` | Required · {min} to {max} | Obligatorio · de {min} a {max} | Bắt buộc · {min} đến {max} | บังคับ · {min} ถึง {max} |
| `item.firstFree` | First {n} free | Los primeros {n} gratis | {n} lượt đầu miễn phí | ฟรี {n} ชิ้นแรก |
| `item.removeOne` | Remove one {name} | Quitar un {name} | Bớt một {name} | ลด {name} หนึ่งชิ้น |
| `errors.selectionInvalid` | The options on one of these dishes no longer follow the menu's rules. Take the dish off and add it again. | Las opciones de uno de estos platos ya no cumplen las reglas del menú. Quita el plato y agrégalo de nuevo. | Tùy chọn của một món không còn đúng quy định của thực đơn. Bỏ món đó ra rồi thêm lại. | ตัวเลือกของเมนูหนึ่งไม่ตรงกับกติกาของเมนูแล้ว นำเมนูออกแล้วเพิ่มใหม่อีกครั้ง |

### 11.4 `apps/admin/messages/<lang>/menuExtras.json` (under `modifiers.v2`)

| Key | en | es | vi | th |
|---|---|---|---|---|
| `isSize` | Size group: shown first, diner picks exactly one | Grupo de tamaño: aparece primero y el cliente elige exactamente uno | Nhóm kích cỡ: hiện đầu tiên, khách chọn đúng một | กลุ่มขนาด: แสดงเป็นข้อแรก ลูกค้าเลือกหนึ่งอย่างพอดี |
| `freeQuantity` | Free picks | Elecciones gratis | Lượt chọn miễn phí | จำนวนที่เลือกได้ฟรี |
| `freeQuantityHint` | This many picks are free. The cheapest are free first. | Esta cantidad de elecciones es gratis. Las más baratas van primero. | Ngần này lượt chọn được miễn phí. Lượt rẻ nhất được miễn phí trước. | เลือกได้ฟรีตามจำนวนนี้ ชิ้นที่ถูกที่สุดจะฟรีก่อน |
| `maxQuantity` | Max each | Máximo de cada uno | Tối đa mỗi loại | สูงสุดต่ออย่าง |
| `maxQuantityHint` | 1 = on or off. 2 or more shows a − / + counter. | 1 = sí o no. 2 o más muestra un contador − / +. | 1 = bật hoặc tắt. Từ 2 trở lên sẽ hiện bộ đếm − / +. | 1 = เลือกหรือไม่เลือก ตั้ง 2 ขึ้นไปจะมีปุ่ม − / + ให้เพิ่มลดจำนวน |
| `rulesTitle` | When this option is picked | Cuando se elige esta opción | Khi chọn tùy chọn này | เมื่อเลือกตัวเลือกนี้ |
| `addRule` | Add rule | Agregar regla | Thêm quy tắc | เพิ่มกติกา |
| `effectShow` | Show group | Mostrar grupo | Hiện nhóm | แสดงกลุ่ม |
| `effectLimit` | Change how many in | Cambiar cuántos en | Đổi số lượng chọn trong | เปลี่ยนจำนวนที่เลือกได้ใน |
| `target` | Group | Grupo | Nhóm | กลุ่ม |
| `min` | Min | Mín. | Tối thiểu | ต่ำสุด |
| `max` | Max | Máx. | Tối đa | สูงสุด |
| `removeRule` | Remove rule | Quitar regla | Xóa quy tắc | ลบกติกา |
| `hiddenUntil` | Hidden until {options} is picked | Oculto hasta que se elija {options} | Ẩn cho đến khi chọn {options} | ซ่อนไว้จนกว่าจะเลือก {options} |
| `ruleCycle` | Groups cannot reveal each other in a loop. | Los grupos no pueden mostrarse entre sí en un ciclo. | Các nhóm không thể hiện lẫn nhau theo vòng lặp. | กลุ่มไม่สามารถแสดงซึ่งกันและกันเป็นวงได้ |
| `ruleDepth` | Groups can be nested at most 3 levels deep. | Los grupos pueden anidarse hasta 3 niveles. | Các nhóm chỉ lồng nhau tối đa 3 cấp. | ซ้อนกลุ่มได้ไม่เกิน 3 ชั้น |
| `ruleScope` | This group cannot be used in a rule here. | Este grupo no se puede usar en una regla aquí. | Không thể dùng nhóm này trong quy tắc ở đây. | ใช้กลุ่มนี้ในกติกาที่นี่ไม่ได้ |
| `unsatisfiable` | Required, but it has fewer active options than its minimum. Dishes that show it cannot be ordered. | Obligatorio, pero tiene menos opciones activas que su mínimo. Los platos que lo muestran no se pueden pedir. | Bắt buộc nhưng số tùy chọn đang bật ít hơn mức tối thiểu. Không thể đặt các món có nhóm này. | ตั้งเป็นบังคับเลือก แต่ตัวเลือกที่เปิดอยู่น้อยกว่าจำนวนต่ำสุด เมนูที่ใช้กลุ่มนี้จะสั่งไม่ได้ |

### 11.5 `apps/admin/messages/<lang>/menu.json` (under `nutrition`)

| Key | en | es | vi | th |
|---|---|---|---|---|
| `title` | Nutrition (optional) | Nutrición (opcional) | Dinh dưỡng (không bắt buộc) | ข้อมูลโภชนาการ (ไม่บังคับ) |
| `servingSize` | Serving size | Tamaño de la porción | Khẩu phần | ขนาดหนึ่งที่ |
| `servingSizePlaceholder` | e.g. 1 bowl (450 g) | p. ej. 1 tazón (450 g) | vd. 1 tô (450 g) | เช่น 1 ชาม (450 ก.) |
| `calories` | Calories (kcal) | Calorías (kcal) | Năng lượng (kcal) | พลังงาน (กิโลแคลอรี) |
| `protein` | Protein (g) | Proteína (g) | Đạm (g) | โปรตีน (ก.) |
| `carbs` | Carbs (g) | Carbohidratos (g) | Tinh bột (g) | คาร์โบไฮเดรต (ก.) |
| `fat` | Fat (g) | Grasa (g) | Chất béo (g) | ไขมัน (ก.) |
| `sodium` | Sodium (mg) | Sodio (mg) | Natri (mg) | โซเดียม (มก.) |
| `sugar` | Sugar (g) | Azúcar (g) | Đường (g) | น้ำตาล (ก.) |

Under `card` in the same file (section 7.5):

| Key | en | es | vi | th |
|---|---|---|---|---|
| `favoritesBadge` | {count, plural, one {# customer saved this as a favorite} other {# customers saved this as a favorite}} | {count, plural, one {# cliente guardó esto como favorito} other {# clientes guardaron esto como favorito}} | {count, plural, other {# khách đã lưu món này vào yêu thích}} | {count, plural, other {ลูกค้า # คนบันทึกเมนูนี้เป็นรายการโปรด}} |

The admin counter strings changed by the foundation (`delivery.quoted`, `delivery.outOfRangeMax`) are
in `wave0-foundation.md` §11.3; this spec's till slice writes them because it owns `counter.json`.

`apps/admin/src/i18n/sections.test.ts` (speed team, new) checks that each namespace a component uses
is in its layout's list; every key above is in a namespace already listed for its layout
(`menu`, `menuExtras`, `counter` in back office; `counter` in the till).

---

## 12. Implementation slices and file ownership

The ownership map and order for this spec, the foundation spec and the favorites/links spec are one
plan, in section 13. This spec's work is in these slices of it:

| First draft of this spec | Slice in section 13 | What changed |
|---|---|---|
| S1 Database | **M1** | `packages/database/src/types.ts` left out (no slice edits it before Z; section 2.7). |
| S2 Place-order lane | **LANE**, step LANE-1 | The lane also owns `packages/database/src/queries/orders.ts` (three specs add fields to `PlaceOrderInput`) and does step LANE-2 (section 5.5). |
| S3 Shared client core and loader | **M-CORE** | `packages/shared/src/types/index.ts` moved to the foundation's F3; `orders.ts` moved to LANE. M-CORE deletes `listItemModifierGroups` last. |
| S4a Storefront menu and sheet | **W-MENU**, step 1 | The same slice later wires favorites into the same three files (step 2). |
| S4b Cart, checkout, Order again | **W-CART**, step 1 | The slice also owns `checkout-view.tsx` and `checkout.json` for the foundation's and the links spec's checkout changes (steps 2 and 3). |
| S5 Till | **A-TILL** | Also the foundation's counter distance change (`counter-delivery.tsx`, `packages/maps`). `counter/[branchId]/page.tsx` is **seq**. |
| S6 Admin editors and nutrition | **M-ADMIN** | Also the favorites heart counts on the menu cards (section 7.5) and admin `menu/page.tsx`. `item-modifier-editor.tsx` is **seq**. |

Contracts between slices are the names in sections 2–6 and the table in 13.4. W-MENU writes
`CartLineModifier` objects through `flattenSelections` (M-CORE), so it does not need W-CART's files.
Deploy order is section 4.4, placed in the whole-wave order in 13.3.

### Done means

- `pnpm turbo test` and typecheck green; Deno test green with the isolated config; SQL test green on a
  local stack.
- On demo restaurant 3333 (local stack copy or after deploy): a dish with Bowl/Burrito → Tortilla/Rice,
  a Size group with a Large limit rule, a Sauces group with free 2 and max each 3, and nutrition; the
  storefront and the till price it the same as place-order stores it; the kitchen ticket reads
  "Ranch ×3"; no network request when a dish sheet opens except `recommendations_for_item`.
- P1 returns no rows on live (or the owner has been told which dishes it lists) before v12 is deployed.

---

## 13. Implementation order and ownership across wave 0/1

One map for three specs: `wave0-foundation.md` (here "F"), this spec ("M") and
`wave1-favorites-links-units.md` ("L"). Where a spec's own slice list differs, this section wins.

Rules:

- Every file below belongs to exactly **one** slice. A slice makes every spec's changes in the files it
  owns; the spec sections named on the slice say what they are.
- A slice with steps is one agent working in that order; a later step waits for the slices named.
- **seq**: the speed team edited the file. Its work landed in commit `25d31f7` ("Speed: edge functions
  in the database region…", 2026-12-16 04:57), so Gate 0 below is met: start from that commit (or
  later) and find code by function name, not line. If the speed team reopens any **seq** file, that
  slice waits again.
- At most 4 agents run at once.
- Only the orchestrator applies migrations to live (the one CLI user), in version order, after the
  owner's go-ahead and only once the database is under 500 MB (F §15 risk 1). SQL suites run on a
  local stack only, never on 122.
- Nobody edits `packages/database/src/types.ts` before slice Z (F F10, M 2.7, L D11).

### 13.1 Slices and their files

**Gate 0 (met by `25d31f7`).** The speed team's work is merged. Its files that slices below edit: `packages/database/src/queries/{billing,orders}.ts`,
`apps/web/src/app/r/[restaurant]/[branch]/{page.tsx, _components/menu-view.tsx, _components/menu-item-sheet.tsx, account/_components/account-view.tsx, checkout/_components/checkout-view.tsx, orders/[orderNumber]/page.tsx}`,
`apps/admin/src/app/{platform/page.tsx, counter/[branchId]/page.tsx, b/[branchId]/deliveries/page.tsx, b/[branchId]/menu/_components/item-modifier-editor.tsx, kitchen/[branchId]/_components/kitchen-view.tsx, kitchen/[branchId]/_components/kitchen-model.ts}`,
`apps/admin/src/components/sidebar.tsx`, `apps/admin/src/i18n/sections.ts`.

#### Wave 0 (foundation)

| Slice | Files (all of them; nobody else touches these in waves 0–1) | Spec | Waits for |
|---|---|---|---|
| **F1** Foundation database | `supabase/migrations/20261217100000_phase2_foundation.sql` (new), `supabase/migrations/20261217100100_phase2_demo_feature_grants.sql` (new), `supabase/tests/phase2_foundation.sql` (new), `supabase/tests/delivery_hours_outside_opening.sql` | F §2.3, §2.7, §7, §13 | Gate 0 not needed |
| **F2** Feature registry, platform console | `packages/shared/src/utils/entitlements.ts`, `entitlements.test.ts`; `supabase/functions/_shared/entitlements.ts`; `apps/admin/src/lib/edge-entitlements.test.ts`; `apps/admin/src/app/platform/_components/platform-billing.ts`, `platform-billing.test.ts`; `apps/admin/src/app/platform/subscriptions/_components/subscriptions-manager.tsx`; `apps/admin/src/app/platform/plans/_components/plans-manager.tsx`; `apps/admin/messages/{en,es,vi,th}/platformBilling.json` | F §2.1, §2.4, §2.6, §11.2 | — |
| **F3** Formatters, shared types | `packages/shared/src/utils/format.ts` (new), `format.test.ts` (new), `format-edge.test.ts` (new), `packages/shared/src/utils/index.ts`; `supabase/functions/_shared/format.ts` (new); `packages/shared/src/types/index.ts` (`BranchSettings.distanceUnit?` and the six `MenuItem` nutrition fields for M) | F §4.2 | — |
| **F4** Platform health card | `apps/admin/src/app/platform/_components/platform-health.tsx` (new), `platform-health.test.ts` (new), `platform-dashboard.tsx`; `apps/admin/src/app/platform/page.tsx` (**seq**); `apps/admin/messages/{en,es,vi,th}/platform.json` | F §6, §11.5 | Gate 0 for `page.tsx` only |
| **F5** Per-person language | `apps/web/src/components/locale-switcher.tsx`, `apps/admin/src/components/locale-switcher.tsx`, `apps/driver/src/components/push-subscriber.tsx` | F §3.2 | F1 merged (RPC names) |
| **F6** Admin units and money | `apps/admin/src/app/b/[branchId]/branch/_components/units-card.tsx` (new), `branch-settings.tsx`, `delivery-settings-card.tsx`, `service-fee-card.tsx`, `tip-settings-card.tsx`; `packages/shared/src/utils/delivery-settings.ts`, `delivery-settings.test.ts`; `apps/admin/src/app/b/[branchId]/deliveries/_components/dispatch-model.ts`, `dispatch-model.test.ts`, `live-ops-model.ts`, `live-ops-model.test.ts`, `live-ops-view.tsx`; `apps/admin/src/app/b/[branchId]/deliveries/page.tsx` (**seq**); `apps/admin/src/app/b/[branchId]/payouts/_components/withdrawal-actions.tsx`; `apps/admin/src/app/b/[branchId]/promos/_components/promos-manager.tsx` (and the caller of `describe.minimum`); `apps/admin/messages/{en,es,vi,th}/branch.json`, `branchOps.json`, `deliveries.json`, `kitchen.json`, `promos.json` | F §4.3, §4.5, §11.3 | F3 |
| **F7** Driver units and money | `apps/driver/src/app/app/profile/_components/profile-view.tsx`, `apps/driver/src/app/app/active/_components/active-view.tsx`, `apps/driver/src/app/app/home/_components/home-view.tsx`, `apps/driver/src/app/app/map/_components/coverage-map-view.tsx`, `apps/driver/src/app/app/earnings/page.tsx`, `apps/driver/src/app/app/earnings/receipt/[withdrawalId]/page.tsx`, `apps/driver/src/app/app/history/page.tsx`; `apps/driver/src/components/dispatch-sheet.tsx`; `apps/driver/messages/{en,es,vi,th}/profile.json`, `active.json`, `coverage.json`, `dispatch.json`, `home.json` | F §4.4, §4.5, §11.4 | F1 merged, F3 |
| **F8** Notifications | `supabase/functions/_shared/notify-catalog.ts` (new), `supabase/functions/notify-worker/index.ts`, `packages/shared/src/i18n/notify-catalog-edge.test.ts` (new) | F §3.3, §5, §11.6 | F3 (`_shared/format.ts`) |
| **F9** Foundation speed-team files | `packages/database/src/queries/billing.ts` (**seq**), `packages/database/src/queries/tenant.ts`, `apps/web/src/lib/tenant.ts`; `apps/web/src/app/r/[restaurant]/[branch]/orders/[orderNumber]/_components/order-tracking.tsx` and `apps/web/src/app/r/[restaurant]/[branch]/orders/[orderNumber]/page.tsx` (**seq**; only if the unit must be passed down); `apps/web/messages/{en,es,vi,th}/tracking.json`; `apps/admin/src/app/kitchen/[branchId]/page.tsx`, `apps/admin/src/app/kitchen/[branchId]/_components/kitchen-view.tsx` (**seq**), `apps/admin/src/app/kitchen/[branchId]/_components/kitchen-model.ts` (**seq**), `kitchen-model.test.ts` (**seq**; only if a `formatMoney` case is added) | F §2.5, §4.5 | Gate 0, F2, F3, F6 (`dispatch-model.ts` unit parameter) |

#### Wave 1

| Slice | Files | Spec | Waits for |
|---|---|---|---|
| **L0** i18n namespaces (≈5 min; the L2 agent does it first and commits before L1 and L3 branch) | `scripts/i18n/namespaces.json` (`favorites` → web, `marketing` → admin); `apps/web/src/i18n/messages.ts`, `apps/admin/src/i18n/messages.ts` (regenerated by running `scripts/i18n/scaffold.mjs`); `apps/admin/src/i18n/sections.ts` (**seq**; `'marketing'` added to `BACKOFFICE_NAMESPACES`, or `sections.test.ts` fails and the back office shows key paths). The scaffold also writes empty web `favorites` / admin `marketing` message stubs in 4 languages; their content belongs to L1 / L3. | L §4 | Gate 0 |
| **M1** Modifiers database | `supabase/migrations/20261218090000_modifiers_v2.sql` (new), `supabase/tests/modifiers_v2.sql` (new) | M §2, §8, §10 | the orchestrator's read-only queries P0/P0b (M §10) |
| **LANE** Place-order lane (one agent for the whole Phase 2 run) | `supabase/functions/_shared/order-pricing.ts` (new), `order-pricing.cases.ts` (new), `order-pricing.test.ts` (new); `supabase/functions/place-order/index.ts`, `CHANGELOG.md`; `packages/database/src/queries/orders.ts` (**seq**); `apps/web/src/lib/link-attribution-edge.test.ts` (new) | M §4, §5; F §3.2; L §3.4 | Gate 0 |
| **M-CORE** Shared modifier core and loader | `packages/shared/src/utils/modifiers.ts`, `modifiers.test.ts`; `packages/shared/src/utils/order-pricing-parity.test.ts` (new); `packages/database/src/queries/menu.ts` | M §3, §6.1, §6.2, §8 | F3 (types); the parity test waits for LANE-1's `order-pricing.ts` |
| **L2** Links: database, redirect, click capture | `supabase/migrations/20261218110000_link_tracking.sql` (new), `supabase/tests/link_tracking.sql` (new); `apps/web/src/app/l/[code]/route.ts` (new), `apps/web/src/app/l/[code]/countable.ts` (new), `apps/web/src/app/l/[code]/countable.test.ts` (new); `apps/web/src/lib/link-click.ts` (new), `apps/web/src/lib/link-click.test.ts` (new); `apps/web/src/components/link-click-capture.tsx` (new); `apps/web/src/app/r/[restaurant]/[branch]/layout.tsx`; `apps/web/src/components/cookie-banner.tsx`; `apps/web/src/app/robots.ts` | L §3.1–3.3, §3.6 | F1 merged (`private.branch_feature_on`) |
| **W-MENU** Storefront menu and item sheet | `apps/web/src/app/r/[restaurant]/[branch]/page.tsx` (**seq**), `_components/menu-view.tsx` (**seq**), `_components/menu-item-sheet.tsx` (**seq**); `apps/web/messages/{en,es,vi,th}/menu.json` | M §6.3, §11.1; L §2.2 | step 1 (modifiers v2): M-CORE. Step 2 (favorites wiring, heart in the sheet heading): L1 step 1 |
| **W-CART** Cart, checkout, Order again | `apps/web/src/store/cart.ts`, `cart.test.ts`; `apps/web/src/app/r/[restaurant]/[branch]/cart/_components/use-cart-reprice.ts`, `cart-view.tsx`; `.../checkout/_components/cart-order-lines.ts`, `order-errors.ts`, `order-errors.test.ts`, `checkout-view.tsx` (**seq**); `.../orders/_components/reorder-lines.ts`, `reorder-lines.test.ts`, `orders-list.tsx`; `apps/web/messages/{en,es,vi,th}/errors.json`, `checkout.json` | M §6.4, §11.2; F §3.2, §4.5; L §3.4 (client side) | step 1 (modifiers v2): M-CORE and LANE-1's first commit. Step 2 (checkout units, `{minimum}`): F3, F9 (`tenant.ts`). Step 3 (`customer_locale`, `marketing_click_id`, `clearClickId`): LANE-2's `orders.ts`, L2's `link-click.ts` |
| **A-TILL** Till | `apps/admin/src/app/counter/[branchId]/page.tsx` (**seq**); `apps/admin/src/app/counter/[branchId]/_components/counter-view.tsx`, `counter-item-sheet.tsx`, `counter-pricing.ts`, `counter-pricing.test.ts`, `counter-errors.ts`, `counter-delivery.tsx` (all in that `_components` folder); `apps/admin/messages/{en,es,vi,th}/counter.json`; `packages/maps/src/geo.ts`, `packages/maps/src/index.ts` | M §6.5, §11.3; F §4.5 (counter rows) | M-CORE, LANE-1's first commit, F3 |
| **M-ADMIN** Admin modifier editors, nutrition, favorite counts | `apps/admin/src/app/b/[branchId]/menu/_components/modifier-v2-fields.tsx` (new), `modifier-v2-fields.test.ts` (new), `item-modifier-editor.tsx` (**seq**), `item-modifier-model.ts`, `item-modifier-model.test.ts`, `menu-manager.tsx`; `apps/admin/src/app/b/[branchId]/menu/modifiers/page.tsx`, `apps/admin/src/app/b/[branchId]/menu/modifiers/_components/modifiers-manager.tsx`; `apps/admin/src/app/b/[branchId]/menu/page.tsx`; `apps/admin/messages/{en,es,vi,th}/menuExtras.json`, `menu.json` | M §7, §11.4, §11.5; L §2.4 | M-CORE |
| **L1** Favorites: database and storefront pieces | `supabase/migrations/20261218100000_customer_favorites.sql` (new), `supabase/tests/customer_favorites.sql` (new); `apps/web/src/app/r/[restaurant]/[branch]/_components/favorites.tsx` (new), `favorites-model.ts` (new), `favorites-model.test.ts` (new); `apps/web/src/app/r/[restaurant]/[branch]/account/favorites/page.tsx` (new), `apps/web/src/app/r/[restaurant]/[branch]/account/favorites/_components/favorites-view.tsx` (new); `apps/web/src/lib/effective-prices.ts` (new), `effective-prices.test.ts` (new); `apps/web/src/app/r/[restaurant]/[branch]/account/_components/account-view.tsx` (**seq**); `apps/web/messages/{en,es,vi,th}/favorites.json` (content; L0 creates the empty file) | L §2.1, §2.3, §2.5, §4.1 | step 1 (all but the Favorites page): L0. Step 2 (Favorites page and view): W-MENU step 1 (`MenuItemSheet`'s `modifierTree` prop), M-CORE (`listBranchModifierTree`) |
| **L3** Admin: Links page, sidebar, reports | `apps/admin/src/app/b/[branchId]/links/page.tsx` (new), `apps/admin/src/app/b/[branchId]/links/_components/links-manager.tsx` (new), `apps/admin/src/app/b/[branchId]/links/_components/link-qr-sheet.tsx` (new), `apps/admin/src/app/b/[branchId]/links/_lib/link-code.ts` (new), `apps/admin/src/app/b/[branchId]/links/_lib/link-code.test.ts` (new); `apps/admin/src/app/b/[branchId]/reports/_components/section-links.tsx` (new), `report-queries.ts`, `reports-view.tsx`, `section-menu.tsx`; `apps/admin/src/components/sidebar.tsx` (**seq**); `apps/admin/messages/{en,es,vi,th}/marketing.json` (content; L0 creates the empty file) | L §3.5, §3.7, §4.2 | L0, F2 (`link_tracking` in `FeatureKey`) |
| **Z** Wave close | `packages/database/src/types.ts` (one regeneration, after every wave 0/1 migration is live); `packages/shared/src/i18n/message-units.test.ts` (new; guard test, F §13) | F F10, F §13 | every other slice merged |

Steps inside **LANE**:

- **LANE-1 = place-order v12.0** (M §4–5). First commit: `PlaceOrderInput.items[].modifier_selections?`
  in `orders.ts` alone, so W-CART and A-TILL can type their payloads. Then the extraction, the engine,
  `index.ts`, the CHANGELOG entry and the Deno tests.
- **LANE-2 = place-order v12.1** (M §5.5): `customer_locale` (F §3.2) and link attribution (L §3.4:
  pure part in `order-pricing.ts`, the read in `index.ts`), `PlaceOrderInput.customer_locale?` and
  `marketing_click_id?`, `apps/web/src/lib/link-attribution-edge.test.ts`. Waits for LANE-1 to be live
  and stable and for L2's migration file (it names `orders.marketing_link_id`).

Last step of **M-CORE**: delete `listItemModifierGroups` from `menu.ts` once W-MENU step 1 and A-TILL
have merged (they remove its only callers).

### 13.2 Order (who runs together)

```
Gate 0   speed team merged (25d31f7, done); database under 500 MB before any live migration
Wave 0-A F1 · F2 · F3 · F4                       4 agents, no shared file
Wave 0-B F5 · F6 · F7 · F8                       after F3 merged (F5, F7 also after F1 merged)
Wave 0-C F9                                      after F2, F3, F6; start when a 0-B agent frees up
Wave 1-A L0 (by the L2 agent, first) → L2 · M1 · LANE-1 · M-CORE
                                                 4 agents; M-CORE's parity test last
Wave 1-B W-MENU step 1 · W-CART steps 1–2 · A-TILL · M-ADMIN
                                                 after M-CORE and LANE-1's first commit
                                                 (W-CART step 2 also after F9)
Wave 1-C L1 · L3 · LANE-2                        L1 step 2 after W-MENU step 1;
                                                 LANE-2 after LANE-1 is live and L2 merged
Wave 1-D W-MENU step 2 · W-CART step 3 · M-CORE last step
                                                 after L1 step 1 / LANE-2 + L2 / W-MENU + A-TILL
Close    Z
```

L1 step 1 and L3 share no file with waves 1-A and 1-B, so either may start earlier when an agent is
free (L3 needs F2 and L0; L1 needs L0). No two slices in one row share a file (13.1 is a partition).

### 13.3 Live deploy order

1. F1 `20261217100000_phase2_foundation.sql` (owner's go; database under 500 MB). Checks in F §7.
2. Admin with F2 and F4; notify-worker with F8; then web/admin/driver with F5, F6, F7, F9.
3. Migrations in version order: M1 `20261218090000_modifiers_v2.sql`, L1 `20261218100000_customer_favorites.sql`,
   L2 `20261218110000_link_tracking.sql` (needs F1's `private.branch_feature_on`).
4. place-order v12.0 (LANE-1; Management API file list in M §4.4; only after M §10 query P1 returns no
   rows or the owner has been told which dishes it lists). Then web and admin with W-MENU 1,
   W-CART 1–2, A-TILL, M-ADMIN.
5. Web and admin with L1, L2, L3 and W-MENU step 2. Favorites go live for everyone (no key); links
   only where `link_tracking` is granted.
6. place-order v12.1 (LANE-2; needs `orders.marketing_link_id` live), then web with W-CART step 3.
7. F1's `20261217100100_phase2_demo_feature_grants.sql` whenever the owner says (any time after
   step 1; it turns `link_tracking` and the other preview keys on for 3333 only).
8. Z: regenerate `types.ts` from live; add the guard test.

### 13.4 Contracts between slices

| Contract | Made by | Used by |
|---|---|---|
| `FEATURE_KEYS`/`FeatureKey` with `link_tracking`, `featureLabel`, `branchFeatureOn` | F2 | L3 (`sidebar.tsx` `feature: 'link_tracking'`, `LockedFeature`), F9 (`StorefrontStatus.features`) |
| `private.branch_feature_on(branch, key)` | F1 | L2's `record_link_click` and `get_branch_links_report` |
| `formatDistance`, `parseDistanceUnit`, `DistanceUnit`, `formatMoney`, `currencySymbol` | F3 | F6, F7, F8, F9, A-TILL, W-CART |
| `MenuItem` nutrition fields; `BranchSettings.distanceUnit?` | F3 | M-CORE, M-ADMIN; F9, W-CART |
| `parseSettings` fills `distanceUnit` | F9 | W-CART step 2 |
| `describeDispatchFailure`/`readDispatchAnswer`/`dispatchLine` take `unit`; `kitchen.json` `{distance}` | F6 | F9 (`kitchen-view.tsx`) |
| `PlaceOrderInput.items[].modifier_selections?` | LANE-1 | W-CART, A-TILL |
| `PlaceOrderInput.customer_locale?`, `marketing_click_id?` | LANE-2 | W-CART step 3 |
| `listBranchModifierTree`, `ModifierTree`, `dishGroups`, `activeGroups`, `selectionProblem`, `stepOption`, `flattenSelections`, `entryDelta`, `entryLabel` | M-CORE | W-MENU, W-CART, A-TILL, L1 step 2 |
| `MenuItemSheet` prop `modifierTree: ModifierTree \| null` | W-MENU step 1 | L1 step 2 (Favorites page) |
| `FavoritesProvider`, `FavoriteButton`, `useFavorites`, `readGuest`, `clearGuest`, `itemsInOrder` | L1 step 1 | W-MENU step 2 |
| `readClickId`, `clearClickId` | L2 | W-CART step 3 |
| RPC `get_item_favorite_counts` | L1 migration | M-ADMIN (runtime only; a failed read gives `{}`) |
| `orders.marketing_link_id` | L2 migration | LANE-2 |
| Namespaces `favorites` (web), `marketing` (admin back office) | L0 | L1, L3, W-MENU step 2 |
| `modifier_groups_size_shape_check` keeps size groups required | M1 | L1's `get_my_favorites.needs_choices` (no change needed there) |

### 13.5 Not edited by any slice in waves 0–1

`packages/database/src/types.ts` (until Z), `packages/database/src/queries/driver.ts`,
`apps/driver/src/components/driver-session.tsx`, every `layout.tsx` except
`apps/web/src/app/r/[restaurant]/[branch]/layout.tsx` (L2), `apps/admin/src/lib/capabilities.ts`,
`apps/web/src/app/r/[restaurant]/[branch]/_components/combo-sheet.tsx`,
`apps/admin/src/app/b/[branchId]/reports/page.tsx`, `apps/admin/messages/*/{reports,shell}.json`,
`apps/web/messages/*/{storefront,account}.json`, `apps/web/src/middleware.ts`,
`supabase/functions/export-csv`, `private.bump_storefront_version` outside M1, `storefront_status`
outside F1.
