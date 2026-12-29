-- Wren 0.1.72: a task can use another of its agent's models, chosen in the message box (lib/runs.ts `taskModel`).
-- { source, model, effort? }; null (every task so far) follows the agent's own. Kept only while the agent still
-- uses that source: a task never outlives its agent's provider or key.
alter table public.sessions add column if not exists model jsonb;
alter table public.sessions drop constraint if exists sessions_model_shape;
alter table public.sessions add constraint sessions_model_shape
  check (model is null or (jsonb_typeof(model) = 'object' and model ? 'source' and model ? 'model' and length(model::text) <= 1000));
