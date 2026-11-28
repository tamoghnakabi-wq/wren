'use client';

import { useState } from 'react';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import { AgentAvatar } from '../agent-avatar';
import { Button, Skeleton, timeAgo, useToast } from '../ui';
import { CodeText } from './code-text';
import { useApp } from './provider';

// Settings → Permissions: every action the user chose to always allow from an approval card (approval_rules), with
// the agent, how often it was used, and Remove. Agents ask again about anything else, and always about anything
// critical or a task for later.

interface Rule {
  id: string;
  agent_id: string;
  tool: string;
  label: string;
  uses: number;
  last_used_at: string | null;
  created_at: string;
}

type SectionComp = (p: { id?: string; title: string; subtitle?: string; children: React.ReactNode }) => React.ReactNode;

export function PermissionsSettings({ section: Section }: { section: SectionComp }) {
  const { userId, agentById } = useApp();
  const toast = useToast();
  const [removing, setRemoving] = useState<string | null>(null);
  const rules = useLive<Rule>({ table: 'approval_rules', eq: { user_id: userId }, order: { column: 'created_at', ascending: false }, realtimeFilter: { column: 'user_id', value: userId } });
  return (
    <Section id="permissions" title="Permissions" subtitle="What you chose to always allow from an approval card. Agents still ask about everything else, and always about anything critical.">
      {rules.loading && !rules.rows.length ? (
        <div className="space-y-2 px-4 py-3.5">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : !rules.rows.length ? (
        <p className="px-4 py-3.5 text-[13px] text-muted">Nothing yet. When an agent asks before doing something, “Always allow” on the card saves it here.</p>
      ) : (
        rules.rows.map((r) => {
          const agent = agentById(r.agent_id);
          return (
            <div key={r.id} className="flex items-center gap-3 px-4 py-3">
              {agent && <AgentAvatar icon={agent.icon} color={agent.color} size={22} still seed={agent.id} />}
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium break-words">
                  <CodeText text={r.label} />
                </p>
                <p className="mt-0.5 text-[12.5px] text-muted">
                  {agent?.name ?? 'A removed agent'} · {r.uses ? `used ${r.uses} time${r.uses === 1 ? '' : 's'}, last ${timeAgo(r.last_used_at)}` : `added ${timeAgo(r.created_at)}, not used yet`}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                loading={removing === r.id}
                disabled={!!removing}
                onClick={async () => {
                  setRemoving(r.id);
                  try {
                    await api(`/api/approval-rules/${r.id}`, { method: 'DELETE' });
                    toast(`${agent?.name ?? 'The agent'} will ask again next time.`, 'success');
                    rules.reload();
                  } catch (e) {
                    toast((e as Error).message, 'error');
                  } finally {
                    setRemoving(null);
                  }
                }}
              >
                Remove
              </Button>
            </div>
          );
        })
      )}
    </Section>
  );
}
