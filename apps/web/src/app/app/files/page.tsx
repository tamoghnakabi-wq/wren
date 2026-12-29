'use client';

import Link from 'next/link';
import { Download, ExternalLink, FileText, FolderOpen, Image as ImageIcon, LayoutTemplate, MessageSquare, Search, Trash2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { AgentAvatar } from '@/components/agent-avatar';
import { useApp } from '@/components/app/provider';
import { Button, buttonClass, cx, Dialog, EmptyState, formatBytes, LoadFailed, PageHeader, SkeletonList, timeAgo, useConfirm, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import type { Artifact } from '@/lib/client/types';

const PAGE = 100;
/** How many of the newest files a filter looks through (the list itself loads a page at a time). */
const SEARCHED = 1000;
const KIND = { files: 'file', pages: 'page', screenshots: 'screenshot', uploads: 'upload' } as const;

export default function FilesPage() {
  const { userId, agentById } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [filter, setFilter] = useState<'all' | keyof typeof KIND>('files');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [preview, setPreview] = useState<Artifact | null>(null);
  // Each view asks for its own kind. The newest 300 of every kind were loaded and filtered here before,
  // so once an agent had taken 300 screenshots (one per browser step), "From agents" came up empty.
  // One more than shown, to know whether there are more.
  const q = query.trim().toLowerCase();
  const source = { table: 'artifacts', eq: { user_id: userId, kind: filter === 'all' ? undefined : KIND[filter] }, order: { column: 'created_at' }, realtimeFilter: { column: 'user_id', value: userId } };
  const listed = useLive<Artifact>({ ...source, limit: shown + 1 });
  // A filter looks further back than the page shown; until those rows are here, through the ones that are.
  const searched = useLive<Artifact>({ ...source, limit: SEARCHED, enabled: !!q });
  const searching = !!q && searched.loading;
  const files = q && !searched.loading && !searched.error ? searched : listed;
  // While another view loads, the rows still here are the previous view's: show only what belongs.
  const all = useMemo(() => files.rows.filter((f) => filter === 'all' || f.kind === KIND[filter]), [files.rows, filter]);
  const filtered = useMemo(() => {
    if (!q) return all;
    return all.filter((f) => {
      const a = agentById(f.agent_id);
      const hay = `${f.name} ${a?.name ?? (f.source === 'user' ? 'you' : 'agent')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [all, q, agentById]);
  const rows = filtered.slice(0, shown);
  const previewAgent = preview ? agentById(preview.agent_id) : undefined;

  return (
    <div>
      <PageHeader title="Files" subtitle="Reports, exports, pages and screenshots your agents produced, and files you uploaded." />
      <div className="mb-4 flex flex-col gap-2.5 wide:flex-row wide:items-center wide:justify-between">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Show">
          {(['files', 'pages', 'screenshots', 'uploads', 'all'] as const).map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => (setFilter(f), setShown(PAGE))}
              className={cx('rounded-full border px-3 py-1.5 text-[13px] font-medium transition-colors first-letter:uppercase', filter === f ? 'border-primary bg-primary text-primary-fg' : 'border-border bg-surface text-muted hover:border-border-strong hover:text-text')}
            >
              {f === 'files' ? 'From agents' : f}
            </button>
          ))}
        </div>
        <div className="relative w-full wide:w-56 wide:shrink-0">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && query && setQuery('')}
            aria-label="Filter files"
            placeholder="Filter files…"
            className="w-full rounded-xl border border-border bg-surface py-1.5 pr-7 pl-8 text-[13px] text-text placeholder:text-faint transition-colors focus:border-border-strong focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <button type="button" onClick={() => setQuery('')} aria-label="Clear filter" className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-text">
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </div>
      </div>
      {files.loading || (searching && !rows.length) ? (
        <SkeletonList rows={5} />
      ) : files.error && !files.rows.length ? (
        <LoadFailed what="your files" retry={files.reload} />
      ) : !rows.length ? (
        q ? (
          <EmptyState
            icon={<Search className="h-6 w-6" />}
            title="No matching files"
            action={
              <Button size="sm" variant="secondary" onClick={() => setQuery('')}>
                Clear filter
              </Button>
            }
          >
            No files in this view match “{query.trim()}”.
          </EmptyState>
        ) : (
          <EmptyState icon={<FolderOpen className="h-6 w-6" />} title="No files yet">
            When an agent shares a document, report, image or export, it lands here.
          </EmptyState>
        )
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
          {rows.map((f) => {
            const a = agentById(f.agent_id);
            const img = f.mime.startsWith('image/');
            return (
              <li key={f.id} className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2/60">
                {img ? (
                  <button
                    type="button"
                    onClick={() => setPreview(f)}
                    aria-label={`Preview ${f.name}`}
                    className="group relative shrink-0 overflow-hidden rounded-lg border border-border focus-visible:outline-none"
                  >
                    <img src={`/api/files/${f.id}`} alt="" loading="lazy" className="h-11 w-11 object-cover transition-transform duration-200 group-hover:scale-105" />
                  </button>
                ) : (
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-bg-subtle text-muted">{f.kind === 'screenshot' ? <ImageIcon className="h-5 w-5" /> : f.kind === 'page' ? <LayoutTemplate className="h-5 w-5" /> : <FileText className="h-5 w-5" />}</span>
                )}
                <div className="min-w-0 flex-1">
                  {f.kind === 'page' ? (
                    <Link href={`/app/page/${f.id}`} className="block truncate text-sm font-medium hover:underline hover:underline-offset-2">
                      {f.name.replace(/\.html$/, '')}
                    </Link>
                  ) : img ? (
                    <button type="button" onClick={() => setPreview(f)} className="block max-w-full truncate text-left text-sm font-medium hover:underline hover:underline-offset-2">
                      {f.name}
                    </button>
                  ) : (
                    <p className="truncate text-sm font-medium">{f.name}</p>
                  )}
                  <p className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[12.5px] whitespace-nowrap text-faint">
                    {a && <AgentAvatar icon={a.icon} color={a.color} size={16} still />}
                    <span className="min-w-0 truncate">{a?.name ?? (f.source === 'user' ? 'You' : 'Agent')}</span>
                    {/* On a narrow page, whose file it is comes before how big it is. */}
                    <span aria-hidden className="hidden wide:inline">
                      ·
                    </span>
                    <span className="hidden shrink-0 wide:inline">{formatBytes(f.size)}</span>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">{timeAgo(f.created_at)}</span>
                    {f.session_id && (
                      <>
                        <span aria-hidden className="hidden wide:inline">
                          ·
                        </span>
                        <Link href={`/app/s/${f.session_id}`} className="hidden shrink-0 underline underline-offset-2 hover:text-text wide:inline">
                          Open task
                        </Link>
                      </>
                    )}
                  </p>
                </div>
                <div className="-mr-1.5 flex shrink-0 items-center wide:gap-1.5">
                  {f.session_id && (
                    <Link href={`/app/s/${f.session_id}`} className="rounded-lg p-2 text-muted transition-colors hover:bg-bg-subtle hover:text-text wide:hidden" aria-label={`Open the task ${f.name} is from`} title="Open task">
                      <MessageSquare className="h-4 w-4" />
                    </Link>
                  )}
                  <a href={`/api/files/${f.id}?download`} className="rounded-lg p-2 text-muted transition-colors hover:bg-bg-subtle hover:text-text" aria-label={`Download ${f.name}`}>
                    <Download className="h-4 w-4" />
                  </a>
                  <button
                    type="button"
                    className="rounded-lg p-2 text-faint transition-colors hover:bg-danger-soft hover:text-danger"
                    aria-label={`Delete ${f.name}`}
                    onClick={async () => {
                      const ok = await confirm({ title: `Delete ${f.name}?`, body: 'It is removed from Files and from the task that shared it.', confirmLabel: 'Delete', danger: true });
                      if (!ok) return;
                      try {
                        await api(`/api/files/${f.id}`, { method: 'DELETE' });
                        if (preview?.id === f.id) setPreview(null);
                        toast('File deleted', 'success');
                        files.reload();
                      } catch (e) {
                        toast((e as Error).message, 'error');
                      }
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!files.loading && filtered.length > shown && (
        <div className="mt-3 text-center">
          <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + PAGE)}>
            Show more files
          </Button>
        </div>
      )}
      <Dialog
        open={!!preview}
        onClose={() => setPreview(null)}
        title={preview?.name ?? 'Preview'}
        wide
        footer={
          preview && (
            <>
              {preview.session_id && (
                <Link href={`/app/s/${preview.session_id}`} onClick={() => setPreview(null)} className={buttonClass('secondary', 'sm')}>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden /> Open task
                </Link>
              )}
              <a href={`/api/files/${preview.id}?download`} className={buttonClass('primary', 'sm')}>
                <Download className="h-3.5 w-3.5" aria-hidden /> Download
              </a>
            </>
          )
        }
      >
        {preview && (
          <div className="space-y-3">
            <div className="flex justify-center overflow-hidden rounded-xl border border-border bg-bg-subtle">
              <img src={`/api/files/${preview.id}`} alt={preview.name} className="max-h-[62dvh] w-auto max-w-full object-contain" />
            </div>
            <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">
              {previewAgent && <AgentAvatar icon={previewAgent.icon} color={previewAgent.color} size={16} still />}
              <span>{previewAgent?.name ?? (preview.source === 'user' ? 'You' : 'Agent')}</span>
              <span aria-hidden>·</span>
              <span>{formatBytes(preview.size)}</span>
              <span aria-hidden>·</span>
              <span>{timeAgo(preview.created_at)}</span>
            </p>
          </div>
        )}
      </Dialog>
    </div>
  );
}
