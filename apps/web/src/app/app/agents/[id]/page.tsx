'use client';

import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Brain, CalendarClock, Copy, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { AgentAvatar } from '@/components/agent-avatar';
import { CHARACTERS, characterFor, type Mood } from '@/lib/characters';
import { AgentForm, draftFromAgent, toPayload, type AgentDraft } from '@/components/app/agent-form';
import { Composer } from '@/components/app/composer';
import { MemoryImport } from '@/components/app/memory-import';
import { PlaybookTab } from '@/components/app/playbook-tab';
import { useApp } from '@/components/app/provider';
import { SessionList } from '@/components/app/session-list';
import { Button, ButtonLink, Dialog, EmptyState, Input, Label, Select, Skeleton, SkeletonList, Tabs, timeAgo, useConfirm, useToast, LoadFailed } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import { EFFORT_LABEL, effortChoices, engineModels, mergeOpenAIModels, modelLabel, type ModelChoice } from '@/lib/client/sources';
import type { Agent, Schedule, Session } from '@/lib/client/types';
import type { Effort } from '@wren/core/types';
import { describeCronClient } from '@/lib/client/cron';
import { rebaseDraft } from '@/lib/client/rebase';

export default function AgentPage() {
  return (
    <Suspense fallback={<SkeletonList rows={4} avatar={false} />}>
      <AgentView />
    </Suspense>
  );
}

type AgentTab = 'tasks' | 'settings' | 'memory' | 'playbook' | 'schedules';
const parseTab = (v: string | null): AgentTab => (v === 'memory' || v === 'playbook' || v === 'settings' || v === 'schedules' ? v : 'tasks');

function AgentView() {
  const { id } = useParams<{ id: string }>();
  const { agentById, agentsLoading, agentsFailed, reloadAgents, userId } = useApp();
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const agent = agentById(id);
  // A link can open a tab (Home's "Bring over what ChatGPT knows" opens Memory).
  const asked = useSearchParams().get('tab');
  const routeKey = `${id}|${asked ?? ''}`;
  const [tab, setTab] = useState<AgentTab>(() => parseTab(asked));
  const [tabFor, setTabFor] = useState(routeKey);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [quickModel, setQuickModel] = useState(false);
  if (tabFor !== routeKey) {
    setTabFor(routeKey);
    setTab(parseTab(asked));
    setSettingsDirty(false);
  }
  const [shown, setShown] = useState(15);
  // One more than shown, to know whether there are more (the list stopped at 50 before, for good).
  const sessions = useLive<Session>({ table: 'sessions', eq: { agent_id: id }, is: { archived_at: null }, order: { column: 'last_event_at' }, limit: shown + 1, realtimeFilter: { column: 'agent_id', value: id } });

  const switchTab = async (next: AgentTab) => {
    if (next === tab) return;
    if (tab === 'settings' && settingsDirty) {
      const ok = await confirm({ title: 'Discard unsaved changes?', body: 'You have unsaved settings for this agent.', confirmLabel: 'Discard', danger: true });
      if (!ok) return;
      setSettingsDirty(false);
    }
    setTab(next);
  };

  const duplicateAgent = async () => {
    if (!agent || duplicating) return;
    setDuplicating(true);
    try {
      const base = toPayload(draftFromAgent(agent));
      const copyName = `${agent.name} (copy)`.slice(0, 60);
      const created = await api<{ id: string }>('/api/agents', { body: { ...base, name: copyName } });
      toast(`Created ${copyName}`, 'success');
      router.push(`/app/agents/${created.id}`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setDuplicating(false);
    }
  };

  if (agentsLoading)
    return (
      <div aria-busy="true">
        <div className="mb-6 flex items-center gap-4">
          <Skeleton className="h-16 w-16 rounded-full" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-40" />
            <Skeleton className="h-3.5 w-28" />
          </div>
        </div>
        <SkeletonList rows={4} avatar={false} />
      </div>
    );
  if (agentsFailed) return <LoadFailed what="this agent" retry={reloadAgents} />;
  if (!agent)
    return (
      <EmptyState title="Agent not found" action={<ButtonLink href="/app/agents" variant="secondary">All agents</ButtonLink>}>
        It may have been deleted.
      </EmptyState>
    );

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <AgentAvatar icon={agent.icon} color={agent.color} size={64} mood={agentMood(sessions.rows)} seed={agent.id} title={`${agent.name} the ${CHARACTERS[characterFor(agent.icon)].name}`} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-semibold tracking-tight">{agent.name}</h1>
          <button
            type="button"
            onClick={() => setQuickModel(true)}
            title="Switch model or effort"
            className="mt-0.5 inline-flex max-w-full items-center gap-1.5 rounded-lg px-1.5 py-0.5 -ml-1.5 text-sm text-muted transition-colors hover:bg-bg-subtle hover:text-text"
          >
            <span className="truncate">
              {modelLabel(agent.model?.source, agent.model?.model)}
              {agent.model?.effort ? ` · ${EFFORT_LABEL[agent.model.effort] ?? agent.model.effort}` : ''}
            </span>
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
          </button>
        </div>
        <Button size="sm" variant="secondary" loading={duplicating} onClick={duplicateAgent} title="Duplicate agent">
          <Copy className="h-3.5 w-3.5" aria-hidden /> Duplicate
        </Button>
      </div>
      {quickModel && <QuickModelDialog agent={agent} onClose={() => setQuickModel(false)} />}
      <Tabs
        value={tab}
        onChange={(next) => void switchTab(next)}
        items={[
          { value: 'tasks', label: 'Tasks' },
          { value: 'settings', label: 'Settings' },
          { value: 'memory', label: 'Memory' },
          { value: 'playbook', label: 'Playbook' },
          { value: 'schedules', label: 'Schedules' },
        ]}
      />
      <div className="mt-6">
        {tab === 'tasks' && (
          <div className="space-y-6">
            <Composer agent={agent} onSent={(r) => router.push(`/app/s/${r.sessionId}`)} />
            {sessions.loading ? (
              <SkeletonList rows={4} avatar={false} />
            ) : (
              <div className="space-y-3">
                <SessionList sessions={sessions.rows.slice(0, shown)} showAgent={false} empty={<p className="rounded-2xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">No tasks yet. Give {agent.name} something to do.</p>} />
                {sessions.rows.length > shown && (
                  <div className="text-center">
                    <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + 15)}>
                      Show more tasks
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {tab === 'settings' && <AgentSettings key={agent.id} onDirtyChange={setSettingsDirty} />}
        {tab === 'memory' && <MemoryTab key={id} agentId={id} agentName={agent.name} userId={userId} />}
        {tab === 'playbook' && <PlaybookTab key={id} agent={agent} />}
        {tab === 'schedules' && <AgentSchedules agentId={id} />}
      </div>
    </div>
  );
}

/** Quick switcher for an agent's model & reasoning effort right from the agent header. */
function QuickModelDialog({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const { devices } = useApp();
  const toast = useToast();
  const source = agent.model?.source ?? '';
  const [model, setModel] = useState(agent.model?.model ?? '');
  const [effort, setEffort] = useState<Effort | undefined>(agent.model?.effort);
  const [remoteModels, setRemoteModels] = useState<ModelChoice[] | null>(null);
  const [openAIFallback, setOpenAIFallback] = useState(false);
  const [saving, setSaving] = useState(false);

  const isEngine = source === 'claude-code' || source === 'codex' || source === 'grok-build' || source === 'opencode';
  const localList = useMemo(() => {
    if (isEngine) {
      return engineModels(
        source,
        devices.map((d) => (source === 'claude-code' ? d.capabilities?.claudeCode : source === 'codex' ? d.capabilities?.codex : source === 'grok-build' ? d.capabilities?.grokBuild : d.capabilities?.opencode)?.models),
        model || undefined,
      );
    }
    if (source === 'local') {
      const seen = new Set<string>();
      return devices.flatMap((d) => d.capabilities?.local?.models ?? []).filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
    }
    return null;
  }, [isEngine, source, devices, model]);

  useEffect(() => {
    if (localList !== null || !source) return;
    let cancel = false;
    const params = new URLSearchParams({ source });
    if (agent.model?.connectionId) params.set('connectionId', agent.model.connectionId);
    api<{ models: ModelChoice[] }>(`/api/models?${params}`)
      .then((r) => {
        if (cancel) return;
        let list = r.models ?? [];
        if (source === 'openai') {
          const chatgpt = devices.flatMap((d) => d.capabilities?.chatgpt?.models ?? []);
          const merged = mergeOpenAIModels({ apiModels: list, chatgptModels: chatgpt, current: agent.model?.model || undefined });
          list = merged.models;
          setOpenAIFallback(merged.isFallback);
        } else {
          setOpenAIFallback(false);
        }
        setRemoteModels(list);
      })
      .catch(() => !cancel && setRemoteModels([]));
    return () => {
      cancel = true;
    };
  }, [localList, source, agent.model?.connectionId, agent.model?.model, devices]);

  const models = localList ?? remoteModels ?? [];
  const chosen = models.find((m) => m.id === model);
  const efforts = effortChoices(source, chosen, effort);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!model.trim()) return;
    setSaving(true);
    try {
      await api(`/api/agents/${agent.id}`, {
        method: 'PATCH',
        body: {
          model: {
            source,
            model: model.trim(),
            ...(agent.model?.connectionId ? { connectionId: agent.model.connectionId } : {}),
            ...(effort ? { effort } : {}),
          },
        },
      });
      toast('Model updated.', 'success');
      onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open busy={saving} onClose={onClose} title={`Switch model · ${agent.name}`}>
      <form onSubmit={save} className="space-y-4">
        <div>
          <Label htmlFor="qm-model">Model</Label>
          {models.length ? (
            <Select
              id="qm-model"
              value={model}
              onChange={(e) => {
                const nextId = e.target.value;
                setModel(nextId);
                const keep = effort && effortChoices(source, models.find((m) => m.id === nextId))?.levels.includes(effort);
                if (!keep) setEffort(undefined);
              }}
            >
              {!models.some((m) => m.id === model) && model && <option value={model}>{model}</option>}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {isEngine || m.name === m.id ? m.name : `${m.name} (${m.id})`}
                </option>
              ))}
            </Select>
          ) : (
            <Input id="qm-model" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model id" />
          )}
          {openAIFallback && <p className="mt-1.5 text-[12px] text-faint">Showing starter OpenAI models — sign in with ChatGPT or add an OpenAI API key to load your full list.</p>}
        </div>
        {efforts && (
          <div>
            <Label htmlFor="qm-effort">Effort</Label>
            <Select id="qm-effort" value={effort ?? ''} onChange={(e) => setEffort((e.target.value || undefined) as Effort | undefined)}>
              <option value="">{efforts.byDefault ? `Default (${EFFORT_LABEL[efforts.byDefault]})` : 'Default'}</option>
              {efforts.levels.map((lv) => (
                <option key={lv} value={lv}>
                  {EFFORT_LABEL[lv]}
                </option>
              ))}
            </Select>
          </div>
        )}
        <p className="text-[12.5px] text-faint">To change the provider or engine, open the Settings tab.</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saving} disabled={!model.trim()}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function AgentSettings({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const { id } = useParams<{ id: string }>();
  const { agentById } = useApp();
  const agent = agentById(id)!;
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [draft, setDraft] = useState<AgentDraft>(() => draftFromAgent(agent));
  const [saving, setSaving] = useState(false);
  // What the form was filled in from. When the agent is saved elsewhere meanwhile, only what's untouched here follows.
  const [base, setBase] = useState(draft);
  const now = draftFromAgent(agent);
  if (JSON.stringify(now) !== JSON.stringify(base)) {
    setBase(now);
    setDraft(rebaseDraft(draft, base, now));
  }
  const dirty = JSON.stringify(toPayload(draft)) !== JSON.stringify(toPayload(draftFromAgent(agent)));
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  return (
    <div className="mx-auto max-w-2xl">
      <AgentForm draft={draft} onChange={setDraft} selfId={agent.id} />
      <div className="sticky bottom-0 z-10 mt-10 flex items-center justify-between gap-2 border-t border-border bg-bg/95 py-4 backdrop-blur-md">
        <Button
          variant="ghost"
          className="text-danger"
          onClick={async () => {
            const ok = await confirm({ title: `Delete ${agent.name}?`, body: 'Its cloud computer and schedules are removed. Past tasks stay in your history.', confirmLabel: 'Delete agent', danger: true });
            if (!ok) return;
            try {
              await api(`/api/agents/${agent.id}`, { method: 'DELETE' });
              toast(`${agent.name} was deleted`, 'success');
              router.replace('/app/agents');
            } catch (e) {
              toast((e as Error).message, 'error');
            }
          }}
        >
          <Trash2 className="h-4 w-4" /> Delete agent
        </Button>
        <Button
          disabled={!dirty}
          loading={saving}
          onClick={async () => {
            setSaving(true);
            try {
              await api(`/api/agents/${agent.id}`, { method: 'PATCH', body: toPayload(draft) });
              toast('Saved', 'success');
            } catch (e) {
              toast((e as Error).message, 'error');
            } finally {
              setSaving(false);
            }
          }}
        >
          Save changes
        </Button>
      </div>
    </div>
  );
}

function MemoryTab({ agentId, agentName, userId }: { agentId: string; agentName: string; userId: string }) {
  const toast = useToast();
  const [importing, setImporting] = useState(false);
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [fact, setFact] = useState('');
  const [adding, setAdding] = useState(false);
  const mem = useLive<{ id: string; content: string; created_at: string }>({ table: 'agent_memories', eq: { agent_id: agentId, user_id: userId }, order: { column: 'created_at' } });
  const dialog = importing && <MemoryImport agentId={agentId} agentName={agentName} onClose={() => setImporting(false)} onSaved={() => mem.reload()} />;
  const addMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = fact.trim();
    if (!trimmed || adding) return;
    setAdding(true);
    try {
      const r = await api<{ added: number; skipped: number }>(`/api/agents/${agentId}/memories`, { body: { facts: [trimmed] } });
      setFact('');
      toast(r.added ? 'Memory saved.' : 'Already remembered.', r.added ? 'success' : undefined);
      mem.reload();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setAdding(false);
    }
  };
  const addBar = (
    <form onSubmit={addMemory} className="mb-4 flex flex-wrap gap-2">
      <Input
        value={fact}
        onChange={(e) => setFact(e.target.value)}
        maxLength={600}
        placeholder={`Add something ${agentName} should remember…`}
        aria-label="Add a memory"
        className="min-w-[200px] flex-1"
      />
      <Button type="submit" size="sm" loading={adding} disabled={!fact.trim()}>
        <Plus className="h-4 w-4" aria-hidden /> Add memory
      </Button>
      <Button type="button" variant="secondary" size="sm" onClick={() => setImporting(true)}>
        Import from another AI
      </Button>
    </form>
  );
  if (mem.loading) return <SkeletonList rows={3} avatar={false} />;
  if (!mem.rows.length)
    return (
      <>
        {addBar}
        <EmptyState
          icon={<Brain className="h-6 w-6" />}
          title="Nothing remembered yet"
          action={
            <Button variant="secondary" onClick={() => setImporting(true)}>
              Bring over what another AI knows
            </Button>
          }
        >
          As you work together, {agentName} saves lasting preferences and facts here. Already told ChatGPT, Claude or Gemini a lot about yourself? Bring it over, and check each memory first.
        </EmptyState>
        {dialog}
      </>
    );
  return (
    <>
      {addBar}
      {dialog}
      <ul className="divide-y divide-border rounded-2xl border border-border bg-surface shadow-card">
        {mem.rows.map((m) => (
          <li key={m.id} className="flex items-start gap-3 px-4 py-3">
            <Brain className="mt-0.5 h-4 w-4 shrink-0 text-faint" />
            <div className="min-w-0 flex-1">
              <p className="text-sm">{m.content}</p>
              <p className="mt-0.5 text-[12px] text-faint">{timeAgo(m.created_at)}</p>
            </div>
            <button
              type="button"
              disabled={forgetting === m.id}
              className="rounded-md p-1 text-faint hover:bg-bg-subtle hover:text-danger disabled:opacity-50"
              aria-label={`Forget: ${m.content.slice(0, 60)}`}
              onClick={async () => {
                if (forgetting) return;
                setForgetting(m.id);
                try {
                  await api(`/api/agents/${agentId}/memories/${m.id}`, { method: 'DELETE' });
                  toast('Forgotten', 'success');
                } catch (e) {
                  toast((e as Error).message, 'error');
                } finally {
                  setForgetting(null);
                  mem.reload();
                }
              }}
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function AgentSchedules({ agentId }: { agentId: string }) {
  const { userId } = useApp();
  const s = useLive<Schedule>({ table: 'schedules', eq: { agent_id: agentId, user_id: userId }, order: { column: 'next_run_at', ascending: true } });
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);
  if (s.loading) return <SkeletonList rows={2} avatar={false} />;
  return (
    <div className="space-y-3">
      {s.rows.map((x) => (
        <div key={x.id} className="flex items-center gap-3 rounded-2xl border border-border bg-surface px-4 py-3 shadow-card">
          <CalendarClock className="h-5 w-5 text-faint" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{x.name}</p>
            <p className="text-[12.5px] text-muted">
              {x.cron ? describeCronClient(x.cron) : 'Once'} · {x.enabled ? (x.next_run_at ? `${x.cron ? 'next ' : ''}${new Date(x.next_run_at).toLocaleString()}` : 'pending') : x.cron ? 'paused' : 'didn’t start'}
            </p>
          </div>
        </div>
      ))}
      <ButtonLink href={`/app/schedules?agent=${agentId}`} variant="secondary">
        <CalendarClock className="h-4 w-4" aria-hidden /> {s.rows.length ? 'Manage schedules' : 'Add a schedule'}
      </ButtonLink>
    </div>
  );
}

/** What the agent looks like right now: busy, waiting, or how its latest task went. */
function agentMood(sessions: Session[]): Mood {
  if (sessions.some((s) => s.status === 'running' || s.status === 'queued')) return 'working';
  if (sessions.some((s) => s.status === 'waiting')) return 'waiting';
  const latest = sessions[0];
  const recent = latest && Date.now() - new Date(latest.last_event_at).getTime() < 10 * 60_000;
  if (recent && latest.status === 'completed') return 'success';
  if (recent && latest.status === 'failed') return 'error';
  return 'idle';
}
