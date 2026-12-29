import type { ReactNode } from 'react';
import { cx } from '../ui';

/**
 * A long form's buttons, along the bottom of the page while the form scrolls under them (above the tab bar on a
 * phone). The negative margin is the page's own space at the bottom (shell.tsx), so nothing shows below the bar.
 */
export function FormBar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 mt-10 -mb-[calc(3rem-env(safe-area-inset-bottom))] flex items-center gap-2 border-t border-border bg-bg py-3.5 lg:-bottom-14 lg:-mb-14', className)}>
      {children}
    </div>
  );
}
