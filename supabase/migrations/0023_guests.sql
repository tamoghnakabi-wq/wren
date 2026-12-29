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

-- It takes a short lock on every table with someone's rows. If one is busy it gives up as a whole: run it again.
set lock_timeout = '5s';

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
-- One row per guest, none for an account: having one is what makes the limits below apply. Two triggers on every table
-- with someone's rows in it refuse and count, so no way of writing goes round it.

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
  update public.profiles set email = new.email, guest_until = case when coalesce(old.email, '') = '' and coalesce(new.email, '') <> '' then now() else guest_until end
    where id = new.id;
  if coalesce(new.email, '') <> '' then delete from public.guest_usage where user_id = new.id; end if; -- last, as when counting
  return new;
end $$;
revoke all on function public.wren_handle_new_user() from public, anon, authenticated;
revoke all on function public.wren_sync_user_email() from public, anon, authenticated;

insert into public.guest_usage (user_id) select p.id from public.profiles p where coalesce(p.email, '') = '' on conflict (user_id) do nothing;

-- Why something more can't be written for a guest now, or null (also for everyone with an account). A guest gets at most
-- a quarter of what the others left, so the room for guests shrinks as it fills up instead of running out for whoever
-- comes last. The words are shown to the person as they are (lib/http.ts).
create or replace function public.wren_guest_refusal(p_user uuid, p_size bigint default 0, p_task boolean default false)
returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  mb constant bigint := 1024 * 1024;
  keep_each constant bigint := 25 * mb;    keep_all constant bigint := 200 * mb;
  write_each constant bigint := 75 * mb;   write_all constant bigint := 300 * mb;
  tasks_each constant int := 300;
  mine public.guest_usage;
  kept bigint;
  wrote bigint;
begin
  select * into mine from public.guest_usage where user_id = p_user;
  if not found then return null; end if;
  if mine.day <> current_date then
    mine.written := 0;
    mine.tasks := 0;
  end if;
  if p_task and mine.tasks >= tasks_each then
    return format('You can start up to %s tasks a day without an account. Carry on tomorrow, or create an account in Settings.', tasks_each);
  end if;
  if mine.bytes + p_size > keep_each then
    return format('Without an account, Wren keeps up to %s MB of tasks. Delete some you don’t need, or create an account in Settings to carry on.', keep_each / mb);
  end if;
  select coalesce(sum(g.bytes), 0), coalesce(sum(g.written) filter (where g.day = current_date), 0) into kept, wrote
    from public.guest_usage g where g.user_id <> p_user;
  if mine.bytes + p_size > greatest(0, keep_all - kept) / 4 then
    return 'There’s no room for more without an account just now. Create an account in Settings to carry on.';
  end if;
  if mine.written + p_size > least(write_each, greatest(0, write_all - wrote) / 4) then
    return 'That’s as much as Wren saves in a day without an account. Carry on tomorrow, or create an account in Settings.';
  end if;
  return null;
end $$;
revoke all on function public.wren_guest_refusal(uuid, bigint, boolean) from public, anon, authenticated;
grant execute on function public.wren_guest_refusal(uuid, bigint, boolean) to wren_api;

-- The words read from a file say whose they are, so they are counted and given back like everything else.
alter table public.artifact_texts add column if not exists user_id uuid;
update public.artifact_texts t set user_id = a.user_id from public.artifacts a where a.id = t.artifact_id and t.user_id is null;

-- Refuses a row there is no room for, before it is written: one refused afterwards would have taken its space already.
--
-- What ends, stops, unlinks or switches off something always goes through, however full it is: otherwise a task could
-- never end, its computer would start it again and again, and jobs that work for everybody would stop at it. So a change
-- is refused only for something long it writes anew, never on a run, and the lines a task ends with are let in (the
-- server asks wren_guest_refusal itself before it takes such lines from a computer).
create or replace function public.wren_limit_guest() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  who uuid;
  size bigint;
  why text;
  was jsonb;
  now_is jsonb;
begin
  if tg_table_name = 'profiles' then who := new.id;
  else
    if tg_table_name = 'artifact_texts' and new.user_id is null then
      select a.user_id into new.user_id from public.artifacts a where a.id = new.artifact_id;
    end if;
    who := new.user_id;
  end if;
  perform 1 from public.guest_usage g where g.user_id = who;
  if not found then return new; end if; -- an account

  if tg_op = 'UPDATE' then
    if tg_table_name in ('runs', 'digests') then return new; end if;
    why := public.wren_guest_refusal(who);
    if why is null then return new; end if;
    was := to_jsonb(old);
    now_is := to_jsonb(new);
    if tg_table_name = 'events' then -- a step's parts: declining what it asks for adds a word to a long one
      was := was -> 'data';
      now_is := now_is -> 'data';
    end if;
    if jsonb_typeof(now_is) = 'object' then
      perform 1 from jsonb_each(now_is) n where length(n.value::text) > 1000 and n.value is distinct from was -> n.key;
      if not found then return new; end if;
    end if;
  else
    size := pg_column_size(new) + 200; -- its share of the indexes with it
    if size < 40960 then -- the longest reason a task may end with, in any script
      if tg_table_name in ('notifications', 'usage_records', 'digests') then return new; end if;
      if tg_table_name = 'events' then
        if new.type = 'status' then return new; end if;
      end if;
    end if;
    why := public.wren_guest_refusal(who, size, tg_table_name = 'runs');
    if why is null then return new; end if;
  end if;
  raise exception using errcode = 'WRG01', message = why;
end $$;

-- Counts what was written and what is gone. Deferred to the end of the transaction, so the guest's row is always the
-- last one locked: counting can't make two tasks wait for each other. It never refuses anything.
create or replace function public.wren_count_guest() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  who uuid;
  size bigint := 0;
  grew bigint;
begin
  if tg_table_name = 'profiles' then who := case when tg_op = 'DELETE' then old.id else new.id end;
  else who := case when tg_op = 'DELETE' then old.user_id else new.user_id end; end if;
  perform 1 from public.guest_usage g where g.user_id = who;
  if not found then return null; end if; -- an account

  if tg_op = 'DELETE' then
    grew := -(pg_column_size(old) + 200);
  else
    size := pg_column_size(new) + 200;
    grew := size;
    if tg_op = 'UPDATE' then
      grew := pg_column_size(new) - pg_column_size(old);
      if grew = 0 and size < 2000 then return null; end if; -- a time or a status: a computer checking in, say
    end if;
  end if;
  update public.guest_usage g set
    bytes = greatest(0, g.bytes + grew),
    written = case when g.day = current_date then g.written else 0 end + size,
    tasks = case when g.day = current_date then g.tasks else 0 end + case when tg_table_name = 'runs' and tg_op = 'INSERT' then 1 else 0 end,
    day = current_date
  where g.user_id = who;
  return null;
end $$;
revoke all on function public.wren_limit_guest() from public, anon, authenticated;
revoke all on function public.wren_count_guest() from public, anon, authenticated;

do $$
declare
  t text;
begin
  for t in
    select b.table_name from information_schema.tables b
    where b.table_schema = 'public' and b.table_type = 'BASE TABLE' and b.table_name <> 'guest_usage'
      and (b.table_name = 'profiles' or exists (select 1 from information_schema.columns c
        where c.table_schema = 'public' and c.table_name = b.table_name and c.column_name = 'user_id'))
  loop
    execute format('drop trigger if exists wren_limit_guest on public.%I', t);
    execute format('create trigger wren_limit_guest before insert or update on public.%I for each row execute function public.wren_limit_guest()', t);
    execute format('drop trigger if exists wren_count_guest on public.%I', t);
    execute format('create constraint trigger wren_count_guest after insert or update or delete on public.%I deferrable initially deferred for each row execute function public.wren_count_guest()', t);
  end loop;
end $$;

-- What the sign-in service itself keeps about a person can be written with nothing but their session, so it stays small.
create or replace function public.wren_limit_user_meta() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if length(new.raw_user_meta_data::text) > 16384 then
    raise exception using errcode = 'check_violation', message = 'Too much user metadata.';
  end if;
  return new;
end $$;
revoke all on function public.wren_limit_user_meta() from public, anon, authenticated;
drop trigger if exists wren_limit_user_meta on auth.users;
create trigger wren_limit_user_meta before insert or update of raw_user_meta_data on auth.users for each row execute function public.wren_limit_user_meta();

-- Erasing everything (0002): the count goes first, so the triggers above have nothing to keep. The user is locked before
-- it, so a step being saved at that moment is done first (it holds the user's row, and takes the count last).
create or replace function public.wren_delete_account(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from auth.users where id = p_user for update;
  delete from public.guest_usage where user_id = p_user;
  delete from auth.users where id = p_user;
end $$;

-- A stored file that is still on its way has a size too (lib/blob.ts), so several at once can't pass a guest's room.
alter table public.external_cleanups add column if not exists size bigint;

reset lock_timeout;
