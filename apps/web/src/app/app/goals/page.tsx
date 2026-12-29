'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { CheckCircle2, MoreHorizontal, Pause, Pencil, Play, Plus, RotateCcw, Target, Trash2, X } from 'lucide-react';
import { Suspense, useState } from 'react';
import { AgentAvatar } from '@/components/agent-avatar';
import { useApp } from '@/components/app/provider';
import { Button, ButtonLink, Card, cx, Dialog, EmptyState, Input, Label, LoadFailed, Menu, PageHeader, Select, SkeletonList, Textarea, timeAgo, useConfirm, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import type { Goal } from '@/lib/client/types';

// Goals (as Muse has them): something the user is working towards with one agent. The agent breaks it into steps
// and keeps them current (task.update_goal), the user can tick them too, and the goal's task carries on every day or
// week (check-ins, the cron's `goals` stage). Each goal's conversation is an ordinary task.

const CHECK_IN_LABEL = { daily: 'Every day', weekly: 'Every week', none: 'Don’t check in' } as const;

export default function GoalsPage() {
  return (
    <Suspense fallback={<SkeletonList rows={3} avatar={false} />}>
      <Goals />
    </Suspense>
  );
}

function Goals() {
  const { userId, agents, agentsLoading } = useApp();
  const router = useRouter();
  const params = useSearchParams();
  // "Set a goal" from ⌘K or Home opens the form through ?new=1, which closing it drops.
  const [creatingHere, setCreating] = useState(false);
  const creating = creatingHere || params.get('new') === '1';
  const close = () => {
    setCreating(false);
    if (params.has('new')) router.replace('/app/goals');
  };
  const goals = useLive<Goal>({ table: 'goals', eq: { user_id: userId }, order: { column: 'created_at', ascending: false }, realtimeFilter: { column: 'user_id', value: userId } });

  const open = goals.rows.filter((g) => g.status !== 'done');
  const done = goals.rows.filter((g) => g.status === 'done');
  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Goals"
        subtitle="Something you’re working towards. An agent breaks it into steps, keeps them up to date and checks in with you."
        actions={
          agents.length > 0 && (
            <Button onClick={() => setCreating(true)}>
              <Target className="h-4 w-4" /> New goal
            </Button>
          )
        }
      />
      {goals.loading && !goals.rows.length ? (
        <SkeletonList rows={3} avatar={false} />
      ) : goals.error && !goals.rows.length ? (
        <LoadFailed what="your goals" retry={goals.reload} />
      ) : !goals.rows.length ? (
        <EmptyState
          icon={<Target className="h-6 w-6" />}
          title="No goals yet"
          action={
            agents.length ? (
              <Button onClick={() => setCreating(true)}>Set a goal</Button>
            ) : (
              <ButtonLink href="/app/agents" variant="secondary">
                Create an agent first
              </ButtonLink>
            )
          }
        >
          Saving for something, training for an event, shipping a project, learning something new: say what you’re after, and an agent plans the steps with you.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {open.map((g) => (
            <GoalCard key={g.id} goal={g} reload={goals.reload} />
          ))}
          {done.length > 0 && (
            <details className="group pt-2">
              <summary className="cursor-pointer list-none text-sm font-medium text-muted hover:text-text">
                Done <span className="text-faint tabular-nums">{done.length}</span>
              </summary>
              <div className="mt-3 space-y-4">
                {done.map((g) => (
                  <GoalCard key={g.id} goal={g} reload={goals.reload} />
                ))}
              </div>
            </details>
          )}
        </div>
      )}
      {creating && !agentsLoading && (
        <NewGoal
          onClose={close}
          onCreated={(sessionId) => {
            setCreating(false);
            router.push(`/app/s/${sessionId}`);
          }}
        />
      )}
    </div>
  );
}

function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function GoalCard({ goal: g, reload }: { goal: Goal; reload: () => void }) {
  const { agentById } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  // Ticks show at once and stay until the live row catches up (or go back if saving fails).
  const stepsSig = JSON.stringify(g.steps);
  const [optimistic, setOptimistic] = useState<{ base: string; steps: Goal['steps'] } | null>(null);
  if (optimistic && optimistic.base !== stepsSig) setOptimistic(null);
  const shown = optimistic ? optimistic.steps : g.steps;
  const agent = agentById(g.agent_id);
  const doneCount = shown.filter((s) => s.done).length;

  const patch = async (body: Record<string, unknown>, what: string) => {
    if (busy) return false;
    setBusy(what);
    try {
      await api(`/api/goals/${g.id}`, { method: 'PATCH', body });
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    } finally {
      setBusy(null);
    }
  };
  const tick = async (i: number) => {
    const next = shown.map((s, j) => (j === i ? { ...s, done: !s.done } : s));
    setOptimistic({ base: stepsSig, steps: next });
    const ok = await patch({ steps: next }, 'steps');
    if (!ok) {
      setOptimistic(null);
      reload();
    }
  };
  const checkIn = async () => {
    setBusy('check-in');
    try {
      await api(`/api/goals/${g.id}/check-in`, { method: 'POST' });
      toast(`${agent?.name ?? 'The agent'} is checking in on it now.`, 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className={cx('p-5', g.status !== 'active' && 'opacity-80')}>
      <div className="flex items-start gap-3">
        {agent && <AgentAvatar icon={agent.icon} color={agent.color} size={32} still seed={agent.id} />}
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold break-words">{g.title}</h2>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {agent?.name ?? 'A removed agent'}
            {g.status === 'done' ? ' · Done' : g.status === 'paused' ? ' · Paused' : g.check_in === 'none' ? ' · No check-ins' : g.next_check_in ? ` · Checks in ${when(g.next_check_in)}` : ''}
          </p>
        </div>
        <Menu
          trigger={(p) => (
            <button type="button" {...p} disabled={!!busy} className="rounded-lg p-1.5 text-muted transition-colors hover:bg-bg-subtle hover:text-text disabled:opacity-50" aria-label={`More for ${g.title}`}>
              <MoreHorizontal className="h-5 w-5" aria-hidden />
            </button>
          )}
          items={[
            { label: 'Edit goal', icon: Pencil, onSelect: () => setEditing(true) },
            ...(g.status === 'done'
              ? [{ label: 'Reopen', icon: RotateCcw, onSelect: () => void patch({ status: 'active' }, 'status') }]
              : [
                  ...(g.status === 'paused'
                    ? [{ label: 'Resume check-ins', icon: Play, onSelect: () => void patch({ status: 'active' }, 'status') }]
                    : g.check_in !== 'none'
                      ? [{ label: 'Pause check-ins', icon: Pause, onSelect: () => void patch({ status: 'paused' }, 'status') }]
                      : []),
                  { label: 'Mark done', icon: CheckCircle2, onSelect: () => void patch({ status: 'done' }, 'status') },
                ]),
            {
              label: 'Delete goal',
              icon: Trash2,
              danger: true,
              onSelect: async () => {
                if (busy) return;
                const ok = await confirm({ title: `Delete “${g.title}”?`, body: 'The goal goes; its conversation stays with your tasks.', confirmLabel: 'Delete', danger: true });
                if (!ok) return;
                setBusy('delete');
                try {
                  await api(`/api/goals/${g.id}`, { method: 'DELETE' });
                  reload();
                } catch (e) {
                  toast((e as Error).message, 'error');
                } finally {
                  setBusy(null);
                }
              },
            },
          ]}
        />
      </div>

      {shown.length > 0 ? (
        <>
          <div className="mt-4 flex items-center gap-3">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-bg-subtle" role="meter" aria-valuemin={0} aria-valuemax={shown.length} aria-valuenow={doneCount} aria-label={`${doneCount} of ${shown.length} steps done`}>
              <div className="h-full rounded-full bg-text transition-[width] duration-300" style={{ width: `${(doneCount / shown.length) * 100}%` }} />
            </div>
            <span className="text-[12.5px] text-muted tabular-nums">
              {doneCount} of {shown.length}
            </span>
          </div>
          <ul className="mt-3 space-y-1">
            {shown.map((s, i) => (
              <li key={i}>
                <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-1.5 py-1 hover:bg-bg-subtle">
                  <input type="checkbox" checked={s.done} onChange={() => void tick(i)} disabled={busy === 'steps'} className="mt-0.5 h-4 w-4 accent-[var(--color-text)]" />
                  <span className={cx('text-sm', s.done && 'text-faint line-through')}>{s.text}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="mt-4 text-sm text-muted">{g.session_id ? `${agent?.name ?? 'The agent'} is working out the steps.` : 'No steps yet.'}</p>
      )}

      {g.note && <p className="mt-3 rounded-xl bg-bg-subtle px-3 py-2 text-[13px] text-muted">{g.note}</p>}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {g.session_id && (
          <ButtonLink href={`/app/s/${g.session_id}`} size="sm" variant="secondary">
            Open conversation
          </ButtonLink>
        )}
        {g.status !== 'done' && g.session_id && (
          <Button size="sm" variant="ghost" onClick={checkIn} loading={busy === 'check-in'} disabled={!!busy}>
            Check in now
          </Button>
        )}
        {g.status !== 'done' && (
          <div className="ml-auto flex items-center gap-2 text-[13px] text-muted">
            <span aria-hidden className="shrink-0 whitespace-nowrap">
              Checks in
            </span>
            <Select value={g.check_in} onChange={(e) => void patch({ checkIn: e.target.value }, 'check')} disabled={!!busy} aria-label="How often to check in" className="h-8! w-36 text-[13px]">
              {(['weekly', 'daily', 'none'] as const).map((c) => (
                <option key={c} value={c}>
                  {CHECK_IN_LABEL[c]}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>
      {g.last_check_in && <p className="mt-2 text-[12px] text-faint">Last check-in {timeAgo(g.last_check_in)}</p>}
      {editing && <EditGoalDialog goal={g} onClose={() => setEditing(false)} onSaved={reload} />}
    </Card>
  );
}

function EditGoalDialog({ goal, onClose, onSaved }: { goal: Goal; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState(goal.title);
  const [details, setDetails] = useState(goal.details ?? '');
  const [opened] = useState(() => goal.steps);
  const [steps, setSteps] = useState<{ text: string; done: boolean }[]>(() => goal.steps.map((s) => ({ ...s })));
  const [newStep, setNewStep] = useState('');
  const [saving, setSaving] = useState(false);

  const addStep = () => {
    const t = newStep.trim();
    if (!t || steps.length >= 30) return;
    setSteps((cur) => [...cur, { text: t.slice(0, 400), done: false }]);
    setNewStep('');
  };

  const save = async () => {
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      // A step still in the box counts too.
      const pending = steps.length < 30 && newStep.trim() ? [{ text: newStep.trim().slice(0, 400), done: false }] : [];
      const cleaned = [...steps.map((s) => ({ text: s.text.trim(), done: s.done })), ...pending].filter((s) => s.text);
      // Only when they were changed here: the agent may have moved on with the steps since this opened.
      const changed = JSON.stringify(cleaned) !== JSON.stringify(opened.map((s) => ({ text: s.text, done: s.done })));
      await api(`/api/goals/${goal.id}`, { method: 'PATCH', body: { title: title.trim(), details, ...(changed ? { steps: cleaned } : {}) } });
      toast('Goal updated.', 'success');
      onSaved();
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      busy={saving}
      onClose={onClose}
      title="Edit goal"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving} disabled={!title.trim()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label htmlFor="eg-title">Title</Label>
          <Input id="eg-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
        </div>
        <div>
          <Label htmlFor="eg-details">Details</Label>
          <Textarea id="eg-details" value={details} onChange={(e) => setDetails(e.target.value)} maxLength={4000} rows={3} />
        </div>
        <div>
          <Label>Steps ({steps.length}/30)</Label>
          <ul className="space-y-1.5">
            {steps.map((s, i) => (
              <li key={i} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={s.done}
                  onChange={(e) => setSteps((cur) => cur.map((x, j) => (j === i ? { ...x, done: e.target.checked } : x)))}
                  aria-label={`Mark step ${i + 1} done`}
                  className="h-4 w-4 accent-[var(--color-text)]"
                />
                <Input
                  value={s.text}
                  onChange={(e) => setSteps((cur) => cur.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                  maxLength={400}
                  className="h-8 text-[13px]"
                />
                <button
                  type="button"
                  onClick={() => setSteps((cur) => cur.filter((_, j) => j !== i))}
                  aria-label={`Remove step ${i + 1}`}
                  className="rounded p-1 text-faint hover:bg-bg-subtle hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          {steps.length < 30 && (
            <div className="mt-2 flex gap-2">
              <Input
                value={newStep}
                onChange={(e) => setNewStep(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addStep();
                  }
                }}
                maxLength={400}
                placeholder="Add a step…"
                className="h-8 text-[13px]"
              />
              <Button type="button" size="sm" variant="secondary" disabled={!newStep.trim()} onClick={addStep}>
                <Plus className="h-3.5 w-3.5" aria-hidden /> Add
              </Button>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function NewGoal({ onClose, onCreated }: { onClose: () => void; onCreated: (sessionId: string) => void }) {
  const { agents } = useApp();
  const toast = useToast();
  const live = agents.filter((a) => !a.archived_at);
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  // The one picked, else the most recently active (worked out each time: the form can open before agents load).
  const [picked, setAgentId] = useState('');
  const agentId = (picked && live.some((a) => a.id === picked) ? picked : [...live].sort((a, b) => String(b.last_active_at ?? b.created_at).localeCompare(String(a.last_active_at ?? a.created_at)))[0]?.id) ?? '';
  const [checkIn, setCheckIn] = useState<'weekly' | 'daily' | 'none'>('weekly');
  const [saving, setSaving] = useState(false);

  const create = async () => {
    setSaving(true);
    try {
      const r = await api<{ goalId: string; sessionId: string }>('/api/goals', { body: { agentId, title, details, checkIn } });
      toast('Goal set. Its first steps are on the way.', 'success');
      onCreated(r.sessionId);
    } catch (e) {
      toast((e as Error).message, 'error');
      setSaving(false);
    }
  };

  if (!live.length)
    return (
      <Dialog
        open
        onClose={onClose}
        title="New goal"
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <ButtonLink href="/app/agents/new">Create an agent</ButtonLink>
          </>
        }
      >
        <p className="text-sm text-muted">Create an agent first, then set a goal for it to work on with you.</p>
      </Dialog>
    );

  return (
    <Dialog
      open
      onClose={onClose}
      busy={saving}
      title="New goal"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={create} loading={saving} disabled={!title.trim() || !agentId}>
            Set goal
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim() && agentId) void create();
        }}
      >
        <div>
          <Label htmlFor="goal-title">What’s the goal?</Label>
          <Input id="goal-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="Run a 10k by March" autoFocus />
        </div>
        <div>
          <Label htmlFor="goal-details">What you’re after (optional)</Label>
          <Textarea id="goal-details" value={details} onChange={(e) => setDetails(e.target.value)} maxLength={4000} rows={3} placeholder="Where you are now, what would count as done, anything that gets in the way." />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor="goal-agent">Agent</Label>
            <Select id="goal-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              {live.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="goal-check-in">Check in</Label>
            <Select id="goal-check-in" value={checkIn} onChange={(e) => setCheckIn(e.target.value as typeof checkIn)}>
              {(['weekly', 'daily', 'none'] as const).map((c) => (
                <option key={c} value={c}>
                  {CHECK_IN_LABEL[c]}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
