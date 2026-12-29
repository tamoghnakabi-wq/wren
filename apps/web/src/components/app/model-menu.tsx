'use client';

import type { Effort } from '@wren/core/types';
import { Check, ChevronDown, RotateCcw, Search, SlidersHorizontal, Star } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState, type KeyboardEvent } from 'react';
import type { LocalApp } from '@/lib/client/desktop';
import { api } from '@/lib/client/api';
import { useModelChoices } from '@/lib/client/model-choices';
import { modelName } from '@/lib/client/model-memory';
import { EFFORT_LABEL, effortChoices, sourceInfo } from '@/lib/client/sources';
import type { Agent } from '@/lib/client/types';
import { sameModel, taskModel, type TaskModel } from '@/lib/task-model';
import { cx, MenuPanel, Spinner, useToast } from '../ui';
import { AppLogo } from './app-logo';

/** From this many models on, the menu has a search field. */
const MANY = 9;
const row = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors focus:outline-none hover:bg-[color-mix(in_oklab,var(--text)_8%,transparent)] focus-visible:bg-[color-mix(in_oklab,var(--text)_8%,transparent)]';

/**
 * The model and effort a message goes to, in the message box: what is shown is what is used. In a task it's that
 * task's from its next message on; for a new task it's remembered for the agent's next ones. The agent's own model
 * (its schedules use it, and other agents asking it) changes only with "Make this …'s default".
 */
export function ModelMenu({ agent, own, onPick, onDone, inTask, working, disabled }: { agent: Agent; own?: TaskModel; onPick: (c: TaskModel | null) => void; onDone?: () => void; inTask: boolean; working?: boolean; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const router = useRouter();
  // An agent saved without a brain has no model at all (`{}`): there is nothing to show until it gets one.
  const usual: TaskModel = { source: agent.model?.source ?? '', model: agent.model?.model ?? '', effort: agent.model?.effort };
  const now = own ?? usual;
  const { models, loading, note, starter } = useModelChoices(agent, open, now.model);
  const source = usual.source;
  const chosen = models.find((m) => m.id === now.model);
  const efforts = effortChoices(source, chosen, now.effort);
  const name = modelName(now.model, models);
  // "Default – Opus 5.6" is Opus 5.6 to whoever writes the message.
  const short = name.split(' – ').pop()!;
  const effortName = now.effort ? EFFORT_LABEL[now.effort] : '';

  const close = (done = false) => {
    setOpen(false);
    setQuery('');
    if (done) onDone?.();
  };
  const pick = (c: TaskModel) => onPick(sameModel(c, usual) ? null : c);
  const pickModel = (id: string) => {
    const levels = effortChoices(source, models.find((m) => m.id === id))?.levels;
    // A level the new model doesn't take is dropped: it uses its own.
    const effort = id === usual.model && id !== now.model ? usual.effort : now.effort && levels?.includes(now.effort) ? now.effort : undefined;
    pick({ source, model: id, ...(effort ? { effort } : {}) });
    // With an effort to choose, that comes next, in the same menu.
    if (!levels?.length) close(true);
  };
  const pickEffort = (e: Effort | undefined) => {
    pick({ source, model: now.model, ...(e ? { effort: e } : {}) });
    close(true);
  };
  const makeDefault = async () => {
    setSaving(true);
    try {
      await api(`/api/agents/${agent.id}`, { method: 'PATCH', body: { model: taskModel(agent.model, now) } });
      toast(`${agent.name} uses ${name}${effortName ? ` (${effortName})` : ''} from now on.`, 'success');
      close(true);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const words = query.trim().toLowerCase();
  const shown = words ? models.filter((m) => `${m.name} ${m.id}`.toLowerCase().includes(words)) : models;
  // ← and → along the effort levels; a letter typed anywhere goes to the search field.
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const on = document.activeElement as HTMLElement | null;
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && on?.dataset.effort !== undefined) {
      const all = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-effort]'));
      all[(all.indexOf(on) + (e.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length]?.focus();
      e.preventDefault();
    } else if (e.key.length === 1 && e.key !== ' ' && !e.metaKey && !e.ctrlKey && !e.altKey && on !== search.current) search.current?.focus();
  };

  if (!source || !now.model) return null;
  const mark = source === 'claude-code' || source === 'codex' || source === 'grok-build' || source === 'opencode' ? (source as LocalApp) : null;
  return (
    <div className="relative min-w-0" ref={box}>
      <button
        type="button"
        onClick={() => (open ? close() : setOpen(true))}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Model: ${name}${effortName ? `, ${effortName} effort` : ''}. Change model or effort`}
        title={`${sourceInfo(source)?.label ?? 'Model'}: ${name}${effortName ? `, ${effortName} effort` : ''}`}
        className={cx('flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-full px-2 text-[13px] whitespace-nowrap transition-colors hover:bg-bg-subtle disabled:opacity-50', open && 'bg-bg-subtle')}
      >
        {mark && <AppLogo app={mark} className="h-3.5 w-3.5" />}
        <span className="max-w-[9.5rem] truncate font-medium">{short}</span>
        {effortName && <span className={cx('hidden shrink-0 text-faint', inTask ? '@xs/box:inline' : '@lg/box:inline')}>{effortName}</span>}
        <ChevronDown className={cx('h-3.5 w-3.5 shrink-0 text-faint transition-transform', open && 'rotate-180', !inTask && 'hidden @md/box:block')} aria-hidden />
      </button>
      {open && (
        <MenuPanel label="Model and effort" opener={box} align="right" onClose={() => close()} className="flex max-h-[min(30rem,calc(100dvh-1rem))] w-[19rem] flex-col">
          <div onKeyDown={keys} className="flex min-h-0 flex-1 flex-col">
            {models.length >= MANY && (
              <label className="mb-1 flex items-center gap-2 border-b border-border px-2.5 pt-1 pb-2">
                <Search className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
                <input
                  ref={search}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || !shown.length) return;
                    e.preventDefault();
                    pickModel(shown[0].id);
                  }}
                  placeholder="Search models"
                  aria-label="Search models"
                  className="w-full bg-transparent text-[13.5px] placeholder:text-faint focus:outline-none"
                />
              </label>
            )}
            <div role="group" aria-label="Model" className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
              {loading && (
                <p className="flex items-center gap-2 px-2.5 py-3 text-[13px] text-muted">
                  <Spinner /> Loading models…
                </p>
              )}
              {shown.map((m) => {
                const on = m.id === now.model;
                return (
                  <button key={m.id} type="button" role="menuitemradio" aria-checked={on} onClick={() => pickModel(m.id)} className={cx(row, 'py-1.5')}>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className={cx('truncate text-[13.5px]', on && 'font-semibold')}>{m.name}</span>
                        {m.id === usual.model && own && !/default/i.test(m.name) && <span className="shrink-0 text-[11.5px] text-faint">Default</span>}
                      </span>
                      {m.description && <span className="block truncate text-[12px] text-faint">{m.description}</span>}
                    </span>
                    {on && <Check className="h-4 w-4 shrink-0 text-brand-ink" aria-hidden />}
                  </button>
                );
              })}
              {!loading && !shown.length && !note && <p className="px-2.5 py-3 text-[13px] text-muted">No model matches “{query.trim()}”.</p>}
            </div>
            {(note || starter) && <p className="px-2.5 py-1.5 text-[12px] text-muted">{note ?? 'These are starter models. Sign in with ChatGPT or add an OpenAI key to see all of yours.'}</p>}
            {efforts && (
              <div role="group" aria-label="Effort" className="mt-1 border-t border-border px-1 pt-2 pb-1">
                <p className="px-1.5 pb-1.5 text-[12px] text-muted">Effort</p>
                <div className="flex flex-wrap gap-1">
                  {[undefined, ...efforts.levels].map((lv) => {
                    const on = now.effort === lv;
                    return (
                      <button
                        key={lv ?? 'default'}
                        type="button"
                        role="menuitemradio"
                        aria-checked={on}
                        data-effort={lv ?? ''}
                        title={lv ? undefined : efforts.byDefault ? `The model’s usual effort (${EFFORT_LABEL[efforts.byDefault]})` : 'The model’s usual effort'}
                        onClick={() => pickEffort(lv)}
                        className={cx('rounded-full px-2.5 py-1 text-[12.5px] transition-colors', on ? 'bg-primary font-medium text-primary-fg' : 'bg-[color-mix(in_oklab,var(--text)_6%,transparent)] hover:bg-[color-mix(in_oklab,var(--text)_12%,transparent)]')}
                      >
                        {lv ? EFFORT_LABEL[lv] : 'Default'}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="mt-1 border-t border-border pt-1">
              {own && (
                <>
                  <button type="button" role="menuitem" disabled={saving} onClick={() => void makeDefault()} className={cx(row, 'py-1.5 text-[13px]')}>
                    <Star className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden />
                    <span className="truncate">Make this {agent.name}’s default</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onPick(null);
                      close(true);
                    }}
                    className={cx(row, 'py-1.5 text-[13px]')}
                  >
                    <RotateCcw className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden />
                    <span className="truncate">Back to {agent.name}’s default</span>
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  router.push(`/app/agents/${agent.id}?tab=settings`);
                }}
                className={cx(row, 'py-1.5 text-[13px]')}
              >
                <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden />
                <span className="truncate">Change provider</span>
              </button>
              <p className="px-2.5 pt-1 pb-1.5 text-[12px] text-faint">{inTask ? (working ? 'For this chat, from your next message. The current answer isn’t interrupted.' : 'For this chat, from your next message.') : `For the tasks you give ${agent.name} here.`}</p>
            </div>
          </div>
        </MenuPanel>
      )}
    </div>
  );
}
