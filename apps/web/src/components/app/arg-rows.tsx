import { Fragment } from 'react';
import type { ArgsShown } from '@/lib/client/arg-rows';
import { cx } from '../ui';

/** An action's details: label and value for each thing it was given, and a command or a file's content as a block. */
export function ArgsView({ shown, className, small }: { shown: ArgsShown; className?: string; small?: boolean }) {
  const { rows, block } = shown;
  // `anywhere`, not `break-word`: a long word must never run out of sight at the right edge.
  const pre = block && <pre className={cx('font-mono leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap', small ? 'text-[11.5px]' : 'text-[12px]')}>{block.text}</pre>;
  return (
    <div className={cx('overflow-auto scrollbar-thin', className)}>
      {!block?.under && pre}
      {rows.length > 0 && (
        <dl
          className={cx(
            'grid grid-cols-[fit-content(8.5rem)_minmax(0,1fr)] gap-x-4 gap-y-1.5 leading-relaxed',
            small ? 'text-[12.5px]' : 'text-[13px]',
            block && 'border-border',
            block && (block.under ? 'mb-2.5 border-b pb-2.5' : 'mt-2.5 border-t pt-2.5'),
          )}
        >
          {rows.map((r) => (
            <Fragment key={r.key}>
              <dt className="[overflow-wrap:anywhere] text-muted">{r.label}</dt>
              <dd dir="auto" className={cx('[overflow-wrap:anywhere] whitespace-pre-wrap', r.code ? 'font-mono text-[0.92em]' : 'text-text')}>
                {r.value}
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {block?.under && pre}
    </div>
  );
}
