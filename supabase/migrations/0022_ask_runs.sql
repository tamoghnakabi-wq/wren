-- Agents talking to each other: follow-ups, and agents named with @ in a message.
--
-- Each question is a run of its own, now linked to the run that asked by the run itself (`ask_run_id`,
-- `ask_key`) instead of only by the asked agent's task (0015). So one task between two agents can hold several
-- questions, each finding its own answer: a follow-up is a new run in the same task.
--
-- A server from before this only notes the question on the asked agent's task. The trigger carries that over to the
-- run, so questions asked while a new server takes over are found by it too; the backfill does the same for older ones.

alter table public.runs
  add column if not exists ask_run_id uuid references public.runs(id) on delete set null,
  add column if not exists ask_key text;

create unique index if not exists runs_ask on public.runs (ask_run_id, ask_key) where ask_run_id is not null;

-- The agents the user named with @ in this task's messages: its agent may ask them in this task, also when its
-- settings don't list them. Written by the server from the user's own messages only, never by a worker.
alter table public.sessions
  add column if not exists mentioned_agents uuid[] not null default '{}';

create or replace function public.wren_link_ask() returns trigger
language plpgsql set search_path = '' as $$
declare
  p record;
begin
  if new.trigger = 'agent' and new.ask_run_id is null then
    select s.parent_run_id, s.parent_ask_key into p from public.sessions s
      where s.id = new.session_id and s.parent_run_id is not null and s.parent_ask_key is not null
        and not exists (select 1 from public.runs o where o.session_id = s.id and o.trigger = 'agent');
    if found then
      new.ask_run_id := p.parent_run_id;
      new.ask_key := p.parent_ask_key;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.wren_link_ask() from public, anon, authenticated;
drop trigger if exists wren_link_ask on public.runs;
create trigger wren_link_ask before insert on public.runs for each row execute function public.wren_link_ask();

update public.runs r set ask_run_id = s.parent_run_id, ask_key = s.parent_ask_key
  from public.sessions s
  where s.id = r.session_id and s.parent_run_id is not null and s.parent_ask_key is not null
    and r.trigger = 'agent' and r.ask_run_id is null
    and not exists (select 1 from public.runs o where o.session_id = r.session_id and o.trigger = 'agent' and (o.ask_run_id is not null or o.created_at < r.created_at));
