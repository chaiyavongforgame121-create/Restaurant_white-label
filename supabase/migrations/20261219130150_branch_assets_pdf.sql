-- AI menu import v2 accepts PDF menus (docs/phase2/wave2-ai-import-signage.md §3.10). The merchant's
-- upload (imports/<branch>/<job>/menu.pdf) and import-menu's saved site.pdf both land in branch-assets,
-- which allowed only images. Uploads stay limited to staff of the branch folder (policy
-- branch_assets_staff_write), so this only adds a file type. Applied before 20261219130200.
-- Rollback: update storage.buckets set allowed_mime_types = array_remove(allowed_mime_types, 'application/pdf')
--   where id = 'branch-assets';

update storage.buckets
   set allowed_mime_types = array_append(allowed_mime_types, 'application/pdf')
 where id = 'branch-assets'
   and allowed_mime_types is not null
   and not ('application/pdf' = any (allowed_mime_types));
