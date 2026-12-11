-- Monthly discounts and free activation (20261212100000_monthly_discounts_and_free_activation,
-- docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md). A rolled-back script, not a migration.
-- Pins: what the migration left behind (the new columns and checks, billing_subscription_discounts
-- with its one-open index, RLS, policy and grants, the new and replaced functions' owner, SECURITY
-- DEFINER, search_path and grants, the old pricing signatures gone, no existing code turned
-- monthly); the console's code rules for applies_to_monthly / monthly_months on create and update
-- (1); a quote with a monthly part -- percent, fixed, months, a one-time-only code, a refused one, a
-- blank one (2); a request filed at the NET monthly, refused quote_changed against the list price,
-- and kept off the card (3); a 100%-setup-only code still waiting for the team (4); a 100%/100% code
-- activating the restaurant at once -- active, a month, $0 net at list-priced lines, the running
-- discount, the request approved automatically, the use redeemed, the event (5); a renewal and a
-- branch request carrying the running discount, the first activating, the second waiting (6);
-- billing_expire_tick renewing a $0 period (also an hour ahead, not two), leaving a half-price one
-- to expire, ending an N-month discount on its date and putting the net back to the list price
-- (7, 8, 9); a renewal in a discount's last month not carrying it (9); decide_billing_request's
-- approval still working and writing the running discount (8);
-- the card rail refusing a monthly code without counting a guess (10); and a hand-zeroed
-- subscription (the demo store's way) untouched by billing_compute and by the tick (11).
--
-- Run it on a LOCAL stack, never on live (rolled-back suites still bloat live indexes and WAL):
--   supabase db reset   (or apply the migrations), then
--   psql "$LOCAL_DB_URL" -f supabase/tests/monthly_discounts.sql
-- Before the migration is applied, run the migration and this file in one transaction instead: a
-- "begin;" of your own, then the migration without its own "begin;" and "commit;", then this file
-- without its own "begin;".
--
-- now() does not move inside the one transaction this runs in, so every period and discount date
-- below is checked exactly (= now() + interval ...). Everything ends in ROLLBACK, on two
-- restaurants, two users and the codes this script creates for itself (section 0 only reads).
--   pg_temp.try_as(role, uid, sqls[, admin])  as `anon` (uid null) or `authenticated`, in a
--                                    subtransaction that is always rolled back; reports
--                                    'ok <last value>' or 'ERR <sqlstate> <message>'.
--   pg_temp.try_sql(sqls)           as the script itself with no JWT, the same way.
--   pg_temp.rpc_as(uid, sql[, admin]) with uid's JWT claims, KEPT when it succeeds: the answer as
--                                    jsonb, or {"error": "<sqlstate> <message>"}.
--   pg_temp.req_text(answer)         a request_package_change answer: 'filed <status> once= monthly=
--                                    mdisc= months= code= auto=' or 'refused <reason> ...'.
--   pg_temp.quote_text(answer)       a validate_billing_discount answer: '<valid> <reason>
--                                    once=<total>-<off>=<net> monthly=<list>-<off>=<net> months=
--                                    applies= from='.
--   pg_temp.code_state(code_id)      'counter=<n> rows=[status:once:monthly:months,...]'.
--   pg_temp.disc_state(restaurant)   its billing_subscription_discounts rows, open last.
--
-- People: owner (restaurants.owner_user_id of A and B, billing.manage) and platform (a platform
-- admin). Restaurants (both start on the trial, nothing paid):
--   A  quotes (2), requests (3-6), a forever-free plan renewed by the tick (7), then a two-month
--      free code that renews once, is not carried into a month past its end, and lapses (9)
--   B  half price for 3 months approved by the platform (8), the card rail (10), hand-zeroed (11)
-- Codes (made through the RPC; <S> is a random suffix):
--   ZZ-MD-HALF12-<S>  50 % once and monthly, 12 months      ZZ-MD-FIX60-<S>   $60 once and monthly
--   ZZ-MD-ONCE100-<S> 100 % once only                       ZZ-MD-FREE-<S>    100 % once and monthly
--   ZZ-MD-FREE2-<S>   100 % once and monthly, 2 months      ZZ-MD-HALF3-<S>   50 % once and monthly, 3 months
--
-- Each section runs in its own block: one that breaks reports a FAIL row and the others still run.
-- Later sections build on earlier ones; the state each one starts from is written above it. The
-- result is one row per check with PASS/FAIL, then a summary row.

begin;

create temp table t_out (
  seq serial,
  check_name text,
  expected text,
  actual text,
  verdict text
) on commit drop;

-- Run statements as p_role (p_uid's JWT when given) and report 'ok <last value>' or
-- 'ERR <sqlstate> <message>'. Always rolled back.
create or replace function pg_temp.try_as(p_role text, p_uid uuid, p_sqls text[], p_admin boolean default false)
returns text
language plpgsql
as $$
declare
  s text;
  v_last text;
  v_msg text;
  v_det text;
  v_state text;
begin
  begin
    perform set_config('request.jwt.claims',
      json_build_object('sub', p_uid, 'role', p_role,
                        'app_metadata', json_build_object('is_platform_admin', p_admin))::text, true);
    perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
    perform set_config('role', p_role, true);
    foreach s in array p_sqls loop
      execute s into v_last;
    end loop;
    raise exception using message = 'TRY_AS_OK', detail = coalesce(v_last, '');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'TRY_AS_OK' then
      return 'ok' || case when coalesce(v_det, '') <> '' then ' ' || v_det else '' end;
    end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

-- Run statements as the script's own database role with no JWT claims. Reports like try_as.
-- Always rolled back.
create or replace function pg_temp.try_sql(p_sqls text[])
returns text
language plpgsql
as $$
declare
  s text;
  v_last text;
  v_msg text;
  v_det text;
  v_state text;
begin
  begin
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    foreach s in array p_sqls loop
      execute s into v_last;
    end loop;
    raise exception using message = 'TRY_AS_OK', detail = coalesce(v_last, '');
  exception when others then
    get stacked diagnostics v_msg = message_text, v_det = pg_exception_detail, v_state = returned_sqlstate;
    if v_msg = 'TRY_AS_OK' then
      return 'ok' || case when coalesce(v_det, '') <> '' then ' ' || v_det else '' end;
    end if;
    return 'ERR ' || v_state || ' ' || v_msg;
  end;
end $$;

-- Run one statement returning jsonb with p_uid's JWT claims (role 'authenticated' in the claims;
-- the database role stays the script's) and KEEP what it did when it succeeds. The answer, or
-- {"error": "<sqlstate> <message>"} (then nothing it did is kept). The claims are cleared afterwards.
create or replace function pg_temp.rpc_as(p_uid uuid, p_sql text, p_admin boolean default false)
returns jsonb
language plpgsql
as $$
declare
  v jsonb;
  v_msg text;
  v_state text;
begin
  begin
    perform set_config('request.jwt.claims',
      json_build_object('sub', p_uid, 'role', 'authenticated',
                        'app_metadata', json_build_object('is_platform_admin', p_admin))::text, true);
    perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
    execute p_sql into v;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    return v;
  exception when others then
    get stacked diagnostics v_msg = message_text, v_state = returned_sqlstate;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    return jsonb_build_object('error', v_state || ' ' || v_msg);
  end;
end $$;

-- p_expected ending in '%' is a LIKE pattern.
create or replace function pg_temp.expect(p_check text, p_expected text, p_actual text)
returns void
language plpgsql
as $$
begin
  insert into t_out (check_name, expected, actual, verdict)
  values (p_check, p_expected, coalesce(p_actual, '<null>'),
          case when coalesce(p_actual, '<null>') = p_expected
                 or (right(p_expected, 1) = '%' and coalesce(p_actual, '<null>') like p_expected)
               then 'PASS' else 'FAIL' end);
end $$;

create or replace function pg_temp.new_user(p_label text, p_admin boolean default false)
returns uuid
language plpgsql
as $$
declare v uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  values (v, 'monthly-discounts-' || p_label || '-' || left(v::text, 8) || '@favornoms.test', 'authenticated',
          'authenticated', jsonb_build_object('is_platform_admin', p_admin), '{}'::jsonb, now(), now());
  return v;
end $$;

-- Money as the checks spell it: two decimals, '-' for none.
create or replace function pg_temp.m(p text)
returns text
language sql
as $$ select coalesce(round(p::numeric, 2)::text, '-'); $$;

-- A request_package_change answer, without its id.
create or replace function pg_temp.req_text(p jsonb)
returns text
language sql
as $$
  select case
           when p ? 'error' and not (p ? 'ok') then 'ERR ' || (p ->> 'error')
           when (p ->> 'ok') = 'false' then
             'refused ' || coalesce(p ->> 'reason', '?') || ' once=' || pg_temp.m(p ->> 'one_time_total')
               || ' monthly=' || pg_temp.m(p ->> 'monthly_total') || ' list=' || pg_temp.m(p ->> 'monthly_list_total')
               || ' mdisc=' || pg_temp.m(p ->> 'monthly_discount') || ' months=' || coalesce(p ->> 'monthly_discount_months', '-')
               || ' code=' || coalesce(p ->> 'discount_code', '-')
           else
             'filed ' || (p ->> 'status') || ' once=' || pg_temp.m(p ->> 'one_time_total')
               || ' monthly=' || pg_temp.m(p ->> 'monthly_total') || ' mdisc=' || pg_temp.m(p ->> 'monthly_discount')
               || ' months=' || coalesce(p ->> 'monthly_discount_months', '-')
               || ' code=' || coalesce(p ->> 'discount_code', '-') || ' auto=' || coalesce(p ->> 'auto_approved', '?')
         end;
$$;

-- A validate_billing_discount answer.
create or replace function pg_temp.quote_text(p jsonb)
returns text
language sql
as $$
  select coalesce(p ->> 'valid', '?') || ' ' || coalesce(p ->> 'reason', '-')
         || ' once=' || pg_temp.m(p ->> 'one_time_total') || '-' || pg_temp.m(p ->> 'amount_off') || '=' || pg_temp.m(p ->> 'net_total')
         || ' monthly=' || pg_temp.m(p ->> 'monthly_total') || '-' || pg_temp.m(p ->> 'monthly_off') || '=' || pg_temp.m(p ->> 'monthly_net')
         || ' months=' || coalesce(p ->> 'monthly_months', '-') || ' applies=' || coalesce(p ->> 'applies_to_monthly', '?')
         || ' from=' || coalesce(p ->> 'monthly_from', '-');
$$;

-- The code's counter and its ledger rows, in a fixed order.
create or replace function pg_temp.code_state(p_code_id uuid)
returns text
language sql
as $$
  select 'counter=' || c.redemption_count || ' rows=[' || coalesce((
           select string_agg(r.status || ':' || round(r.amount_off, 2) || ':' || round(r.monthly_amount_off, 2) || ':'
                             || coalesce(r.monthly_months::text, '-'), ',' order by r.status, r.amount_off desc)
             from public.billing_discount_redemptions r
            where r.code_id = c.id), '') || ']'
    from public.billing_discount_codes c where c.id = p_code_id;
$$;

-- A restaurant's discounts: code kind value months open|ended starts-now? ends=starts+months?
create or replace function pg_temp.disc_state(p_restaurant_id uuid)
returns text
language sql
as $$
  select coalesce(string_agg(d.code || ' ' || d.kind || ' ' || round(d.value, 2) || ' ' || coalesce(d.months::text, '-') || ' '
                             || case when d.ended_at is null then 'open' else 'ended' end || ' '
                             || (d.starts_at = now())::text || ' '
                             || coalesce((d.ends_at = d.starts_at + make_interval(months => d.months))::text, '-'),
                             ' | ' order by d.ended_at is null, d.code collate "C"), 'none')
    from public.billing_subscription_discounts d
   where d.restaurant_id = p_restaurant_id;
$$;

do $test$
declare
  v_owner    uuid := pg_temp.new_user('owner');
  v_platform uuid := pg_temp.new_user('platform', true);
  v_sfx   text := upper(left(replace(gen_random_uuid()::text, '-', ''), 8));
  v_half  text := 'ZZ-MD-HALF12-' || v_sfx;
  v_fix   text := 'ZZ-MD-FIX60-' || v_sfx;
  v_once  text := 'ZZ-MD-ONCE100-' || v_sfx;
  v_free  text := 'ZZ-MD-FREE-' || v_sfx;
  v_free2 text := 'ZZ-MD-FREE2-' || v_sfx;
  v_half3 text := 'ZZ-MD-HALF3-' || v_sfx;
  v_ra uuid; v_rb uuid;
  v_i_half uuid; v_i_fix uuid; v_i_once uuid; v_i_free uuid; v_i_free2 uuid; v_i_half3 uuid;
  v_q uuid; v_qfree uuid; v_qb uuid; v_disc uuid;
  v_fails integer;
  v jsonb;
  v2 jsonb;
  -- request_package_change by position: restaurant, seats, code, expected once, expected monthly.
  c_req constant text :=
    'select public.request_package_change(%L, ''base'', %s, ''{}''::uuid[], %L, null, %s, %s)';
  c_val constant text := 'select public.validate_billing_discount(%L, %L, ''base'', %s, ''{}''::uuid[])';
  c_create constant text := 'select to_jsonb(c) from public.platform_create_discount_code(%L::jsonb) c';
  c_update constant text := 'select to_jsonb(c) from public.platform_update_discount_code(%L, %L::jsonb) c';
begin
  -- 0. What the migration left behind ----------------------------------------------------------
  perform pg_temp.expect('columns: codes, redemptions and requests gained the monthly fields',
    'billing_discount_codes.applies_to_monthly boolean NO false|billing_discount_codes.monthly_months integer YES -'
    || '|billing_discount_redemptions.monthly_amount_off numeric NO 0|billing_discount_redemptions.monthly_months integer YES -'
    || '|billing_requests.auto_approved boolean NO false|billing_requests.monthly_discount numeric NO 0|billing_requests.monthly_discount_months integer YES -',
    (select string_agg(c.table_name || '.' || c.column_name || ' ' || c.data_type || ' ' || c.is_nullable || ' '
                       || coalesce(c.column_default, '-'), '|' order by c.table_name, c.column_name)
       from information_schema.columns c
      where c.table_schema = 'public'
        and (c.table_name, c.column_name) in (('billing_discount_codes', 'applies_to_monthly'), ('billing_discount_codes', 'monthly_months'),
                                              ('billing_discount_redemptions', 'monthly_amount_off'), ('billing_discount_redemptions', 'monthly_months'),
                                              ('billing_requests', 'monthly_discount'), ('billing_requests', 'monthly_discount_months'),
                                              ('billing_requests', 'auto_approved'))));
  perform pg_temp.expect('codes: months 1-120, and only with the monthly part',
    'billing_discount_codes_monthly_months_needs_monthly:CHECK ((applies_to_monthly OR (monthly_months IS NULL)))'
    || '|billing_discount_codes_monthly_months_range:CHECK (((monthly_months IS NULL) OR ((monthly_months >= 1) AND (monthly_months <= 120))))',
    (select string_agg(conname || ':' || pg_get_constraintdef(oid), '|' order by conname) from pg_constraint
      where conrelid = 'public.billing_discount_codes'::regclass and conname like '%monthly%'));
  perform pg_temp.expect('discounts table: its columns',
    'id,restaurant_id,code_id,code,request_id,kind,value,months,starts_at,ends_at,ended_at,created_at',
    (select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
      where table_schema = 'public' and table_name = 'billing_subscription_discounts'));
  perform pg_temp.expect('discounts table: its keys (restaurant cascades, code and request set null)',
    'billing_subscription_discounts_code_id_fkey:FOREIGN KEY (code_id) REFERENCES billing_discount_codes(id) ON DELETE SET NULL'
    || '|billing_subscription_discounts_request_id_fkey:FOREIGN KEY (request_id) REFERENCES billing_requests(id) ON DELETE SET NULL'
    || '|billing_subscription_discounts_restaurant_id_fkey:FOREIGN KEY (restaurant_id) REFERENCES restaurants(id) ON DELETE CASCADE',
    (select string_agg(conname || ':' || pg_get_constraintdef(oid), '|' order by conname) from pg_constraint
      where conrelid = 'public.billing_subscription_discounts'::regclass and contype = 'f'));
  perform pg_temp.expect('discounts table: at most one open row per restaurant',
    'CREATE UNIQUE INDEX billing_subscription_discounts_one_open ON public.billing_subscription_discounts USING btree (restaurant_id) WHERE (ended_at IS NULL)',
    (select pg_get_indexdef('public.billing_subscription_discounts_one_open'::regclass)));
  perform pg_temp.expect('discounts table: RLS on; authenticated may select only, anon nothing',
    'true true false false false false',
    (select relrowsecurity::text from pg_class where oid = 'public.billing_subscription_discounts'::regclass) || ' '
      || has_table_privilege('authenticated', 'public.billing_subscription_discounts', 'select')::text || ' '
      || has_table_privilege('authenticated', 'public.billing_subscription_discounts', 'insert')::text || ' '
      || has_table_privilege('authenticated', 'public.billing_subscription_discounts', 'update')::text || ' '
      || has_table_privilege('authenticated', 'public.billing_subscription_discounts', 'delete')::text || ' '
      || has_table_privilege('anon', 'public.billing_subscription_discounts', 'select')::text);
  perform pg_temp.expect('discounts table: one policy, select-only, platform admins',
    'billing_subscription_discounts_platform_admin r {authenticated} private.user_is_platform_admin()',
    (select string_agg(p.polname || ' ' || p.polcmd::text || ' ' || (select array_agg(rolname order by rolname) from pg_roles where oid = any (p.polroles))::text
                       || ' ' || pg_get_expr(p.polqual, p.polrelid), ' | ')
       from pg_policy p where p.polrelid = 'public.billing_subscription_discounts'::regclass));
  perform pg_temp.expect('signatures: one request_package_change (8 args), the quote and none with the monthly total, the old ones gone',
    '1|4|4|<null>|<null>',
    (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname = 'request_package_change') || '|'
      || (select string_agg(pronargs::text, ',') from pg_proc where pronamespace = 'private'::regnamespace and proname = 'billing_discount_quote') || '|'
      || (select string_agg(pronargs::text, ',') from pg_proc where pronamespace = 'private'::regnamespace and proname = 'billing_discount_none') || '|'
      || coalesce(to_regprocedure('private.billing_discount_quote(uuid,text,jsonb)')::text, '<null>') || '|'
      || coalesce(to_regprocedure('private.billing_discount_none(jsonb,numeric,text)')::text, '<null>'));
  perform pg_temp.expect('public RPCs: postgres, SECURITY DEFINER, search_path pinned; who may call (authenticated anon service_role)',
    'billing_checkout_context(uuid) postgres true search_path=public, pg_temp true false true'
    || '|decide_billing_request(uuid,boolean,text) postgres true search_path=public, pg_temp true false true'
    || '|platform_create_discount_code(jsonb) postgres true search_path=public, pg_temp true false true'
    || '|platform_list_discount_redemptions(uuid) postgres true search_path=public, pg_temp true false true'
    || '|platform_update_discount_code(uuid,jsonb) postgres true search_path=public, pg_temp true false true'
    || '|request_package_change(uuid,text,integer,uuid[],text,text,numeric,numeric) postgres true search_path=public, pg_temp true false true'
    || '|validate_billing_discount(uuid,text,text,integer,uuid[]) postgres true search_path=public, pg_temp true false true',
    (select string_agg(p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner)::text || ' ' || p.prosecdef::text || ' '
                       || array_to_string(p.proconfig, ',') || ' '
                       || has_function_privilege('authenticated', p.oid, 'execute')::text || ' '
                       || has_function_privilege('anon', p.oid, 'execute')::text || ' '
                       || has_function_privilege('service_role', p.oid, 'execute')::text, '|' order by p.oid::regprocedure::text collate "C")
       from pg_proc p
      where p.oid in ('public.billing_checkout_context(uuid)'::regprocedure,
                      'public.decide_billing_request(uuid,boolean,text)'::regprocedure,
                      'public.platform_create_discount_code(jsonb)'::regprocedure,
                      'public.platform_list_discount_redemptions(uuid)'::regprocedure,
                      'public.platform_update_discount_code(uuid,jsonb)'::regprocedure,
                      'public.request_package_change(uuid,text,integer,uuid[],text,text,numeric,numeric)'::regprocedure,
                      'public.validate_billing_discount(uuid,text,text,integer,uuid[])'::regprocedure)));
  perform pg_temp.expect('private functions: postgres, SECURITY DEFINER where the live one was, search_path pinned, volatility; no API role may call them',
    'private.billing_activate_request(uuid,boolean) postgres true v search_path=public, pg_temp false false'
    || '|private.billing_compute(uuid) postgres true v search_path=public, pg_temp false false'
    || '|private.billing_discount_none(jsonb,numeric,text,numeric) postgres false i search_path=public, pg_temp false false'
    || '|private.billing_discount_note_failure(uuid,text) postgres true v search_path=public, pg_temp false false'
    || '|private.billing_discount_quote(uuid,text,jsonb,numeric) postgres true s search_path=public, pg_temp false false'
    || '|private.billing_expire_tick() postgres true v search_path=public, pg_temp false false'
    || '|private.billing_monthly_list(uuid) postgres true s search_path=public, pg_temp false false'
    || '|private.billing_monthly_off(text,numeric,numeric) postgres false i search_path=public, pg_temp false false'
    || '|private.billing_price_monthly(text,integer) postgres true s search_path=public, pg_temp false false'
    || '|private.billing_running_discount(uuid,numeric,timestamp with time zone) postgres true s search_path=public, pg_temp false false'
    || '|private.entitlements_json(uuid,uuid) postgres true s search_path=public, pg_temp false false',
    (select string_agg(p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner)::text || ' ' || p.prosecdef::text || ' '
                       || p.provolatile::text || ' ' || array_to_string(p.proconfig, ',') || ' '
                       || has_function_privilege('anon', p.oid, 'execute')::text || ' '
                       || has_function_privilege('authenticated', p.oid, 'execute')::text, '|' order by p.oid::regprocedure::text collate "C")
       from pg_proc p
      where p.oid in ('private.billing_activate_request(uuid,boolean)'::regprocedure,
                      'private.billing_compute(uuid)'::regprocedure,
                      'private.billing_discount_none(jsonb,numeric,text,numeric)'::regprocedure,
                      'private.billing_discount_note_failure(uuid,text)'::regprocedure,
                      'private.billing_discount_quote(uuid,text,jsonb,numeric)'::regprocedure,
                      'private.billing_expire_tick()'::regprocedure,
                      'private.billing_monthly_list(uuid)'::regprocedure,
                      'private.billing_monthly_off(text,numeric,numeric)'::regprocedure,
                      'private.billing_price_monthly(text,integer)'::regprocedure,
                      'private.billing_running_discount(uuid,numeric,timestamptz)'::regprocedure,
                      'private.entitlements_json(uuid,uuid)'::regprocedure)));
  perform pg_temp.expect('data: no existing code was turned monthly, no request carries a monthly discount, no discount runs',
    '0 0 0',
    (select count(*)::text from public.billing_discount_codes where applies_to_monthly or monthly_months is not null) || ' '
      || (select count(*)::text from public.billing_requests where monthly_discount <> 0 or auto_approved) || ' '
      || (select count(*)::text from public.billing_subscription_discounts));

  -- Fixture: two restaurants on the trial; six codes made through the RPC.
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner, 'zz-md-a-' || lower(v_sfx), 'ZZ Monthly Discounts A') returning id into v_ra;
  insert into public.restaurants (owner_user_id, slug, name)
  values (v_owner, 'zz-md-b-' || lower(v_sfx), 'ZZ Monthly Discounts B') returning id into v_rb;
  perform private.billing_apply_selection(v_ra, 'trial', '{}'::uuid[], 1, 'trialing', null, null, null);
  perform private.billing_apply_selection(v_rb, 'trial', '{}'::uuid[], 1, 'trialing', null, null, null);

  v_i_half := (pg_temp.rpc_as(v_platform, format(c_create, jsonb_build_object('code', v_half, 'kind', 'percent', 'value', 50,
                'applies_to_monthly', true, 'monthly_months', 12, 'starts_at', now() - interval '1 hour')), true) ->> 'id')::uuid;
  v_i_fix := (pg_temp.rpc_as(v_platform, format(c_create, jsonb_build_object('code', v_fix, 'kind', 'fixed', 'value', 60,
                'applies_to_monthly', true, 'starts_at', now() - interval '1 hour')), true) ->> 'id')::uuid;
  v_i_once := (pg_temp.rpc_as(v_platform, format(c_create, jsonb_build_object('code', v_once, 'kind', 'percent', 'value', 100,
                'starts_at', now() - interval '1 hour')), true) ->> 'id')::uuid;
  v_i_free := (pg_temp.rpc_as(v_platform, format(c_create, jsonb_build_object('code', v_free, 'kind', 'percent', 'value', 100,
                'applies_to_monthly', true, 'monthly_months', '', 'starts_at', now() - interval '1 hour')), true) ->> 'id')::uuid;
  v_i_free2 := (pg_temp.rpc_as(v_platform, format(c_create, jsonb_build_object('code', v_free2, 'kind', 'percent', 'value', 100,
                'applies_to_monthly', true, 'monthly_months', 2, 'starts_at', now() - interval '1 hour')), true) ->> 'id')::uuid;
  v_i_half3 := (pg_temp.rpc_as(v_platform, format(c_create, jsonb_build_object('code', v_half3, 'kind', 'percent', 'value', 50,
                'applies_to_monthly', true, 'monthly_months', 3, 'starts_at', now() - interval '1 hour')), true) ->> 'id')::uuid;
  perform pg_temp.expect('fixture: the six codes, as stored (applies months)',
    'true 12|true -|false -|true -|true 2|true 3',
    (select string_agg(c.applies_to_monthly::text || ' ' || coalesce(c.monthly_months::text, '-'), '|' order by t.ord)
       from unnest(array[v_i_half, v_i_fix, v_i_once, v_i_free, v_i_free2, v_i_half3]) with ordinality t(id, ord)
       join public.billing_discount_codes c on c.id = t.id));

  -- 1. The console's rules for the monthly part. Starts: the six codes above. -------------------
  begin
    perform pg_temp.expect('create: monthly for 12 months; every month (blank); the old console shape is one-time only',
      'ok true 12|ok true -|ok false -',
      pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_create_discount_code(%L::jsonb) c',
        '{"code":"ZZ-MD-C1","kind":"percent","value":10,"applies_to_monthly":true,"monthly_months":12}')], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_create_discount_code(%L::jsonb) c',
        '{"code":"ZZ-MD-C2","kind":"percent","value":10,"applies_to_monthly":true,"monthly_months":""}')], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_create_discount_code(%L::jsonb) c',
        '{"code":"ZZ-MD-C3","kind":"fixed","value":5}')], true));
    perform pg_temp.expect('create: months without the monthly part are dropped; 120 is fine; 0 and 121 refused',
      'ok false -|ok 120|ERR 22023 monthly_months_invalid|ERR 22023 monthly_months_invalid',
      pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_create_discount_code(%L::jsonb) c',
        '{"code":"ZZ-MD-C4","kind":"fixed","value":5,"applies_to_monthly":false,"monthly_months":6}')], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.monthly_months::text from public.platform_create_discount_code(%L::jsonb) c',
        '{"code":"ZZ-MD-C5","kind":"fixed","value":5,"applies_to_monthly":true,"monthly_months":120}')], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(c_create,
        '{"code":"ZZ-MD-C6","kind":"fixed","value":5,"applies_to_monthly":true,"monthly_months":0}')], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(c_create,
        '{"code":"ZZ-MD-C7","kind":"fixed","value":5,"applies_to_monthly":true,"monthly_months":121}')], true));
    perform pg_temp.expect('update: months alone; switching the monthly part off clears them; months for a one-time code stay empty',
      'ok true 6|ok false -|ok false -',
      pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_update_discount_code(%L, ''{"monthly_months":6}''::jsonb) c', v_i_half)], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_update_discount_code(%L, ''{"applies_to_monthly":false}''::jsonb) c', v_i_half)], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_update_discount_code(%L, ''{"monthly_months":6}''::jsonb) c', v_i_once)], true));
    perform pg_temp.expect('update: turning it on with months; 200 refused; an edit without the keys leaves them alone',
      'ok true 24|ERR 22023 monthly_months_invalid|ok true 12',
      pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_update_discount_code(%L, ''{"applies_to_monthly":true,"monthly_months":24}''::jsonb) c', v_i_once)], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(c_update, v_i_half, '{"monthly_months":200}')], true) || '|'
        || pg_temp.try_as('authenticated', v_platform, array[format(
        'select c.applies_to_monthly || '' '' || coalesce(c.monthly_months::text, ''-'') from public.platform_update_discount_code(%L, ''{"description":"half"}''::jsonb) c', v_i_half)], true));
    perform pg_temp.expect('table: months on a one-time-only code are refused by the table itself',
      'ERR 23514 %billing_discount_codes_monthly_months_needs_monthly%',
      pg_temp.try_sql(array['insert into public.billing_discount_codes (code, kind, value, monthly_months) values (''ZZ-MD-RAW'', ''fixed'', 1, 3) returning code']));
    perform pg_temp.expect('create: still refused to a non-admin',
      'ERR P0001 forbidden',
      pg_temp.try_as('authenticated', v_owner, array[format(c_create, '{"code":"ZZ-MD-S","kind":"fixed","value":1,"applies_to_monthly":true}')]));
  exception when others then
    perform pg_temp.expect('section 1 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 2. Quotes with a monthly part, restaurant A (trial: $199 once, $49 a month a branch). ------------
  --    Starts: nothing filed; no discount running.
  begin
    perform pg_temp.expect('quote: 50 % for 12 months -- half the setup and half of $49',
      'true - once=199.00-99.50=99.50 monthly=49.00-24.50=24.50 months=12 applies=true from=code',
      pg_temp.quote_text(pg_temp.rpc_as(v_owner, format(c_val, v_ra, lower(v_half), 1))));
    v := pg_temp.rpc_as(v_owner, format(c_val, v_ra, v_half, 1));
    perform pg_temp.expect('quote: the answer''s keys (the old six and the monthly six)',
      'amount_off,applies_to_monthly,label,monthly_from,monthly_months,monthly_net,monthly_off,monthly_total,net_total,one_time_total,reason,valid',
      (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(v) k));
    perform pg_temp.expect('quote: two branches -- the whole monthly bill, plan and extra branch',
      'true - once=288.00-144.00=144.00 monthly=98.00-49.00=49.00 months=12 applies=true from=code',
      pg_temp.quote_text(pg_temp.rpc_as(v_owner, format(c_val, v_ra, v_half, 2))));
    perform pg_temp.expect('quote: $60 fixed -- $60 off once, and at most the $49 bill a month, every month',
      'true - once=199.00-60.00=139.00 monthly=49.00-49.00=0.00 months=- applies=true from=code',
      pg_temp.quote_text(pg_temp.rpc_as(v_owner, format(c_val, v_ra, v_fix, 1))));
    perform pg_temp.expect('quote: a one-time-only code leaves the monthly bill alone',
      'true - once=199.00-199.00=0.00 monthly=49.00-0.00=49.00 months=- applies=false from=-',
      pg_temp.quote_text(pg_temp.rpc_as(v_owner, format(c_val, v_ra, v_once, 1))));
    -- The calls run as statements of their own: a count read in the same statement as the call that
    -- wrote it would see the statement's starting snapshot, not the write.
    select coalesce(sum(count), 0)::int into v_fails from public.rate_limits where bucket_key = 'billing_discount_fail:' || v_ra::text;
    v  := pg_temp.rpc_as(v_owner, format(c_val, v_ra, 'ZZ-MD-NOPE-' || v_sfx, 1));
    v2 := pg_temp.rpc_as(v_owner, format(c_val, v_ra, '  ', 1));
    perform pg_temp.expect('quote: an unknown code is refused and counted; a blank one is the no-code price and is not',
      'false invalid_code once=199.00-0.00=199.00 monthly=49.00-0.00=49.00 months=- applies=false from=-'
      || '|true - once=199.00-0.00=199.00 monthly=49.00-0.00=49.00 months=- applies=false from=-|1',
      pg_temp.quote_text(v) || '|' || pg_temp.quote_text(v2) || '|'
        || ((select coalesce(sum(count), 0) from public.rate_limits where bucket_key = 'billing_discount_fail:' || v_ra::text) - v_fails)::text);
  exception when others then
    perform pg_temp.expect('section 2 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 3. A request at the NET monthly (A). Starts: nothing filed; HALF12 unused. ------------------
  begin
    select coalesce(sum(count), 0)::int into v_fails from public.rate_limits where bucket_key = 'billing_discount_fail:' || v_ra::text;
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, v_half, '99.50', '49'));
    perform pg_temp.expect('request: confirmed at the $49 list price: quote_changed with the net figure and the discount',
      'refused quote_changed once=99.50 monthly=24.50 list=49.00 mdisc=24.50 months=12 code=' || v_half || '|0|0',
      pg_temp.req_text(v) || '|' || (select count(*)::text from public.billing_requests where restaurant_id = v_ra) || '|'
        || ((select coalesce(sum(count), 0) from public.rate_limits where bucket_key = 'billing_discount_fail:' || v_ra::text) - v_fails)::text);
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, v_half, '99.50', '24.50'));
    v_q := (v ->> 'id')::uuid;
    perform pg_temp.expect('request: confirmed at the net $24.50: filed, waiting for the team; the use carries its monthly part',
      'filed pending once=99.50 monthly=24.50 mdisc=24.50 months=12 code=' || v_half || ' auto=false|counter=1 rows=[reserved:99.50:24.50:12]',
      pg_temp.req_text(v) || '|' || pg_temp.code_state(v_i_half));
    perform pg_temp.expect('request: the card is refused for it (monthly discounts are on the invoice rail)',
      '{"ok": false, "error": "monthly_discount_needs_team"}',
      pg_temp.rpc_as(v_owner, format('select public.billing_checkout_context(%L)', v_q))::text);
    v := pg_temp.rpc_as(v_owner, format('select public.get_pending_billing_request(%L)', v_ra));
    perform pg_temp.expect('request: the pending row as the plan page reads it (net, discount, months, not automatic)',
      'pending 24.50 24.50 12 false',
      (v ->> 'status') || ' ' || pg_temp.m(v ->> 'monthly_total') || ' ' || pg_temp.m(v ->> 'monthly_discount') || ' '
        || coalesce(v ->> 'monthly_discount_months', '-') || ' ' || (v ->> 'auto_approved'));
  exception when others then
    perform pg_temp.expect('section 3 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 4. A 100 % setup-only code still waits (A). Starts: A's HALF12 request pending. --------------
  begin
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, v_once, '0', '49'));
    perform pg_temp.expect('request: nothing once but $49 a month: filed and waiting; HALF12''s use given back',
      'filed pending once=0.00 monthly=49.00 mdisc=0.00 months=- code=' || v_once || ' auto=false|cancelled|counter=0 rows=[]|counter=1 rows=[reserved:199.00:0.00:-]',
      pg_temp.req_text(v) || '|' || (select status from public.billing_requests where id = v_q) || '|'
        || pg_temp.code_state(v_i_half) || '|' || pg_temp.code_state(v_i_once));
    perform pg_temp.expect('request: no automatic activation was logged, the restaurant is still on its trial',
      '0 trialing',
      (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.request_auto_approved') || ' '
        || (select status::text from public.subscriptions where restaurant_id = v_ra));
  exception when others then
    perform pg_temp.expect('section 4 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 5. 100 % once and monthly: activated at once (A). Starts: A's ONCE100 request pending. -------
  begin
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, v_free, '0', '0'));
    v_qfree := (v ->> 'id')::uuid;
    perform pg_temp.expect('free: filed AND approved in the same call',
      'filed approved once=0.00 monthly=0.00 mdisc=49.00 months=- code=' || v_free || ' auto=true',
      pg_temp.req_text(v));
    perform pg_temp.expect('free: the answer carries the entitlements -- active, $0 net of a $49 list, the code, every month',
      'active true 0.00 49.00 49.00 ' || v_free || ' - -',
      (v #>> '{entitlements,status}') || ' ' || (v #>> '{entitlements,entitled}') || ' ' || pg_temp.m(v #>> '{entitlements,monthly_total}') || ' '
        || pg_temp.m(v #>> '{entitlements,monthly_list_total}') || ' ' || pg_temp.m(v #>> '{entitlements,monthly_discount}') || ' '
        || coalesce(v #>> '{entitlements,monthly_discount_code}', '-') || ' ' || coalesce(v #>> '{entitlements,monthly_discount_months}', '-') || ' '
        || coalesce(v #>> '{entitlements,monthly_discount_ends_at}', '-'));
    perform pg_temp.expect('free: entitlements keys -- the five monthly ones beside the old ones (platform_billing_stripe.sql pins the same list)',
      'addons,billing_ends_at,billing_rail,branch_id,branch_seats,branches_used,delivery_branch_ids,delivery_unlocked_branch_ids,entitled,entitled_through,features,monthly_discount,monthly_discount_code,monthly_discount_ends_at,monthly_discount_months,monthly_list_total,monthly_total,plan_code,restaurant_id,status,trial_ends_at',
      (select string_agg(k, ',' order by k collate "C") from jsonb_object_keys(v -> 'entitlements') k));
    perform pg_temp.expect('free: the plan for a month from now, on the manual rail; the line stays at the $49 list price; net $0',
      'active base true true - base:1:49.00 0.00',
      (select s.status::text || ' ' || s.plan_code || ' ' || (s.current_period_start = now())::text || ' '
              || (s.current_period_end = now() + interval '1 month')::text || ' ' || coalesce(s.stripe_subscription_id, '-')
         from public.subscriptions s where s.restaurant_id = v_ra) || ' '
        || (select string_agg(si.product_code || ':' || si.quantity || ':' || round(si.unit_price, 2), ',' order by si.product_code)
              from public.subscription_items si join public.subscriptions s on s.id = si.subscription_id where s.restaurant_id = v_ra) || ' '
        || (select pg_temp.m(be.monthly_total::text) from public.billing_entitlements be where be.restaurant_id = v_ra));
    perform pg_temp.expect('free: the running discount is a snapshot of the code, from now, every month, tied to the request',
      v_free || ' percent 100.00 - open true -|true',
      pg_temp.disc_state(v_ra) || '|'
        || (select (d.request_id = v_qfree and d.code_id = v_i_free)::text from public.billing_subscription_discounts d where d.restaurant_id = v_ra));
    perform pg_temp.expect('free: the request was approved by nobody, with the automatic note; the setup charge paid at $0',
      'approved true <null> Activated automatically: nothing to pay true|base:paid:199.00:0.00',
      (select br.status || ' ' || br.auto_approved || ' ' || coalesce(br.decided_by::text, '<null>') || ' ' || br.decision_note || ' '
              || (br.decided_at = now())::text from public.billing_requests br where br.id = v_qfree) || '|'
        || (select string_agg(c.code || ':' || c.status || ':' || round(c.amount, 2) || ':' || round(c.net_amount, 2), ',')
              from public.billing_charges c where c.request_id = v_qfree));
    perform pg_temp.expect('free: FREE''s use redeemed with its monthly part; ONCE100''s given back',
      'counter=1 rows=[redeemed:199.00:49.00:-]|counter=0 rows=[]',
      pg_temp.code_state(v_i_free) || '|' || pg_temp.code_state(v_i_once));
    perform pg_temp.expect('free: logged once, naming the request',
      '1',
      (select count(*)::text from public.billing_events
        where restaurant_id = v_ra and type = 'billing.request_auto_approved' and payload ->> 'request_id' = v_qfree::text));
    v := pg_temp.rpc_as(v_owner, format('select public.get_latest_billing_decision(%L)', v_ra));
    perform pg_temp.expect('free: the latest decision says it was automatic, with its monthly discount',
      'approved true 49.00 -',
      (v ->> 'status') || ' ' || (v ->> 'auto_approved') || ' ' || pg_temp.m(v ->> 'monthly_discount') || ' '
        || coalesce(v ->> 'monthly_discount_months', '-'));
    perform pg_temp.expect('free: the console''s ledger shows the monthly part of the use',
      'ok 1 redeemed 199.00 49.00 null',
      pg_temp.try_as('authenticated', v_platform, array[format(
        'select jsonb_array_length(x)::text || '' '' || (x -> 0 ->> ''status'') || '' '' || round((x -> 0 ->> ''amount_off'')::numeric, 2) || '' '' || round((x -> 0 ->> ''monthly_amount_off'')::numeric, 2) || '' '' || coalesce(x -> 0 ->> ''monthly_months'', ''null'') from public.platform_list_discount_redemptions(%L) x',
        v_i_free)], true));
    perform pg_temp.expect('free: a platform admin reads the running discount; its owner cannot',
      'ok 1|ok 0',
      pg_temp.try_as('authenticated', v_platform, array[format(
        'select count(*)::text from public.billing_subscription_discounts where restaurant_id = %L', v_ra)], true) || '|'
        || pg_temp.try_as('authenticated', v_owner, array[format(
        'select count(*)::text from public.billing_subscription_discounts where restaurant_id = %L', v_ra)]));
  exception when others then
    perform pg_temp.expect('section 5 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 6. Later requests carry the running discount (A). Starts: A active, FREE running. ------------
  begin
    perform pg_temp.expect('carry: a renewal quote with no code -- nothing once, the running 100 % a month',
      'true - once=0.00-0.00=0.00 monthly=49.00-49.00=0.00 months=- applies=false from=running',
      pg_temp.quote_text(pg_temp.rpc_as(v_owner, format(c_val, v_ra, '', 1))));
    perform pg_temp.expect('carry: a one-time-only code on a renewal is still nothing to discount (not counted); the running discount still shows',
      'false nothing_to_discount once=0.00-0.00=0.00 monthly=49.00-49.00=0.00 months=- applies=false from=running',
      pg_temp.quote_text(pg_temp.rpc_as(v_owner, format(c_val, v_ra, v_once, 1))));
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, null, '0', '0'));
    v_q := (v ->> 'id')::uuid;
    perform pg_temp.expect('carry: the renewal is $0 and activates at once, carrying FREE without a new use of it',
      'filed approved once=0.00 monthly=0.00 mdisc=49.00 months=- code=- auto=true|counter=1 rows=[redeemed:199.00:49.00:-]|' || v_free || ' percent 100.00 - open true -|2',
      pg_temp.req_text(v) || '|' || pg_temp.code_state(v_i_free) || '|' || pg_temp.disc_state(v_ra) || '|'
        || (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.request_auto_approved'));
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 2, null, '89', '0'));
    v_q := (v ->> 'id')::uuid;
    perform pg_temp.expect('carry: a second branch is $89 once (the discount is monthly only now): it waits, $0 a month',
      'filed pending once=89.00 monthly=0.00 mdisc=98.00 months=- code=- auto=false|{"ok": false, "error": "monthly_discount_needs_team"}',
      pg_temp.req_text(v) || '|' || pg_temp.rpc_as(v_owner, format('select public.billing_checkout_context(%L)', v_q))::text);
    v := pg_temp.rpc_as(v_platform, format('select public.decide_billing_request(%L, false, ''test'')', v_q), true);
    perform pg_temp.expect('carry: rejecting it leaves the running discount alone',
      'true false|rejected|' || v_free || ' percent 100.00 - open true -',
      (v ->> 'ok') || ' ' || (v ->> 'approved') || '|' || (select status from public.billing_requests where id = v_q) || '|'
        || pg_temp.disc_state(v_ra));
  exception when others then
    perform pg_temp.expect('section 6 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 7. The tick renews a free month (A). Starts: A active until now() + 1 month, FREE running. -----
  begin
    update public.subscriptions
       set current_period_start = now() - interval '1 month' - interval '1 day',
           current_period_end   = now() - interval '1 day'
     where restaurant_id = v_ra;
    perform pg_temp.expect('tick: before it, a period that ended yesterday locks the restaurant', 'false',
      private.restaurant_entitled(v_ra)::text);
    perform private.billing_expire_tick();
    perform pg_temp.expect('tick: rolled forward one month from where it ended, active, open again, logged',
      'active true true true|1 1',
      (select s.status::text || ' ' || (s.current_period_start = now() - interval '1 day')::text || ' '
              || (s.current_period_end = now() - interval '1 day' + interval '1 month')::text
         from public.subscriptions s where s.restaurant_id = v_ra) || ' ' || private.restaurant_entitled(v_ra)::text || '|'
        || (select count(*)::text || ' ' || max(payload ->> 'months') from public.billing_events
             where restaurant_id = v_ra and type = 'billing.auto_renewed'));
    update public.subscriptions
       set current_period_start = now() + interval '2 hours' - interval '1 month',
           current_period_end   = now() + interval '2 hours'
     where restaurant_id = v_ra;
    perform private.billing_expire_tick();
    perform pg_temp.expect('tick: a period ending in two hours is not touched yet', 'true 1',
      (select (current_period_end = now() + interval '2 hours')::text from public.subscriptions where restaurant_id = v_ra) || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.auto_renewed'));
    update public.subscriptions
       set current_period_start = now() + interval '30 minutes' - interval '1 month',
           current_period_end   = now() + interval '30 minutes'
     where restaurant_id = v_ra;
    perform private.billing_expire_tick();
    perform pg_temp.expect('tick: one ending in thirty minutes is renewed before it ends, so the restaurant never goes dark',
      'true true 2',
      (select (current_period_start = now() + interval '30 minutes')::text || ' '
              || (current_period_end = now() + interval '30 minutes' + interval '1 month')::text
         from public.subscriptions where restaurant_id = v_ra) || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.auto_renewed'));
  exception when others then
    perform pg_temp.expect('section 7 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 8. The platform approves half price for 3 months (B), then it lapses. Starts: B on the trial. --
  begin
    v := pg_temp.rpc_as(v_owner, format(c_req, v_rb, 1, v_half3, '99.50', '24.50'));
    v_qb := (v ->> 'id')::uuid;
    perform pg_temp.expect('approve: B files HALF3 at $99.50 and $24.50 a month', 'filed pending once=99.50 monthly=24.50 mdisc=24.50 months=3 code=' || v_half3 || ' auto=false',
      pg_temp.req_text(v));
    v := pg_temp.rpc_as(v_platform, format('select public.decide_billing_request(%L, true, ''bank transfer'')', v_qb), true);
    perform pg_temp.expect('approve: decide_billing_request still answers, its entitlements already net of the discount',
      'true true active 24.50 49.00 24.50',
      (v ->> 'ok') || ' ' || (v ->> 'approved') || ' ' || (v #>> '{entitlements,status}') || ' ' || pg_temp.m(v #>> '{entitlements,monthly_total}') || ' '
        || pg_temp.m(v #>> '{entitlements,monthly_list_total}') || ' ' || pg_temp.m(v #>> '{entitlements,monthly_discount}'));
    perform pg_temp.expect('approve: the running discount for 3 months, the operator and the note on the request, the use redeemed, no automatic event',
      v_half3 || ' percent 50.00 3 open true true|approved false true bank transfer|counter=1 rows=[redeemed:99.50:24.50:3]|0',
      pg_temp.disc_state(v_rb) || '|'
        || (select br.status || ' ' || br.auto_approved || ' ' || (br.decided_by = v_platform)::text || ' ' || br.decision_note
              from public.billing_requests br where br.id = v_qb) || '|'
        || pg_temp.code_state(v_i_half3) || '|'
        || (select count(*)::text from public.billing_events where restaurant_id = v_rb and type = 'billing.request_auto_approved'));
    perform pg_temp.expect('approve: what B''s plan page reads -- net $24.50 of $49, HALF3, 3 months, ending 3 months from now',
      '24.50 49.00 24.50 ' || v_half3 || ' 3 true',
      (select pg_temp.m(e ->> 'monthly_total') || ' ' || pg_temp.m(e ->> 'monthly_list_total') || ' ' || pg_temp.m(e ->> 'monthly_discount') || ' '
              || (e ->> 'monthly_discount_code') || ' ' || (e ->> 'monthly_discount_months') || ' '
              || ((e ->> 'monthly_discount_ends_at')::timestamptz = now() + interval '3 months')::text
         from (select private.entitlements_json(v_rb) as e) x));

    -- A half-price month is not free: its period end passes and it expires (the paid path).
    update public.subscriptions
       set current_period_start = now() - interval '1 month' - interval '1 hour',
           current_period_end   = now() - interval '1 hour'
     where restaurant_id = v_rb;
    perform private.billing_expire_tick();
    perform pg_temp.expect('tick: B''s half-price period ended: not renewed, expired', 'expired 0 open',
      (select status::text from public.subscriptions where restaurant_id = v_rb) || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_rb and type = 'billing.auto_renewed') || ' '
        || (select case when ended_at is null then 'open' else 'ended' end from public.billing_subscription_discounts where restaurant_id = v_rb));

    -- Its 3 months are over (dates moved back as if it had started 3 months ago).
    update public.billing_subscription_discounts
       set starts_at = now() - interval '3 months' - interval '1 minute',
           ends_at   = now() - interval '1 minute'
     where restaurant_id = v_rb and ended_at is null;
    perform pg_temp.expect('end: until the tick, the stored net is still the discounted one', '24.50',
      (select pg_temp.m(monthly_total::text) from public.billing_entitlements where restaurant_id = v_rb));
    perform private.billing_expire_tick();
    perform pg_temp.expect('end: the tick closes it on its own date, puts the net back to the $49 list price and logs it',
      'ended true|49.00|0.00 -|1',
      (select case when ended_at is null then 'open' else 'ended' end || ' ' || (ended_at = ends_at)::text
         from public.billing_subscription_discounts where restaurant_id = v_rb) || '|'
        || (select pg_temp.m(monthly_total::text) from public.billing_entitlements where restaurant_id = v_rb) || '|'
        || (select pg_temp.m(e ->> 'monthly_discount') || ' ' || coalesce(e ->> 'monthly_discount_code', '-')
              from (select private.entitlements_json(v_rb) as e) x) || '|'
        || (select count(*)::text from public.billing_events where restaurant_id = v_rb and type = 'billing.monthly_discount_ended'));
  exception when others then
    perform pg_temp.expect('section 8 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 9. A two-month free code renews through its months, then lapses (A). Starts: A active until
  --    now() + 30 minutes + 1 month, FREE running.
  begin
    v := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, v_free2, '0', '0'));
    perform pg_temp.expect('months: a new monthly code replaces the running one when its request activates',
      'filed approved once=0.00 monthly=0.00 mdisc=49.00 months=2 code=' || v_free2 || ' auto=true|'
      || v_free || ' percent 100.00 - ended true - | ' || v_free2 || ' percent 100.00 2 open true true',
      pg_temp.req_text(v) || '|' || pg_temp.disc_state(v_ra));
    -- As if FREE2 had started a month ago: one free month left after the current one.
    update public.subscriptions
       set current_period_start = now() - interval '1 hour' - interval '1 month',
           current_period_end   = now() - interval '1 hour'
     where restaurant_id = v_ra;
    update public.billing_subscription_discounts
       set starts_at = now() - interval '1 hour' - interval '1 month',
           ends_at   = now() - interval '1 hour' + interval '1 month'
     where restaurant_id = v_ra and ended_at is null;
    perform private.billing_expire_tick();
    perform pg_temp.expect('months: the second month is inside the discount: renewed once',
      'active true 3',
      (select status::text || ' ' || (current_period_end = now() - interval '1 hour' + interval '1 month')::text
         from public.subscriptions where restaurant_id = v_ra) || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.auto_renewed'));
    -- Its last month: the discount still runs, but ends before a month filed now would. A renewal
    -- is priced at the $49 list price and waits for the team; carried, it would have come to $0
    -- and activated a month past the discount's end. This month stays free.
    v  := pg_temp.rpc_as(v_owner, format(c_val, v_ra, '', 1));
    v2 := pg_temp.rpc_as(v_owner, format(c_req, v_ra, 1, null, '0', '49'));
    perform pg_temp.expect('months: in the last month a renewal does not carry the discount: $49 and waiting; this month still free',
      'true - once=0.00-0.00=0.00 monthly=49.00-0.00=49.00 months=- applies=false from=-'
      || '|filed pending once=0.00 monthly=49.00 mdisc=0.00 months=- code=- auto=false|0.00 49.00',
      pg_temp.quote_text(v) || '|' || pg_temp.req_text(v2) || '|'
        || (select pg_temp.m(e ->> 'monthly_total') || ' ' || pg_temp.m(e ->> 'monthly_discount')
              from (select private.entitlements_json(v_ra) as e) x));
    -- A month later: the discount's months are over at the period end.
    update public.subscriptions
       set current_period_start = now() - interval '1 hour' - interval '1 month',
           current_period_end   = now() - interval '1 hour'
     where restaurant_id = v_ra;
    update public.billing_subscription_discounts
       set starts_at = now() - interval '1 hour' - interval '2 months',
           ends_at   = now() - interval '1 hour'
     where restaurant_id = v_ra and ended_at is null;
    perform private.billing_expire_tick();
    perform pg_temp.expect('months: the third month would cost $49: not renewed, the discount ended, the restaurant expired',
      'expired 3 1 49.00|' || v_free || ' percent 100.00 - ended true - | ' || v_free2 || ' percent 100.00 2 ended false true',
      (select status::text from public.subscriptions where restaurant_id = v_ra) || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.auto_renewed') || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_ra and type = 'billing.monthly_discount_ended') || ' '
        || (select pg_temp.m(monthly_total::text) from public.billing_entitlements where restaurant_id = v_ra) || '|'
        || pg_temp.disc_state(v_ra));
  exception when others then
    perform pg_temp.expect('section 9 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 10. The card rail (B). Starts: B expired, its discount ended. -------------------------------
  begin
    update public.subscriptions
       set status = 'active', stripe_subscription_id = 'sub_test_md_' || v_sfx,
           current_period_start = now(), current_period_end = now() + interval '1 month'
     where restaurant_id = v_rb;
    select coalesce(sum(count), 0)::int into v_fails from public.rate_limits where bucket_key = 'billing_discount_fail:' || v_rb::text;
    v  := pg_temp.rpc_as(v_owner, format(c_val, v_rb, v_half, 1));
    v2 := pg_temp.rpc_as(v_owner, format(c_req, v_rb, 1, v_half, 'null', 'null'));
    perform pg_temp.expect('card: a code with a monthly part is refused to a restaurant Stripe bills, and not counted as a guess',
      'false monthly_needs_invoice|refused monthly_needs_invoice|discount_invalid:monthly_needs_invoice|0|0',
      (v ->> 'valid') || ' ' || (v ->> 'reason') || '|'
        || split_part(pg_temp.req_text(v2), ' once=', 1) || '|' || (v2 ->> 'error') || '|'
        || ((select coalesce(sum(count), 0) from public.rate_limits where bucket_key = 'billing_discount_fail:' || v_rb::text) - v_fails)::text || '|'
        || (select count(*)::text from public.billing_requests where restaurant_id = v_rb and status = 'pending'));
    update public.subscriptions set stripe_subscription_id = null where restaurant_id = v_rb;
  exception when others then
    perform pg_temp.expect('section 10 ran', 'ok', 'ERR ' || sqlerrm);
  end;

  -- 11. A hand-zeroed subscription, the demo store's way (B). Starts: B active, manual, no
  --     discount running.
  begin
    update public.subscriptions
       set current_period_start = now(), current_period_end = '2099-12-31 23:59:59+00'
     where restaurant_id = v_rb;
    update public.subscription_items si
       set unit_price = 0
      from public.subscriptions s
     where s.restaurant_id = v_rb and si.subscription_id = s.id;
    -- Even with a discount running on top of it.
    insert into public.billing_subscription_discounts (restaurant_id, code, kind, value)
    values (v_rb, 'ZZ-MD-DEMO', 'percent', 100) returning id into v_disc;
    perform private.billing_compute(v_rb);
    perform private.billing_expire_tick();
    perform pg_temp.expect('demo-like: compute leaves the zeroed lines alone, $0 list and net; the tick leaves the 2099 period alone',
      'base:1:0.00|0.00 0.00 0.00|active true 0',
      (select string_agg(si.product_code || ':' || si.quantity || ':' || round(si.unit_price, 2), ',' order by si.product_code)
         from public.subscription_items si join public.subscriptions s on s.id = si.subscription_id where s.restaurant_id = v_rb) || '|'
        || (select pg_temp.m(e ->> 'monthly_total') || ' ' || pg_temp.m(e ->> 'monthly_list_total') || ' ' || pg_temp.m(e ->> 'monthly_discount')
              from (select private.entitlements_json(v_rb) as e) x) || '|'
        || (select status::text || ' ' || (current_period_end = '2099-12-31 23:59:59+00'::timestamptz)::text
              from public.subscriptions where restaurant_id = v_rb) || ' '
        || (select count(*)::text from public.billing_events where restaurant_id = v_rb and type = 'billing.auto_renewed'));
  exception when others then
    perform pg_temp.expect('section 11 ran', 'ok', 'ERR ' || sqlerrm);
  end;
end
$test$;

select seq, verdict, check_name, expected, actual from t_out
union all
select 999999, (select case when count(*) filter (where verdict = 'FAIL') = 0 then 'ALL PASS' else 'FAILURES' end from t_out),
       format('%s checks, %s failed', count(*), count(*) filter (where verdict = 'FAIL')), null, null
  from t_out
order by 1;

rollback;
