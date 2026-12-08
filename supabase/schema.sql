-- Scioly Team Tracker — Supabase database setup
-- Paste this whole file into Supabase → SQL Editor → New query, then click Run. Safe to run again.
--
-- Model: a "workspace" is one school. Members of a workspace share one copy of the tracker data
-- (teams, lineups, results). Anyone signed in can create a workspace; others join with its 6-letter code.

create extension if not exists pgcrypto;

create table if not exists public.workspaces (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 80),
  join_code   text not null unique default upper(substr(encode(gen_random_bytes(6), 'hex'), 1, 6)),
  created_by  uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now()
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  role         text not null default 'member' check (role in ('owner', 'member')),
  email        text,
  joined_at    timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table if not exists public.workspace_data (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  data         jsonb not null default '{}'::jsonb,
  version      integer not null default 0,
  updated_at   timestamptz not null default now(),
  updated_by   uuid references auth.users(id) on delete set null
);

alter table public.workspaces        enable row level security;
alter table public.workspace_members enable row level security;
alter table public.workspace_data    enable row level security;

-- helpers (security definer so policies don't recurse)
create or replace function public.is_member(ws uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from workspace_members where workspace_id = ws and user_id = auth.uid());
$$;
create or replace function public.is_owner(ws uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from workspace_members where workspace_id = ws and user_id = auth.uid() and role = 'owner');
$$;

-- row level security: you only ever see workspaces you belong to
drop policy if exists "members read workspace" on public.workspaces;
create policy "members read workspace" on public.workspaces for select to authenticated using (public.is_member(id));
drop policy if exists "owners rename workspace" on public.workspaces;
create policy "owners rename workspace" on public.workspaces for update to authenticated using (public.is_owner(id)) with check (public.is_owner(id));

drop policy if exists "members read members" on public.workspace_members;
create policy "members read members" on public.workspace_members for select to authenticated using (public.is_member(workspace_id));
drop policy if exists "leave or owner removes" on public.workspace_members;
create policy "leave or owner removes" on public.workspace_members for delete to authenticated
  using (user_id = auth.uid() or public.is_owner(workspace_id));

drop policy if exists "members read data" on public.workspace_data;
create policy "members read data" on public.workspace_data for select to authenticated using (public.is_member(workspace_id));
-- writes go through save_workspace() below (version check), never directly

-- create a school workspace; the creator becomes its owner
create or replace function public.create_workspace(p_name text, p_data jsonb default '{}'::jsonb)
returns public.workspaces language plpgsql security definer set search_path = public as $$
declare ws public.workspaces;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    raise exception 'Create an account (email and password) to set up a new school'; end if;
  insert into workspaces (name, created_by) values (trim(p_name), auth.uid()) returning * into ws;
  insert into workspace_members (workspace_id, user_id, role, email) values (ws.id, auth.uid(), 'owner', auth.jwt() ->> 'email');
  insert into workspace_data (workspace_id, data, version, updated_by) values (ws.id, coalesce(p_data, '{}'::jsonb), 1, auth.uid());
  return ws;
end $$;

-- guests (no email) give a name when they join; accounts show their email
alter table public.workspace_members add column if not exists display_name text check (char_length(display_name) <= 60);

-- join with a 6-letter code. Works for accounts and for guests (Supabase anonymous sign-in).
drop function if exists public.join_workspace(text);
create or replace function public.join_workspace(p_code text, p_name text default null)
returns public.workspaces language plpgsql security definer set search_path = public as $$
declare ws public.workspaces;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into ws from workspaces where join_code = upper(trim(p_code));
  if not found then raise exception 'No school found with that code'; end if;
  insert into workspace_members (workspace_id, user_id, role, email, display_name)
    values (ws.id, auth.uid(), 'member', auth.jwt() ->> 'email', nullif(left(trim(coalesce(p_name, '')), 60), ''))
    on conflict (workspace_id, user_id) do update set display_name = coalesce(excluded.display_name, workspace_members.display_name);
  return ws;
end $$;

-- a guest who later adds an email keeps their spot; refresh the email shown to other members
create or replace function public.sync_my_email()
returns void language sql security definer set search_path = public as $$
  update workspace_members set email = auth.jwt() ->> 'email' where user_id = auth.uid();
$$;

-- save with a version check, so two people editing at once never silently overwrite each other
create or replace function public.save_workspace(p_ws uuid, p_data jsonb, p_version integer)
returns integer language plpgsql security definer set search_path = public as $$
declare v integer;
begin
  if not public.is_member(p_ws) then raise exception 'not a member of this school'; end if;
  update workspace_data set data = p_data, version = version + 1, updated_at = now(), updated_by = auth.uid()
    where workspace_id = p_ws and version = p_version
    returning version into v;
  if v is null then raise exception 'conflict' using errcode = '40001'; end if;
  return v;
end $$;

-- owners can make a new join code (e.g. if the old one was shared too widely)
create or replace function public.new_join_code(p_ws uuid)
returns text language plpgsql security definer set search_path = public as $$
declare c text;
begin
  if not public.is_owner(p_ws) then raise exception 'only the owner can change the code'; end if;
  update workspaces set join_code = upper(substr(encode(gen_random_bytes(6), 'hex'), 1, 6)) where id = p_ws returning join_code into c;
  return c;
end $$;

revoke all on function public.create_workspace(text, jsonb), public.join_workspace(text, text), public.sync_my_email(),
  public.save_workspace(uuid, jsonb, integer), public.new_join_code(uuid) from public, anon;
grant execute on function public.create_workspace(text, jsonb), public.join_workspace(text, text), public.sync_my_email(),
  public.save_workspace(uuid, jsonb, integer), public.new_join_code(uuid), public.is_member(uuid), public.is_owner(uuid) to authenticated;

-- table access for signed-in users (row level security above still limits them to their own schools).
-- Newer Supabase projects don't grant this automatically.
grant usage on schema public to authenticated;
grant select on public.workspaces, public.workspace_members, public.workspace_data to authenticated;
grant update (name) on public.workspaces to authenticated;
grant delete on public.workspace_members to authenticated;
revoke all on public.workspaces, public.workspace_members, public.workspace_data from anon;

-- live updates: tell open tabs when someone else saves
do $$ begin
  alter publication supabase_realtime add table public.workspace_data;
exception when duplicate_object then null; end $$;
