-- Using Wren without an account.
--
-- A guest is a Supabase Auth anonymous user: a real user row and session, with no email and no password. Everything a
-- guest makes is theirs under the same rules as anyone's (row level security goes by the user's id). Adding an email
-- and a password later turns the same row into an account, so nothing has to move.
--
--  - `wren_mfa_state().guest`: whether the user is one now (a token can say so for an hour after it stopped being true).
--  - Only the session opens a guest's profile, so one nobody has used for long can't be reached by anybody any more.
--    `wren_idle_guests()` finds those: after 90 days, or after 7 when nothing was ever made in it.
--  - An account takes an address, a guest only a press, so what guests may store is counted (`guest_usage`) and limited
--    here, whichever way it gets in: one of them can't fill the database everybody shares.

drop function if exists public.wren_mfa_state(uuid, uuid);
create function public.wren_mfa_state(p_user uuid, p_session uuid)
returns table (factors int, totp int, recovery_codes boolean, email boolean, email_verified_at timestamptz, user_email text, session_alive boolean, guest boolean)
language sql stable security definer set search_path = '' as $$
  select
    (select count(*)::int from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified'),
    (select count(*)::int from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified' and f.factor_type = 'totp'),
    exists (select 1 from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified' and f.factor_type::text = 'recovery_code'),
    exists (select 1 from public.mfa_email e where e.user_id = p_user),
    (select c.email_verified_at from public.mfa_session_checks c
       join auth.sessions s on s.id = c.session_id and s.user_id = c.user_id
      where c.session_id = p_session and c.user_id = p_user),
    (select u.email::text from auth.users u where u.id = p_user),
    exists (select 1 from auth.sessions s
             where s.id = p_session and s.user_id = p_user and (s.not_after is null or s.not_after > now())),
    exists (select 1 from auth.users u where u.id = p_user and u.is_anonymous)
$$;
revoke all on function public.wren_mfa_state(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wren_mfa_state(uuid, uuid) to wren_api;

-- When a guest was last here: signed in, had the sign-in renewed (an open window does that every hour), or had a
-- linked computer check in.
create or replace function public.wren_guest_idle_since(p_user uuid)
returns timestamptz
language sql stable security definer set search_path = '' as $$
  select greatest(
    (select u.created_at from auth.users u where u.id = p_user),
    (select u.last_sign_in_at from auth.users u where u.id = p_user),
    (select max(greatest(s.created_at, s.updated_at, s.refreshed_at at time zone 'utc')) from auth.sessions s where s.user_id = p_user),
    (select max(d.last_seen_at) from public.devices d where d.user_id = p_user))
$$;

-- How long a guest is kept unused.
create or replace function public.wren_guest_keep(p_user uuid)
returns interval
language sql stable security definer set search_path = '' as $$
  select case
    when exists (select 1 from public.agents a where a.user_id = p_user)
      or exists (select 1 from public.devices d where d.user_id = p_user)
      or exists (select 1 from public.artifacts f where f.user_id = p_user) then interval '90 days'
    else interval '7 days' end
$$;

-- The guests to delete, oldest first. The cron takes them one at a time, so one that can't be deleted holds nobody up.
create or replace function public.wren_idle_guests(p_limit int default 20)
returns setof uuid
language sql stable security definer set search_path = '' as $$
  select u.id from auth.users u
  where u.is_anonymous
    and u.created_at < now() - interval '7 days'
    and public.wren_guest_idle_since(u.id) < now() - public.wren_guest_keep(u.id)
  order by u.created_at
  limit greatest(0, least(p_limit, 200))
$$;

-- Deletes one of them, if that's still what it is: the user row is locked first, so one that is adding an account or
-- came back at that moment is either kept or gone, never half of each. Their stored files are left to the cron's own
-- deletions, noted in the same transaction. A guest never has a cloud computer.
create or replace function public.wren_delete_idle_guest(p_user uuid)
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from auth.users u where u.id = p_user and u.is_anonymous for update skip locked;
  if not found then return false; end if;
  if public.wren_guest_idle_since(p_user) >= now() - public.wren_guest_keep(p_user) then return false; end if;
  insert into public.external_cleanups (kind, ref)
    select 'blob', f.blob_path from public.artifacts f where f.user_id = p_user and f.blob_path is not null
    on conflict (kind, ref) do nothing;
  delete from public.guest_usage where user_id = p_user;
  delete from auth.users u where u.id = p_user;
  return found;
end $$;

revoke all on function public.wren_guest_idle_since(uuid) from public, anon, authenticated;
revoke all on function public.wren_guest_keep(uuid) from public, anon, authenticated;
revoke all on function public.wren_idle_guests(int) from public, anon, authenticated;
revoke all on function public.wren_delete_idle_guest(uuid) from public, anon, authenticated;
grant execute on function public.wren_idle_guests(int) to wren_api;
grant execute on function public.wren_delete_idle_guest(uuid) to wren_api;
drop function if exists public.wren_delete_idle_guests(int);

-- ------------------------------------------------------------------ what guests store
--
-- One row per guest, none for an account: having one is what makes the limits below apply. Kept by triggers on every
-- table with someone's rows in it, so no way of writing goes round it.

create table if not exists public.guest_usage (
  user_id uuid primary key references auth.users(id) on delete cascade,
  bytes bigint not null default 0,    -- kept for them now
  day date not null default current_date,
  written bigint not null default 0,  -- written for them that day, kept or not (a row written again and again grows the database too)
  tasks integer not null default 0    -- started that day
);
alter table public.guest_usage enable row level security;
revoke all on public.guest_usage from anon, authenticated;
grant select, insert, update, delete on public.guest_usage to wren_api;
drop policy if exists "wren api" on public.guest_usage;
create policy "wren api" on public.guest_usage for all to wren_api using (true) with check (true);

-- When an account began as a guest's: whoever that was linked computers and made start links before anyone showed the
-- address is theirs, so choosing a new password through that address ends those too (api/account/password).
alter table public.profiles add column if not exists guest_until timestamptz;

-- A new user without an address starts one, and adding an address (an account) ends it.
create or replace function public.wren_handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name, email)
  values (new.id, coalesce(nullif(new.raw_user_meta_data->>'name', ''), split_part(new.email, '@', 1)), new.email)
  on conflict (id) do update set email = excluded.email;
  if coalesce(new.email, '') = '' then
    insert into public.guest_usage (user_id) values (new.id) on conflict (user_id) do nothing;
  end if;
  return new;
end $$;

create or replace function public.wren_sync_user_email() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(new.email, '') <> '' then delete from public.guest_usage where user_id = new.id; end if;
  update public.profiles set email = new.email, guest_until = case when coalesce(old.email, '') = '' and coalesce(new.email, '') <> '' then now() else guest_until end
    where id = new.id;
  return new;
end $$;
revoke all on function public.wren_handle_new_user() from public, anon, authenticated;
revoke all on function public.wren_sync_user_email() from public, anon, authenticated;

insert into public.guest_usage (user_id) select p.id from public.profiles p where coalesce(p.email, '') = '' on conflict (user_id) do nothing;

-- The limits. A guest gets at most a quarter of what the others left, so the room for guests shrinks as it fills up
-- instead of running out for whoever comes last. The messages are shown to the person as they are (lib/http.ts).
create or replace function public.wren_count_guest() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  mb constant bigint := 1024 * 1024;
  keep_each constant bigint := 25 * mb;    keep_all constant bigint := 200 * mb;
  write_each constant bigint := 75 * mb;   write_all constant bigint := 300 * mb;
  tasks_each constant int := 300;
  who uuid;
  size bigint := pg_column_size(new) + 200; -- its share of the indexes with it
  grew bigint := size;
  starts int := case when tg_table_name = 'runs' and tg_op = 'INSERT' then 1 else 0 end;
  slack bigint := 0;
  mine public.guest_usage;
  kept bigint;
  wrote bigint;
begin
  if tg_table_name = 'profiles' then who := new.id;
  elsif tg_table_name = 'artifact_texts' then select a.user_id into who from public.artifacts a where a.id = new.artifact_id;
  else who := new.user_id; end if;
  if tg_op = 'UPDATE' then
    grew := pg_column_size(new) - pg_column_size(old);
    if grew = 0 and size < 2000 then return null; end if; -- a time or a status: a computer checking in, say
  end if;

  update public.guest_usage g set
    bytes = greatest(0, g.bytes + grew),
    written = case when g.day = current_date then g.written else 0 end + size,
    tasks = case when g.day = current_date then g.tasks else 0 end + starts,
    day = current_date
  where g.user_id = who returning * into mine;
  if not found then return null; end if; -- an account

  if starts > 0 and mine.tasks > tasks_each then
    raise exception using errcode = 'WRG01', message = format('You can start up to %s tasks a day without an account. Carry on tomorrow, or create an account in Settings.', tasks_each);
  end if;
  select coalesce(sum(g.bytes), 0), coalesce(sum(g.written) filter (where g.day = current_date), 0) into kept, wrote
    from public.guest_usage g where g.user_id <> who;
  -- Over a limit, small changes still go through for a while: a task can end and say why, and things can be put away.
  if starts = 0 and (size < 4096 or (tg_table_name = 'runs' and tg_op = 'UPDATE')) then slack := mb; end if;
  if grew > 0 and mine.bytes > keep_each + slack then
    raise exception using errcode = 'WRG01', message = format('Without an account, Wren keeps up to %s MB of tasks. Delete some you don’t need, or create an account in Settings to carry on.', keep_each / mb);
  elsif grew > 0 and mine.bytes > greatest(0, keep_all - kept) / 4 + slack then
    raise exception using errcode = 'WRG01', message = 'There’s no room for more without an account just now. Create an account in Settings to carry on.';
  elsif mine.written > least(write_each, greatest(0, write_all - wrote) / 4) + slack then
    raise exception using errcode = 'WRG01', message = 'That’s as much as Wren saves in a day without an account. Carry on tomorrow, or create an account in Settings.';
  end if;
  return null;
end $$;

-- Deleting gives the room back: once per statement, so a long task doesn't take an update per step.
create or replace function public.wren_uncount_guest() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.guest_usage g set bytes = greatest(0, g.bytes - d.size)
  from (select o.user_id, sum(pg_column_size(o) + 200) as size from gone o group by o.user_id) d
  where g.user_id = d.user_id;
  return null;
end $$;
revoke all on function public.wren_count_guest() from public, anon, authenticated;
revoke all on function public.wren_uncount_guest() from public, anon, authenticated;

do $$
declare
  t text;
begin
  for t in
    select c.table_name from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
    where c.table_schema = 'public' and b.table_type = 'BASE TABLE' and c.column_name = 'user_id' and c.table_name <> 'guest_usage'
  loop
    execute format('drop trigger if exists wren_count_guest on public.%I', t);
    execute format('create trigger wren_count_guest after insert or update on public.%I for each row execute function public.wren_count_guest()', t);
    execute format('drop trigger if exists wren_uncount_guest on public.%I', t);
    execute format('create trigger wren_uncount_guest after delete on public.%I referencing old table as gone for each statement execute function public.wren_uncount_guest()', t);
  end loop;
  foreach t in array array['profiles', 'artifact_texts'] loop
    execute format('drop trigger if exists wren_count_guest on public.%I', t);
    execute format('create trigger wren_count_guest after insert or update on public.%I for each row execute function public.wren_count_guest()', t);
  end loop;
end $$;

-- Erasing everything (0002): the count goes first, so the triggers above have nothing to keep.
create or replace function public.wren_delete_account(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.guest_usage where user_id = p_user;
  delete from auth.users where id = p_user;
end $$;

-- A stored file that is still on its way has a size too (lib/blob.ts), so several at once can't pass a guest's room.
alter table public.external_cleanups add column if not exists size bigint;
