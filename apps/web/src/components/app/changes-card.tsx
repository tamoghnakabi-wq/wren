'use client';

import { ChevronRight, FilePen, FilePlus2, FileSymlink, FileX2, FolderOpen, Info, Loader2, Redo2, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useDesktop, useThisComputer, type FileDiff } from '@/lib/client/desktop';
import type { FileChange, RunChanges } from '@/lib/client/types';
import { Button, cx, useConfirm, useToast } from '../ui';

// What a task changed on a computer, under its answer: every file with its lines, and Undo. The list comes from the
// server (any device); the contents, the diff and Undo only from the computer that has the files (window.wren).

const SHOWN = 6;
const KIND = {
  added: { icon: FilePlus2, tone: 'text-success', word: 'New' },
  edited: { icon: FilePen, tone: 'text-muted', word: '' },
  deleted: { icon: FileX2, tone: 'text-danger', word: 'Deleted' },
  moved: { icon: FileSymlink, tone: 'text-muted', word: 'Moved' },
} as const;

const nameOf = (p: string) => p.split(/[\\/]/).pop() || p;
const folderOf = (p: string) => p.slice(0, Math.max(0, p.length - nameOf(p).length - 1)) || '/';
const files = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'file' : 'files'}`;

type List = { files: FileChange[]; total: number; partial: boolean };

export function ChangesCard({ row, deviceName, busy }: { row: RunChanges; /** The computer the files are on. */ deviceName?: string; /** The agent is working again: its files are left alone meanwhile. */ busy: boolean }) {
  const d = useDesktop();
  const toast = useToast();
  const confirm = useConfirm();
  const here = useThisComputer() === row.device_id && !!row.device_id && !!d?.taskChanges;
  // This computer's own list: whole (the server's stops at 300) and right at once after an Undo. null: copies gone.
  const [own, setOwn] = useState<List | null | undefined>(undefined);
  const [acting, setActing] = useState<number | 'all' | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (!here) return;
    let gone = false;
    d!.taskChanges!(row.run_id)
      .then((r) => !gone && setOwn(r))
      .catch(() => !gone && setOwn(null));
    return () => {
      gone = true;
    };
  }, [here, d, row.run_id, row.updated_at]);

  const list: List = (here && own) || { files: row.files, total: row.total, partial: row.partial };
  if (!list.total) return null;
  const canUndo = here && !!own;
  const undone = list.files.filter((f) => f.undone);
  const allBack = undone.length === list.files.length && list.files.length === list.total;
  const add = list.files.reduce((n, f) => n + (f.undone ? 0 : f.add), 0);
  const del = list.files.reduce((n, f) => n + (f.undone ? 0 : f.del), 0);
  const visible = all ? list.files : list.files.slice(0, SHOWN);

  const put = async (ns: number[] | null, to: 'before' | 'after') => {
    if (acting !== null) return;
    setActing(ns ? ns[0] : 'all');
    try {
      const r = await d!.putBack!(row.run_id, ns, { to });
      let done = r.done.length;
      let failed = r.failed;
      let after = r.files;
      if (r.conflicts.length) {
        const names = r.conflicts.map((n) => nameOf(r.files.find((f) => f.n === n)?.path ?? ''));
        const one = names.length === 1;
        const ok = await confirm({
          title: one ? `${names[0]} has changed since` : `${files(names.length)} have changed since`,
          body: `${one ? 'It was' : `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} were`} changed after this task finished. ${to === 'before' ? 'Undo' : 'Redo'} replaces ${one ? 'it' : 'them'}; ${to === 'before' ? 'Redo' : 'Undo'} afterwards brings back how ${one ? 'it is' : 'they are'} now.`,
          confirmLabel: to === 'before' ? 'Undo anyway' : 'Redo anyway',
        });
        if (ok) {
          const f = await d!.putBack!(row.run_id, r.conflicts, { to, force: true });
          done += f.done.length;
          failed = [...failed, ...f.failed];
          after = f.files;
        }
      }
      setOwn((o) => (o ? { ...o, files: after } : o));
      if (failed.length) toast(`${nameOf(failed[0].path)} couldn’t be ${to === 'before' ? 'put back' : 'changed again'}${failed.length > 1 ? ` (and ${failed.length - 1} more)` : ''}. ${failed[0].error}`, 'error');
      else if (done && !ns) toast(to === 'before' ? `${files(done)} put back to how ${done === 1 ? 'it was' : 'they were'}.` : `${files(done)} changed again.`, 'success');
    } catch (e) {
      toast((e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ''), 'error');
    } finally {
      setActing(null);
    }
  };

  return (
    <section aria-label="What changed on the computer" className="animate-in overflow-hidden rounded-xl border border-border bg-surface shadow-card">
      <header className="flex items-center gap-3 px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-[13.5px]">
          <span className="font-medium">{allBack ? `Put back ${files(list.total)}` : `Changed ${files(list.total)}`}</span>
          <span className="ml-2 inline-flex gap-1.5 font-mono text-[12.5px] tabular-nums" aria-label={`${add} lines added, ${del} removed`}>
            {add > 0 && <span className="text-success">+{add.toLocaleString('en-US')}</span>}
            {del > 0 && <span className="text-danger">−{del.toLocaleString('en-US')}</span>}
          </span>
          {!allBack && undone.length > 0 && <span className="ml-2 text-[12.5px] text-faint">{undone.length} put back</span>}
        </p>
        {canUndo && list.files.some((f) => f.undoable) && (
          <Button size="sm" variant="secondary" loading={acting === 'all'} disabled={acting !== null || busy} title={busy ? 'You can undo once the agent has finished' : undefined} onClick={() => put(null, allBack ? 'after' : 'before')}>
            {allBack ? <Redo2 className="h-3.5 w-3.5" aria-hidden /> : <Undo2 className="h-3.5 w-3.5" aria-hidden />}
            {list.total === 1 ? (allBack ? 'Redo' : 'Undo') : allBack ? 'Redo all' : 'Undo all'}
          </Button>
        )}
      </header>
      <ul className="border-t border-border">
        {visible.map((f) => (
          <Row key={f.n} f={f} runId={row.run_id} here={canUndo} single={list.total === 1} busy={busy || acting !== null} acting={acting === f.n} onPut={(to) => put([f.n], to)} />
        ))}
      </ul>
      {(list.files.length > SHOWN || list.total > list.files.length) && (
        <div className="flex items-center gap-2 border-t border-border px-3.5 py-2 text-[12.5px] text-faint">
          {list.files.length > SHOWN && (
            <button type="button" onClick={() => setAll((v) => !v)} className="font-medium text-muted hover:text-text" aria-expanded={all}>
              {all ? 'Show fewer' : `Show all ${list.files.length}`}
            </button>
          )}
          {list.total > list.files.length && (all || list.files.length <= SHOWN) && <span>and {(list.total - list.files.length).toLocaleString('en-US')} more</span>}
        </div>
      )}
      <Notes shared={row.shared} partial={list.partial}>
        {!here && row.device_id
          ? `To see what changed inside a file or undo it, open this task in Wren on ${deviceName ?? 'the computer it ran on'}.`
          : here && own === null
            ? 'Wren keeps the copies to undo with for 30 days, and these are gone.'
            : undefined}
      </Notes>
    </section>
  );
}

function Notes({ shared, partial, children }: { shared: boolean; partial: boolean; children?: string }) {
  const lines = [
    shared && 'Another task was working in these folders at the same time, so some of these changes may be its own.',
    partial && 'These folders hold more files than Wren can keep track of, so this may not be everything.',
    children,
  ].filter((l): l is string => !!l);
  if (!lines.length) return null;
  return (
    <div className="space-y-1 border-t border-border bg-surface-2 px-3.5 py-2 text-[12.5px] text-muted">
      {lines.map((l) => (
        <p key={l} className="flex gap-2">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
          <span>{l}</span>
        </p>
      ))}
    </div>
  );
}

function Row({ f, runId, here, single, busy, acting, onPut }: { f: FileChange; runId: string; here: boolean; single: boolean; busy: boolean; acting: boolean; onPut: (to: 'before' | 'after') => void }) {
  const [open, setOpen] = useState(false);
  const { icon: Icon, tone, word } = KIND[f.kind];
  const label = (
    <>
      <Icon className={cx('h-4 w-4 shrink-0', f.undone ? 'text-faint' : tone)} aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-baseline sm:gap-2">
        <span className={cx('max-w-full shrink-0 truncate', f.undone && 'text-faint line-through')}>{nameOf(f.path)}</span>
        <span className="min-w-0 truncate text-[12px] text-faint" title={f.from ? `${f.from} → ${f.path}` : f.path}>
          {f.from ? `from ${f.from}` : folderOf(f.path)}
        </span>
      </span>
      {f.undone ? (
        <span className="shrink-0 text-[12px] text-faint">Put back</span>
      ) : (
        <span className="flex shrink-0 items-baseline gap-1.5 text-[12px]">
          {word && <span className={cx('font-medium', tone)}>{word}</span>}
          {!f.binary && f.add > 0 && <span className="font-mono text-success tabular-nums">+{f.add}</span>}
          {!f.binary && f.del > 0 && <span className="font-mono text-danger tabular-nums">−{f.del}</span>}
        </span>
      )}
    </>
  );
  return (
    <li className="border-b border-border last:border-b-0">
      <div className="flex items-center">
        {here ? (
          <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2.5 py-2 pr-2 pl-3.5 text-left text-[13.5px] transition-colors hover:bg-bg-subtle">
            {label}
            <ChevronRight className={cx('h-3.5 w-3.5 shrink-0 text-faint transition-transform duration-150', open && 'rotate-90')} aria-hidden />
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5 px-3.5 py-2 text-[13.5px]">{label}</div>
        )}
        {here && f.undoable && !single && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onPut(f.undone ? 'after' : 'before')}
            className="mr-1.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-bg-subtle hover:text-text disabled:opacity-40"
            aria-label={`${f.undone ? 'Redo' : 'Undo'} the change to ${nameOf(f.path)}`}
            title={f.undone ? 'Redo' : 'Undo'}
          >
            {acting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : f.undone ? <Redo2 className="h-3.5 w-3.5" aria-hidden /> : <Undo2 className="h-3.5 w-3.5" aria-hidden />}
          </button>
        )}
      </div>
      {open && here && <Detail f={f} runId={runId} />}
    </li>
  );
}

function Detail({ f, runId }: { f: FileChange; runId: string }) {
  const d = useDesktop()!;
  const toast = useToast();
  const [diff, setDiff] = useState<FileDiff | { error: string } | null>(null);
  useEffect(() => {
    let gone = false;
    d.changeDiff!(runId, f.n)
      .then((r) => !gone && setDiff(r))
      .catch(() => !gone && setDiff({ error: 'The copies of this file couldn’t be read.' }));
    return () => {
      gone = true;
    };
  }, [d, runId, f.n]);
  // Only ever drawn after a click, so the browser is there to ask.
  const finder = navigator.userAgent.includes('Mac') ? 'Finder' : 'Explorer';
  const show = useCallback(() => {
    d.showChanged!(runId, f.n).catch(() => toast('That file isn’t there any more.', 'error'));
  }, [d, runId, f.n, toast]);
  const there = f.kind === 'deleted' ? f.undone : f.kind === 'added' ? !f.undone : true;
  return (
    <div className="border-t border-border bg-surface-2">
      {!diff ? (
        <p className="px-3.5 py-3 text-[12.5px] text-faint">Reading…</p>
      ) : 'error' in diff ? (
        <p className="px-3.5 py-3 text-[12.5px] text-faint">{diff.error}</p>
      ) : diff.binary ? (
        <p className="px-3.5 py-3 text-[12.5px] text-faint">Not a text file, so there are no lines to compare.</p>
      ) : !diff.hunks.length ? (
        <p className="px-3.5 py-3 text-[12.5px] text-faint">{f.kind === 'moved' ? 'Moved, with nothing in it changed.' : 'The file is empty.'}</p>
      ) : (
        <DiffLines diff={diff} />
      )}
      <div className="flex items-center gap-3 px-3.5 py-2 text-[12.5px]">
        <span className="min-w-0 flex-1 truncate text-faint" title={f.path}>
          {f.path}
        </span>
        {!f.undoable && <span className="shrink-0 text-faint">Too large to undo</span>}
        {there && d.showChanged && (
          <button type="button" onClick={show} className="inline-flex shrink-0 items-center gap-1.5 text-muted hover:text-text">
            <FolderOpen className="h-3.5 w-3.5" aria-hidden /> Show in {finder}
          </button>
        )}
      </div>
    </div>
  );
}

function DiffLines({ diff }: { diff: FileDiff }) {
  const rows: { key: string; t: ' ' | '+' | '-' | '…'; no: number | null; s: string }[] = [];
  diff.hunks.forEach((h, i) => {
    let before = h.before;
    let after = h.after;
    if (i) rows.push({ key: `gap${i}`, t: '…', no: null, s: '' });
    h.lines.forEach((l, j) => {
      rows.push({ key: `${i}:${j}`, t: l.t, no: l.t === '-' ? before : after, s: l.s });
      if (l.t !== '+') before++;
      if (l.t !== '-') after++;
    });
  });
  return (
    <div className="max-h-80 overflow-auto overscroll-contain border-b border-border font-mono text-[12px] leading-[1.6] scrollbar-thin" tabIndex={0} role="region" aria-label="Changed lines">
      <div className="min-w-full w-max py-1.5">
        {rows.map((r) =>
          r.t === '…' ? (
            <div key={r.key} className="px-3.5 text-faint select-none">
              ⋯
            </div>
          ) : (
            <div key={r.key} className={cx('flex', r.t === '+' && 'bg-success-soft', r.t === '-' && 'bg-danger-soft')}>
              <span className="w-12 shrink-0 pr-2 text-right text-faint tabular-nums select-none" aria-hidden>
                {r.no}
              </span>
              <span className={cx('w-4 shrink-0 select-none', r.t === '+' ? 'text-success' : r.t === '-' ? 'text-danger' : 'text-faint')} aria-label={r.t === '+' ? 'Added' : r.t === '-' ? 'Removed' : undefined}>
                {r.t === '-' ? '−' : r.t}
              </span>
              <span className="pr-4 whitespace-pre">{r.s || ' '}</span>
            </div>
          ),
        )}
        {diff.cut && <div className="px-3.5 pt-1 text-faint select-none">The rest isn’t shown: this change is very long.</div>}
      </div>
    </div>
  );
}
