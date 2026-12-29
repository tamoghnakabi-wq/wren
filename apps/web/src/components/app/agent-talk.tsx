'use client';

import { ChevronRight, MessagesSquare, PanelRight } from 'lucide-react';
import Link from 'next/link';
import { createContext, useContext, useId, useState, type MouseEvent, type ReactNode } from 'react';
import { answersIn } from '@wren/core/ask-text';
import { isSafeSegment } from '@/lib/markdown-rules';
import { mentionsIn, type Mentionable } from '@/lib/mentions';
import type { Agent } from '@/lib/client/types';
import { AgentAvatar } from '../agent-avatar';
import { Markdown } from '../markdown';
import { cx } from '../ui';

// What agents say to each other, in a chat: the questions one asks another (task.ask_agent) and the answers, each
// with the face of the agent it's from, and the agents the user names with @ in a message.

type Face = Pick<Agent, 'id' | 'name' | 'icon' | 'color'>;
/** The user's agents, for their faces, and how to open another chat beside this one (where there's room for it). */
export const Talk = createContext<{ agents: Face[]; openChat?: (id: string) => void }>({ agents: [] });

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export function useFace(name: string, id?: string): Face | undefined {
  const { agents } = useContext(Talk);
  return agents.find((a) => a.id === id) ?? agents.find((a) => same(a.name, name));
}

/** A link to another chat: beside this one where there's room, unless it's opened in a new tab on purpose. */
export function ChatLink({ id, className, children }: { id: string; className?: string; children: ReactNode }) {
  const { openChat } = useContext(Talk);
  const beside = (e: MouseEvent) => {
    if (!openChat || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
    e.preventDefault();
    openChat(id);
  };
  return (
    <Link href={`/app/s/${id}`} onClick={beside} className={className}>
      {children}
    </Link>
  );
}

/** The user's message, with the agents it names marked. */
export function MarkedMentions({ text, mentions }: { text: string; mentions: unknown }) {
  const named = Array.isArray(mentions) ? (mentions as Mentionable[]).filter((m) => typeof m?.name === 'string') : [];
  if (!named.length) return text;
  const out: ReactNode[] = [];
  let from = 0;
  for (const m of mentionsIn(text, named)) {
    out.push(
      text.slice(from, m.start),
      <span key={m.start} data-mention className="rounded-[5px] bg-[color-mix(in_oklab,var(--text)_10%,transparent)] box-decoration-clone px-1 py-px font-medium">
        {text.slice(m.start, m.end)}
      </span>,
    );
    from = m.end;
  }
  out.push(text.slice(from));
  return out;
}

/** One line of an answer, for the closed step: its first words, without Markdown's marks. */
export const firstWords = (text: string) =>
  text
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|`|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);

/** What one agent answered. `plain`: right under the question to it, which has its face and name already. */
function Said({ agent, text, open, plain }: { agent: string; text: string; open: boolean; plain?: boolean }) {
  const face = useFace(agent);
  if (plain)
    return open ? (
      <div className="[&_.prose-wren]:text-[13.5px]!">
        <Markdown>{text}</Markdown>
      </div>
    ) : (
      <p className="line-clamp-2 text-[13px] leading-[1.55] text-text">{firstWords(text)}</p>
    );
  return (
    <div className="flex items-start gap-2.5">
      <AgentAvatar icon={face?.icon} color={face?.color} size={22} still seed={face?.id ?? agent} className="mt-px shrink-0" />
      <div className="min-w-0 flex-1">
        {open ? (
          <>
            <p className="text-[12.5px] font-medium text-text">{agent}</p>
            <div className="mt-0.5 text-[13.5px] [&_.prose-wren]:text-[13.5px]!">
              <Markdown>{text}</Markdown>
            </div>
          </>
        ) : (
          <p className="truncate text-[13px] leading-[22px] text-muted">
            <span className="font-medium text-text">{agent}</span> {firstWords(text)}
          </p>
        )}
      </div>
    </div>
  );
}

export interface AskStepData {
  title: string;
  args: Record<string, unknown>;
  result?: { output: string; isError?: boolean };
  ask?: { sessionId: string; agent: string; followUp?: boolean; background?: boolean; collected?: boolean };
}

/**
 * A question to another agent, or the answers to the ones asked in the background: who it went to, what was asked, and
 * the first words of what came back; opened, all of it.
 */
export function AskStep({ name, d, status, statusMark, waitMark, live }: { name: string; d: AskStepData; status: string; statusMark: ReactNode; /** The mark of a step still waiting. */ waitMark: ReactNode; /** Its run is still going. */ live: boolean }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const asking = name === 'task.ask_agent';
  const who = String(d.ask?.agent || d.args.agent || 'another agent');
  const face = useFace(who);
  const { openChat } = useContext(Talk);
  const question = String(d.args.question ?? '').trim();
  const { answers, rest } = answersIn(status === 'done' || status === 'error' ? d.result?.output ?? '' : '');
  const waiting = status === 'awaiting_agent';
  const background = asking && !!d.ask?.background;
  // The step is done once the question is on its way; its answer isn't in until the agent that asked has it.
  const underway = background && live && !d.ask?.collected;
  // Asked in the background, its result is only a note to the agent that asked.
  const note = background ? '' : rest;
  const child = d.ask && isSafeSegment(d.ask.sessionId) ? d.ask.sessionId : undefined;
  return (
    <div className="border-b border-border last:border-0">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={detailsId} className="block w-full px-3.5 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:bg-surface-2">
        <span className="flex items-center gap-2.5">
          {asking ? (
            <AgentAvatar icon={face?.icon} color={face?.color} size={22} mood={waiting || underway ? 'working' : 'idle'} still={!waiting && !underway} seed={face?.id ?? who} className="-ml-[3px] shrink-0" />
          ) : (
            <MessagesSquare className="mr-[3px] h-4 w-4 shrink-0 text-faint" aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate text-[13.5px] text-muted">
            {asking ? (
              <>
                <span className="text-text">
                  {d.ask?.followUp ? 'Wrote back to' : 'Asked'} <span className="font-medium">{who}</span>
                </span>
                {question && <> {question.replace(/\s+/g, ' ')}</>}
              </>
            ) : (
              d.title
            )}
          </span>
          {background && !underway && <span className="hidden shrink-0 text-[11.5px] text-faint sm:inline">In the background</span>}
          {underway ? waitMark : (!background || !!d.ask?.collected || status !== 'done') && statusMark}
          <ChevronRight className={cx('h-3.5 w-3.5 text-faint transition-transform duration-200', open && 'rotate-90')} aria-hidden />
        </span>
      </button>
      {!open && answers.length > 0 && (
        <div className="space-y-1 pr-3.5 pb-2.5 pl-[43px]">
          {answers.map((a, i) => (
            <Said key={i} agent={a.agent} text={a.text} open={false} plain={asking} />
          ))}
        </div>
      )}
      {!open && !answers.length && status === 'error' && note && <p className="line-clamp-2 pr-3.5 pb-2.5 pl-[43px] text-[13px] text-danger">{note}</p>}
      {open && (
        <div id={detailsId} className="fade-in space-y-3 border-t border-border bg-bg-subtle/60 py-3 pr-3.5 pl-[43px]">
          {asking && question && <p className="max-h-72 overflow-auto border-l-2 border-border-strong pl-3 text-[13px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap text-muted scrollbar-thin">{question}</p>}
          {answers.map((a, i) => (
            <Said key={i} agent={a.agent} text={a.text} open plain={asking} />
          ))}
          {note && <p className={cx('text-[13px] whitespace-pre-wrap', status === 'error' ? 'text-danger' : 'text-muted')}>{note}</p>}
        </div>
      )}
      {asking && child && (waiting || underway || open || status === 'unfinished') && (
        <p className={cx('pr-3.5 pb-2.5 pl-[43px] text-[12.5px] text-muted', open && 'border-t border-border bg-bg-subtle/60 pt-2.5')}>
          {waiting || underway ? `${who} is working on the answer. ` : ''}
          <ChatLink id={child} className="font-medium text-text underline decoration-border-strong underline-offset-2 hover:decoration-text">
            Open {who}’s task
          </ChatLink>
          {openChat && <PanelRight className="ml-1 inline h-3 w-3 align-[-1px] text-faint" aria-hidden />}
        </p>
      )}
    </div>
  );
}
