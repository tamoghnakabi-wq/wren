'use client';

import { Check } from 'lucide-react';
import { AgentCharacter } from '../agent-character';
import { cx } from '../ui';
import { chooseLook, useLook } from '@/lib/client/look';
import { LOOKS, type Look } from '@/lib/looks';
import type { CharacterKey } from '@/lib/characters';

/** Who sits in each theme's picture: a different agent, in a colour that shows on its ground. */
const WHO: Record<Look, [CharacterKey, string]> = {
  graphite: ['pip', 'violet'],
  midnight: ['kit', 'orange'],
  evergreen: ['pip', 'amber'],
  aubergine: ['kit', 'blue'],
  rosewood: ['pip', 'blue'],
  espresso: ['kit', 'green'],
};

/** The themes, each as a small picture of the app in its own colours, light or dark as the app is now. */
export function LookPicker() {
  const look = useLook();
  return (
    <div role="radiogroup" aria-label="Theme" className="grid grid-cols-2 gap-x-3 gap-y-3.5 sm:grid-cols-3">
      {LOOKS.map((l) => {
        const on = look === l.id;
        return (
          <button key={l.id} type="button" role="radio" aria-checked={on} onClick={() => !on && chooseLook(l.id)} className="group/look min-w-0 rounded-[14px] text-left">
            <Sample id={l.id} on={on} />
            <span className={cx('mt-1.5 flex items-center gap-1.5 px-1 text-[13px]', on ? 'font-medium text-text' : 'text-muted group-hover/look:text-text')}>
              <span className="min-w-0 flex-1 truncate">{l.name}</span>
              {on && <Check className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The app in small: chats on the glass, and the sheet with a message, an answer and the box you type in. */
function Sample({ id, on }: { id: Look; on: boolean }) {
  const [who, color] = WHO[id];
  return (
    <span
      data-sample={id}
      aria-hidden
      className={cx(
        'look-sample flex aspect-[16/10] w-full gap-[5%] overflow-hidden rounded-[12px] p-[4%] pr-[3%] transition-shadow duration-150',
        on ? 'look-on' : 'look-off',
      )}
    >
      <span className="flex w-[24%] shrink-0 flex-col gap-[7%] pt-[4%]">
        <span className="glass-raised block h-[11%] rounded-[3px]" />
        <span className="mt-[6%] block h-[4%] w-[80%] rounded-full bg-muted/45" />
        <span className="block h-[4%] w-[62%] rounded-full bg-muted/30" />
        <span className="block h-[4%] w-[72%] rounded-full bg-muted/30" />
      </span>
      <span className="look-sheet flex min-w-0 flex-1 flex-col rounded-[7px] bg-bg p-[6%]">
        <span className="ml-auto block h-[17%] w-[52%] rounded-[5px] rounded-br-[2px] bg-bubble" />
        <span className="mt-[7%] flex items-start gap-[5%]">
          <AgentCharacter character={who} color={color} size={17} still className="-mt-0.5 shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col gap-[4px] pt-[3px]">
            <span className="block h-[3px] w-full rounded-full bg-text/75" />
            <span className="block h-[3px] w-[68%] rounded-full bg-text/75" />
          </span>
        </span>
        <span className="mt-auto flex h-[25%] items-center rounded-[6px] border border-border-strong bg-surface px-[4%]">
          <span className="block h-[3px] w-[34%] rounded-full bg-faint/50" />
          <span className="ml-auto block aspect-square h-[62%] rounded-full bg-brand-solid" />
        </span>
      </span>
    </span>
  );
}
