-- These lists use Realtime filters on user_id, agent_id, session_id or compare_id.
-- With only the primary key in the old record, a DELETE cannot match those filters.
-- Keep the filters in place, including when an edit removes the end of a conversation.
do $$
begin
  alter table public.sessions replica identity full;
  alter table public.events replica identity full;
  alter table public.artifacts replica identity full;
  alter table public.schedules replica identity full;
  alter table public.connections replica identity full;
  alter table public.goals replica identity full;
  alter table public.approval_rules replica identity full;
  alter table public.start_links replica identity full;
  alter table public.digests replica identity full;

  -- The agent's Memory tab already subscribes to this table. Its existing owner and
  -- two-step sign-in policies also apply to the incoming rows.
  if not exists (select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'agent_memories') then
    alter publication supabase_realtime add table public.agent_memories;
  end if;
end $$;
