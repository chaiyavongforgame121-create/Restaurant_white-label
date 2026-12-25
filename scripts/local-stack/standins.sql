-- Local stand-ins for what Supabase itself provides around the app's own schema: roles, auth, storage, realtime,
-- cron, net and vault. Only what the app's SQL, the edge functions and server.mjs use. Loaded before schema.sql.

create role anon; create role authenticated; create role service_role bypassrls;
create role authenticator noinherit; grant anon, authenticated, service_role to authenticator;
create role supabase_admin bypassrls; create role supabase_auth_admin noinherit; create role supabase_storage_admin noinherit; create role dashboard_user;

create schema extensions; create schema private; create schema auth; create schema storage; create schema realtime;
create schema cron; create schema net; create schema vault; create schema supabase_migrations;
grant usage on schema public, private, extensions, auth, storage, realtime, net to anon, authenticated, service_role;
grant usage on schema public, private, extensions, auth to supabase_auth_admin;
grant usage on schema vault to service_role;

create extension "uuid-ossp" schema extensions; create extension pgcrypto schema extensions; create extension pg_trgm schema extensions;
create extension btree_gist schema extensions; create extension postgis schema extensions;
-- This build's planner helper for ST_DWithin and friends returns garbage once a table has statistics ("invalid function selectivity"),
-- which stops the dispatch of every delivery. Without it they answer right, only without an index.
update pg_proc set prosupport = 0 where prosupport = 'extensions.postgis_index_supportfn'::regproc;
-- This PGlite has no moddatetime. Every trigger of the app names updated_at.
create function extensions.moddatetime() returns trigger language plpgsql as $$ begin
  if tg_argv[0] <> 'updated_at' then raise exception 'moddatetime stand-in: only updated_at'; end if;
  new.updated_at := now();
  return new; end $$;

-- auth ---------------------------------------------------------------------------------------------------------
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid $$;
create function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')) $$;
create function auth.email() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.email', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email')) $$;
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim', true), ''), nullif(current_setting('request.jwt.claims', true), ''))::jsonb $$;

create table auth.users (
  instance_id uuid, id uuid primary key, aud varchar(255), role varchar(255), email varchar(255), encrypted_password varchar(255),
  email_confirmed_at timestamptz, invited_at timestamptz, confirmation_token varchar(255), confirmation_sent_at timestamptz,
  recovery_token varchar(255), recovery_sent_at timestamptz, email_change_token_new varchar(255), email_change varchar(255),
  email_change_sent_at timestamptz, last_sign_in_at timestamptz, raw_app_meta_data jsonb, raw_user_meta_data jsonb, is_super_admin boolean,
  created_at timestamptz, updated_at timestamptz, phone text unique default null, phone_confirmed_at timestamptz, phone_change text default '',
  phone_change_token varchar(255) default '', phone_change_sent_at timestamptz,
  confirmed_at timestamptz generated always as (least(email_confirmed_at, phone_confirmed_at)) stored,
  email_change_token_current varchar(255) default '', email_change_confirm_status smallint default 0, banned_until timestamptz,
  reauthentication_token varchar(255) default '', reauthentication_sent_at timestamptz, is_sso_user boolean not null default false,
  deleted_at timestamptz, is_anonymous boolean not null default false);
create unique index users_email_partial_key on auth.users (email) where is_sso_user = false;
create table auth.identities (
  provider_id text not null, user_id uuid not null references auth.users (id) on delete cascade, identity_data jsonb not null, provider text not null,
  last_sign_in_at timestamptz, created_at timestamptz, updated_at timestamptz,
  email text generated always as (lower(identity_data ->> 'email')) stored, id uuid primary key default gen_random_uuid(), unique (provider_id, provider));
create table auth.sessions (
  id uuid primary key, user_id uuid not null references auth.users (id) on delete cascade, created_at timestamptz, updated_at timestamptz,
  factor_id uuid, aal text, not_after timestamptz, refreshed_at timestamp, user_agent text, ip inet, tag text);
create table auth.refresh_tokens (
  instance_id uuid, id bigserial primary key, token varchar(255) unique, user_id varchar(255), revoked boolean, created_at timestamptz,
  updated_at timestamptz, parent varchar(255), session_id uuid references auth.sessions (id) on delete cascade);

-- storage ------------------------------------------------------------------------------------------------------
create table storage.buckets (
  id text primary key, name text not null unique, owner uuid, created_at timestamptz default now(), updated_at timestamptz default now(),
  public boolean default false, avif_autodetection boolean default false, file_size_limit bigint, allowed_mime_types text[], owner_id text);
create table storage.objects (
  id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets (id), name text, owner uuid,
  created_at timestamptz default now(), updated_at timestamptz default now(), last_accessed_at timestamptz default now(), metadata jsonb,
  path_tokens text[] generated always as (string_to_array(name, '/')) stored, version text, owner_id text, user_metadata jsonb, unique (bucket_id, name));
alter table storage.buckets enable row level security; alter table storage.objects enable row level security;
grant all on storage.buckets, storage.objects to anon, authenticated, service_role;
create function storage.foldername(name text) returns text[] language sql immutable parallel safe as $$
  select (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1] $$;
create function storage.filename(name text) returns text language sql immutable parallel safe as $$
  select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
create function storage.extension(name text) returns text language sql immutable parallel safe as $$
  select reverse(split_part(reverse(storage.filename(name)), '.', 1)) $$;
create trigger update_objects_updated_at before update on storage.objects for each row execute function extensions.moddatetime('updated_at');
-- As on live: SQL may not delete files behind the storage server's back. server.mjs sets the switch for its own deletes.
create function storage.protect_delete() returns trigger language plpgsql as $$ begin
  if coalesce(current_setting('storage.allow_delete_query', true), 'false') != 'true' then
    raise exception 'Direct deletion from storage tables is not allowed. Use the Storage API instead.' using errcode = '42501';
  end if;
  return null; end $$;
create trigger protect_objects_delete before delete on storage.objects for each statement execute function storage.protect_delete();
create trigger protect_buckets_delete before delete on storage.buckets for each statement execute function storage.protect_delete();

-- realtime: live reads the write-ahead log. Here load.mjs puts zz_local_realtime on every table of the publication
-- supabase_realtime; each change is a row in realtime.local_changes and a NOTIFY local_changes with its id, on commit.
create table realtime.local_changes (
  id bigserial primary key, schema text not null, "table" text not null, type text not null, record jsonb, old_record jsonb,
  commit_timestamp timestamptz not null default now());
create function realtime.local_change() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  insert into realtime.local_changes (schema, "table", type, record, old_record)
  values (tg_table_schema, tg_table_name, tg_op, case when tg_op <> 'DELETE' then to_jsonb(new) end, case when tg_op <> 'INSERT' then to_jsonb(old) end)
  returning id into v_id;
  delete from realtime.local_changes where id < v_id - 1000;
  perform pg_notify('local_changes', v_id::text);
  return null;
end $$;

-- cron: the jobs as rows. server.mjs (/local/tick, or its own clock) runs them and writes job_run_details.
create table cron.job (
  jobid bigserial primary key, schedule text not null, command text not null, nodename text not null default 'localhost', nodeport integer not null default 5432,
  database text not null default current_database(), username text not null default current_user, active boolean not null default true, jobname text,
  unique (jobname, username));
create table cron.job_run_details (
  jobid bigint, runid bigserial primary key, job_pid integer, database text, username text, command text, status text, return_message text,
  start_time timestamptz, end_time timestamptz);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as $$
  insert into cron.job (jobname, schedule, command) values ($1, $2, $3)
  on conflict (jobname, username) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
create function cron.schedule(schedule text, command text) returns bigint language sql as $$
  insert into cron.job (schedule, command) values ($1, $2) returning jobid $$;
create function cron.unschedule(job_id bigint) returns boolean language plpgsql as $$ begin
  delete from cron.job where jobid = job_id;
  if not found then raise exception 'could not find valid entry for job ''%''', job_id; end if;
  return true; end $$;
create function cron.unschedule(job_name text) returns boolean language plpgsql as $$ begin
  delete from cron.job where jobname = job_name;
  if not found then raise exception 'could not find valid entry for job ''%''', job_name; end if;
  return true; end $$;

-- net: live's own bodies for http_post and http_get. The queue row is not sent by the database: server.mjs listens on
-- net_wake, sends to LOCAL addresses only, deletes the row and writes net._http_response, as pg_net does.
create type net.http_method as enum ('GET', 'POST', 'DELETE');
create table net.http_request_queue (id bigserial primary key, method net.http_method not null, url text not null, headers jsonb, body bytea, timeout_milliseconds integer not null);
create table net._http_response (id bigint, status_code integer, content_type text, headers jsonb, content text, timed_out boolean, error_msg text, created timestamptz not null default now());
grant all on net.http_request_queue, net._http_response to public; grant all on all sequences in schema net to public;
create function net.wake() returns void language sql as $$ select pg_notify('net_wake', '') $$;
create function net._urlencode_string(string varchar) returns text language sql immutable as $$
  select coalesce(string_agg(case when c ~ '[A-Za-z0-9_.~-]' then c else regexp_replace(upper(encode(convert_to(c, 'UTF8'), 'hex')), '(..)', '%\1', 'g') end, '' order by o), '')
    from regexp_split_to_table(string, '') with ordinality x(c, o) $$;
create function net._encode_url_with_params_array(url text, params_array text[]) returns text language sql immutable as $$
  select url || case when cardinality(params_array) > 0 then case when strpos(url, '?') > 0 then '&' else '?' end || array_to_string(params_array, '&') else '' end $$;
create function net.http_get(url text, params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds integer default 5000)
returns bigint language plpgsql as $$
declare request_id bigint; params_array text[];
begin
  select coalesce(array_agg(net._urlencode_string(key) || '=' || net._urlencode_string(value)), '{}') into params_array from jsonb_each_text(params);
  insert into net.http_request_queue (method, url, headers, timeout_milliseconds)
  values ('GET', net._encode_url_with_params_array(url, params_array), headers, timeout_milliseconds) returning id into request_id;
  perform net.wake();
  return request_id;
end $$;
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{"Content-Type": "application/json"}', timeout_milliseconds integer default 5000)
returns bigint language plpgsql as $$
declare request_id bigint; params_array text[]; content_type text;
begin
  select header_value into content_type from jsonb_each_text(coalesce(headers, '{}'::jsonb)) r (header_name, header_value) where lower(header_name) = 'content-type' limit 1;
  if content_type is null then select headers || '{"Content-Type": "application/json"}'::jsonb into headers; end if;
  if content_type <> 'application/json' then raise exception 'Content-Type header must be "application/json"'; end if;
  select coalesce(array_agg(net._urlencode_string(key) || '=' || net._urlencode_string(value)), '{}') into params_array from jsonb_each_text(params);
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('POST', net._encode_url_with_params_array(url, params_array), headers, convert_to(body::text, 'UTF8'), timeout_milliseconds) returning id into request_id;
  perform net.wake();
  return request_id;
end $$;

-- vault: secrets are stored encrypted, as on live, but with a key that is right here: local test values only.
create table vault.secrets (id uuid primary key default gen_random_uuid(), name text, description text not null default '', secret text not null, key_id uuid, nonce bytea,
  created_at timestamptz not null default current_timestamp, updated_at timestamptz not null default current_timestamp);
create unique index secrets_name_idx on vault.secrets (name) where name is not null;
create view vault.decrypted_secrets as select id, name, description, secret, extensions.pgp_sym_decrypt(decode(secret, 'base64'), 'local-only') as decrypted_secret,
  key_id, nonce, created_at, updated_at from vault.secrets;
grant select, delete on vault.secrets, vault.decrypted_secrets to service_role;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null)
returns uuid language sql security definer set search_path = '' as $$
  insert into vault.secrets (secret, name, description) values (encode(extensions.pgp_sym_encrypt(new_secret, 'local-only'), 'base64'), new_name, new_description) returning id $$;
create function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null, new_key_id uuid default null)
returns void language sql security definer set search_path = '' as $$
  update vault.secrets s set secret = coalesce(encode(extensions.pgp_sym_encrypt(new_secret, 'local-only'), 'base64'), s.secret), name = coalesce(new_name, s.name),
    description = coalesce(new_description, s.description), updated_at = now() where s.id = secret_id $$;
revoke execute on all functions in schema vault from public; grant execute on all functions in schema vault to service_role;

create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
