-- Phase 2 preview keys for the demo store only (docs/phase2/wave0-foundation.md §2.7, decision F1:
-- no product carries a new key, so this override is the only grant). Needs 20261217100000 first.
-- Idempotent. The AFTER UPDATE trigger restaurants_feature_overrides_recompute recomputes
-- billing_entitlements for 3333; no other restaurant is written.
-- ai_menu_import and digital_signage are NOT granted here: on 3333 they would open the old
-- import-menu and signage screens. The wave that ships each new version grants it.
--
-- Check after applying (read only): billing_entitlements.features of 3333 lists these 10 keys plus
-- card_payment and delivery.
-- Rollback: update public.restaurants set feature_overrides = feature_overrides - array[the 10 keys]
--   where id = '33333333-3333-3333-3333-333333333333';

begin;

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

commit;
