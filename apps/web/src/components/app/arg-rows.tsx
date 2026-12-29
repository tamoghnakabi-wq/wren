import { Fragment } from 'react';
import type { ArgRow } from '@/lib/client/arg-rows';
import { cx } from '../ui';

/** An action's details as label and value, with the text as it was written (its line breaks too). */
export function ArgRows({ rows, className }: { rows: ArgRow[]; className?: string }) {
  return (
    <dl className={cx('grid grid-cols-[fit-content(8.5rem)_minmax(0,1fr)] gap-x-4 gap-y-1.5 leading-relaxed', className)}>
      {rows.map((r) => (
        <Fragment key={r.key}>
          <dt className="break-words text-muted">{r.label}</dt>
          <dd dir="auto" className={cx('break-words whitespace-pre-wrap', r.code ? 'font-mono text-[0.92em]' : 'text-text')}>
            {r.value}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}
