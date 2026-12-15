# Wave 1 spec: Favorites (C1) and tracked links (C6)

2026-12-16. Inputs: [PHASE-2-ANALYSIS-2026-12-16.md](../PHASE-2-ANALYSIS-2026-12-16.md) (Critic sections, Area C "WAVE F", Area I steps 2, 5-8), the owner's answers in [PHASE-2-DECISIONS-2026-12-16.md](../PHASE-2-DECISIONS-2026-12-16.md), [GLOSSARY.md](../../GLOSSARY.md). Code was read on branch `owner-requests-2026-09-04` while the speed team had uncommitted edits in the storefront menu, item sheet, checkout, account view, admin sidebar and layouts. Every file below is named by path and function, never by line.

## 0. Scope and decisions

In scope:

- **Favorites (C1)**: a heart on menu items, a "Your favorites" row on the menu, a Favorites page in the account with one-tap add, guest hearts kept on the device and merged on sign-in, heart counts for the merchant in the admin menu and in Reports.
- **Tracked links (C6)**: per-channel links `app.favornoms.com/l/<code>` with QR, bot-filtered click counting, last-click 30-day attribution of orders, a Links admin page, a Links section in Reports, click retention sized for the 500 MB Free plan.

Not in this spec:

- **The distance and currency card** (branch settings), the driver unit toggle and the formatters. The foundation spec owns the data, the formatters and the card (`units-card.tsx`, foundation slice F6 in `wave1-modifiers-v2.md` §13). This spec only formats money with the existing `formatCurrency(amount, currency)` from `@favornoms/shared` and the branch's `settings.currency`, the same way `apps/admin/src/app/b/[branchId]/reports/page.tsx` does today.
- Link targets that open one dish or pre-fill a promo code, a CSV export kind `links`, the AI Analyst's "draft a tracked link" action. All are additive later.

Decisions taken here (the owner said "decide for me"):

| # | Decision | Why |
|---|---|---|
| D1 | Favorites need no entitlement key and go live for every restaurant on deploy. | Settled: core improvement with no money risk. |
| D2 | A guest's heart works, is kept in `localStorage` on that device, and shows a one-time "Sign in to keep your favorites everywhere" prompt. Signing in merges the device list into the account. | The owner was promised "heart works before sign-in, merged after" (decisions doc, "สิ่งที่จะเสริมให้"). The task asks for a sign-in prompt for guests. This does both. |
| D3 | Favorites are per user and per dish. Dishes belong to a branch, so the list is per branch. Merchants only ever see counts, never who. | Privacy, and `menu_items.branch_id`. |
| D4 | Link tracking is gated by the entitlement key `link_tracking` (registry owned by the foundation spec). SQL checks it with the foundation's `private.branch_feature_on(branch, 'link_tracking')`, the same resolver every Phase 2 feature uses. No per-branch opt-in switch: creating a link is the opt-in (`link_tracking` is not in the foundation's `branch_switch_on` list, so the resolver equals `branch_has_feature` for it). | Settled registry and resolver. A link with no setup does nothing until a merchant creates one. |
| D5 | A link points at its branch's storefront only. An archived link, or a link at a restaurant whose `link_tracking` is off, still redirects (printed QR codes never die) but is not counted. | Printed material outlives settings. |
| D6 | A click counts only after the storefront page's JavaScript confirms it. Bots and previews are first filtered by method, prefetch headers and a short User-Agent regex. No `isbot` dependency. | The confirm step is the real filter. Link previewers do not run JS. A regex avoids a new dependency for a few lines. |
| D7 | Attribution: last click wins, 30 days, same branch, confirmed clicks only, and one order per click (the checkout forgets the click after a successful order). | Stops one old click from claiming a regular's every order for a month. |
| D8 | Raw clicks are kept for 31 branch-local days, unconfirmed hits for 1 day, then rolled up into one row per link per day kept indefinitely. A global row cap stops inserts above ~400k raw rows. | The database stood at 642 MB on 2026-12-16 (see `20261216100000_purge_cron_and_net_logs.sql`). Free turns read-only past 500 MB. |
| D9 | No IP address is stored. A visitor is a 16-byte `sha256(ip | user agent | branch-local date | private secret)`, so it cannot be linked across days. | CCPA. The hash rotates by date with no rotation job. |
| D10 | `orders` gains only `marketing_link_id` (FK, `on delete set null`). No `marketing_click_id` column. | Reports need the link only. An FK to purged click rows would rewrite `orders` rows every night and fire every orders trigger. |
| D11 | No slice regenerates `packages/database/src/types.ts`. New tables and RPCs are called with the repo's existing cast pattern (`supabase.rpc('fn' as never, {...} as never)`, see `callSection` in `reports/_components/report-queries.ts`). One regeneration happens when the wave closes (slice Z in `wave1-modifiers-v2.md` §13; same rule as foundation F10 and modifiers §2.7). | The speed team is editing `packages/database` now, and a regenerated `types.ts` conflicts with every parallel slice. |

## 1. Speed budget (hot paths)

The owner says the system is slow. This feature set adds **no browser round trip** to loading the menu, the item sheet, checkout or the kitchen, and **no realtime subscription**.

| Path | What this spec adds | Cost |
|---|---|---|
| Menu page server (`MenuPage` in `apps/web/src/app/r/[restaurant]/[branch]/page.tsx`) | Nothing. | 0 |
| Menu in the browser (`MenuView`) | The favorite ids ride on the request that already loads "Your usuals": `get_my_top_items` is replaced by `get_my_menu_shortcuts`, which returns both. Guest hearts come from `localStorage`. | 0 new requests |
| Heart tap | One `set_my_favorite` call, optimistic. User action, not page load. | 1 request per tap |
| Item sheet | Reads the heart state from context. | 0 |
| Checkout (`CheckoutView`) | Reads the click id from a cookie or `sessionStorage`. | 0 |
| `place-order` | One indexed `link_clicks` read, started right after body validation and awaited just before the order insert, so it runs beside the existing reads. | ~0 added latency |
| Landing on the storefront from a tracked link | One `confirm_link_click` call, deferred to `requestIdleCallback`, only when the URL carries `fnc`. | 1 request per click, off the critical path |
| Admin menu and Reports | One more RPC each, inside the existing server-side `Promise.all`. | 0 serial |
| Kitchen | Untouched. `orders.marketing_link_id` is nullable with no default, so adding it is a metadata-only change. | 0 |

## 2. Favorites (C1)

### 2.1 Migration `supabase/migrations/20261218100000_customer_favorites.sql`

Additive, idempotent, one transaction (`begin; … commit;`), header comment in the house style (WHY, THE RULE).

```sql
begin;

create table if not exists public.customer_favorites (
  user_id      uuid        not null references auth.users(id)       on delete cascade,
  menu_item_id uuid        not null references public.menu_items(id) on delete cascade,
  -- Copied from the dish by the RPCs below, never taken from the client.
  branch_id    uuid        not null references public.branches(id)   on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (user_id, menu_item_id)
);
-- Merchant counts (get_item_favorite_counts). A diner's own list is served by the PK prefix:
-- at most 200 rows per user per branch.
create index if not exists customer_favorites_branch_item_idx
  on public.customer_favorites (branch_id, menu_item_id);

alter table public.customer_favorites enable row level security;
drop policy if exists customer_favorites_own_read on public.customer_favorites;
create policy customer_favorites_own_read on public.customer_favorites
  for select to authenticated using (user_id = auth.uid());
-- No write policy: writes go through set_my_favorite / add_my_favorites only.
revoke all on public.customer_favorites from anon;
revoke insert, update, delete, truncate on public.customer_favorites from authenticated;
grant select on public.customer_favorites to authenticated;
```

Functions (all `set search_path to 'public','pg_temp'`; each ends with `revoke execute … from public, anon; grant execute … to authenticated;`):

1. `public.set_my_favorite(p_menu_item_id uuid, p_favorite boolean) returns boolean`. `security definer`, plpgsql.
   - `auth.uid()` null: `raise exception 'sign_in_required' using errcode = '42501'`.
   - `p_favorite` false or null: delete the caller's row, return false.
   - Otherwise read `menu_items.branch_id` where `id = p_menu_item_id and is_active`. If there is none: `raise exception 'item_not_found' using errcode = 'P0001'`.
   - Already a favorite: return true.
   - The caller already has 200 rows at that branch: `raise exception 'favorites_limit' using errcode = 'P0001'`.
   - Insert `(auth.uid(), p_menu_item_id, branch_id) on conflict do nothing`, return true.
2. `public.add_my_favorites(p_branch_id uuid, p_item_ids uuid[]) returns integer`. `security definer`, the guest merge.
   - Returns 0 when `auth.uid()` or `p_item_ids` is null.
   - `v_room := 200 - (caller's rows at p_branch_id)`. Returns 0 if there is no room.
   - `insert … select auth.uid(), mi.id, mi.branch_id from menu_items mi where mi.id = any(p_item_ids[1:50]) and mi.branch_id = p_branch_id and mi.is_active limit v_room on conflict (user_id, menu_item_id) do nothing`.
   - Returns `row_count`. Unknown, hidden or other-branch ids are dropped silently.
3. `public.get_my_menu_shortcuts(p_branch_id uuid, p_limit integer default 6, p_merge_favorites uuid[] default null) returns jsonb`. **`security invoker`**, `volatile` (it may merge).
   - Invoker on purpose: it calls the live-only `public.get_my_top_items` with the caller's own rights, exactly as `MenuView` calls it today. Its body is not in git, so it must not run as the owner.
   - `auth.uid()` null: return `{"usuals":[],"favorites":[]}`.
   - `cardinality(p_merge_favorites) > 0`: `perform public.add_my_favorites(p_branch_id, p_merge_favorites)`.
   - Return:

   ```sql
   jsonb_build_object(
     'usuals', coalesce((select jsonb_agg(to_jsonb(t) - 'ordinality' order by t.ordinality)
                           from public.get_my_top_items(p_branch_id, p_limit) with ordinality as t), '[]'::jsonb),
     'favorites', coalesce((select jsonb_agg(f.menu_item_id order by f.created_at desc)
                              from public.customer_favorites f
                             where f.user_id = auth.uid() and f.branch_id = p_branch_id), '[]'::jsonb))
   ```
4. `public.get_my_favorites(p_branch_id uuid) returns table (menu_item_id uuid, favorited_at timestamptz, needs_choices boolean)`. `security definer`, `stable`, sql. Explicit `where f.user_id = auth.uid() and f.branch_id = p_branch_id`, newest first.
   - `needs_choices` is true when the dish shows any group that has `is_required`, or `min_select > 0`, or an active `is_default` option:

   ```sql
   exists (select 1 from public.menu_item_modifiers mim
             join public.modifier_groups g on g.id = mim.modifier_group_id
            where mim.menu_item_id = f.menu_item_id
              and (g.is_required or g.min_select > 0
                   or exists (select 1 from public.modifier_options o
                               where o.group_id = g.id and o.is_active and o.is_default)))
   ```

   Default options count because the item sheet starts from them (`defaultSelections`). Adding the dish bare would drop the merchant's default, for example the fried egg.
   - Size groups need no extra condition: modifiers v2's constraint `modifier_groups_size_shape_check` forces every `kind = 'size'` group to `is_required and min_select = 1`. A group that only appears after a pick (modifiers v2 links) is counted too, which can only open the sheet when a bare add would have worked; that is the safe side.
5. `public.get_item_favorite_counts(p_branch_id uuid) returns table (menu_item_id uuid, name text, favorites integer)`. `security definer`, `stable`, plpgsql.
   - Gate: `private.user_is_platform_admin() or private.staff_has_capability(p_branch_id, 'menu.manage') or private.staff_has_capability(p_branch_id, 'reports.view')`. Otherwise `raise … errcode '42501'`.
   - Join `menu_items`, `group by` the dish, `order by count desc, name`. No user ids leave the function.

`commit;`

### 2.2 Storefront: menu

Files (new):

- `apps/web/src/app/r/[restaurant]/[branch]/_components/favorites-model.ts`. Pure, no React, no I/O, unit-tested:
  - `GUEST_LIMIT = 50`, `guestKey(branchId) = 'fn_fav:' + branchId`.
  - `readGuest(storage, branchId): string[]`. Parses JSON and keeps only uuid strings, deduped, newest first, at most 50. Bad JSON reads as [].
  - `toggleGuest(storage, branchId, itemId): { ids: string[]; added: boolean }`.
  - `clearGuest(storage, branchId)`.
  - `itemsInOrder(ids, items): MenuItem[]`. Keeps the order of `ids` and drops ids not in `items` (hidden or deleted dishes).
  - `favoriteAction(item, needsChoices): 'sold_out' | 'sheet' | 'add'`. `item.outOfStock` → sold_out, `needsChoices` → sheet, otherwise add.
- `apps/web/src/app/r/[restaurant]/[branch]/_components/favorites.tsx` (`'use client'`):
  - `FavoritesProvider({ branchId, user, authLoading, serverIds, children })`. Holds the id list. Signed in, it starts from `serverIds` (null until the shortcuts call answers). Guest, it starts from `readGuest(localStorage, branchId)` on mount.
  - `toggle(item)`:
    - `authLoading`: ignore the tap, the same rule as `useRequireAuth().requireAuthThen`.
    - Guest: `toggleGuest`. On the first add of the browser session (`sessionStorage['fn_fav_prompted']` unset) show the guest prompt.
    - Signed in: optimistic flip, the id goes into a `pending` set (taps on a pending id are ignored), then `set_my_favorite`. On error, revert and show `favorites.errors.save`, or `favorites.errors.limit` when the message is `favorites_limit`.
  - `useFavorites(): FavoritesApi | null`. Returns null outside a provider, so a heart rendered anywhere else renders nothing.
  - `FavoriteButton({ item, variant: 'overlay' | 'inline', className })`:
    - `<button type="button" aria-pressed={on} aria-label={t(on ? 'heart.remove' : 'heart.add', { name: item.name })}>` with a lucide `Heart`.
    - On: `fill-rose-500 text-rose-500`. Off: `text-foreground/70`.
    - `overlay`: a 36 px `bg-background/85 backdrop-blur` circle inside a 44 px hit area. `inline`: 40 px.
    - Turning on plays a framer-motion scale 1 → 1.25 → 1 (250 ms), skipped under `useReducedMotion()`.
  - The guest prompt and error notice are one fixed card rendered by the provider:
    - `role="status" aria-live="polite"`, `fixed inset-x-3 bottom-24 z-40 sm:left-auto sm:right-4 sm:bottom-6 sm:max-w-sm`. `bottom-24` on a phone keeps it above the floating cart bar (z-30).
    - Auto-hides after 8 s.
    - Guest version: "Sign in" is a `Link` to `${useStorefrontBase()}/sign-in?next=${encodeURIComponent(pathname)}`. "Not now" dismisses.

Changes to `apps/web/src/app/r/[restaurant]/[branch]/_components/menu-view.tsx`. They are made by slice W-MENU, step 2 (it owns this file, `menu-item-sheet.tsx` and the menu `page.tsx` in wave 1; `wave1-modifiers-v2.md` §13), after L1 step 1 has merged `favorites.tsx` and `favorites-model.ts`. Apply them on top of the speed team's version, which already switched the usuals effect to `getSession` and `usualIds`, and on top of modifiers v2's `modifierTree` prop:

1. `MenuView` already calls `useRequireAuth()` once. Also take `user` and `loading` from it. Do not add another auth hook: the comment there explains why one call per menu matters.
2. Add `const [favoriteIds, setFavoriteIds] = React.useState<string[] | null>(null)`.
3. In the effect that loads usuals (the one that calls `get_my_top_items`), replace that call:
   - `const local = readGuest(localStorage, branch.id)`.
   - `rpc('get_my_menu_shortcuts', { p_branch_id: branch.id, p_limit: 6, p_merge_favorites: local.length ? local : null })`.
   - On success: `setUsualIds(data.usuals.map(r => r.menu_item_id))`, `setFavoriteIds(data.favorites)`, and `clearGuest(localStorage, branch.id)` when `local.length`.
   - On error: log it and fall back to the old `get_my_top_items` call. This covers a web deploy that lands before the migration.
4. Wrap the returned tree (inside `BranchTimeZoneContext.Provider`) in `<FavoritesProvider branchId={branch.id} user={user} authLoading={loading} serverIds={favoriteIds}>`, so `MenuItemSheet`, which `MenuView` renders, sees it.
5. Add `function FavoritesRow({ items, onOpen })` in this file. It calls `useFavorites()`, builds `itemsInOrder(ids, items)`, renders nothing when empty, and otherwise renders `YourUsualsRow`.
   - `YourUsualsRow` gains optional props `title`, `subtitle` and `action` (a "See all" link). Defaults keep today's usuals copy.
   - The row's "See all" goes to `${base}/account/favorites`, signed-in diners only.
   - Render `{!search && <FavoritesRow … />}` directly **above** the existing `YourUsualsRow`.
6. In `MenuCard`:
   - Grid card: the image `<button>` stays as is. Wrap it in `<div className="relative">` and put `<FavoriteButton variant="overlay" className="absolute right-2 top-2" />` beside it (a sibling, never nested in the button). The New and Chef badges stay top-left.
   - Compact card: put `<FavoriteButton variant="inline" />` in the price row, just left of the Add button.
   - Sold-out dishes keep a working heart.

Change to `apps/web/src/app/r/[restaurant]/[branch]/_components/menu-item-sheet.tsx`: in `MenuItemSheet`, the heading that shows `view.name` goes into a `flex items-start justify-between gap-2` row with `<FavoriteButton item={view} variant="inline" />` at the end. Nothing else changes. Done by W-MENU step 2, after its modifiers v2 step 1.

Phone and tablet:

- **Phone (< 640 px)**: one-column grid cards with the heart top-right on the photo. The favorites row is a horizontal snap-scroll strip of 176 px cards, the same component as usuals. The prompt sits above the cart bar.
- **Tablet (640-1024 px)**: the grid shows 2-3 columns, and each card keeps its own heart. The favorites strip shows 3-5 cards. The prompt is a bottom-right card, 384 px max.
- The compact layout (`menuCardStyle === 'compact'`) puts the heart in the price row at every width.

### 2.3 Storefront: Favorites page

New route `apps/web/src/app/r/[restaurant]/[branch]/account/favorites/page.tsx`, server, `export const dynamic = 'force-dynamic'`:

1. `resolveTenant`, `storefrontBase(tenant)`, `getServerClient()`.
2. `const { data: { session } } = await supabase.auth.getSession()`. This uses no network and only chooses the empty state. RLS and `auth.uid()` in `get_my_favorites` are the gate.
3. If there is a session, `Promise.all`:
   - `listMenuItems(supabase, tenant.branch.id)`;
   - `supabase.rpc('get_effective_prices', { p_branch_id })`;
   - `supabase.rpc('get_my_favorites' as never, { p_branch_id } as never)`;
   - `listBranchModifierTree(supabase, tenant.branch.id).catch(() => null)` (modifiers v2, `@favornoms/database/queries`). After modifiers v2 the item sheet no longer loads its own groups; it reads them from this tree, the same as the menu page.
4. `applyEffectivePrices(items, prices.data, t('storefront.happyHour.saleLabel'))` from the new `apps/web/src/lib/effective-prices.ts`. It is the same loop as in `MenuPage`. `MenuPage` keeps its inline copy in this wave (the speed team owns it), and can switch to the helper later.
5. Join the favorite rows to the menu by id. Rows whose dish is not in the active menu are dropped.
6. Render `<FavoritesView base brandName signedIn favorites={[{ item, needsChoices }]} allItems={items} modifierTree={tree} />`.

New `apps/web/src/app/r/[restaurant]/[branch]/account/favorites/_components/favorites-view.tsx` (`'use client'`):

- `useAuth()` supplies `user` and `loading` for the provider. Wrap everything in `FavoritesProvider` with `serverIds = favorites.map(f => f.item.id)`.
- Header: back link to `${base}/account` (same pattern as the addresses page), title `favorites.page.title`, subtitle `favorites.page.subtitle`.
- Each row: photo (64 px on a phone, 4:3 on tablet cards), name, price (strikethrough list price when `listPrice > price`, as `MenuCard` does), sold-out label from `useSoldOutText().label(item)`, heart (`inline`), action button:
  - `favoriteAction(...) === 'add'`: `Button variant="gradient"` "Add". It calls `useCart(s => s.add)(item, 1)`. After that the button shows `favorites.page.inCart` with `dishQuantityInCart(lines, item.id)`, the same reading `MenuCard` uses, and an `aria-live` note `favorites.page.added`.
  - `'sheet'`: `Button variant="outline"` "Choose options". It opens `<MenuItemSheet item={active} onClose items={allItems} onOpenItem={setActive} modifierTree={modifierTree} />`, which takes the dish's groups from the tree, applies defaults and enforces required choices (modifiers v2 §6.3). The page and view are L1 step 2: they wait for W-MENU step 1 (the `modifierTree` prop) and M-CORE (`listBranchModifierTree`).
  - `'sold_out'`: `Button variant="ghost" disabled` "Sold out".
- Removing a heart on this page keeps the row on screen with an outline heart until the page is left, so a mistaken tap is undone by tapping again.
- Empty: `EmptyState` with `favorites.page.emptyTitle` and `emptyBody`, plus a button to `base` ("Browse the menu").
- Signed out: `favorites.page.signedOutTitle` and `signedOutBody`, plus a button to `${base}/sign-in?next=${base}/account/favorites`.
- **Phone**: a single-column list of rows, with the action button right-aligned at a 44 px minimum height. **Tablet (sm)**: a 2-column grid of cards. **lg**: 3 columns.

Change to `apps/web/src/app/r/[restaurant]/[branch]/account/_components/account-view.tsx`: add one `Row` with lucide `Heart`, `label={tf('account.row')}`, `meta={tf('account.meta')}` and `href={`${base}/account/favorites`}`, placed after Order history. `tf = useTranslations('favorites')`.

### 2.4 Admin: heart counts

Built by slice M-ADMIN (`wave1-modifiers-v2.md` §7.5), which owns both files in wave 1. The string is admin `menu.json` `card.favoritesBadge` (modifiers v2 §11.5), not a `marketing` key.


- `apps/admin/src/app/b/[branchId]/menu/page.tsx`: add `supabase.rpc('get_item_favorite_counts' as never, { p_branch_id: branchId } as never)` to the existing `Promise.all`. On error log `[menu] favorite counts read failed` and use `{}`: a failed read must not take the menu down, the same rule as the stock read. Pass `favoriteCounts: Record<string, number>` to `MenuManager`.
- `apps/admin/src/app/b/[branchId]/menu/_components/menu-manager.tsx`: new optional prop `favoriteCounts = {}`. In the card's badge row, after `StockBadge`, when the count is above 0 render `<Badge variant="muted" title={…} aria-label={…}><Heart className="h-3 w-3" /> {n}</Badge>`. The title and aria-label are `t('card.favoritesBadge', { count: n })` with the file's existing `t = useTranslations('menu')`. This is the same at every width: the badge row already wraps.
- Reports: see §3.7 (the "Most favorited" card inside the Menu section).

### 2.5 Favorites edge cases

| Case | Behaviour |
|---|---|
| Dish deleted | FK cascade removes every favorite of it. |
| Dish hidden (`is_active = false`) | The favorite stays but is not shown (not in `items`). It shows again when the dish is back. |
| Dish sold out | Shown greyed with the sold-out text. Add is disabled. The heart still works. |
| Required choices or default options | "Choose options" opens the item sheet. |
| Guest hearts, then sign-in at this branch | Merged on the next menu load, then cleared from the device. At most 50 ids. Invalid or hidden ids are dropped. The cap of 200 holds. |
| Guest hearts at branch A, sign-in at branch B | Stay on the device for A until the diner visits A's menu signed in. |
| 200 favorites at a branch | `favorites_limit` is shown and the heart reverts. |
| Fast double tap | Ignored while that id is pending. |
| Two tabs | No sync. The next menu load shows the server list. |
| Sign-out | Server ids disappear with the session. The device list is empty after the merge. |
| Account deleted | `auth.users` cascade. |
| Web deployed before the migration | `get_my_menu_shortcuts` fails, so the effect falls back to `get_my_top_items`. Signed-in hearts are not loaded and their taps show the error. Guests are unaffected. |

## 3. Tracked links (C6)

### 3.1 Migration `supabase/migrations/20261218110000_link_tracking.sql`

```sql
begin;

-- 1. Links. Code is immutable (printed QR codes), unique across the platform.
create table if not exists public.marketing_links (
  id          uuid        primary key default gen_random_uuid(),
  branch_id   uuid        not null references public.branches(id) on delete cascade,
  -- Auto code: 7 hex chars from a uuid (no pgcrypto, same reason as 20260904131000). A clash is a
  -- 23505 the admin page retries once.
  code        text        not null default substr(replace(gen_random_uuid()::text, '-', ''), 1, 7),
  channel     text        not null,
  label       text        not null,
  created_by  uuid        default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  archived_at timestamptz,
  constraint marketing_links_code_key unique (code),
  constraint marketing_links_code_check check (code ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'),
  constraint marketing_links_channel_check check (channel in
    ('instagram','facebook','tiktok','google','youtube','x','email','sms','print','other')),
  constraint marketing_links_label_check check (char_length(btrim(label)) between 1 and 80)
);
create index if not exists marketing_links_branch_idx on public.marketing_links (branch_id, created_at desc);

alter table public.marketing_links enable row level security;
drop policy if exists marketing_links_staff_read on public.marketing_links;
create policy marketing_links_staff_read on public.marketing_links for select to authenticated
  using (private.staff_has_capability(branch_id, 'promos.manage')
         or private.staff_has_capability(branch_id, 'reports.view'));
drop policy if exists marketing_links_staff_insert on public.marketing_links;
create policy marketing_links_staff_insert on public.marketing_links for insert to authenticated
  with check (private.staff_has_capability(branch_id, 'promos.manage'));
drop policy if exists marketing_links_staff_update on public.marketing_links;
create policy marketing_links_staff_update on public.marketing_links for update to authenticated
  using (private.staff_has_capability(branch_id, 'promos.manage'))
  with check (private.staff_has_capability(branch_id, 'promos.manage'));
-- Column grants: code, branch_id and created_by cannot be written after insert; no delete (archive).
revoke all on public.marketing_links from anon;
revoke insert, update, delete, truncate on public.marketing_links from authenticated;
grant select on public.marketing_links to authenticated;
grant insert (branch_id, code, channel, label) on public.marketing_links to authenticated;
grant update (label, channel, archived_at) on public.marketing_links to authenticated;
```

The insert policy does not check `link_tracking`: `private.branch_feature_on` (like `branch_has_feature`) is revoked from `authenticated`. A link created while the feature is off counts nothing (see `record_link_click`), and the admin page is locked.

```sql
-- 2. Raw clicks: one row per visitor per link per 30 minutes. RPC-only.
create table if not exists public.link_clicks (
  id           uuid        primary key default gen_random_uuid(),
  link_id      uuid        not null references public.marketing_links(id) on delete cascade,
  clicked_at   timestamptz not null default now(),
  visitor_hash bytea       not null,          -- 16 bytes, see record_link_click
  confirmed_at timestamptz                    -- set by the storefront page's JS; null = not a human yet
);
create index if not exists link_clicks_link_time_idx on public.link_clicks (link_id, clicked_at);
alter table public.link_clicks enable row level security;
revoke all on public.link_clicks from anon, authenticated;

-- 3. Rolled-up days (only days whose raw rows were purged; the two never overlap).
create table if not exists public.link_click_daily (
  link_id         uuid    not null references public.marketing_links(id) on delete cascade,
  day             date    not null,             -- branch-local
  clicks          integer not null default 0,   -- confirmed clicks
  unique_visitors integer not null default 0,   -- distinct visitor hashes that day
  primary key (link_id, day)
);
alter table public.link_click_daily enable row level security;
revoke all on public.link_click_daily from anon, authenticated;

-- 4. Attribution on the order (metadata-only change: nullable, no default).
alter table public.orders
  add column if not exists marketing_link_id uuid references public.marketing_links(id) on delete set null;
create index if not exists orders_marketing_link_idx on public.orders (marketing_link_id)
  where marketing_link_id is not null;

-- 5. The visitor-hash secret. Private schema, no grants; read only by the definer functions.
create table if not exists private.link_tracking_secret (
  id     boolean primary key default true check (id),
  secret text    not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
insert into private.link_tracking_secret default values on conflict do nothing;
revoke all on private.link_tracking_secret from public, anon, authenticated;
```

Functions:

**`public.record_link_click(p_code text, p_ip text, p_ua text, p_countable boolean) returns jsonb`**. `security definer`, plpgsql, `grant execute … to anon, authenticated` (after `revoke … from public`).

1. Look up the link by `l.code = lower(btrim(p_code))`, joining `branches` and `restaurants` for `b.slug`, `b.public_slug`, `r.slug` and `coalesce(nullif(b.timezone,''),'UTC')`. If not found: return `{"status":"unknown"}`.
2. Build `target = {restaurant_slug, branch_slug, public_slug}`. It goes into every other answer.
3. Return `{"status":"not_counted", …target}` when any of these holds:
   - `not coalesce(p_countable,false)`;
   - `l.archived_at is not null`;
   - `not private.branch_feature_on(l.branch_id, 'link_tracking')` (foundation resolver; this migration sorts after the foundation's and needs it live);
   - `(select reltuples from pg_class where oid = 'public.link_clicks'::regclass) > 400000` (global cap, D8).
4. `v_local := (now() at time zone tz)::date`.
5. `v_hash := substring(sha256(convert_to(coalesce(p_ip,'') || '|' || left(coalesce(p_ua,''),512) || '|' || v_local || '|' || (select secret from private.link_tracking_secret), 'UTF8')) from 1 for 16)`. `sha256()` is core Postgres, no extension.
6. Dedupe: `select id from link_clicks where link_id = l.id and clicked_at > now() - interval '30 minutes' and visitor_hash = v_hash order by clicked_at desc limit 1`. Reuse that id if found.
7. Otherwise, the flood guard: if this link already has 300 rows in the last 10 minutes, return `not_counted`. Else insert a row and return its id.
8. Return `{"status":"counted","click_id":…, …target}`.

`p_ip` is not trusted. Anyone can call this RPC with made-up IPs, which can only inflate a link's own counts within the flood guard. The IP never leaves the function.

**`public.confirm_link_click(p_click_id uuid) returns void`**. `security definer`, sql, granted to anon and authenticated:
`update link_clicks set confirmed_at = now() where id = p_click_id and confirmed_at is null and clicked_at > now() - interval '2 hours'`.

**`public.get_branch_links_report(p_branch_id uuid, p_from date default null, p_to date default null) returns jsonb`**. `security definer`, `stable`. Same contract as the six report RPCs in `20260908100000_branch_report_sections.sql`: `private.user_is_platform_admin() or private.staff_has_capability(p_branch_id,'reports.view')` else 42501, branch-local dates, inclusive end, `range_too_wide` above 366 days. Differences:

- Feature off (`not private.branch_feature_on(p_branch_id, 'link_tracking')`): return `{"enabled": false}`.
- Null dates: `d_to = local today`, `d_from = d_to - 29` (the Links page's "last 30 days").

CTEs:

- `links`: every `marketing_links` row of the branch.
- `raw`: per link, `count(*)` and `count(distinct visitor_hash)` over `link_clicks` with `confirmed_at is not null and clicked_at >= v_from and clicked_at < v_to`. The hash already contains the local date, so distinct-per-day is just distinct.
- `rolled`: per link, `sum(clicks)` and `sum(unique_visitors)` over `link_click_daily` where `day between d_from and d_to`.
- `ords`: from `orders o` where `o.branch_id = p_branch_id`, `o.created_at` is in range, `o.marketing_link_id is not null` and `o.status <> 'cancelled'`, grouped by `marketing_link_id`:
  - `orders = count(*)`;
  - `sales = round(sum(o.subtotal - o.discount_amount), 2)`, net of discounts, before refunds;
  - `new_customers = count(*) filter (where o.customer_id is not null and not exists (select 1 from orders p where p.customer_id = o.customer_id and p.branch_id = o.branch_id and p.status <> 'cancelled' and p.created_at < o.created_at))`.
- `per_link`: links left-joined to `raw`, `rolled` and `ords`. Clicks and uniques are `raw + rolled`. Archived links are kept only when they have activity in range.

Result:

```json
{ "enabled": true, "from": "2026-11-17", "to": "2026-12-16", "timezone": "America/Los_Angeles",
  "totals":     { "clicks": 0, "unique_visitors": 0, "orders": 0, "sales": 0, "new_customers": 0, "conversion_pct": null },
  "by_channel": [{ "channel": "instagram", "links": 2, "clicks": 0, "unique_visitors": 0, "orders": 0, "sales": 0, "new_customers": 0 }],
  "by_link":    [{ "link_id": "…", "code": "insta-bio", "label": "Instagram bio", "channel": "instagram", "archived": false,
                   "clicks": 0, "unique_visitors": 0, "orders": 0, "sales": 0, "new_customers": 0 }] }
```

`conversion_pct = round(orders * 100.0 / clicks, 1)`, or null when clicks = 0. `by_link` is ordered by orders desc, clicks desc, then label.

**`private.rollup_link_clicks() returns void`**. `security definer`, revoked from public, anon and authenticated. One transaction, in this order:

1. `delete from link_clicks where confirmed_at is null and clicked_at < now() - interval '1 day'`. These can never be confirmed: confirmation closes after 2 hours.
2. A CTE `old` selects confirmed rows with `clicked_at < now() - interval '31 days'` (sargable prefilter) whose **branch-local** day is `< local today - 31`, joining `marketing_links` and `branches` for the timezone.
3. Insert `count(*)` and `count(distinct visitor_hash)` per `(link_id, day)` into `link_click_daily` with `on conflict (link_id, day) do update set clicks = link_click_daily.clicks + excluded.clicks, unique_visitors = link_click_daily.unique_visitors + excluded.unique_visitors`.
4. `delete from link_clicks c using old where c.id = old.id`.

Idempotent: a second run finds nothing. Cron: `select cron.schedule('link-clicks-rollup', '27 9 * * *', $$select private.rollup_link_clicks()$$);`. That is 10 minutes after `purge-cron-and-net-logs`. `cron.schedule` with an existing name replaces the job.

`commit;`

**Footprint on the Free plan.**

- One raw row is about 96 B of heap plus about 70 B across its two indexes, so ~170 B.
- At 100k confirmed clicks a month across the platform: ~110k rows retained, about 19 MB, steady state. Autovacuum reuses the space of deleted rows.
- The global cap (400k rows) bounds the worst case at ~70 MB. The flood guard bounds one viral link at ~43k rows a day.
- `link_click_daily` is ~60 B a row: 100 active links × 365 days ≈ 2-3 MB a year.
- `customer_favorites` is ~160 B a row: 10k favorites ≈ 1.6 MB.
- `orders.marketing_link_id` costs nothing on null rows.
- Bots and previews never become rows.

### 3.2 Redirect route `apps/web/src/app/l/[code]/route.ts` (new)

- Outside `/r/`, so storefront path resolution in `middleware.ts` never looks at it. `storefrontPathHead` returns null.
- `export const dynamic = 'force-dynamic'`.
- `GET` and `HEAD` share one handler: `(req: NextRequest, { params }: { params: Promise<{ code: string }> })`.

Steps:

1. `code = (await params).code.toLowerCase()`. If it does not match `/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/`, return a 404 (`new Response('Not found', { status: 404 })`).
2. `countable = isCountableHit(req.method, req.headers)` from `./countable.ts`.
3. `ip = clientIp(req.headers)`: the first entry of `x-forwarded-for`, else `x-real-ip`, else `''`.
4. POST `${url}/rest/v1/rpc/record_link_click` with the publishable key, through `getSupabaseEnv()` and `fetch`, the same way `resolveStorefrontPath` does in `middleware.ts`. `cache: 'no-store'`. No service key: the web app has none and keeps it that way.
   - Network failure or 5xx: `503` with `Retry-After: 5`. Never guess a target.
   - `status === 'unknown'`: 404.
5. `target = publicBase(restaurant_slug, branch_slug, public_slug)` from `@favornoms/database/storefront-path`, plus `?fnc=<click_id>` when there is a click id. Then `NextResponse.redirect(new URL(target, req.url), 302)` with these headers:
   - `Cache-Control: no-store`;
   - `X-Robots-Tag: noindex`;
   - `Referrer-Policy: strict-origin-when-cross-origin`.
6. With a click id, and unless the request cookie `cookie_consent` is `reject`, set the cookie on the response: `fn_click=<click_id>; Max-Age=2592000; Path=/; SameSite=Lax`, plus `Secure` when `req.nextUrl.protocol === 'https:'`. Not HttpOnly: the checkout reads it. It is set by the server on purpose, because Safari caps script-set cookies at 7 days and a server-set first-party cookie on the same host is not capped.

`apps/web/src/app/l/[code]/countable.ts` (new, pure, imports nothing) exports:

- `isCountableHit(method, headers)`. It is false for:
  - `HEAD`;
  - `sec-purpose` or `purpose` containing `prefetch`;
  - `x-purpose` containing `preview`;
  - `x-moz: prefetch`;
  - an empty User-Agent;
  - a User-Agent matching

    ```ts
    /bot|crawl|spider|slurp|preview|fetch|facebookexternalhit|whatsapp|telegram|discord|slack|skype|line\/|embedly|quora|pinterest|vkshare|curl|wget|python|java\/|go-http|okhttp|headless|lighthouse|monitor/i
    ```

    with the comment `// shortcut: a short list, not isbot; the JS confirm is the real filter. Upgrade to isbot if raw unconfirmed rows ever matter for space.`
- `clientIp(headers)`.

`apps/web/src/app/robots.ts`: add `'/l/'` to `disallow`.

### 3.3 Click capture on the storefront

New `apps/web/src/lib/link-click.ts` (client-safe, no `isbot`, no server imports):

- `CLICK_COOKIE = 'fn_click'`, `CLICK_SESSION_KEY = 'fn_click'`, `isUuid(v)`.
- `consentFrom(cookieString): 'accept' | 'reject' | null`.
- `readClickId(cookieString, session): string | null`. The cookie first, then `sessionStorage`, and only a valid uuid.
- `clearClickId()`: expire the cookie (`Max-Age=0; Path=/`) and remove the session key.
- `moveClickToSession()`: if the cookie holds an id, copy it to `sessionStorage` and expire the cookie. Used on reject.

New `apps/web/src/components/link-click-capture.tsx` (`'use client'`, renders null), mounted once in `apps/web/src/app/r/[restaurant]/[branch]/layout.tsx` beside `<PendingCartReplay />`. In one `useEffect([])`:

1. Read `fnc` from `window.location.search`. If it is missing or not a uuid, stop.
2. Strip it: `window.history.replaceState(null, '', url without fnc)`. Next's App Router syncs native `replaceState`, and other params such as `?t=` are kept.
3. If `consentFrom(document.cookie) === 'reject'`, write the id to `sessionStorage`. The server set no cookie in that case.
4. Schedule `getBrowserClient().rpc('confirm_link_click' as never, { p_click_id: id } as never)` with `requestIdleCallback(run, { timeout: 4000 })`, falling back to `setTimeout(run, 1500)`. Errors are ignored: an unconfirmed click just does not count.

Change to `apps/web/src/components/cookie-banner.tsx`: in `setConsent`, call `moveClickToSession()` when the value is `'reject'`.

### 3.4 Attribution slot in the place-order lane (lane step LANE-2)

This is the exact hook for the lane owner (slice LANE, step LANE-2 = place-order v12.1 in `wave1-modifiers-v2.md` §5.5 and §13). Settled rule: every Phase 2 order feature plugs into `supabase/functions/_shared/order-pricing.ts`, so the pure part goes there, under its own `// Order attribution (not money)` heading; no pricing function reads it, and it only travels to the orders insert row. There is no separate `_shared/link-attribution.ts` (one fewer file in the Management API deploy list). `order-pricing.ts` imports nothing, so Vitest can load it, the same pattern as `place-order/item-options.ts`.

Added to `supabase/functions/_shared/order-pricing.ts`:

```ts
export const ATTRIBUTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export interface MarketingClick { link_id: string; branch_id: string; clicked_at: string; confirmed_at: string | null }
export function isUuid(v: unknown): v is string;
/** The link an order is credited to, or null. Pure. */
export function attributedLinkId(click: MarketingClick | null, branchId: string, nowMs: number): string | null;
//   null unless: click exists, confirmed_at set, click.branch_id === branchId,
//   clicked_at <= now + CLOCK_SKEW_MS, and now - clicked_at <= ATTRIBUTION_WINDOW_MS.
```

Added to `supabase/functions/place-order/index.ts` (I/O stays in `index.ts`, modifiers v2 §5.2):

```ts
/** One indexed read. Never throws: any failure is "no click". */
async function readMarketingClick(admin: any, clickId: unknown): Promise<MarketingClick | null>;
//   if (!isUuid(clickId)) return null;
//   admin.from('link_clicks').select('link_id, clicked_at, confirmed_at, marketing_links!inner(branch_id)')
//        .eq('id', clickId).maybeSingle()  -> flatten; on error console.error('marketing_click_unreadable') and null.
```

`supabase/functions/place-order/index.ts`, in whatever shape the lane leaves it:

1. `PlaceOrderRequest` gains `marketing_click_id?: string`.
2. Right after `source` is derived from `payload.source` (before the open check and branch read), start the read without awaiting it: `const clickP = source === 'web' ? readMarketingClick(admin, payload.marketing_click_id) : Promise.resolve(null);`. Staff and till orders (`counter`, `pos`) are never attributed. The promise never rejects, so early returns leave nothing unhandled.
3. Immediately before the first `insertOrder(...)` call: `const marketingLinkId = attributedLinkId(await clickP, branch.id, Date.now());`.
4. In the orders insert row (`insertOrder`, or the lane's row builder): `marketing_link_id: marketingLinkId`.
5. The response is unchanged. A bad, expired, foreign or unconfirmed click never refuses an order.
6. Add a `CHANGELOG.md` entry under the lane's next version (v12.1, together with the foundation's `customer_locale`).

Client side (types by the lane, checkout by W-CART step 3; `wave1-modifiers-v2.md` §13):

- `packages/database/src/queries/orders.ts` (lane step LANE-2): `PlaceOrderInput` gains `marketing_click_id?: string`.
- `apps/web/src/app/r/[restaurant]/[branch]/checkout/_components/checkout-view.tsx` (W-CART step 3, after L2's `link-click.ts` and lane step LANE-2):
  - Where `orderInput` is built for `placeOrder(supabase, orderInput)`, add `marketing_click_id: readClickId(document.cookie, sessionStorage) ?? undefined`.
  - After `placeOrder` resolves (success only), call `clearClickId()` (D7).

Deploy order between the lane and the checkout does not matter for safety: place-order ignores unknown body fields today, and the new code tolerates a missing field. The link-tracking migration (`20261218110000_link_tracking.sql`, slice L2) must be live before place-order v12.1 deploys, because the `orders.marketing_link_id` column must exist.

### 3.5 Admin Links page

New `apps/admin/src/app/b/[branchId]/links/page.tsx` (server):

1. `getBranchAccess(branchId, `/b/${branchId}/links`)`. If `!can('promos.manage')`, render `<PageAccessDenied area="promos" branchName=… />`. Reuse the promos wording, so `page-access-denied.tsx` is not edited. The literal `can('promos.manage')` keeps `sidebar-capabilities.test.ts` green.
2. `Promise.all`:
   - `getEntitlementsForBranch(supabase, branchId)`;
   - `supabase.from('marketing_links' as never).select('id, code, channel, label, created_at, archived_at').eq('branch_id', branchId).order('created_at', { ascending: false })`;
   - `supabase.from('branches').select('settings').eq('id', branchId).maybeSingle()` for the currency;
   - only when `can('reports.view')`: `supabase.rpc('get_branch_links_report' as never, { p_branch_id: branchId } as never)`, which defaults to the last 30 local days.
3. If `!hasFeature(entitlements, 'link_tracking')`: `<LockedFeature feature="link_tracking" description={t('links.locked')} />`, with no action button (it is a platform switch).
4. Otherwise render `<LinksManager branchId links stats canSeeStats currency linkBase={`${storefrontBase()}/l/`} />`. `storefrontBase` comes from `apps/admin/src/lib/site-url.ts`.

New `apps/admin/src/app/b/[branchId]/links/_lib/link-code.ts` (pure, tested):

- `CODE_RE` (the same regex as the DB check), `normalizeCode(raw)` (trim, lowercase, spaces to `-`), `codeError(code): 'format' | null` (empty is allowed: it means auto), `linkUrl(base, code)`.
- `CHANNELS`, the ten values of the DB check in display order: instagram, facebook, tiktok, google, youtube, x, email, sms, print, other.

New `apps/admin/src/app/b/[branchId]/links/_components/links-manager.tsx` (`'use client'`):

- **Header**: title, subtitle, and a "New link" button (full width on a phone, inline from `sm`). One line of privacy text under the list.
- **KPI strip** (when `canSeeStats`): clicks, orders, sales (`formatCurrency(n, currency)`) and new customers for the last 30 days, using the `Kpi` component from `reports/_components/kpi.tsx`. 2×2 on a phone, 4 across from `md`. When `!canSeeStats`, show `links.noStats` instead.
- **List**. Stats come from `stats.by_link` by `link_id`; a link with no stats row reads 0.
  - **Phone (< 768 px)**: one `Card` per link. Line 1: channel `Badge` and label. Line 2: the URL without `https://`, truncated, with an icon button to copy it (`navigator.clipboard.writeText`, then the `links.copied` note via `aria-live`). Line 3: small stat chips for clicks, orders, sales and new customers. Line 4: icon buttons for QR, Edit and Archive, 44 px targets, each with an `aria-label`.
  - **Tablet and up (≥ md)**: a `<table>` with columns Channel, Name, Link (+copy), Clicks, Orders, Sales, New customers, Conversion, and the actions. The wrapper is `overflow-x-auto`.
  - Archived links sit under a collapsed toggle `links.archivedToggle`, with Restore (`archived_at = null`).
- **Create and edit**: `Sheet side="right"` (the `MenuManager` pattern; full width on a phone).
  - Fields: a channel chip group (radio semantics), a Name input that is pre-filled from the channel and editable, max 80, and an optional "Link ending" input that runs `normalizeCode` on blur and shows a live `links.formPreview`.
  - On edit, the ending is read-only with `links.formCodeLocked`.
  - Save calls `supabase.from('marketing_links').insert({ branch_id, channel, label, ...(code ? { code } : {}) }).select().single()`. Errors:
    - `23505` on a custom ending: `links.errCodeTaken`.
    - `23505` on an auto code: retry once without a code, then `links.errSave`.
    - `23514`: `links.errCodeFormat`.
  - Edit runs `.update({ label, channel })`. Archive runs `.update({ archived_at: new Date().toISOString() })` after `useConfirm()` with `archiveTitle` and `archiveBody`.
  - After a create, open the QR sheet for the new link.
  - Then `router.refresh()` to re-read the stats.
- **Empty state**: `EmptyState` with `emptyTitle`, `emptyBody` and a CTA that opens the create sheet.

New `apps/admin/src/app/b/[branchId]/links/_components/link-qr-sheet.tsx`: a copy of the approach in `qr/_components/branch-qr.tsx`.

- `QRCodeSVG` preview at 240 px, `level="M"`, `marginSize={2}`.
- A hidden `QRCodeCanvas` at 1024 px for the PNG download. `qrcode.react` is already a dependency.
- The SVG download serializes the preview with `XMLSerializer` into a Blob.
- File names are `qr-<code>.png` and `qr-<code>.svg`.
- `qrHint` sits under the code.
- On a phone the sheet is full width and the QR is centered. On a tablet it sits in the right sheet.

`apps/admin/src/components/sidebar.tsx`: in the `people` group, right after the Promos entry, add `{ href: `${base}/links`, label: tm('nav.links'), icon: Link2, feature: 'link_tracking', capability: 'promos.manage' }`. `tm = useTranslations('marketing')` and `Link2` comes from lucide. The phone drawer is the same component, so there is no separate mobile list.

### 3.6 Link edge cases

| Case | Behaviour |
|---|---|
| Unknown or malformed code | 404. |
| Archived link, feature off, global cap reached, flood guard | Redirects to the storefront, not counted, no cookie. |
| HEAD, prefetch, link preview, crawler | Redirects, not counted. |
| Same visitor within 30 minutes | Same click id, no new row. |
| A human with JS off, or a bot that runs no JS | A row is written but never confirmed, so it is not counted, never attributed, and deleted after 1 day. |
| Cookie consent `reject` | No cookie. The id lives in `sessionStorage` for that visit only. Rejecting later moves an existing cookie into the session. |
| In-app browsers (Instagram, TikTok, Facebook) | They run JS and count. Their cookie jar is separate from Safari's, so an order later placed in Safari is not attributed (known limit). |
| Several clicks on different links | The cookie is overwritten: the last click wins. |
| Order at another branch of the same restaurant | Not attributed (D7: same branch). |
| Order cancelled, or an unpaid card order expired | Excluded from orders, sales and new customers. |
| Second order after the same click | Not attributed: the checkout cleared the id after the first. |
| Storefront suspended or branch switched off | The redirect still happens. The storefront shows its own state. |
| Branch renamed or given a web address | The target is computed per request from the current slugs (`publicBase`), and old addresses 308 anyway. |
| RPC down | 503 with `Retry-After`, never a wrong target. |
| Feature switched off later | Existing links keep redirecting. The admin page is locked, the Reports section is hidden, and attribution of already-confirmed clicks still works (harmless). |

### 3.7 Reports

`apps/admin/src/app/b/[branchId]/reports/_components/report-queries.ts`:

- Add the hand-written interfaces `LinksReport` (the shape in §3.1, with `enabled: boolean` and every other key optional) and `FavoriteCount { menu_item_id: string; name: string; favorites: number }`.
- `ReportSections` gains `links: SectionResult<LinksReport>` and `favorites: SectionResult<FavoriteCount[]>`.
- In `getReportSections`, add both to the existing `Promise.all`. `links` goes through `callSection(..., 'get_branch_links_report', ...)`. `favorites` is a direct `supabase.rpc('get_item_favorite_counts' as never, { p_branch_id } as never)` with the same error mapping.

`apps/admin/src/app/b/[branchId]/reports/_components/reports-view.tsx`:

- Render `<SectionLinks result={sections.links} currency={currency} branchId={branchId} />` after `SectionPayments`, only when `sections.links.data?.enabled`.
- Append the anchor `links` to the section nav when enabled. Its label is `tm('report.anchor')` (`tm = useTranslations('marketing')`), so admin `reports.json` is not edited (no wave 0/1 slice edits it).
- Keep `links` and `favorites` out of the all-failed computation.
- Pass `favorites={sections.favorites}` to `SectionMenu`.

New `apps/admin/src/app/b/[branchId]/reports/_components/section-links.tsx`:

- `SectionFrame` with `id="links"`, `title`, `caption`, and a lucide `Link2` icon.
- KPIs for clicks, unique visitors, orders, sales and new customers.
- A "By channel" table (channel, links, clicks, orders, sales, new customers, conversion).
- A "By link" table (top 20).
- A "Manage links" link to `/b/${branchId}/links`.
- Empty: `report.none`.
- Tables use the existing `overflow-x-auto` pattern of `section-menu.tsx`. On a phone they scroll sideways, and the KPI grid is 2 columns.

`apps/admin/src/app/b/[branchId]/reports/_components/section-menu.tsx`: new optional prop `favorites`. Add a `Card` titled `favorites.reportTitle` with caption `favorites.reportCaption`, a top-10 table (Dish, Favorites), and `favorites.none` when empty.

Known limit: when the period has 0 orders, `ReportsView` shows its "no orders" card and returns early, so clicks without orders are visible on the Links page only.

## 4. i18n

Two new namespaces keep every slice out of shared message files:

- web `favorites`;
- admin `marketing`.

Step S0 (slice L0 in `wave1-modifiers-v2.md` §13; done once, before the slices branch): add `"favorites"` to `scripts/i18n/namespaces.json` → `web` and `"marketing"` → `admin`, then run `node scripts/i18n/scaffold.mjs`. It creates `{}` stubs in all 4 locales and regenerates `apps/web/src/i18n/messages.ts` and `apps/admin/src/i18n/messages.ts`. Also add `'marketing'` to `BACKOFFICE_NAMESPACES` in `apps/admin/src/i18n/sections.ts` (the speed team's new per-layout namespace list; **seq**): the back office loads only the namespaces listed there, `sections.test.ts` fails when a back-office route translates with a namespace the list leaves out, and without it the Links page, the sidebar entry and the Reports sections would show raw key paths. The web app loads every namespace, so `favorites` needs no such step. If another wave-1 slice also adds a namespace, re-run the script after merging. Its output is deterministic.

The `link_tracking` label for `LockedFeature` and the platform switch grid comes from `featureLabel()` in `packages/shared/src/utils/entitlements.ts`, which the foundation spec owns.

### 4.1 `apps/web/messages/<locale>/favorites.json`

```json
{
  "heart":  { "add": "Save {name} to favorites", "remove": "Remove {name} from favorites" },
  "row":    { "title": "❤️ Your favorites", "subtitle": "{count, plural, one {# saved dish} other {# saved dishes}}", "seeAll": "See all" },
  "guest":  { "body": "Saved on this device. Sign in to keep your favorites everywhere.", "signIn": "Sign in", "dismiss": "Not now" },
  "errors": { "save": "Couldn't save that. Please try again.", "limit": "You have 200 favorites here. Remove one to add another." },
  "page": {
    "title": "Favorites", "subtitle": "Dishes you saved at {brand}",
    "add": "Add", "chooseOptions": "Choose options", "inCart": "In cart · {count}", "soldOut": "Sold out",
    "added": "Added {name} to your cart",
    "emptyTitle": "No favorites yet", "emptyBody": "Tap the heart on any dish to save it here.", "browse": "Browse the menu",
    "signedOutTitle": "Sign in to see your favorites", "signedOutBody": "Your saved dishes follow your account to every device.", "signIn": "Sign in"
  },
  "account": { "row": "Favorites", "meta": "Dishes you saved" }
}
```

| key | es | vi | th |
|---|---|---|---|
| heart.add | Guardar {name} en favoritos | Lưu {name} vào yêu thích | บันทึก {name} เป็นรายการโปรด |
| heart.remove | Quitar {name} de favoritos | Bỏ {name} khỏi yêu thích | เอา {name} ออกจากรายการโปรด |
| row.title | ❤️ Tus favoritos | ❤️ Món yêu thích của bạn | ❤️ รายการโปรดของคุณ |
| row.subtitle | {count, plural, one {# plato guardado} other {# platos guardados}} | {count, plural, other {# món đã lưu}} | {count, plural, other {# เมนูที่บันทึกไว้}} |
| row.seeAll | Ver todos | Xem tất cả | ดูทั้งหมด |
| guest.body | Guardado en este dispositivo. Inicia sesión para tener tus favoritos en todas partes. | Đã lưu trên thiết bị này. Đăng nhập để giữ món yêu thích trên mọi thiết bị. | บันทึกไว้ในเครื่องนี้แล้ว เข้าสู่ระบบเพื่อให้รายการโปรดอยู่กับคุณทุกเครื่อง |
| guest.signIn | Iniciar sesión | Đăng nhập | เข้าสู่ระบบ |
| guest.dismiss | Ahora no | Để sau | ไว้ทีหลัง |
| errors.save | No se pudo guardar. Inténtalo de nuevo. | Không lưu được. Vui lòng thử lại. | บันทึกไม่สำเร็จ โปรดลองอีกครั้ง |
| errors.limit | Tienes 200 favoritos aquí. Quita uno para agregar otro. | Bạn đã có 200 món yêu thích ở đây. Hãy bỏ bớt một món để thêm món khác. | คุณมีรายการโปรดครบ 200 รายการที่นี่แล้ว เอาออกหนึ่งรายการก่อนเพิ่มใหม่ |
| page.title | Favoritos | Yêu thích | รายการโปรด |
| page.subtitle | Platos que guardaste en {brand} | Các món bạn đã lưu tại {brand} | เมนูที่คุณบันทึกไว้ที่ {brand} |
| page.add | Agregar | Thêm | เพิ่ม |
| page.chooseOptions | Elegir opciones | Chọn tùy chọn | เลือกตัวเลือก |
| page.inCart | En el carrito · {count} | Trong giỏ · {count} | ในตะกร้า · {count} |
| page.soldOut | Agotado | Hết hàng | หมด |
| page.added | {name} se agregó al carrito | Đã thêm {name} vào giỏ | เพิ่ม {name} ลงตะกร้าแล้ว |
| page.emptyTitle | Aún no tienes favoritos | Chưa có món yêu thích | ยังไม่มีรายการโปรด |
| page.emptyBody | Toca el corazón de cualquier plato para guardarlo aquí. | Chạm vào trái tim trên món bất kỳ để lưu vào đây. | แตะรูปหัวใจที่เมนูไหนก็ได้เพื่อบันทึกไว้ที่นี่ |
| page.browse | Ver el menú | Xem thực đơn | ดูเมนู |
| page.signedOutTitle | Inicia sesión para ver tus favoritos | Đăng nhập để xem món yêu thích | เข้าสู่ระบบเพื่อดูรายการโปรด |
| page.signedOutBody | Tus platos guardados te siguen a cualquier dispositivo. | Các món bạn đã lưu sẽ theo bạn trên mọi thiết bị. | เมนูที่คุณบันทึกไว้จะตามคุณไปทุกเครื่อง |
| page.signIn | Iniciar sesión | Đăng nhập | เข้าสู่ระบบ |
| account.row | Favoritos | Yêu thích | รายการโปรด |
| account.meta | Platos que guardaste | Các món bạn đã lưu | เมนูที่คุณบันทึกไว้ |

### 4.2 `apps/admin/messages/<locale>/marketing.json`

Structure: `nav.links`, `links.*` (flat), `links.channels.*`, `report.*`, `favorites.*`.

| key | en | es | vi | th |
|---|---|---|---|---|
| nav.links | Tracked links | Enlaces con seguimiento | Liên kết theo dõi | ลิงก์ติดตาม |
| links.title | Tracked links | Enlaces con seguimiento | Liên kết theo dõi | ลิงก์ติดตาม |
| links.subtitle | Give each place you post its own link or QR code, then see which ones bring orders. | Dale a cada lugar donde publicas su propio enlace o código QR y mira cuáles traen pedidos. | Tạo cho mỗi nơi bạn đăng một liên kết hoặc mã QR riêng, rồi xem nơi nào mang lại đơn hàng. | สร้างลิงก์หรือ QR แยกสำหรับแต่ละที่ที่คุณโพสต์ แล้วดูว่าที่ไหนพาออร์เดอร์มา |
| links.new | New link | Nuevo enlace | Liên kết mới | ลิงก์ใหม่ |
| links.locked | Tracked links are not switched on for this restaurant yet. | Los enlaces con seguimiento aún no están activados para este restaurante. | Liên kết theo dõi chưa được bật cho nhà hàng này. | ร้านนี้ยังไม่ได้เปิดใช้ลิงก์ติดตาม |
| links.period | Last 30 days | Últimos 30 días | 30 ngày qua | 30 วันล่าสุด |
| links.noStats | Your role can't see sales figures, so only the links are shown. | Tu rol no puede ver cifras de ventas, así que solo se muestran los enlaces. | Vai trò của bạn không xem được số liệu doanh thu, nên chỉ hiển thị các liên kết. | ตำแหน่งของคุณดูยอดขายไม่ได้ จึงแสดงเฉพาะรายการลิงก์ |
| links.privacy | Clicks are counted without keeping anyone's IP address. Bots and link previews are not counted. | Los clics se cuentan sin guardar la dirección IP de nadie. No se cuentan bots ni vistas previas de enlaces. | Lượt nhấp được đếm mà không lưu địa chỉ IP của ai. Bot và bản xem trước liên kết không được tính. | นับคลิกโดยไม่เก็บที่อยู่ IP ของใคร ไม่นับบอทและการแสดงตัวอย่างลิงก์ |
| links.emptyTitle | No links yet | Aún no hay enlaces | Chưa có liên kết | ยังไม่มีลิงก์ |
| links.emptyBody | Make one link for Instagram, one for your flyer, and so on. Each one counts its own clicks and orders. | Crea un enlace para Instagram, otro para tu volante, y así. Cada uno cuenta sus propios clics y pedidos. | Tạo một liên kết cho Instagram, một cho tờ rơi, v.v. Mỗi liên kết tự đếm lượt nhấp và đơn hàng của nó. | สร้างลิงก์หนึ่งสำหรับ Instagram อีกลิงก์สำหรับใบปลิว และอื่นๆ แต่ละลิงก์นับคลิกและออร์เดอร์ของตัวเอง |
| links.emptyCta | Create your first link | Crea tu primer enlace | Tạo liên kết đầu tiên | สร้างลิงก์แรก |
| links.kpiClicks | Clicks | Clics | Lượt nhấp | คลิก |
| links.kpiVisitors | Unique visitors | Visitantes únicos | Khách truy cập | ผู้เข้าชมไม่ซ้ำ |
| links.kpiOrders | Orders | Pedidos | Đơn hàng | ออร์เดอร์ |
| links.kpiSales | Sales | Ventas | Doanh thu | ยอดขาย |
| links.kpiNewCustomers | New customers | Clientes nuevos | Khách hàng mới | ลูกค้าใหม่ |
| links.colChannel | Channel | Canal | Kênh | ช่องทาง |
| links.colName | Name | Nombre | Tên | ชื่อ |
| links.colLink | Link | Enlace | Liên kết | ลิงก์ |
| links.colLinks | Links | Enlaces | Liên kết | จำนวนลิงก์ |
| links.colConversion | Conversion | Conversión | Tỷ lệ chuyển đổi | อัตราการสั่ง |
| links.copy | Copy link | Copiar enlace | Sao chép liên kết | คัดลอกลิงก์ |
| links.copied | Link copied | Enlace copiado | Đã sao chép liên kết | คัดลอกลิงก์แล้ว |
| links.qr | QR code | Código QR | Mã QR | QR โค้ด |
| links.edit | Edit | Editar | Sửa | แก้ไข |
| links.archive | Archive | Archivar | Lưu trữ | เก็บถาวร |
| links.restore | Restore | Restaurar | Khôi phục | นำกลับมา |
| links.archivedToggle | {count, plural, one {# archived link} other {# archived links}} | {count, plural, one {# enlace archivado} other {# enlaces archivados}} | {count, plural, other {# liên kết đã lưu trữ}} | {count, plural, other {ลิงก์ที่เก็บถาวร # ลิงก์}} |
| links.archiveTitle | Archive {name}? | ¿Archivar {name}? | Lưu trữ {name}? | เก็บถาวร {name}? |
| links.archiveBody | It stops counting clicks. People who open it still reach your menu, so printed codes keep working. | Deja de contar clics. Quien lo abra igual llega a tu menú, así que los códigos impresos siguen funcionando. | Liên kết sẽ ngừng đếm lượt nhấp. Ai mở nó vẫn đến được thực đơn của bạn, nên mã đã in vẫn dùng được. | ลิงก์จะหยุดนับคลิก คนที่เปิดยังไปถึงเมนูของคุณ QR ที่พิมพ์ไว้จึงยังใช้ได้ |
| links.formCreate | New tracked link | Nuevo enlace con seguimiento | Liên kết theo dõi mới | ลิงก์ติดตามใหม่ |
| links.formEdit | Edit link | Editar enlace | Sửa liên kết | แก้ไขลิงก์ |
| links.formChannel | Where will you share it? | ¿Dónde lo vas a compartir? | Bạn sẽ chia sẻ ở đâu? | จะแชร์ที่ไหน |
| links.formName | Name | Nombre | Tên | ชื่อ |
| links.formNamePlaceholder | Instagram bio | Biografía de Instagram | Tiểu sử Instagram | ไบโอ Instagram |
| links.formCode | Link ending (optional) | Final del enlace (opcional) | Phần cuối liên kết (không bắt buộc) | ท้ายลิงก์ (ไม่บังคับ) |
| links.formCodeHint | 3–32 lowercase letters, numbers or dashes. Leave it empty for an automatic code. | De 3 a 32 letras minúsculas, números o guiones. Déjalo vacío para un código automático. | 3–32 chữ thường, số hoặc dấu gạch ngang. Để trống để tạo mã tự động. | ตัวพิมพ์เล็ก ตัวเลข หรือขีด 3–32 ตัว เว้นว่างไว้เพื่อให้ระบบตั้งให้ |
| links.formCodeLocked | The ending can't change once the link exists, so printed codes keep working. | El final no se puede cambiar una vez creado el enlace, así los códigos impresos siguen funcionando. | Không thể đổi phần cuối sau khi tạo liên kết, để mã đã in vẫn dùng được. | เปลี่ยนท้ายลิงก์ไม่ได้หลังสร้างแล้ว เพื่อให้ QR ที่พิมพ์ไว้ยังใช้ได้ |
| links.formPreview | Your link: {url} | Tu enlace: {url} | Liên kết của bạn: {url} | ลิงก์ของคุณ: {url} |
| links.save | Save | Guardar | Lưu | บันทึก |
| links.cancel | Cancel | Cancelar | Hủy | ยกเลิก |
| links.errCodeFormat | Use 3–32 lowercase letters, numbers or dashes, starting and ending with a letter or number. | Usa de 3 a 32 letras minúsculas, números o guiones, empezando y terminando con una letra o un número. | Dùng 3–32 chữ thường, số hoặc dấu gạch ngang, bắt đầu và kết thúc bằng chữ hoặc số. | ใช้ตัวพิมพ์เล็ก ตัวเลข หรือขีด 3–32 ตัว ขึ้นต้นและลงท้ายด้วยตัวอักษรหรือตัวเลข |
| links.errCodeTaken | That ending is already taken. Try another. | Ese final ya está en uso. Prueba otro. | Phần cuối này đã có người dùng. Hãy thử cái khác. | ท้ายลิงก์นี้มีคนใช้แล้ว ลองแบบอื่น |
| links.errName | Give the link a name. | Ponle un nombre al enlace. | Hãy đặt tên cho liên kết. | ตั้งชื่อลิงก์ก่อน |
| links.errSave | Couldn't save the link. Please try again. | No se pudo guardar el enlace. Inténtalo de nuevo. | Không lưu được liên kết. Vui lòng thử lại. | บันทึกลิงก์ไม่สำเร็จ โปรดลองอีกครั้ง |
| links.qrTitle | QR code for {name} | Código QR de {name} | Mã QR cho {name} | QR โค้ดของ {name} |
| links.qrHint | Print it on flyers, posters or receipts. Each scan counts as a click. | Imprímelo en volantes, carteles o recibos. Cada escaneo cuenta como un clic. | In lên tờ rơi, áp phích hoặc hóa đơn. Mỗi lần quét được tính là một lượt nhấp. | พิมพ์ลงใบปลิว โปสเตอร์ หรือใบเสร็จ ทุกครั้งที่สแกนนับเป็นหนึ่งคลิก |
| links.downloadPng | Download PNG | Descargar PNG | Tải PNG | ดาวน์โหลด PNG |
| links.downloadSvg | Download SVG | Descargar SVG | Tải SVG | ดาวน์โหลด SVG |
| links.channels.instagram / facebook / tiktok / google / youtube / x | Instagram / Facebook / TikTok / Google / YouTube / X | (same brand names) | (same) | (same) |
| links.channels.email | Email | Correo electrónico | Email | อีเมล |
| links.channels.sms | Text message | Mensaje de texto | Tin nhắn | ข้อความ SMS |
| links.channels.print | Flyer or poster | Volante o cartel | Tờ rơi hoặc áp phích | ใบปลิวหรือโปสเตอร์ |
| links.channels.other | Other | Otro | Khác | อื่นๆ |
| report.anchor | Links | Enlaces | Liên kết | ลิงก์ |
| report.title | Tracked links | Enlaces con seguimiento | Liên kết theo dõi | ลิงก์ติดตาม |
| report.caption | An order counts for a link when it is placed within 30 days of a click on it and is the first order since that click. If someone clicked several links, the last one counts. | Un pedido cuenta para un enlace si se hace dentro de los 30 días posteriores a un clic en él y es el primer pedido desde ese clic. Si alguien hizo clic en varios enlaces, cuenta el último. | Một đơn hàng được tính cho liên kết khi được đặt trong vòng 30 ngày sau lượt nhấp vào liên kết đó và là đơn đầu tiên kể từ lượt nhấp. Nếu ai đó nhấp nhiều liên kết, liên kết cuối cùng được tính. | ออร์เดอร์จะนับให้ลิงก์เมื่อสั่งภายใน 30 วันหลังคลิกลิงก์นั้น และเป็นออร์เดอร์แรกนับจากคลิกนั้น ถ้าคลิกหลายลิงก์ นับให้ลิงก์สุดท้าย |
| report.byChannel | By channel | Por canal | Theo kênh | ตามช่องทาง |
| report.byLink | By link | Por enlace | Theo liên kết | ตามลิงก์ |
| report.none | No clicks on your links in this period. | No hubo clics en tus enlaces en este periodo. | Không có lượt nhấp nào vào liên kết của bạn trong khoảng thời gian này. | ช่วงนี้ไม่มีคลิกที่ลิงก์ของคุณ |
| report.manage | Manage links | Administrar enlaces | Quản lý liên kết | จัดการลิงก์ |
| favorites.reportTitle | Most favorited | Los más favoritos | Được yêu thích nhất | เมนูที่ถูกบันทึกเป็นรายการโปรดมากที่สุด |
| favorites.reportCaption | How many customers have each dish saved right now. Not limited to the dates above. | Cuántos clientes tienen guardado cada plato ahora mismo. No se limita a las fechas de arriba. | Số khách đang lưu từng món vào yêu thích. Không giới hạn theo ngày đã chọn ở trên. | จำนวนลูกค้าที่บันทึกแต่ละเมนูไว้ตอนนี้ ไม่จำกัดตามวันที่ด้านบน |
| favorites.colDish | Dish | Plato | Món | เมนู |
| favorites.colFavorites | Favorites | Favoritos | Yêu thích | รายการโปรด |
| favorites.none | No customer has saved a favorite yet. | Ningún cliente ha guardado un favorito todavía. | Chưa có khách nào lưu món yêu thích. | ยังไม่มีลูกค้าบันทึกรายการโปรด |

## 5. Tests

Unit tests (Vitest, run by `pnpm test`; none touches a database):

| File | Cases |
|---|---|
| `apps/web/src/app/r/[restaurant]/[branch]/_components/favorites-model.test.ts` | `readGuest` (bad JSON, non-uuid, dupes, cap 50, order); `toggleGuest` on and off; `clearGuest`; `itemsInOrder` keeps id order and drops missing; `favoriteAction` (sold out wins over sheet; sheet; add). |
| `apps/web/src/lib/effective-prices.test.ts` | Lowers price and sets listPrice/saleLabel only when effective < list; leaves equal or higher alone; ignores unknown ids. |
| `apps/web/src/app/l/[code]/countable.test.ts` | GET with iPhone Safari, Chrome Android, Instagram in-app (`Instagram 3xx`), Facebook in-app (`FBAN/FBAV`) and TikTok in-app UAs → true. HEAD → false. `Sec-Purpose: prefetch`, `Purpose: prefetch`, `X-Purpose: preview` and `X-Moz: prefetch` → false. WhatsApp/2.x, facebookexternalhit, Twitterbot, Slackbot-LinkExpanding, TelegramBot, Discordbot, Googlebot, curl, python-requests and an empty UA → false. `clientIp` picks the first `x-forwarded-for` entry, then `x-real-ip`, then ''. |
| `apps/web/src/lib/link-click.test.ts` | `consentFrom`; `readClickId` prefers the cookie, falls back to session, rejects non-uuids; `clearClickId` and `moveClickToSession` write the expected cookie strings (fake `document`). |
| `apps/web/src/lib/link-attribution-edge.test.ts` (imports `../../../../supabase/functions/_shared/order-pricing`; owned by the lane) | Confirmed, same branch, 1 day old → link id. Unconfirmed → null. Other branch → null. Exactly 30 days → id. 30 days + 1 ms → null. 4 min in the future → id; 6 min in the future → null. null click → null. `isUuid`. |
| `apps/admin/src/app/b/[branchId]/links/_lib/link-code.test.ts` | `normalizeCode(' Insta Bio ')` → `insta-bio`. `codeError`: '' → null; 'ab', 33 chars, '-ab', 'ab-', 'a_b', 'ÄBC' → 'format'; 'ok1' → null. The regex equals the DB check string. `linkUrl`. |
| `apps/admin/src/components/sidebar-capabilities.test.ts` | No edit; must stay green with the new `/links` entry (page checks `can('promos.manage')`). |

Local-stack SQL suites, in the pattern of `supabase/tests/asap_delivery_switch.sql`: one transaction ending in ROLLBACK, `pg_temp.try_as`. **Never run on live (122)**; see the memory rule and `20261216100000`.

- `supabase/tests/customer_favorites.sql`:
  - anon cannot select; authenticated reads only its own rows; a direct insert is refused;
  - `set_my_favorite` on and off; `item_not_found` for a hidden dish; `favorites_limit` at 201; `branch_id` copied from the dish;
  - `add_my_favorites` drops other-branch, hidden and unknown ids, caps at 50 input and 200 total, and is idempotent;
  - `get_my_menu_shortcuts` returns usuals equal to `get_my_top_items` (same order) and favorites newest first, and merges;
  - `get_my_favorites.needs_choices` for required, `min_select`, active default, inactive default (false), optional-only (false) and no groups (false);
  - `get_item_favorite_counts`: 42501 for a cook and for anon; menu.manage and reports.view allowed; no user ids;
  - deleting a dish cascades.
- `supabase/tests/link_tracking.sql`:
  - code check (good and bad codes) and the auto code format;
  - a promos.manage user inserts, renames, changes channel and archives; updating `code` or `branch_id` is refused (column privilege); a cashier cannot insert; a reports.view-only role reads; anon reads nothing;
  - `record_link_click`: unknown; feature off → not_counted with target; archived → not_counted; countable → counted plus a row; the same ip+ua within 30 minutes → the same id; a different UA → a new row; `p_countable` false → no row; the flood guard at 300;
  - `confirm_link_click`: once; not after 2 hours; anon may call it;
  - `rollup_link_clicks`: folds whole local days older than 31 days, deletes unconfirmed rows older than 1 day, keeps recent rows, and a second run is a no-op;
  - `get_branch_links_report`: 42501; `enabled:false`; raw + daily sums with no overlap; cancelled orders excluded; the new-customer rule; the null range = last 30 local days; `range_too_wide`;
  - `orders.marketing_link_id` is set null when a link row goes.

Manual check on the local stack, demo store clone (no live data edits):

1. Create a link and open `/l/<code>` in a browser: a cookie is set, `fnc` is stripped and the row is confirmed.
2. `curl -A WhatsApp/2.23` creates no row.
3. Place an order: `marketing_link_id` is set, and a second order is not attributed.
4. Heart as a guest, sign in: the hearts merge.

Wait for hydration before typing (see the memory rule on browser tests).

## 6. Slices and file ownership

The one ownership map and order for waves 0 and 1 is `wave1-modifiers-v2.md` §13; it wins where this section differs. This area's work runs in these slices of it (first-draft names in brackets). Files that another team holds are **seq**: edit them after that holder lands, by function name, not by line.

**L0, i18n prep** [S0] (5 minutes; the L2 agent does it first and commits before L1/L3 branch): `scripts/i18n/namespaces.json`; `apps/web/src/i18n/messages.ts` and `apps/admin/src/i18n/messages.ts` (generated); `apps/admin/src/i18n/sections.ts` (**seq**: speed team; `'marketing'` in `BACKOFFICE_NAMESPACES`, §4). The scaffold creates the empty `favorites.json` / `marketing.json` stubs; their content belongs to L1 / L3.

**L1, Favorites: database and storefront pieces** [S1] (size M). Step 1 (after L0):

- `supabase/migrations/20261218100000_customer_favorites.sql`, `supabase/tests/customer_favorites.sql`
- `apps/web/src/app/r/[restaurant]/[branch]/_components/favorites.tsx`
- `apps/web/src/app/r/[restaurant]/[branch]/_components/favorites-model.ts` and `.test.ts`
- `apps/web/src/lib/effective-prices.ts` and `.test.ts`
- `apps/web/src/app/r/[restaurant]/[branch]/account/_components/account-view.tsx` (**seq**: speed team)
- content of `apps/web/messages/{en,es,vi,th}/favorites.json`

Step 2 (after W-MENU step 1 and M-CORE: the sheet's `modifierTree` prop and `listBranchModifierTree`):

- `apps/web/src/app/r/[restaurant]/[branch]/account/favorites/page.tsx`
- `apps/web/src/app/r/[restaurant]/[branch]/account/favorites/_components/favorites-view.tsx`

Not L1 any more: the `menu-view.tsx` and `menu-item-sheet.tsx` changes of §2.2 are made by **W-MENU step 2** (it owns both files and the menu `page.tsx` in wave 1), after L1 step 1.

**L2, Links: database, redirect, capture** [S2] (size M; after F1 is merged, for `private.branch_feature_on`):

- `supabase/migrations/20261218110000_link_tracking.sql`, `supabase/tests/link_tracking.sql`
- `apps/web/src/app/l/[code]/route.ts`, `countable.ts` and `countable.test.ts`
- `apps/web/src/lib/link-click.ts` and `.test.ts`
- `apps/web/src/components/link-click-capture.tsx`
- `apps/web/src/app/r/[restaurant]/[branch]/layout.tsx` (one line), `apps/web/src/components/cookie-banner.tsx`, `apps/web/src/app/robots.ts`

**L3, Admin: Links page, sidebar, reports** [S3] (size M; after L0 and F2, which adds `link_tracking` to `FeatureKey`):

- `apps/admin/src/app/b/[branchId]/links/page.tsx`, `links/_components/links-manager.tsx`, `links/_components/link-qr-sheet.tsx`, `links/_lib/link-code.ts` and `.test.ts`
- `apps/admin/src/app/b/[branchId]/reports/_components/section-links.tsx` (new), `report-queries.ts`, `reports-view.tsx`, `section-menu.tsx`
- `apps/admin/src/components/sidebar.tsx` (**seq**: speed team)
- content of `apps/admin/messages/{en,es,vi,th}/marketing.json`

Not L3 any more: the heart counts of §2.4 (`menu/page.tsx`, `menu-manager.tsx`) are built by **M-ADMIN**, which owns both files in wave 1 (`wave1-modifiers-v2.md` §7.5); the string moved to admin `menu.json` `card.favoritesBadge`.

**Place-order lane, step LANE-2** [S4] (size S; place-order v12.1, after v12.0 is live and L2's migration is written):

- the attribution helpers in `supabase/functions/_shared/order-pricing.ts`, the read and the insert field in `supabase/functions/place-order/index.ts`, `CHANGELOG.md` (§3.4)
- `apps/web/src/lib/link-attribution-edge.test.ts`
- `packages/database/src/queries/orders.ts` (**seq**: speed team): `PlaceOrderInput.marketing_click_id?`

Then **W-CART step 3** adds `marketing_click_id` and `clearClickId()` to `checkout-view.tsx` (W-CART owns that file in wave 1).

Until LANE-2 and W-CART step 3 ship, links count clicks and show 0 orders.

**Not touched by any slice here**: `packages/database/src/types.ts` (one regeneration when the wave closes, slice Z), `supabase/functions/_shared/entitlements.ts` and `packages/shared/src/utils/entitlements.ts` (foundation F2 adds `link_tracking` and its labels), admin `reports.json` and `shell.json`, web `storefront.json` and `account.json`, `middleware.ts`, `export-csv`. Web `menu.json` and admin `menu.json` belong to W-MENU and M-ADMIN; this area adds no key to web `menu.json`.

Dependencies on other specs:

- **Foundation**: `link_tracking` in `FEATURE_KEYS`, `FeatureKey` and `featureLabel` (4 languages); `private.branch_feature_on`; no product or plan carries `link_tracking` (it is a preview key, so `billing_compute` grants it to nobody and the plan form refuses it), and the foundation's grant migration `20261217100100_phase2_demo_feature_grants.sql` turns it on through `restaurants.feature_overrides` for 3333 only. Without it, `private.branch_feature_on(…, 'link_tracking')` is false: nothing is counted and the page is locked, which is a safe default. TypeScript needs the key before L3's `sidebar.tsx` and `page.tsx` compile.
- **Modifiers v2**: keeps size groups required by constraint (§2.1, `get_my_favorites`); provides `listBranchModifierTree` and the item sheet's `modifierTree` prop (§2.3); its slices W-MENU, W-CART and M-ADMIN make this spec's edits in the files they own.

Release order:

The whole-wave order is `wave1-modifiers-v2.md` §13.3. For this area:

1. L0.
2. L1 and L2 migrations on the local stack, then their SQL suites.
3. Both migrations to live, additive, after the foundation migration and the modifiers v2 migration (version order). Take the owner's read-only dump first, per the foundation plan.
4. Push web and admin. Favorites go live everywhere; links stay live for 3333 only (after the foundation's grant migration).
5. LANE-2: place-order v12.1, then W-CART step 3's checkout change. Either order is safe.

## 7. Skipped on purpose

- Link targets for one dish or a promo code.
- Export-csv kind `links`.
- Bot and raw hit counts shown to merchants.
- An `isbot` dependency.
- `orders.marketing_click_id`.
- A per-branch opt-in switch for links.
- Favorites sync across open tabs.
- Hearts on the happy-hour, recommended and usuals strips (the item sheet has one).
- A favorites count on the account row (it would cost a request).
- Showing clicks when a report period has no orders (the Links page covers it).
- Excluding `/l/` from the middleware matcher (the session refresh there is cheap for anonymous visitors).

## 8. Open risks

- **Database size**: the live database was 642 MB, over the Free limit, on 2026-12-16. Clicks stay ~20 MB at 100k a month and ≤ ~70 MB at the hard cap. But if the purge migration has not brought the database back under 500 MB, every write fails, orders included, whatever this feature does. Check the size before applying either migration.
- **`get_my_top_items` is live-only.** `get_my_menu_shortcuts` calls it as invoker and preserves its order with `with ordinality`. The SQL suite must run against a local stack built from the foundation's schema baseline, or that function does not exist there.
- **Attribution is client-held** (cookie or session) and lost across browsers. Instagram and TikTok in-app browsers keep their own cookie jar, so a diner who clicks in the app and orders later in Safari is not attributed. Figures are a lower bound; the report caption says what is counted.
- **The anon RPC `record_link_click`** can be scripted to inflate a link's clicks within the flood guard (300 per 10 minutes per link). It cannot create orders or reach another tenant's data.
- **Guest hearts plus a sign-in prompt** reconcile two instructions (§0 D2). If the owner meant "no heart until signed in", drop `toggleGuest` and route the tap through `useRequireAuth().requireAuthThen` instead. That is a one-function change in `favorites.tsx`.
- **File sequencing**: `menu-view.tsx`, `menu-item-sheet.tsx`, `account-view.tsx`, `checkout-view.tsx`, `sidebar.tsx`, `sections.ts` and `orders.ts` carried speed-team edits, which landed in commit `25d31f7` on 2026-12-16. L0, L1, L3, LANE-2, W-MENU and W-CART start from that commit or later. The favorites storefront work spans two owners (L1 for the pieces, W-MENU step 2 for wiring them into the menu); until W-MENU step 2 lands, the menu shows no hearts (the Favorites page works but stays empty for new users).
- **Legal**: the tracking cookie and click counting need the privacy text update (Q20: no lawyer). The cookie respects `cookie_consent=reject`, but the banner's wording does not mention link tracking yet. Links stay on for 3333 only until the owner approves the text.
