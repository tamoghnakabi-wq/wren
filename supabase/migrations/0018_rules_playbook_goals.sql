-- "Always allow" rules, each agent's playbook, and goals (Wren 0.1.56).

-- An action the user chose to always allow for one agent, from an approval card ("Always allow"). `rule_key`
-- names exactly what it covers (core `approvalRule`: one MCP tool, one exact command, one site for fetching or
-- going to pages, one GitHub method and path, one file); `label` is how Settings → Permissions says it. Never
-- for a critical action, one Wren always asks about (task.schedule) or a computer whose approvals are made on
-- it only. The server applies it when the approval is created (lib/runner/store.ts), so every runtime gets it.
create table if not exists public.approval_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  tool text not null check (char_length(tool) <= 200),
  rule_key text not null check (char_length(rule_key) <= 2200),
  label text not null check (char_length(label) <= 300),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  uses integer not null default 0,
  unique (agent_id, rule_key)
);
create index if not exists approval_rules_user on public.approval_rules (user_id, created_at desc);

-- What an agent wrote down about how to work for this user (conventions, quirks of tools and sites, mistakes
-- not to repeat), as Muse keeps its AGENTS.md: given with every task, and the user can edit it on the agent's
-- page. Facts about the user stay in agent_memories.
alter table public.agents add column if not exists playbook text not null default '';
alter table public.agents drop constraint if exists agents_playbook_len;
alter table public.agents add constraint agents_playbook_len check (char_length(playbook) <= 8000);

-- A goal the user is working towards with one agent: its steps (the agent keeps them up to date with
-- task.update_goal, the user can tick them too), and check-ins: the cron carries the goal's task on every day
-- or week (`next_check_in`).
create table if not exists public.goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  session_id uuid references public.sessions(id) on delete set null,
  title text not null check (char_length(title) between 1 and 200),
  details text not null default '' check (char_length(details) <= 4000),
  steps jsonb not null default '[]'::jsonb check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) <= 30),
  status text not null default 'active' check (status in ('active', 'paused', 'done')),
  check_in text not null default 'weekly' check (check_in in ('none', 'daily', 'weekly')),
  next_check_in timestamptz,
  last_check_in timestamptz,
  note text not null default '' check (char_length(note) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists goals_user on public.goals (user_id, created_at desc);
create unique index if not exists goals_session on public.goals (session_id) where session_id is not null;
create index if not exists goals_due on public.goals (next_check_in) where status = 'active' and check_in <> 'none';
drop trigger if exists wren_touch on public.goals;
create trigger wren_touch before update on public.goals for each row execute function public.wren_touch();

-- Browsers read their own rows (after two-step sign-in, where it's on); all writes go through the API.
do $$
declare
  t text;
begin
  foreach t in array array['approval_rules', 'goals'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format('create policy "own rows" on public.%I for select to authenticated using (user_id = (select auth.uid()))', t);
    execute format('drop policy if exists "mfa" on public.%I', t);
    execute format('create policy "mfa" on public.%I as restrictive for select to authenticated using ((select public.wren_session_ok()))', t);
    execute format('grant select, insert, update, delete on public.%I to wren_api', t);
    execute format('drop policy if exists "wren api" on public.%I', t);
    execute format('create policy "wren api" on public.%I for all to wren_api using (true) with check (true)', t);
  end loop;
end $$;

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'approval_rules') then
    alter publication supabase_realtime add table public.approval_rules;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'goals') then
    alter publication supabase_realtime add table public.goals;
  end if;
end $$;
