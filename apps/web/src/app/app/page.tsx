'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowRight, Check, KeyRound, Laptop, Sparkles, Sunrise, UserPlus, X } from 'lucide-react';
import { Suspense, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ApprovalCard } from '@/components/app/approval-card';
import { Composer } from '@/components/app/composer';
import { FILL_EVENT, HOME_BOX, toBox } from '@/components/app/composer-events';
import { useApp } from '@/components/app/provider';
import { SessionList } from '@/components/app/session-list';
import { Card, cx, Skeleton, SkeletonList, LoadFailed } from '@/components/ui';
import { onAuthReset, useLive } from '@/lib/client/live';
import { useStageLight } from '@/lib/client/stage-light';
import { unsentFor } from '@/lib/client/unsent';
import type { Agent, Connection } from '@/lib/client/types';
import { GUEST_SIGNUP } from '@/lib/next-path';
import { TEMPLATES } from '@/lib/client/templates';
import { suggestionsFor } from '@/lib/client/suggestions';
import { AgentAvatar } from '@/components/agent-avatar';

export default function HomePage() {
  return (
    <Suspense fallback={<HomeSkeleton />}>
      <Home />
    </Suspense>
  );
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

function Home() {
  const { agents, agentsLoading, agentsFailed, reloadAgents, approvals, active, recent, recentLoading, recentFailed, reloadRecent, profile, userId, devices, flags, guest, notifications } = useApp();
  // The morning summary, until it's opened.
  const digest = notifications.find((n) => n.kind === 'digest' && !n.read_at);
  const router = useRouter();
  const params = useSearchParams();
  const [picked, setAgent] = useState(() => (params.get('agent') ? undefined : unsentFor('new')?.agentId));
  // "New task with …" names an agent: it goes before one picked here earlier. A link's marks (`compose`, `prompt`)
  // are taken off the address once used, so the same one works again.
  const compose = params.get('compose') === '1';
  const [composing, setComposing] = useState({ on: compose, times: compose ? 1 : 0 });
  if (compose !== composing.on) {
    setComposing({ on: compose, times: composing.times + (compose ? 1 : 0) });
    if (compose && params.get('agent')) setAgent(undefined);
  }
  const connections = useLive<Connection>({ table: 'connections', eq: { user_id: userId } });

  // The agent you picked, else the one named in the URL (by id or name), else the most recently active one.
  const fallback = useMemo(() => {
    const pref = params.get('agent')?.trim().toLowerCase();
    const byLast = [...agents].sort((a, b) => String(b.last_active_at ?? b.created_at).localeCompare(String(a.last_active_at ?? a.created_at)));
    return pref ? agents.find((a) => a.id === pref) ?? agents.find((a) => a.name.trim().toLowerCase() === pref) : byLast[0];
  }, [agents, params]);
  // A prompt link (`/app?prompt=…&agent=…`) fills in a draft; it never runs on its own. Read once per link
  // (including when already on /app), then dropped from the address so reload/back doesn't bring it back.
  const promptParam = params.get('prompt');
  const [linked, setLinked] = useState<{ key: number; param: string | null; text?: string }>(() => ({
    key: 0,
    param: promptParam,
    text: promptParam ?? undefined,
  }));
  if (promptParam !== linked.param) {
    setLinked(promptParam !== null ? { key: linked.key + 1, param: promptParam, text: promptParam } : { ...linked, param: null });
    if (promptParam !== null && params.get('agent')) setAgent(undefined);
  }
  useEffect(() => {
    if (promptParam === null && !compose) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('prompt');
    url.searchParams.delete('compose');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash); // null: Next follows along
  }, [promptParam, compose]);
  // A removed recipient needs an explicit replacement, even if another agent is available.
  const agent = picked ? agents.find((a) => a.id === picked) : fallback;
  useStageLight(agent?.color);
  // What the agent you're writing to is doing: its face says it here too.
  const mine = active.filter((s) => s.agent_id === agent?.id && !s.archived_at);
  const mood = mine.some((s) => s.status === 'waiting') ? 'waiting' : mine.some((s) => s.status === 'running') ? 'working' : 'idle';

  const name = profile?.display_name?.split(' ')[0];
  const waitingNoApproval = active.filter((s) => s.status === 'waiting' && !approvals.some((a) => a.session_id === s.id));
  const needsYou = approvals.length > 0 || waitingNoApproval.length > 0;
  const hasModel = connections.rows.some((c) => c.kind === 'model') || devices.length > 0 || agents.some((a) => (a.model?.source as string) === 'test' || (a.model?.source === 'platform' && flags.platform));

  if (agentsLoading) return <HomeSkeleton />;
  if (agentsFailed) return <LoadFailed what="your agents" retry={reloadAgents} />;

  return (
    <div className="mx-auto max-w-3xl space-y-10">
      <section className="pt-2 text-center lg:pt-[7vh]">
        {agent && (
          <span key={agent.id} className="home-face inline-block">
            <AgentAvatar icon={agent.icon} color={agent.color} size={92} mood={mood} seed={agent.id} title={agent.name} />
          </span>
        )}
        <h1 className="mt-3 font-display text-[40px] leading-[0.95] font-bold sm:text-[54px]">
          {greeting()}
          {name ? `, ${name}` : ''}.
        </h1>
        <p className="mt-2.5 text-[15px] text-muted">{agent ? `Give ${agent.name} a task. It keeps working while you’re away.` : agents.length ? 'Choose another agent to send your task.' : 'Create your first agent to get started.'}</p>
        {digest && (
          <Link href="/app/summary" className="mt-6 flex items-center gap-3 rounded-2xl border border-border bg-surface px-4 py-3 text-left shadow-card transition-colors hover:border-border-strong">
            <Sunrise className="h-5 w-5 shrink-0 text-warning" aria-hidden />
            <span className="min-w-0 flex-1 text-sm">
              <span className="font-semibold">{digest.title}</span> <span className="text-muted">{digest.body}</span>
            </span>
            <ArrowRight className="h-4 w-4 shrink-0 text-faint" aria-hidden />
          </Link>
        )}
        <div className="mt-7 text-left">
          {agents.length ? (
            <>
              <Composer key={linked.key} agent={agent} selectedAgentId={picked ?? params.get('agent') ?? undefined} onAgentChange={setAgent} autoFocus={composing.times > 0 || !!linked.text} focusKey={composing.times} initialText={linked.text} onSent={(r) => router.push(r.compareId ? `/app/compare/${r.compareId}` : `/app/s/${r.sessionId}`)} />
              {/* Something waiting for you goes before ideas for more. */}
              {agent && hasModel && !needsYou && <Suggestions agent={agent} github={connections.rows.some((c) => c.provider === 'github')} />}
            </>
          ) : (
            <StarterTemplates />
          )}
        </div>
      </section>

      {agents.length > 0 && !hasModel && !connections.loading && !connections.error && (
        <SetupChecklist hasModel={hasModel} hasDevice={devices.length > 0} guest={guest} />
      )}

      {needsYou && (
        <section>
          <SectionTitle>Needs you</SectionTitle>
          <div className="space-y-3">
            {approvals.slice(0, 5).map((a) => (
              <ApprovalCard key={a.id} approval={a} />
            ))}
            {waitingNoApproval.length > 0 && <SessionList sessions={waitingNoApproval} />}
          </div>
        </section>
      )}

      {/* The sidebar lists these two when it's there and open. */}
      {active.filter((s) => s.status !== 'waiting').length > 0 && (
        <section className={WITHOUT_SIDEBAR}>
          <SectionTitle>In progress</SectionTitle>
          <SessionList sessions={active.filter((s) => s.status !== 'waiting')} />
        </section>
      )}

      {agents.length > 0 && (
        <section className={WITHOUT_SIDEBAR}>
          <SectionTitle action={<Link href="/app/tasks" className="text-[13px] text-muted hover:text-text">All tasks</Link>}>Recent tasks</SectionTitle>
          {recentLoading ? (
            <SkeletonList rows={5} />
          ) : recentFailed ? (
            <LoadFailed what="your recent tasks" retry={reloadRecent} />
          ) : (
            <SessionList
              sessions={recent.filter((s) => !['queued', 'running', 'waiting', 'paused'].includes(s.status)).slice(0, 12)}
              empty={<p className="rounded-2xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">Finished tasks will show up here.</p>}
            />
          )}
        </section>
      )}
    </div>
  );
}

/** Shown on a phone, or while the sidebar is a rail. */
const WITHOUT_SIDEBAR = "lg:hidden lg:[:root[data-sidebar='collapsed']_&]:block";

const HIDE_KEY = 'wren-hide-suggestions';
const hideListeners = new Set<() => void>();
const subscribeHide = (cb: () => void) => {
  hideListeners.add(cb);
  return () => hideListeners.delete(cb);
};
let hiddenHere = false;
let resetHideWired = false;
const readHidden = () => {
  try {
    return hiddenHere || localStorage.getItem(HIDE_KEY) === '1';
  } catch {
    return hiddenHere;
  }
};

/** Suggested tasks under the message box (as Muse's Ideas): a tap fills the box or opens the page; hidden for good with ×. */
function Suggestions({ agent, github }: { agent: Agent; github: boolean }) {
  const { userId } = useApp();
  const router = useRouter();
  useEffect(() => {
    if (resetHideWired) return;
    resetHideWired = true;
    onAuthReset(() => {
      hiddenHere = false;
      hideListeners.forEach((l) => l());
    });
  }, []);
  const hidden = useSyncExternalStore(subscribeHide, readHidden, () => true);
  const mounted = useSyncExternalStore(subscribeHide, () => true, () => false);
  const memories = useLive<{ id: string }>({ table: 'agent_memories', select: 'id', eq: { agent_id: agent.id, user_id: userId }, limit: 1, realtimeFilter: { column: 'agent_id', value: agent.id }, enabled: !hidden });
  const goals = useLive<{ id: string }>({ table: 'goals', select: 'id', eq: { user_id: userId }, limit: 1, enabled: !hidden });
  if (!mounted) return null;
  if (hidden) {
    return (
      <div className="mt-2.5 flex justify-center">
        <button
          type="button"
          onClick={() => {
            hiddenHere = false;
            try {
              localStorage.removeItem(HIDE_KEY);
            } catch {}
            hideListeners.forEach((l) => l());
          }}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] text-faint transition-colors hover:bg-surface hover:text-muted"
        >
          <Sparkles className="h-3 w-3" aria-hidden /> Show suggestions
        </button>
      </div>
    );
  }
  if (memories.loading || goals.loading) return null;
  const list = suggestionsFor({
    agentId: agent.id,
    agentName: agent.name,
    onComputer: agent.runtime === 'desktop',
    github: github && agent.tools?.github !== false,
    web: agent.tools?.web !== false,
    remembers: memories.rows.length > 0,
    hasGoal: goals.rows.length > 0,
  });
  if (!list.length) return null;
  return (
    <div className="-mx-4 mt-3.5 flex items-center gap-2 overflow-x-auto px-4 scrollbar-none sm:mx-0 sm:flex-wrap sm:justify-center sm:overflow-visible sm:px-0" role="group" aria-label="Suggested tasks">
      {list.map((sg) => (
        <button
          key={sg.id}
          type="button"
          onClick={() => (sg.href ? router.push(sg.href) : sg.text && toBox(FILL_EVENT, HOME_BOX, sg.text))}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-[13px] whitespace-nowrap text-muted transition-colors hover:border-border-strong hover:text-text"
        >
          <Sparkles className="h-3.5 w-3.5 text-faint" aria-hidden />
          {sg.label}
        </button>
      ))}
      <button
        type="button"
        aria-label="Hide suggestions"
        title="Hide suggestions"
        onClick={() => {
          hiddenHere = true;
          try {
            localStorage.setItem(HIDE_KEY, '1');
          } catch {
            /* hidden for this visit only */
          }
          hideListeners.forEach((l) => l());
        }}
        className="shrink-0 rounded-full p-1.5 text-faint transition-colors hover:bg-surface hover:text-text"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** Same shape as the page, so nothing jumps when it loads. */
function HomeSkeleton() {
  return (
    <div className="mx-auto max-w-3xl space-y-10" aria-busy="true">
      <section className="flex flex-col items-center pt-2 lg:pt-[7vh]">
        <Skeleton className="h-[92px] w-[92px] rounded-full" />
        <Skeleton className="mt-3 h-10 w-80 max-w-full sm:h-[51px]" />
        <Skeleton className="mt-3 h-4 w-72 max-w-full" />
        <Skeleton className="mt-7 h-[118px] w-full rounded-[22px]" />
      </section>
    </div>
  );
}

function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h2 className="font-display text-[22px] leading-none font-bold">{children}</h2>
      {action}
    </div>
  );
}

function SetupChecklist({ hasModel, hasDevice, guest }: { hasModel: boolean; hasDevice: boolean; guest: boolean }) {
  const install = { done: hasDevice, icon: Laptop, title: 'Install Wren on your Mac or PC', body: 'Lets agents work on your own computer and use your subscriptions.', href: '/download' };
  const items = guest
    ? [
        { done: false, icon: UserPlus, title: 'Create an account', body: 'Adds cloud computers your agents can work on. What you’ve set up here stays.', href: GUEST_SIGNUP },
        { ...install, title: 'Or use the Mac or Windows app', body: 'It needs no account either, and works with the AI plans you already have. It starts fresh: what you’ve made in this browser stays here.' },
      ]
    : [
    { done: hasModel, icon: KeyRound, title: 'Choose how your agents think', body: 'Use your ChatGPT, Claude, Codex, Grok, OpenCode or local models on your computer, or add an API key for cloud agents.', href: '/app/connections' },
    install,
  ];
  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold">{guest ? 'Give your agents a computer' : 'Finish setting up'}</h2>
      <ul className="mt-3 space-y-2">
        {items.map((i) => (
          <li key={i.title}>
            <Link href={i.href} className="flex items-center gap-3 rounded-xl p-2 hover:bg-bg-subtle">
              <span className={cx('flex h-9 w-9 items-center justify-center rounded-xl', i.done ? 'bg-success-soft text-success' : 'bg-bg-subtle text-muted')}>{i.done ? <Check className="h-4.5 w-4.5" /> : <i.icon className="h-4.5 w-4.5" />}</span>
              <span className="min-w-0 flex-1">
                <span className={cx('block text-sm font-medium', i.done && 'text-muted line-through')}>{i.title}</span>
                <span className="block text-[13px] text-muted">{i.body}</span>
              </span>
              <ArrowRight className="h-4 w-4 text-faint" />
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function StarterTemplates() {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {TEMPLATES.map((t) => (
        <Link key={t.id} href={`/app/agents/new?template=${t.id}`} className="group flex items-start gap-3 rounded-2xl border border-border bg-surface p-4 shadow-card transition hover:border-border-strong hover:shadow-pop">
          <AgentAvatar icon={t.icon} color={t.color} size={40} />
          <span className="min-w-0">
            <span className="block font-semibold">{t.name}</span>
            <span className="mt-0.5 block text-[13px] text-muted">{t.tagline}</span>
          </span>
        </Link>
      ))}
      <Link href="/app/agents/new" className="flex items-center gap-3 rounded-2xl border border-dashed border-border-strong p-4 text-muted transition hover:bg-surface hover:text-text">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-bg-subtle">
          <Sparkles className="h-5 w-5" />
        </span>
        <span className="font-medium">Start from scratch</span>
      </Link>
    </div>
  );
}
