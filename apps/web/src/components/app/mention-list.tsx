'use client';

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { Agent } from '@/lib/client/types';
import { modelLabel } from '@/lib/client/sources';
import { AgentAvatar } from '../agent-avatar';
import { cx, OverPage } from '../ui';

/**
 * The agents to name, while an @ is typed in a message box. The box keeps the focus and the keys (↑ ↓ choose, Enter
 * or Tab takes the marked one, Escape closes); this only shows them, above the box `by` or, with no
 * room there, under it. `id` ties it to the box for screen readers: each choice is `<id>-<n>`.
 */
export function MentionList({ id, agents, marked, offline, by, onMark, onPick }: { id: string; agents: Agent[]; marked: number; offline: (a: Agent) => string | undefined; by: RefObject<HTMLElement | null>; onMark: (n: number) => void; onPick: (a: Agent) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const place = () => {
    const el = box.current;
    const at = by.current?.getBoundingClientRect();
    if (!el || !at) return;
    const gap = 8;
    el.style.width = `${Math.min(320, at.width - gap * 2)}px`;
    const above = at.top - gap * 2;
    const under = window.innerHeight - at.bottom - gap * 2;
    const up = above >= Math.min(el.scrollHeight + 2, 200) || above >= under;
    el.style.maxHeight = `${Math.max(96, Math.min(304, up ? above : under))}px`;
    el.style.left = `${Math.max(gap, Math.min(at.left + gap, window.innerWidth - el.offsetWidth - gap))}px`;
    el.style.top = `${up ? at.top - 6 - el.offsetHeight : at.bottom + 6}px`;
    el.style.transformOrigin = `24px ${up ? '100%' : '0%'}`;
  };
  // Before each paint: the box grows as it's written in, and fewer agents make the list shorter.
  useLayoutEffect(place);
  useEffect(() => {
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `place` reads only refs
  }, []);
  useEffect(() => {
    box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [marked]);
  return (
    <OverPage>
      <div ref={box} id={id} role="listbox" aria-label="Agents to bring in" onMouseDown={(e) => e.preventDefault()} className="over-page glass-pop pop-in fixed z-[58] overflow-y-auto rounded-2xl p-1.5 text-text scrollbar-thin">
        {agents.map((a, n) => (
          <div
            key={a.id}
            id={`${id}-${n}`}
            role="option"
            aria-selected={n === marked}
            onMouseMove={() => n !== marked && onMark(n)}
            onClick={() => onPick(a)}
            className={cx('flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5', n === marked && 'bg-[color-mix(in_oklab,var(--text)_8%,transparent)]')}
          >
            <AgentAvatar icon={a.icon} color={a.color} size={28} seed={a.id} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-medium">{a.name}</span>
              <span className="block truncate text-[12px] text-muted">{offline(a) ?? modelLabel(a.model?.source, a.model?.model)}</span>
            </span>
          </div>
        ))}
      </div>
    </OverPage>
  );
}
