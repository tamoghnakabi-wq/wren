'use client';

import Link from 'next/link';
import { Check, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '@/lib/client/api';
import { argsShown } from '@/lib/client/arg-rows';
import { desktop } from '@/lib/client/desktop';
import type { Approval } from '@/lib/client/types';
import { AgentAvatar } from '../agent-avatar';
import { Button, cx, Input, timeAgo, useConfirm, useToast } from '../ui';
import { approvalRule, otherArgs } from '@wren/core/rules';
import { ArgRows } from './arg-rows';
import { useApp } from './provider';
import { CodeText } from '@/components/app/code-text';

const RISK = {
  low: { label: 'Low risk', cls: 'text-muted' },
  medium: { label: 'Medium risk', cls: 'text-info' },
  high: { label: 'High risk', cls: 'text-warning' },
  critical: { label: 'Critical', cls: 'text-danger' },
} as const;

function preview(tool: string, args: Record<string, unknown> | undefined): ReturnType<typeof argsShown> {
  if (!args) return null;
  // What starts, and when on this device's clock.
  if (tool === 'task.schedule' && typeof args.task === 'string' && typeof args.when === 'string') {
    const at = new Date(args.when);
    const when = Number.isFinite(at.getTime()) ? at.toLocaleString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : args.when;
    const rest = otherArgs(args, ['task', 'when', 'title']);
    return { text: `Starts on its own: ${when}\n\n${typeof args.title === 'string' && args.title ? `${args.title}\n\n` : ''}${args.task}${rest && `\n\n${rest}`}` };
  }
  return argsShown(args);
}

export function ApprovalCard({ approval, showAgent = true }: { approval: Approval; showAgent?: boolean }) {
  const { agentById } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState<'approve' | 'always' | 'deny' | null>(null);
  // Decided here: said so until the approval's row goes (the live list drops it a moment later).
  const [decided, setDecided] = useState<'approved' | 'always' | 'denied' | null>(null);
  // "Deny with a reason": what the user types goes to the agent with the denial.
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  // The preview scrolls after a few lines, which is easy to miss: a button says how much there is and opens it. Measured,
  // not counted: how much fits depends on how wide the card is.
  const [full, setFull] = useState(false);
  const [long, setLong] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = details.current?.firstElementChild;
    if (!el || full) return;
    const seen = new ResizeObserver(() => setLong(el.scrollHeight > el.clientHeight + 1));
    seen.observe(el);
    return () => seen.disconnect();
  }, [full]);
  const agent = agentById(approval.agent_id);
  const r = RISK[approval.risk];
  const decide = async (approve: boolean, reason?: string, remember?: boolean) => {
    setBusy(remember ? 'always' : approve ? 'approve' : 'deny');
    try {
      const why = reason?.trim() || undefined;
      await api(`/api/approvals/${approval.id}`, { body: { approve, note: why, remember: remember || undefined, via: window.matchMedia('(max-width: 640px)').matches ? 'mobile' : 'web' } });
      setDecided(remember ? 'always' : approve ? 'approved' : 'denied');
      setAsking(false);
      toast(remember ? 'Approved, and allowed from now on.' : approve ? 'Approved — the agent is continuing.' : why ? 'Denied. The agent has your reason.' : 'Denied. The agent will try another way.');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  // Remote approvals are off on the computer running this: only a native prompt there counts.
  const localOnly = !!approval.detail?.localOnly;
  // What "Always allow" would cover (one exact command, site, tool…), if this action can be always allowed.
  const rule = localOnly ? null : approvalRule(approval.tool, approval.detail?.args ?? {}, approval.risk);
  const always = async () => {
    if (!rule) return;
    const name = agent?.name ?? 'This agent';
    const ok = await confirm({
      title: `Always allow ${name} to do this?`,
      body: `${rule.label.replace(/`([^`\n]+)`/g, '“$1”')}. ${name} won’t ask again for this exact action. You can take it back in Settings → Permissions.`,
      confirmLabel: 'Always allow',
    });
    if (ok) await decide(true, undefined, true);
  };
  const bridge = desktop();
  const answerHere = async () => {
    setBusy('approve');
    try {
      const r = await bridge!.decideApproval!(approval.run_id, approval.id);
      if (r.error) toast(r.error, 'error');
    } finally {
      setBusy(null);
    }
  };
  const shown = preview(approval.tool, approval.detail?.args);
  const text = !shown ? '' : 'text' in shown ? shown.text : shown.rows.map((x) => x.value).join('\n');
  const lines = text.trimEnd().split('\n').length;
  const box = cx('overflow-auto p-3 scrollbar-thin', !full && 'scroll-fade max-h-48');
  let what: ReactNode = null;
  if (shown)
    what = (
      <div ref={details} className="mt-2.5 overflow-hidden rounded-xl border border-border bg-bg-subtle">
        {'text' in shown ? <pre className={cx(box, 'font-mono text-[12px] leading-relaxed whitespace-pre-wrap')}>{shown.text}</pre> : <ArgRows rows={shown.rows} className={cx(box, 'text-[13px]')} />}
      </div>
    );
  return (
    <div className={cx('rounded-2xl border bg-surface p-4 shadow-card', approval.risk === 'critical' ? 'border-danger/40' : 'border-warning/40')}>
      <div className="flex items-start gap-3">
        {/* In its chat there's no face to show, and in a narrow window the words need the room. */}
        {showAgent && agent && <AgentAvatar icon={agent.icon} color={agent.color} size={36} mood="waiting" seed={agent.id} />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[13px]">
            {showAgent && agent ? (
              <span>
                <span className="font-semibold">{agent.name}</span> <span className="text-muted">needs your approval</span>
              </span>
            ) : (
              <span className="flex items-center gap-1.5 text-muted">
                <ShieldAlert className={cx('h-4 w-4', approval.risk === 'critical' ? 'text-danger' : 'text-warning')} aria-hidden /> Needs your approval
              </span>
            )}
            <span className={cx('font-medium', r.cls)}>{r.label}</span>
            <span className="text-faint">{timeAgo(approval.created_at)}</span>
          </div>
          <p className="mt-1 text-[15px] font-medium break-words"><CodeText text={approval.title} /></p>
          {approval.detail?.reason && <p className="mt-0.5 text-[13px] text-muted">This {approval.detail.reason}.</p>}
          {what}
          {what && long && (
            <button type="button" onClick={() => setFull(!full)} aria-expanded={full} className="mt-1.5 text-[13px] text-muted hover:text-text">
              {full ? 'Show less' : lines > 6 ? `Show all ${lines.toLocaleString()} lines` : 'Show all of it'}
            </button>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {decided ? (
              <p className="flex items-center gap-1.5 text-[13px] font-medium text-muted" role="status">
                <Check className="h-4 w-4" aria-hidden /> {decided === 'always' ? 'Approved, and allowed from now on.' : decided === 'approved' ? 'Approved. The agent carries on.' : 'Denied.'}
              </p>
            ) : localOnly && bridge?.decideApproval ? (
              <Button size="sm" onClick={answerHere} loading={busy === 'approve'} disabled={!!busy}>
                <ShieldCheck className="h-4 w-4" /> Answer on this computer
              </Button>
            ) : localOnly ? (
              <p className="text-[13px] text-muted">Remote approvals are off for that computer — answer in the Wren app on it.</p>
            ) : asking ? (
              <form
                className="flex w-full flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void decide(false, note);
                }}
              >
                <Input
                  autoFocus
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => e.key === 'Escape' && setAsking(false)}
                  maxLength={500}
                  placeholder="Why not, or what to do instead"
                  aria-label={`Your reason for denying, sent to ${agent?.name ?? 'the agent'}`}
                  className="min-w-0 flex-1 basis-56"
                  disabled={!!busy}
                />
                <Button size="sm" variant="secondary" type="submit" loading={busy === 'deny'} disabled={!!busy}>
                  Deny
                </Button>
                <Button size="sm" variant="ghost" type="button" onClick={() => setAsking(false)} disabled={!!busy}>
                  Cancel
                </Button>
              </form>
            ) : (
              <>
                <Button size="sm" onClick={() => decide(true)} loading={busy === 'approve'} disabled={!!busy}>
                  <ShieldCheck className="h-4 w-4" /> Approve
                </Button>
                {rule && (
                  <Button size="sm" variant="secondary" onClick={always} loading={busy === 'always'} disabled={!!busy} title={`${rule.label.replace(/`([^`\n]+)`/g, '“$1”')}, from now on`}>
                    Always allow
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={() => decide(false)} loading={busy === 'deny'} disabled={!!busy}>
                  Deny
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAsking(true)} disabled={!!busy}>
                  Deny with a reason
                </Button>
              </>
            )}
            {showAgent && !asking && (
              <Link href={`/app/s/${approval.session_id}`} className="ml-auto text-[13px] text-muted hover:text-text">
                Open task
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
