'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { CircleAlert, CircleCheck, Info, Loader2, WifiOff, X } from 'lucide-react';
import { createContext, forwardRef, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ComponentProps, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';

import { cx } from '@/lib/cx';
export { cx };

// ---------------------------------------------------------------- Button

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'brand';
type Size = 'sm' | 'md' | 'lg' | 'icon';

const variants: Record<Variant, string> = {
  primary: 'bg-primary text-primary-fg hover:opacity-90 shadow-sm',
  brand: 'bg-brand-solid text-brand-fg hover:opacity-90 shadow-sm',
  secondary: 'bg-surface text-text border border-border hover:bg-surface-2 hover:border-border-strong shadow-sm',
  ghost: 'text-muted hover:text-text hover:bg-bg-subtle',
  danger: 'bg-danger text-danger-fg hover:opacity-90 shadow-sm',
};
const sizes: Record<Size, string> = {
  sm: 'h-8 px-3 text-[13px] gap-1.5 rounded-lg',
  md: 'h-10 px-4 text-sm gap-2 rounded-xl',
  lg: 'h-12 px-5 text-[15px] gap-2 rounded-xl',
  icon: 'h-9 w-9 rounded-lg justify-center',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
}

/** Classes for a button-looking element (also used by ButtonLink). */
export function buttonClass(variant: Variant = 'primary', size: Size = 'md', className?: string) {
  return cx(
    'inline-flex shrink-0 select-none items-center justify-center font-medium transition-[background-color,border-color,color,opacity,transform,box-shadow] duration-150 enabled:active:scale-[0.97] aria-disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
    variants[variant],
    sizes[size],
    className,
  );
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'primary', size = 'md', loading, className, children, disabled, type = 'button', ...rest }, ref) {
  return (
    <button ref={ref} type={type} disabled={disabled || loading} aria-busy={loading || undefined} className={buttonClass(variant, size, className)} {...rest}>
      {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
});

/** A link styled as a button (instead of a <button> nested in a <Link>, which is invalid HTML). */
export function ButtonLink({ variant = 'primary', size = 'md', className, ...rest }: ComponentProps<typeof Link> & { variant?: Variant; size?: Size }) {
  return <Link className={cx(buttonClass(variant, size, className), 'active:scale-[0.97]')} {...rest} />;
}

// ---------------------------------------------------------------- Inputs

const field = 'w-full rounded-xl border border-border bg-surface px-3.5 text-[15px] text-text placeholder:text-faint shadow-sm transition focus:border-brand focus:outline-none focus:ring-4 focus:ring-[var(--ring)] disabled:opacity-60 sm:text-sm';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={cx(field, 'h-10', className)} {...rest} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return <textarea ref={ref} className={cx(field, 'min-h-24 py-2.5 leading-relaxed', className)} {...rest} />;
});

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cx(field, 'h-10 appearance-none bg-[length:16px] bg-[right_10px_center] bg-no-repeat pr-9', className)} style={{ backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23948c84' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")` }} {...rest}>
      {children}
    </select>
  );
}

export function Label({ children, hint, htmlFor }: { children: ReactNode; hint?: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block">
      <span className="text-sm font-medium text-text">{children}</span>
      {hint && <span className="mt-0.5 block text-[13px] text-muted">{hint}</span>}
    </label>
  );
}

/**
 * A switch moves the moment it's pressed: most save to the server, and the value they're given changes only once
 * the saved row comes back, which made them look stuck. It shows the new position until `checked` catches up, and
 * goes back if the change failed (`onChange` rejected) or the value never followed (4 s after it settled).
 */
export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void | Promise<unknown>; disabled?: boolean; label?: string }) {
  const [shown, setShown] = useState<boolean | null>(null);
  const [settled, setSettled] = useState(0);
  const seq = useRef(0);
  if (shown !== null && shown === checked) setShown(null);
  useEffect(() => {
    if (!settled || shown === null) return;
    const t = setTimeout(() => setShown(null), 4000);
    return () => clearTimeout(t);
  }, [settled, shown]);
  const on = shown ?? checked;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => {
        const next = !on;
        const id = ++seq.current;
        setShown(next);
        setSettled(0);
        Promise.resolve()
          .then(() => onChange(next))
          .then(
            () => {
              if (seq.current === id) setSettled(Date.now());
            },
            () => {
              if (seq.current === id) setShown(null);
            },
          );
      }}
      className={cx('relative inline-flex h-6 w-10 shrink-0 items-center rounded-full transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50', on ? 'bg-brand' : 'bg-border-strong')}
    >
      <span className={cx('inline-block h-5 w-5 rounded-full shadow transition-[transform,background-color] duration-200 ease-out', on ? 'translate-x-[18px] bg-brand-fg' : 'translate-x-0.5 bg-white')} />
    </button>
  );
}

// ---------------------------------------------------------------- Surfaces

export function Card({ className, children, ...rest }: { className?: string; children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cx('rounded-2xl border border-border bg-surface shadow-card', className)} {...rest}>
      {children}
    </div>
  );
}

export function Badge({ tone = 'neutral', children, className }: { tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'brand'; children: ReactNode; className?: string }) {
  const tones = {
    neutral: 'bg-bg-subtle text-muted border-border',
    success: 'bg-success-soft text-success border-transparent',
    warning: 'bg-warning-soft text-warning border-transparent',
    danger: 'bg-danger-soft text-danger border-transparent',
    info: 'bg-info-soft text-info border-transparent',
    brand: 'bg-brand-soft text-brand-ink border-transparent',
  } as const;
  return <span className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[12px] font-medium', tones[tone], className)}>{children}</span>;
}

export function Spinner({ className, label = 'Loading' }: { className?: string; label?: string }) {
  return (
    <span role="status" className={cx('inline-flex', className)}>
      <Loader2 className="h-4 w-4 animate-spin text-faint" aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** A placeholder block shown while content loads. */
export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={cx('skeleton block rounded-md', className)} />;
}

/** Placeholder rows matching the shape of a list (avatar, two lines, a pill). */
export function SkeletonList({ rows = 4, avatar = true, className }: { rows?: number; avatar?: boolean; className?: string }) {
  return (
    <div role="status" aria-label="Loading" className={cx('divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card', className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-3.5">
          {avatar && <Skeleton className="h-9 w-9 rounded-full" />}
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className={cx('h-3.5', i % 2 ? 'w-2/5' : 'w-3/5')} />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-5 w-14 rounded-full" />
        </div>
      ))}
    </div>
  );
}

/** Between two facts on one line. */
export const Dot = () => (
  <span aria-hidden className="mx-1.5">
    ·
  </span>
);

/** A list or page that didn't load (offline, or the server didn't answer), which isn't the same as an empty one. */
export function LoadFailed({ what, retry }: { what: string; retry: () => void }) {
  return (
    <EmptyState
      icon={<WifiOff className="h-6 w-6" />}
      title={`Couldn’t load ${what}`}
      action={
        <Button size="sm" variant="secondary" onClick={retry}>
          Try again
        </Button>
      }
    >
      Check your connection. Nothing has been lost.
    </EmptyState>
  );
}

export function EmptyState({ icon, art, title, children, action, className }: { icon?: ReactNode; art?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cx('animate-in flex flex-col items-center px-6 py-14 text-center', className)}>
      {art && <div className="mb-4">{art}</div>}
      {icon && !art && <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-bg-subtle text-muted">{icon}</div>}
      <h3 className="text-base font-semibold text-balance">{title}</h3>
      {children && <div className="mt-1.5 max-w-sm text-sm text-pretty text-muted">{children}</div>}
      {action && <div className="mt-5 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="min-w-0 flex-1 basis-64">
        <h1 className="font-display text-[34px] leading-[0.95] font-bold text-balance">{title}</h1>
        {subtitle && <p className="mt-2 max-w-2xl text-sm text-pretty text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- Dialog

/**
 * A modal dialog. While `busy` (something it started is still committing) it can't be dismissed:
 * the backdrop, Escape and its close button do nothing until that's done.
 */
export function Dialog({ open, onClose, title, children, footer, wide, busy }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  // Escape can still close it while busy: Chrome lets a repeated Escape through when nothing was
  // clicked in between, and older browsers ignore `closedby`. Then it opens again.
  const reopen = () => {
    const d = ref.current;
    if (!open) onClose();
    else if (d && !d.open && d.isConnected) d.showModal();
  };
  return (
    <dialog
      ref={ref}
      closedby={busy ? 'none' : undefined}
      onCancel={busy ? (e) => e.preventDefault() : undefined}
      onClose={busy ? reopen : onClose}
      onClick={(e) => !busy && e.target === ref.current && onClose()}
      aria-busy={busy || undefined}
      aria-labelledby={titleId}
      className={cx('glass-pop dialog-in m-auto w-[calc(100%-24px)] rounded-[20px] p-0 text-text backdrop:bg-black/35', wide ? 'max-w-2xl' : 'max-w-lg')}
    >
      {open && (
        <div className="flex max-h-[85dvh] flex-col">
          <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
            <h2 id={titleId} className="text-base font-semibold text-balance">
              {title}
            </h2>
            <button type="button" onClick={onClose} disabled={busy} className="rounded-lg p-1 text-faint transition-colors hover:bg-bg-subtle hover:text-text disabled:pointer-events-none disabled:opacity-50" aria-label="Close">
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="overflow-y-auto px-5 py-4">{children}</div>
          {footer && <div className="flex flex-col-reverse gap-2 border-t border-border px-5 py-3.5 sm:flex-row sm:justify-end">{footer}</div>}
        </div>
      )}
    </dialog>
  );
}

// ---------------------------------------------------------------- Tabs

export function Tabs<T extends string>({ value, onChange, items, className }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[]; className?: string }) {
  // On a phone the row is wider than the screen: the selected tab is brought into view (sideways only, never the page).
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = row.current;
    const tab = el?.querySelector<HTMLElement>(`[data-tab="${value}"]`);
    if (!el || !tab || el.scrollWidth <= el.clientWidth) return;
    const r = tab.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (r.left < box.left || r.right > box.right) el.scrollLeft += r.left - box.left - (box.width - r.width) / 2;
  }, [value]);
  // Arrow keys move between tabs (only the selected one is in the Tab order).
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const i = items.findIndex((it) => it.value === value);
    const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const it = items[(next + items.length) % items.length];
    onChange(it.value);
    (e.currentTarget.querySelector(`[data-tab="${it.value}"]`) as HTMLElement | null)?.focus();
  };
  return (
    <div ref={row} className={cx('flex gap-1 overflow-x-auto border-b border-border scrollbar-thin', className)} role="tablist" onKeyDown={onKeyDown}>
      {items.map((it) => (
        <button
          key={it.value}
          type="button"
          role="tab"
          data-tab={it.value}
          aria-selected={value === it.value}
          tabIndex={value === it.value ? 0 : -1}
          onClick={() => onChange(it.value)}
          className={cx('-mb-px whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors', value === it.value ? 'border-text text-text' : 'border-transparent text-muted hover:border-border-strong hover:text-text')}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- Menu

export interface MenuItem {
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  onSelect: () => void;
  danger?: boolean;
}

/**
 * Drawn over the whole page, whatever it belongs to: a floating chat moves, clips and stacks what's inside it, and
 * the sidebar lies under those windows. Give what goes in here the class `over-page` (it's then out of the Mac
 * window's drag strip). Only for what's shown after the page has loaded.
 */
export function OverPage({ children }: { children: ReactNode }) {
  return createPortal(children, document.querySelector('.wren-app') ?? document.body);
}

/** Tab goes round inside a panel over the page: for its keydown. */
export function keepTabIn(e: KeyboardEvent, el: HTMLElement | null) {
  if (e.key !== 'Tab' || e.defaultPrevented || !el) return;
  const all = Array.from(el.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'));
  const at = all.indexOf(document.activeElement as HTMLElement);
  if (!all.length || (at >= 0 && at !== (e.shiftKey ? 0 : all.length - 1))) return;
  e.preventDefault();
  all[e.shiftKey ? all.length - 1 : 0].focus();
}

/**
 * A small action menu: opens from its trigger, closes on outside click, Escape or a choice,
 * and supports arrow keys. `trigger` receives the props its button needs.
 */
export function Menu({ trigger, items, align = 'right', className }: { trigger: (p: { onClick: () => void; 'aria-haspopup': 'menu'; 'aria-expanded': boolean; 'aria-controls': string }) => ReactNode; items: MenuItem[]; align?: 'left' | 'right'; className?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  return (
    <div ref={box} className={cx('relative', className)}>
      {trigger({ onClick: () => setOpen((v) => !v), 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-controls': id })}
      {open && (
        <MenuPanel id={id} opener={box} align={align} onClose={() => setOpen(false)}>
          <MenuItems items={items} onPick={() => setOpen(false)} />
        </MenuPanel>
      )}
    </div>
  );
}

/** A menu opened at a point of the page (a right click, or a button in a list that scrolls). */
export function PointMenu({ at, items, onClose, label }: { at: { x: number; y: number }; items: MenuItem[]; onClose: () => void; label: string }) {
  return (
    <MenuPanel at={at} label={label} onClose={onClose}>
      <MenuItems items={items} onPick={onClose} />
    </MenuPanel>
  );
}

function MenuItems({ items, onPick }: { items: MenuItem[]; onPick: () => void }) {
  return items.map((it) => (
    <button
      key={it.label}
      type="button"
      role="menuitem"
      onClick={() => {
        onPick();
        it.onSelect();
      }}
      className={cx('flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13.5px] whitespace-nowrap transition-colors focus:outline-none', it.danger ? 'text-danger hover:bg-danger-soft focus-visible:bg-danger-soft' : 'hover:bg-[color-mix(in_oklab,var(--text)_8%,transparent)] focus-visible:bg-[color-mix(in_oklab,var(--text)_8%,transparent)]')}
    >
      {it.icon && <it.icon className="h-4 w-4 shrink-0 opacity-75" />}
      {it.label}
    </button>
  ));
}

/**
 * A menu's own box, over the page and inside the window: at a point, or by the `opener` around its button (under it,
 * above where there's no room, or `beside` it). Its items are whatever has role="menuitem" or "menuitemradio" in it (role="option"
 * in a `list` to choose from): the first, or the chosen one, gets the focus, ↑ and ↓ move between them, and Escape or Tab
 * goes back to the button.
 */
export function MenuPanel({ id, label, at, opener, align = 'left', beside, list, className, onClose, children }: { id?: string; label?: string; at?: { x: number; y: number }; opener?: RefObject<HTMLElement | null>; align?: 'left' | 'right'; beside?: boolean; list?: boolean; className?: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLElement | null>(null);
  const done = useRef(onClose);
  useEffect(() => {
    done.current = onClose;
  });
  const item = list ? '[role="option"]' : '[role^="menuitem"]';
  // Another page came (Back, a shortcut): what it belonged to may have gone.
  const path = usePathname();
  const opened = useRef(path);
  useEffect(() => {
    if (opened.current !== path) done.current();
  }, [path]);
  // Placed before it's painted.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const place = () => {
      const [w, h, gap] = [el.offsetWidth, el.offsetHeight, 8];
      const by = opener?.current?.getBoundingClientRect();
      let [x, y] = at ? [at.x, at.y] : [gap, gap];
      if (by) {
        x = beside ? by.right + 14 : align === 'right' ? by.right - w : by.left;
        y = beside ? by.bottom - h : by.bottom + 6 + h > window.innerHeight - gap ? by.top - 6 - h : by.bottom + 6;
      }
      x = Math.max(gap, Math.min(x, window.innerWidth - w - gap));
      y = Math.max(gap, Math.min(y, window.innerHeight - h - gap));
      // It grows out of what opened it.
      const from = by ? [(by.left + by.right) / 2, (by.top + by.bottom) / 2] : [at?.x ?? x, at?.y ?? y];
      Object.assign(el.style, { left: `${x}px`, top: `${y}px`, transformOrigin: `${from[0] - x}px ${from[1] - y}px` });
      return from;
    };
    const from = place();
    const under = opener?.current ?? document.elementsFromPoint(from[0], from[1]).find((n) => !el.contains(n));
    back.current = opener?.current?.querySelector<HTMLElement>('[aria-haspopup]') ?? (document.activeElement as HTMLElement | null);
    (el.querySelector<HTMLElement>(`${item}:is([aria-selected="true"], [aria-checked="true"])`) ?? el.querySelector<HTMLElement>(item))?.focus({ preventScroll: !list });
    const away = (e: Event) => {
      const t = e.target as Node;
      if (!el.contains(t) && !opener?.current?.contains(t)) done.current();
    };
    // Scrolling closes it only where it moves what the menu belongs to: a chat goes on scrolling while its agent writes.
    const scrolled = (e: Event) => under && (e.target as Node).contains(under) && done.current();
    // Heard before anyone else: Escape closes the menu, not also the panel it was opened in.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      back.current?.focus();
      done.current();
    };
    // Only the height changed: a phone's keyboard went as the menu opened.
    const wide = window.innerWidth;
    const resized = () => (window.innerWidth === wide ? place() : done.current());
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away); // a dialog, or the palette
    document.addEventListener('scroll', scrolled, true);
    window.addEventListener('keydown', esc, true);
    window.addEventListener('resize', resized);
    // Its list arrived, or got shorter: it stays by its button.
    const grew = new ResizeObserver(() => void place());
    grew.observe(el);
    return () => {
      grew.disconnect();
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
      document.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('keydown', esc, true);
      window.removeEventListener('resize', resized);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- where it opened, once
  }, []);
  const keys = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      back.current?.focus();
      onClose();
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(item));
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[i < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };
  return (
    <OverPage>
      <div ref={box} id={id} role={list ? 'listbox' : 'menu'} aria-label={label} onKeyDown={keys} className={cx('over-page glass-pop pop-in fixed z-[58] min-w-48 rounded-2xl p-1.5 text-text', className)}>
        {children}
      </div>
    </OverPage>
  );
}

// ---------------------------------------------------------------- Confirm

interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /** The user must type this word to confirm (for irreversible actions). */
  typeToConfirm?: string;
}
const ConfirmCtx = createContext<(o: ConfirmOptions) => Promise<boolean>>(async () => false);
/** `if (!(await confirm({ title: 'Delete…?' }))) return;`: an in-app replacement for window.confirm. */
export const useConfirm = () => useContext(ConfirmCtx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);
  const reqRef = useRef<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);
  const [typed, setTyped] = useState('');
  const ask = useCallback(
    (o: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        reqRef.current?.resolve(false);
        const next = { ...o, resolve };
        reqRef.current = next;
        setReq(next);
        setTyped('');
      }),
    [],
  );
  const done = (v: boolean) => {
    const cur = reqRef.current;
    reqRef.current = null;
    cur?.resolve(v);
    setReq(null);
    setTyped('');
  };
  useEffect(
    () => () => {
      reqRef.current?.resolve(false);
      reqRef.current = null;
    },
    [],
  );
  const blocked = !!req?.typeToConfirm && typed !== req.typeToConfirm;
  return (
    <ConfirmCtx.Provider value={ask}>
      {children}
      <Dialog
        open={!!req}
        onClose={() => done(false)}
        title={req?.title ?? ''}
        footer={
          <>
            <Button variant="secondary" onClick={() => done(false)}>
              Cancel
            </Button>
            <Button variant={req?.danger ? 'danger' : 'primary'} disabled={blocked} onClick={() => done(true)} autoFocus={!req?.typeToConfirm}>
              {req?.confirmLabel ?? 'Confirm'}
            </Button>
          </>
        }
      >
        {req?.body && <div className="text-sm text-pretty text-muted">{req.body}</div>}
        {req?.typeToConfirm && (
          <form
            className="mt-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!blocked) done(true);
            }}
          >
            <Label htmlFor="confirm-word">
              Type <span className="font-mono font-semibold">{req.typeToConfirm}</span> to confirm
            </Label>
            <Input id="confirm-word" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus />
          </form>
        )}
      </Dialog>
    </ConfirmCtx.Provider>
  );
}

// ---------------------------------------------------------------- Toasts

interface Toast {
  id: number;
  title: string;
  body?: string;
  tone: 'info' | 'error' | 'success';
  /** A button that undoes what the toast reports (it closes the toast). */
  action?: ToastAction;
  /** Sliding out; removed when that ends. */
  leaving?: boolean;
}
export interface ToastAction {
  label: string;
  run: () => void;
}
const ToastCtx = createContext<(text: string, tone?: Toast['tone'], action?: ToastAction) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

/** A toast reads like a notification: its first sentence is the title (without its full stop) and the rest is the
 *  line under it. "Goal set. Its first steps are on the way." → "Goal set" over "Its first steps are on the way." */
export function splitToast(text: string): { title: string; body?: string } {
  const t = text.trim();
  const m = /^(.+?[.!?])\s+(?=[A-Z0-9\u2018\u201c'"(])/.exec(t);
  const title = (m ? m[1] : t).replace(/([^.])\.$/, '$1');
  const body = m ? t.slice(m[0].length).trim() : '';
  return body ? { title, body } : { title };
}

const TOAST_ICON = { error: CircleAlert, success: CircleCheck, info: Info } as const;
const TOAST_TINT = { error: 'text-danger', success: 'text-success', info: 'text-muted' } as const;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const live = useRef(new Set<number>());
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const clearTimer = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) {
      clearTimeout(t);
      timers.current.delete(id);
    }
  }, []);
  useEffect(
    () => () => {
      for (const t of timers.current.values()) clearTimeout(t);
      timers.current.clear();
    },
    [],
  );
  const dismiss = useCallback(
    (id: number): boolean => {
      if (!live.current.delete(id)) return false;
      clearTimer(id);
      setToasts((t) => t.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
      const rm = setTimeout(() => {
        timers.current.delete(id);
        setToasts((t) => t.filter((x) => x.id !== id));
      }, 160);
      timers.current.set(id, rm);
      return true;
    },
    [clearTimer],
  );
  // While the pointer is on a toast (or focus is in one) none of them go, so a long one can be read.
  const later = useCallback(
    (id: number, wait: number) => {
      const tick = (ms: number) => {
        clearTimer(id);
        const handle = setTimeout(() => {
          timers.current.delete(id);
          if (!live.current.has(id)) return;
          const el = box.current;
          if (el && (el.matches(':hover') || el.contains(document.activeElement))) tick(1500);
          else dismiss(id);
        }, ms);
        timers.current.set(id, handle);
      };
      tick(wait);
    },
    [clearTimer, dismiss],
  );
  const push = useCallback(
    (text: string, tone: Toast['tone'] = 'info', action?: ToastAction) => {
      const id = Date.now() + Math.random();
      live.current.add(id);
      setToasts((t) => {
        const leaving = t.filter((x) => x.leaving);
        const active = t.filter((x) => !x.leaving);
        const evicted = active.length > 3 ? active.slice(0, active.length - 3) : [];
        for (const e of evicted) {
          live.current.delete(e.id);
          clearTimer(e.id);
        }
        return [...leaving, ...active.slice(-3), { id, ...splitToast(text), tone, action }];
      });
      // A toast with a button stays long enough to reach it.
      later(id, tone === 'error' ? 7000 : action ? 6000 : 4000);
    },
    [clearTimer, later],
  );
  return (
    <ToastCtx.Provider value={push}>
      {children}
      {/* Top right, under the window's title bar and the page's header (full width at the top on a phone); the newest on top. */}
      <div ref={box} className="pointer-events-none fixed inset-x-0 top-[calc(max(env(safe-area-inset-top),0.5rem)+var(--wren-titlebar))] z-[65] flex flex-col items-center gap-2 px-3 sm:inset-x-auto sm:top-[calc(var(--wren-titlebar)+4.25rem)] sm:right-4 sm:items-end sm:px-0">
        {[...toasts].reverse().map((t) => {
          const Icon = TOAST_ICON[t.tone];
          return (
            <div
              key={t.id}
              role={t.tone === 'error' ? 'alert' : 'status'}
              className={cx(t.leaving ? 'toast-out pointer-events-none' : 'toast-in pointer-events-auto', 'relative flex w-full max-w-md items-start gap-3 glass-pop rounded-2xl py-3 pr-10 pl-3.5 sm:w-[23rem]')}
            >
              <Icon className={cx('mt-px h-[18px] w-[18px] shrink-0', TOAST_TINT[t.tone])} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-pretty text-text">{t.title}</p>
                {t.body && <p className="mt-0.5 text-[13px] leading-snug text-pretty text-muted">{t.body}</p>}
              </div>
              {t.action && (
                <button
                  type="button"
                  disabled={t.leaving}
                  onClick={() => {
                    if (dismiss(t.id)) t.action!.run();
                  }}
                  className="-my-0.5 shrink-0 self-center rounded-md border border-border px-2 py-1 text-[12.5px] font-medium text-text transition-colors hover:bg-bg-subtle disabled:opacity-50"
                >
                  {t.action.label}
                </button>
              )}
              <button type="button" disabled={t.leaving} onClick={() => dismiss(t.id)} className="absolute top-2 right-2 rounded-md p-1 text-muted transition-colors hover:bg-bg-subtle hover:text-text disabled:opacity-50" aria-label="Dismiss">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------------------------------------------------------------- misc

export function timeAgo(iso: string | Date | null | undefined): string {
  if (!iso) return '';
  const t = typeof iso === 'string' ? new Date(iso).getTime() : iso.getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 100_000_000 ? 2 : 1)}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}
