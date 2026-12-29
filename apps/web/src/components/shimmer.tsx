import { cx } from '@/lib/cx';

/** Words that say something is going on, with a light that sweeps over them (globals.css, .text-shimmer). */
export function Shimmer({ children, className }: { children: string; className?: string }) {
  return (
    <span className={cx('text-shimmer font-medium', className)}>
      {children}
      <span aria-hidden data-text={children} />
    </span>
  );
}
