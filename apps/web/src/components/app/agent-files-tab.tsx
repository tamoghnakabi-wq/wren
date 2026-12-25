'use client';

import { FileText, Image as ImageIcon, Pin, Plus, Search, X } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import type { Agent, Artifact } from '@/lib/client/types';
import { droppedFiles, FOLDER_DROPPED, uploadFile } from '@/lib/client/upload';
import { Button, cx, Dialog, EmptyState, formatBytes, Input, LoadFailed, SkeletonList, timeAgo, useToast } from '../ui';
import { useApp } from './provider';

// The files an agent always has (its Files tab): a CV, a style guide, course notes. They go with every new task,
// so they needn't be attached each time. The files stay in Files; taking one off here only stops that.

const MAX = 10;

/** What the agent can do with a file, said when it can't read what is in it. */
const unread = (f: Artifact) => {
  if (/^image\/(png|jpeg|gif|webp)$/.test(f.mime) || f.mime.startsWith('text/') || f.mime === 'application/json') return null;
  if (f.mime === 'application/pdf' || /\.(pdf|docx|md|txt|csv|json|ya?ml|log|py|js|ts|html|css|xml|sql|toml|ini|tex|rst)$/i.test(f.name)) return null;
  return 'Agents get its name, not what’s in it';
};

export function AgentFilesTab({ agent }: { agent: Agent }) {
  const { userId } = useApp();
  const toast = useToast();
  const pins = useLive<{ artifact_id: string; created_at: string }>({ table: 'agent_files', eq: { agent_id: agent.id, user_id: userId }, order: { column: 'created_at', ascending: true }, pk: 'artifact_id', realtimeFilter: { column: 'agent_id', value: agent.id } });
  const ids = pins.rows.map((p) => p.artifact_id);
  const files = useLive<Artifact>({ table: 'artifacts', eq: { user_id: userId }, inList: { column: 'id', values: ids }, enabled: ids.length > 0 });
  const byId = new Map(files.rows.map((f) => [f.id, f]));
  const input = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [over, setOver] = useState(false);
  const room = MAX - ids.length;

  const add = async (picked: string[]) => {
    await api(`/api/agents/${agent.id}/files`, { body: { files: picked } });
    pins.reload();
  };
  const upload = async (list: File[]) => {
    if (!list.length || adding) return;
    if (list.length > room) return void toast(room ? `${agent.name} can take ${room} more ${room === 1 ? 'file' : 'files'}, up to ${MAX}.` : `${agent.name} already has ${MAX} files, the most an agent can always have.`, 'error');
    setAdding(true);
    try {
      const up = [];
      for (const f of list) up.push(await uploadFile(f));
      await add(up.map((a) => a.artifactId));
      toast(up.length === 1 ? `${agent.name} now always has ${up[0].name}` : `${agent.name} now always has these ${up.length} files`, 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setAdding(false);
    }
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const d = droppedFiles(e.dataTransfer);
    if (d.folders) toast(FOLDER_DROPPED, 'error');
    void upload(d.files);
  };

  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" loading={adding} disabled={room <= 0} onClick={() => input.current?.click()}>
        <Plus className="h-4 w-4" aria-hidden /> Upload
      </Button>
      <Button size="sm" variant="secondary" disabled={adding || room <= 0} onClick={() => setChoosing(true)}>
        Choose from Files
      </Button>
    </div>
  );

  if (pins.loading) return <SkeletonList rows={3} avatar={false} />;
  if (pins.error && !pins.rows.length) return <LoadFailed what="these files" retry={pins.reload} />;
  return (
    <div onDragOver={(e) => (e.preventDefault(), e.dataTransfer.types.includes('Files') && setOver(true))} onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(false)} onDrop={drop} className={cx('rounded-2xl transition-shadow', over && 'ring-2 ring-primary/40 ring-offset-4 ring-offset-bg')}>
      <input ref={input} type="file" multiple hidden onChange={(e) => (void upload([...(e.target.files ?? [])]), (e.target.value = ''))} aria-label="Upload files" />
      {!ids.length ? (
        <EmptyState icon={<Pin className="h-6 w-6" />} title="No files yet" action={actions}>
          Give {agent.name} files it should always have: your CV, a style guide, course notes. They go with every new task, so you don’t attach them each time. Drop them here, or upload.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-prose text-sm text-muted">{agent.name} gets these with every new task. A file you add now also goes with your next message in tasks already going.</p>
            {actions}
          </div>
          <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-card">
            {pins.rows.map((p) => {
              const f = byId.get(p.artifact_id);
              const note = f && unread(f);
              return (
                <li key={p.artifact_id} className="flex items-center gap-3 px-4 py-3">
                  {f?.mime.startsWith('image/') ? <img src={`/api/files/${f.id}`} alt="" loading="lazy" className="h-10 w-10 shrink-0 rounded-lg border border-border object-cover" /> : <FileIcon mime={f?.mime} />}
                  <div className="min-w-0 flex-1">
                    {f ? (
                      <a href={`/api/files/${f.id}`} target="_blank" rel="noreferrer" className="block truncate text-sm font-medium hover:underline">
                        {f.name}
                      </a>
                    ) : (
                      <span className="block h-4 w-40 animate-pulse rounded bg-bg-subtle" />
                    )}
                    <p className={cx('truncate text-[12.5px]', note ? 'text-warning' : 'text-faint')}>{f ? (note ?? `${formatBytes(f.size)} · added ${timeAgo(p.created_at)}`) : ' '}</p>
                  </div>
                  <button
                    type="button"
                    disabled={removing === p.artifact_id}
                    onClick={async () => {
                      setRemoving(p.artifact_id);
                      try {
                        await api(`/api/agents/${agent.id}/files?file=${p.artifact_id}`, { method: 'DELETE' });
                      } catch (e) {
                        toast((e as Error).message, 'error');
                      } finally {
                        setRemoving(null);
                        pins.reload();
                      }
                    }}
                    title="Stop giving this file (it stays in Files)"
                    aria-label={`Stop giving ${f?.name ?? 'this file'}`}
                    className="rounded-md p-1.5 text-faint transition-colors hover:bg-bg-subtle hover:text-text disabled:opacity-50"
                  >
                    <X className="h-4 w-4" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="text-[12.5px] text-faint tabular-nums">
            {ids.length} of {MAX}. Every task reads them again, so keep to what {agent.name} really needs.
          </p>
        </div>
      )}
      {choosing && <ChooseFiles room={room} has={new Set(ids)} onClose={() => setChoosing(false)} onAdd={add} />}
    </div>
  );
}

const FileIcon = ({ mime }: { mime?: string }) => {
  const I = mime?.startsWith('image/') ? ImageIcon : FileText;
  return (
    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-bg-subtle text-muted">
      <I className="h-[18px] w-[18px]" aria-hidden />
    </span>
  );
};

/** Files the user already has: their own uploads and what agents made (not screenshots, one per browser step). */
function ChooseFiles({ room, has, onClose, onAdd }: { room: number; has: Set<string>; onClose: () => void; onAdd: (ids: string[]) => Promise<void> }) {
  const { userId } = useApp();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const files = useLive<Artifact>({ table: 'artifacts', eq: { user_id: userId }, inList: { column: 'kind', values: ['upload', 'file'] }, order: { column: 'created_at' }, limit: 300 });
  const words = q.trim().toLowerCase();
  const rows = files.rows.filter((f) => !has.has(f.id) && f.name.toLowerCase().includes(words)).slice(0, 80);
  return (
    <Dialog
      open
      busy={saving}
      onClose={onClose}
      title="Choose from Files"
      footer={
        <>
          <Button variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={saving}
            disabled={!picked.length}
            onClick={async () => {
              setSaving(true);
              try {
                await onAdd(picked);
                onClose();
              } catch (e) {
                toast((e as Error).message, 'error');
                setSaving(false);
              }
            }}
          >
            {picked.length > 1 ? `Add ${picked.length} files` : 'Add file'}
          </Button>
        </>
      }
    >
      <div className="relative mb-3">
        <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-faint" aria-hidden />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a file…" aria-label="Find a file" className="pl-9" />
      </div>
      {files.loading ? (
        <SkeletonList rows={4} avatar={false} />
      ) : !rows.length ? (
        <p className="py-8 text-center text-sm text-muted">{words ? 'No file with that name.' : 'No other files yet.'}</p>
      ) : (
        <ul className="-mx-2 max-h-[46dvh] overflow-y-auto scrollbar-thin">
          {rows.map((f) => {
            const on = picked.includes(f.id);
            return (
              <li key={f.id}>
                <label className={cx('flex cursor-pointer items-center gap-3 rounded-xl px-2 py-2 transition-colors hover:bg-bg-subtle', !on && picked.length >= room && 'cursor-default opacity-50')}>
                  <input type="checkbox" checked={on} disabled={!on && picked.length >= room} onChange={() => setPicked(on ? picked.filter((x) => x !== f.id) : [...picked, f.id])} className="h-4 w-4 accent-[var(--color-primary)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">{f.name}</span>
                    <span className="block text-[12px] text-faint">
                      {formatBytes(f.size)} · {timeAgo(f.created_at)}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
