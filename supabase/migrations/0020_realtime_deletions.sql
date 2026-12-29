-- Rows deleted elsewhere leave the lists on screen at once. A live list filters on its owner, agent or task, and
-- Realtime compares a deletion with that filter by the row's replica identity: only `id` by default, so a filtered
-- list never heard of one.
--
-- Not `replica identity full`: Realtime can't apply row level security to a deletion, so any signed-in account may
-- filter on whatever the identity holds, and with whole rows a filter such as `prompt=match.…` told it what another
-- account's deleted rows said. It would also log a message's whole old text again for every update while it streams.
-- So the identity is `id` and the columns lists filter on, nothing else. They have to be NOT NULL: lists by
-- sessions.compare_id or artifacts.session_id filter on the owner instead (lib/client/live.ts, test/live-deletions.db.test.ts).
create unique index if not exists sessions_live on public.sessions (id, user_id, agent_id);
create unique index if not exists events_live on public.events (id, session_id);
create unique index if not exists artifacts_live on public.artifacts (id, user_id);
create unique index if not exists schedules_live on public.schedules (id, user_id);
create unique index if not exists connections_live on public.connections (id, user_id);
create unique index if not exists goals_live on public.goals (id, user_id);
create unique index if not exists approval_rules_live on public.approval_rules (id, user_id);
create unique index if not exists start_links_live on public.start_links (id, agent_id);
create unique index if not exists digests_live on public.digests (id, user_id);
create unique index if not exists agent_memories_live on public.agent_memories (id, agent_id);

alter table public.sessions replica identity using index sessions_live;
alter table public.events replica identity using index events_live;
alter table public.artifacts replica identity using index artifacts_live;
alter table public.schedules replica identity using index schedules_live;
alter table public.connections replica identity using index connections_live;
alter table public.goals replica identity using index goals_live;
alter table public.approval_rules replica identity using index approval_rules_live;
alter table public.start_links replica identity using index start_links_live;
alter table public.digests replica identity using index digests_live;
alter table public.agent_memories replica identity using index agent_memories_live;

-- The agent's Memory tab already listens to this table. Its owner and two-step sign-in policies apply to the rows
-- that come in.
do $$
begin
  if not exists (select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'agent_memories') then
    alter publication supabase_realtime add table public.agent_memories;
  end if;
end $$;
