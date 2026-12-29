'use client';

import Link from 'next/link';
import { Cloud, Laptop, MessageSquarePlus, Plus } from 'lucide-react';
import { AgentAvatar } from '@/components/agent-avatar';
import { AgentCharacter } from '@/components/agent-character';
import { useApp } from '@/components/app/provider';
import { ButtonLink, EmptyState, PageHeader, Skeleton, timeAgo, LoadFailed } from '@/components/ui';
import { modelLabel } from '@/lib/client/sources';

export default function AgentsPage() {
  const { agents, agentsLoading, agentsFailed, reloadAgents, active, approvals, devices } = useApp();
  const asked = new Set(approvals.map((a) => a.session_id));
  return (
    <div>
      <PageHeader
        title="Agents"
        subtitle="Your team of persistent agents. Each one remembers, has its own computer, and can work on its own."
        actions={
          <ButtonLink href="/app/agents/new">
            <Plus className="h-4 w-4" aria-hidden /> New agent
          </ButtonLink>
        }
      />
      {agentsLoading && !agents.length ? (
        <div className="grid gap-3 wide:grid-cols-2 roomy:grid-cols-3" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-36 rounded-2xl" />
          ))}
        </div>
      ) : agentsFailed ? (
        <LoadFailed what="your agents" retry={reloadAgents} />
      ) : !agents.length ? (
        <EmptyState
          art={
            <span className="flex items-end">
              <AgentCharacter character="kit" color="blue" size={52} seed="e1" />
              <AgentCharacter character="pip" color="orange" size={68} mood="hello" seed="e2" className="-mx-1" />
              <AgentCharacter character="sprout" color="teal" size={52} seed="e3" />
            </span>
          }
          title="No agents yet"
          action={<ButtonLink href="/app/agents/new">Create an agent</ButtonLink>}
        >
          Create an agent, give it a name and instructions, and hand it real work.
        </EmptyState>
      ) : (
        <div className="grid gap-3 wide:grid-cols-2 roomy:grid-cols-3">
          {agents.map((a) => {
            const sessions = active.filter((s) => s.agent_id === a.id && !s.archived_at && s.status !== 'paused');
            const live = sessions.some((s) => s.status === 'waiting' || asked.has(s.id)) ? 'waiting' : sessions.some((s) => s.status === 'running' || s.status === 'queued') ? 'running' : null;
            const dev = devices.find((d) => d.id === a.device_id);
            return (
              <div
                key={a.id}
                className="group relative flex flex-col rounded-2xl border border-border bg-surface p-4 shadow-card transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:border-border-strong hover:shadow-pop motion-reduce:hover:translate-y-0"
              >
                <div className="flex items-start gap-3">
                  <AgentAvatar icon={a.icon} color={a.color} size={44} live={live} seed={a.id} />
                  <div className="min-w-0 flex-1">
                    <Link href={`/app/agents/${a.id}`} className="block truncate font-semibold after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-[var(--focus)]">
                      {a.name}
                    </Link>
                    <p className="mt-0.5 truncate text-[12.5px] text-muted">{modelLabel(a.model?.source, a.model?.model)}</p>
                  </div>
                  <Link
                    href={`/app?compose=1&agent=${a.id}`}
                    title={`New task with ${a.name}`}
                    aria-label={`New task with ${a.name}`}
                    className="relative z-10 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-faint transition-colors hover:border-border hover:bg-bg-subtle hover:text-text"
                  >
                    <MessageSquarePlus className="h-4 w-4" aria-hidden />
                  </Link>
                </div>
                <p className="mt-3 line-clamp-2 text-[13px] text-muted">{a.instructions || 'No instructions yet.'}</p>
                {/* Pinned to the bottom so footers line up across a row. */}
                <div className="mt-auto flex items-center gap-2 pt-3 text-[12px] whitespace-nowrap text-faint">
                  {a.runtime === 'cloud' ? <Cloud className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <Laptop className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                  <span className="min-w-0 truncate">{a.runtime === 'cloud' ? 'Cloud computer' : dev?.name ?? 'Your computer'}</span>
                  <span className="ml-auto shrink-0">
                    {live === 'running' ? (
                      <span className="inline-flex items-center gap-1.5 font-medium text-success">
                        <span className="h-1.5 w-1.5 rounded-full bg-success animate-wren-pulse" aria-hidden />
                        Working
                      </span>
                    ) : live === 'waiting' ? (
                      <span className="inline-flex items-center gap-1.5 font-medium text-warning">
                        <span className="h-1.5 w-1.5 rounded-full bg-lamp animate-wren-pulse" aria-hidden />
                        Needs you
                      </span>
                    ) : a.last_active_at ? (
                      `Active ${timeAgo(a.last_active_at)}`
                    ) : (
                      'Not used yet'
                    )}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
