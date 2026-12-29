-- Using Wren without an account.
--
-- A guest is a Supabase Auth anonymous user: a real user row and session, with no email and no password. Everything a
-- guest makes is theirs under the same rules as anyone's (row level security goes by the user's id). Adding an email
-- and a password later turns the same row into an account, so nothing has to move.
--
--  - `wren_mfa_state().guest`: whether the user is one now (a token can say so for an hour after it stopped being true).
--  - Only the session opens a guest's profile, so one nobody has used for long can't be reached by anybody any more.
--    `wren_delete_idle_guests()` deletes those: after 90 days, or after 7 when nothing was ever made in it.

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

-- Deletes guests nobody has used for long, a few at a time (the cron), and says how many. Their stored files are left to
-- the cron's own deletions, noted in the same transaction. A guest never has a cloud computer. The user row is locked, so
-- one that is adding an account at that moment is either kept or gone, never half of each.
create or replace function public.wren_delete_idle_guests(p_limit int default 20)
returns int
language plpgsql security definer set search_path = '' as $$
declare
  g record;
  n int := 0;
begin
  for g in
    select u.id from auth.users u
    where u.is_anonymous
      and u.created_at < now() - interval '7 days'
      and public.wren_guest_idle_since(u.id) < now() - case
        when exists (select 1 from public.agents a where a.user_id = u.id)
          or exists (select 1 from public.devices d where d.user_id = u.id)
          or exists (select 1 from public.artifacts f where f.user_id = u.id) then interval '90 days'
        else interval '7 days' end
    order by u.created_at
    limit greatest(0, least(p_limit, 100))
    for update skip locked
  loop
    insert into public.external_cleanups (kind, ref)
      select 'blob', f.blob_path from public.artifacts f where f.user_id = g.id and f.blob_path is not null
      on conflict (kind, ref) do nothing;
    delete from auth.users u where u.id = g.id and u.is_anonymous;
    n := n + 1;
  end loop;
  return n;
end $$;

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

revoke all on function public.wren_guest_idle_since(uuid) from public, anon, authenticated;
revoke all on function public.wren_delete_idle_guests(int) from public, anon, authenticated;
grant execute on function public.wren_delete_idle_guests(int) to wren_api;
