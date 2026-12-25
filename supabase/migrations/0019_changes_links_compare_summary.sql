-- Wren 0.1.67: what a task changed on a computer (and putting it back), links that start a task, files an agent
-- always has, one task asked of two agents, and the morning summary.

-- What a desktop task changed in the computer's allowed folders: names, kinds of change and line counts, sent by the
-- computer that ran it (POST /api/device/changes). The files' contents, and the copies used to put them back, never
-- leave that computer. `files`: [{ n, kind, path, from?, add, del, binary?, size, undoable, undone }].
create table if not exists public.run_changes (
  run_id uuid primary key references public.runs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references public.sessions(id) on delete cascade,
  device_id uuid references public.devices(id) on delete set null,
  files jsonb not null check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 300),
  total integer not null check (total >= 0),
  -- The folders held more files than Wren keeps track of; another task worked in them at the same time.
  partial boolean not null default false,
  shared boolean not null default false,
  -- When the user last put something back, so the agent can be told with the next message.
  undone_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists run_changes_session on public.run_changes (session_id, created_at);
create index if not exists run_changes_user on public.run_changes (user_id);
drop trigger if exists wren_touch on public.run_changes;
create trigger wren_touch before update on public.run_changes for each row execute function public.wren_touch();

-- A private address that starts a task for one agent (POST /api/start/<token>): from an iPhone shortcut, a script, a
-- form. The token is shown once; only its hash is kept, where browsers can't read it, with the hourly count.
create table if not exists public.start_links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  instructions text not null default '' check (char_length(instructions) <= 4000),
  paused boolean not null default false,
  uses integer not null default 0,
  last_used_at timestamptz,
  last_session_id uuid references public.sessions(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists start_links_user on public.start_links (user_id, created_at desc);
create index if not exists start_links_agent on public.start_links (agent_id);
create table if not exists public.start_link_secrets (
  link_id uuid primary key references public.start_links(id) on delete cascade,
  token_hash text not null unique,
  hour_start timestamptz not null default now(),
  hour_count integer not null default 0
);

-- Files an agent always has (a CV, a style guide): given with a task's first message.
create table if not exists public.agent_files (
  agent_id uuid not null references public.agents(id) on delete cascade,
  artifact_id uuid not null references public.artifacts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (agent_id, artifact_id)
);
create index if not exists agent_files_user on public.agent_files (user_id);
create index if not exists agent_files_artifact on public.agent_files (artifact_id);

-- The words in a PDF or Word file, read once and kept for the agents that are given it. Server only.
create table if not exists public.artifact_texts (
  artifact_id uuid primary key references public.artifacts(id) on delete cascade,
  text text,
  created_at timestamptz not null default now()
);

-- Two tasks asked the same thing at once ("Ask two agents"): shown side by side at /app/compare/<compare_id>.
alter table public.sessions add column if not exists compare_id uuid;
create index if not exists sessions_compare on public.sessions (compare_id) where compare_id is not null;

-- How a task started: also by a link, or by a file arriving in a watched folder.
alter table public.runs drop constraint if exists runs_trigger_check;
alter table public.runs add constraint runs_trigger_check check (trigger in ('user', 'schedule', 'retry', 'agent', 'link', 'folder'));

-- The morning summary, one a day for those who turned it on (settings.morningSummary): what finished, what waits for
-- the user, and how much of their plans is left. `plan_limits` is sent by the computer only while that part is on.
create table if not exists public.digests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  since timestamptz not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, day)
);
alter table public.devices add column if not exists plan_limits jsonb;
alter table public.devices add column if not exists plan_limits_at timestamptz;

-- Browsers read their own rows (after two-step sign-in, where it's on); all writes go through the API.
do $$
declare
  t text;
begin
  foreach t in array array['run_changes', 'start_links', 'agent_files', 'digests'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format('create policy "own rows" on public.%I for select to authenticated using (user_id = (select auth.uid()))', t);
    execute format('drop policy if exists "mfa" on public.%I', t);
    execute format('create policy "mfa" on public.%I as restrictive for select to authenticated using ((select public.wren_session_ok()))', t);
  end loop;
  foreach t in array array['start_link_secrets', 'artifact_texts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
  foreach t in array array['run_changes', 'start_links', 'start_link_secrets', 'agent_files', 'artifact_texts', 'digests'] loop
    execute format('grant select, insert, update, delete on public.%I to wren_api', t);
    execute format('drop policy if exists "wren api" on public.%I', t);
    execute format('create policy "wren api" on public.%I for all to wren_api using (true) with check (true)', t);
  end loop;
  foreach t in array array['run_changes', 'start_links', 'agent_files', 'digests'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
