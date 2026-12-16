-- AI menu import v2 and digital signage for the demo store only (docs/phase2/wave2-ai-import-signage.md
-- §5.3; wave 0 decision F1: no product carries these keys, so this override is the only grant).
-- Data only. Applied LAST in Z2, after 20261219130000 and 20261219130100 are applied and import-menu,
-- admin and web are deployed, so 3333 never sees a half feature. Out of sort order on purpose, like
-- wave 0's 20261217100100.
-- Idempotent: each update skips a key that is already true. The AFTER UPDATE trigger
-- restaurants_feature_overrides_recompute recomputes billing_entitlements for 3333; no other
-- restaurant is written. No branch setting is written: signage_enabled stays opt-in (owner Q21).
--
-- Check after applying (read only): billing_entitlements.features of 3333 lists ai_menu_import and
-- digital_signage next to wave 0's 10 keys, card_payment and delivery.
-- Rollback: update public.restaurants
--   set feature_overrides = feature_overrides - array['ai_menu_import', 'digital_signage']
--   where id = '33333333-3333-3333-3333-333333333333';

begin;

-- Fail fast instead of queueing behind a long transaction on public.restaurants.
set local lock_timeout = '5s';

update public.restaurants
   set feature_overrides = coalesce(feature_overrides, '{}'::jsonb) || '{"ai_menu_import": true}'
 where id = '33333333-3333-3333-3333-333333333333'
   and coalesce(feature_overrides ->> 'ai_menu_import', '') <> 'true';

update public.restaurants
   set feature_overrides = coalesce(feature_overrides, '{}'::jsonb) || '{"digital_signage": true}'
 where id = '33333333-3333-3333-3333-333333333333'
   and coalesce(feature_overrides ->> 'digital_signage', '') <> 'true';

commit;
