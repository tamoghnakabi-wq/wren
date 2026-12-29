'use client';

import Link from 'next/link';
import { CalendarClock, Check, Copy, FolderInput, Link2, MoreHorizontal, Pause, Pencil, Play, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from '@/lib/client/api';
import { describeCronClient, nextLabel } from '@/lib/client/cron';
import { useDesktop, type WatchedFolder } from '@/lib/client/desktop';
import { useLive } from '@/lib/client/live';
import type { Agent, Schedule, StartLink } from '@/lib/client/types';
import { Badge, Button, ButtonLink, cx, Dialog, Dot, Input, Label, Menu, SkeletonList, Textarea, timeAgo, useConfirm, useToast } from '../ui';
import { useApp } from './provider';

// What starts this agent without the user typing here (its Automations tab): the clock (schedules), a private link
// that takes whatever is sent to it (an iPhone's Share button, a script), and files arriving in a folder on this
// computer. The last two are answered with approvals on, whatever the agent may do by itself otherwise.

export function AutomationsTab({ agent }: { agent: Agent }) {
  return (
    <div className="space-y-10">
      <Schedules agent={agent} />
      <StartLinks agent={agent} />
      <WatchedFolders agent={agent} />
    </div>
  );
}

function Section({ title, about, action, children }: { title: string; about: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          <p className="mt-0.5 max-w-prose text-[13.5px] text-muted">{about}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

const List = ({ children }: { children: ReactNode }) => <ul className="divide-y divide-border rounded-2xl border border-border bg-surface shadow-card">{children}</ul>;

function Row({ icon: Icon, title, off, sub, problem, actions }: { icon: typeof Link2; title: ReactNode; off?: boolean; sub: ReactNode; problem?: string; actions?: ReactNode }) {
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span className={cx('mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl', off ? 'bg-bg-subtle text-faint' : 'bg-bg-subtle text-text')}>
        <Icon className="h-[18px] w-[18px]" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <span className={cx('truncate', off && 'text-muted')}>{title}</span>
          {off && <Badge>Paused</Badge>}
        </p>
        <p className="mt-0.5 text-[12.5px] text-muted">{sub}</p>
        {problem && (
          <p className="mt-1.5 flex items-start gap-1.5 text-[12.5px] text-warning">
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /> <span>{problem}</span>
          </p>
        )}
      </div>
      {actions}
    </li>
  );
}

const More = ({ what, items }: { what: string; items: Parameters<typeof Menu>[0]['items'] }) => (
  <Menu
    items={items}
    trigger={(p) => (
      <button type="button" {...p} aria-label={`Options for ${what}`} className="rounded-lg p-1.5 text-faint transition-colors hover:bg-bg-subtle hover:text-text">
        <MoreHorizontal className="h-4 w-4" aria-hidden />
      </button>
    )}
  />
);

// ---------------------------------------------------------------- schedules

function Schedules({ agent }: { agent: Agent }) {
  const { userId } = useApp();
  const s = useLive<Schedule>({ table: 'schedules', eq: { agent_id: agent.id, user_id: userId }, order: { column: 'next_run_at', ascending: true } });
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);
  return (
    <Section
      title="At a set time"
      about={`${agent.name} starts by itself every day, every week, or once.`}
      action={
        <ButtonLink size="sm" variant="secondary" href={`/app/schedules?agent=${agent.id}`}>
          <CalendarClock className="h-4 w-4" aria-hidden /> {s.rows.length ? 'Manage schedules' : 'Add a schedule'}
        </ButtonLink>
      }
    >
      {s.loading ? (
        <SkeletonList rows={1} avatar={false} />
      ) : (
        !!s.rows.length && (
          <List>
            {s.rows.map((x) => (
              <Row
                key={x.id}
                icon={CalendarClock}
                title={x.name}
                off={!x.enabled && !!x.cron}
                sub={
                  <>
                    {x.cron ? describeCronClient(x.cron) : 'Once'}
                    {(x.enabled || !x.cron) && (
                      <>
                        <Dot />
                        {!x.enabled ? 'didn’t start' : !x.next_run_at ? 'pending' : `${x.cron ? 'next ' : ''}${nextLabel(x.next_run_at)}`}
                      </>
                    )}
                  </>
                }
              />
            ))}
          </List>
        )
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- start links

function StartLinks({ agent }: { agent: Agent }) {
  const { userId } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const links = useLive<StartLink>({ table: 'start_links', eq: { agent_id: agent.id, user_id: userId }, order: { column: 'created_at', ascending: true }, realtimeFilter: { column: 'agent_id', value: agent.id } });
  const [editing, setEditing] = useState<StartLink | 'new' | null>(null);
  const [ready, setReady] = useState<{ name: string; address: string } | null>(null);
  const change = async (l: StartLink, b: Record<string, unknown>) => {
    try {
      const r = await api<{ address?: string }>(`/api/links/${l.id}`, { method: 'PATCH', body: b });
      links.reload();
      if (r.address) setReady({ name: l.name, address: r.address });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <Section
      title="From your phone, or anywhere"
      about={`A private link starts a task for ${agent.name} with whatever you send to it: a page or photo from your iPhone’s Share button, or anything from a script.`}
      action={
        <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
          <Plus className="h-4 w-4" aria-hidden /> New link
        </Button>
      }
    >
      {links.loading ? (
        <SkeletonList rows={1} avatar={false} />
      ) : (
        !!links.rows.length && (
          <List>
            {links.rows.map((l) => (
              <Row
                key={l.id}
                icon={Link2}
                title={l.name}
                off={l.paused}
                sub={
                  <>
                    {l.instructions && <span className="mb-0.5 line-clamp-2 block text-text/80">{l.instructions}</span>}
                    {l.uses ? (
                      <>
                        Used {l.uses === 1 ? 'once' : `${l.uses} times`}, {timeAgo(l.last_used_at)}
                        {l.last_session_id && (
                          <>
                            <Dot />
                            <Link href={`/app/s/${l.last_session_id}`} className="underline decoration-border-strong underline-offset-2 hover:text-text">
                              last task
                            </Link>
                          </>
                        )}
                      </>
                    ) : (
                      'Not used yet'
                    )}
                  </>
                }
                actions={
                  <More
                    what={l.name}
                    items={[
                      { label: 'Edit', icon: Pencil, onSelect: () => setEditing(l) },
                      { label: l.paused ? 'Turn on' : 'Pause', icon: l.paused ? Play : Pause, onSelect: () => void change(l, { paused: !l.paused }) },
                      {
                        label: 'New address',
                        icon: RefreshCw,
                        onSelect: async () => {
                          if (await confirm({ title: `Make a new address for “${l.name}”?`, body: 'The old one stops working right away, so put the new one in your shortcut or script.', confirmLabel: 'Make a new address' })) void change(l, { newAddress: true });
                        },
                      },
                      {
                        label: 'Delete',
                        icon: Trash2,
                        danger: true,
                        onSelect: async () => {
                          if (!(await confirm({ title: `Delete “${l.name}”?`, body: 'Its address stops working right away. Tasks it started stay.', confirmLabel: 'Delete link', danger: true }))) return;
                          await api(`/api/links/${l.id}`, { method: 'DELETE' }).catch((e: Error) => toast(e.message, 'error'));
                          links.reload();
                        },
                      },
                    ]}
                  />
                }
              />
            ))}
          </List>
        )
      )}
      {editing && (
        <LinkForm
          agent={agent}
          link={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(made) => {
            setEditing(null);
            links.reload();
            if (made) setReady(made);
          }}
        />
      )}
      {ready && <LinkReady agent={agent} {...ready} onClose={() => setReady(null)} />}
    </Section>
  );
}

function LinkForm({ agent, link, onClose, onSaved }: { agent: Agent; link: StartLink | null; onClose: () => void; onSaved: (made?: { name: string; address: string }) => void }) {
  const toast = useToast();
  const [name, setName] = useState(link?.name ?? 'My iPhone');
  const [instructions, setInstructions] = useState(link?.instructions ?? '');
  const [saving, setSaving] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      if (link) {
        await api(`/api/links/${link.id}`, { method: 'PATCH', body: { name, instructions } });
        onSaved();
      } else {
        const r = await api<{ address: string }>('/api/links', { body: { agentId: agent.id, name, instructions } });
        onSaved({ name: name.trim(), address: r.address });
      }
    } catch (err) {
      toast((err as Error).message, 'error');
      setSaving(false);
    }
  };
  return (
    <Dialog open busy={saving} onClose={onClose} title={link ? 'Edit link' : 'New link'}>
      <form onSubmit={save} className="space-y-4">
        <div>
          <Label htmlFor="link-name">Name</Label>
          <Input id="link-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus />
        </div>
        <div>
          <Label htmlFor="link-do" hint="Optional">
            What should {agent.name} do with what you send?
          </Label>
          <Textarea id="link-do" value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={4000} rows={3} placeholder="Summarise it in five lines and tell me if I need to do anything." />
          <p className="mt-1.5 text-[12.5px] text-faint">Leave it empty to say what you want each time you send something.</p>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saving} disabled={!name.trim()}>
            {link ? 'Save' : 'Create link'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function CopyField({ value, label }: { value: string; label: string }) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-stretch overflow-hidden rounded-xl border border-border bg-bg-subtle">
      <code className="min-w-0 flex-1 overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] whitespace-pre scrollbar-thin">{value}</code>
      <button
        type="button"
        aria-label={`Copy ${label}`}
        onClick={() =>
          navigator.clipboard.writeText(value).then(
            () => {
              setDone(true);
              setTimeout(() => setDone(false), 1800);
            },
            () => toast('Couldn’t copy. Select the text and copy it yourself.', 'error'),
          )
        }
        className="flex shrink-0 items-center gap-1.5 border-l border-border bg-surface px-3 text-[13px] font-medium transition-colors hover:bg-surface-2"
      >
        {done ? <Check className="h-3.5 w-3.5 text-success" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
        {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

const HOW = [
  { id: 'text', label: 'iPhone: links and text' },
  { id: 'files', label: 'iPhone: photos and files' },
  { id: 'script', label: 'Script' },
] as const;

/** The address, which Wren can't show again, and how to use it. */
function LinkReady({ agent, name, address, onClose }: { agent: Agent; name: string; address: string; onClose: () => void }) {
  const [how, setHow] = useState<(typeof HOW)[number]['id']>('text');
  const b = (t: string) => <strong className="font-medium text-text">{t}</strong>;
  const steps = [
    <>Open {b('Shortcuts')} and tap {b('+')}. Name it “Send to {agent.name}”.</>,
    <>Tap the {b('ⓘ')} button and turn on {b('Show in Share Sheet')}.</>,
    ...(how === 'files' ? [<>For photos, add {b('Convert Image')} and choose JPEG. Skip this for PDFs.</>] : []),
    <>Add {b('Get Contents of URL')} and paste the address into it.</>,
    how === 'text' ? (
      <>Open its options. Set Method to {b('POST')} and Request Body to {b('JSON')}, then add a Text field called {b('text')} with {b('Shortcut Input')} as its value.</>
    ) : (
      <>Open its options. Set Method to {b('POST')} and Request Body to {b('File')}, then choose the photo or {b('Shortcut Input')}.</>
    ),
    <>In any app, tap Share and pick “Send to {agent.name}”.</>,
  ];
  return (
    <Dialog open wide onClose={onClose} title={`“${name}” is ready`} footer={<Button onClick={onClose}>Done</Button>}>
      <div className="space-y-5">
        <div>
          <CopyField value={address} label="the address" />
          <p className="mt-2 text-[13px] text-muted">
            Copy it now: Wren can’t show it again. Anyone who has it can start tasks for {agent.name}, so keep it to yourself. These tasks ask you before anything sensitive, and nobody sees the answers but you.
          </p>
        </div>
        <div>
          <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="How will you use it?">
            {HOW.map((h) => (
              <button key={h.id} type="button" aria-pressed={how === h.id} onClick={() => setHow(h.id)} className={cx('rounded-full border px-3 py-1.5 text-[13px] font-medium transition-colors', how === h.id ? 'border-primary bg-primary text-primary-fg' : 'border-border bg-surface text-muted hover:border-border-strong hover:text-text')}>
                {h.label}
              </button>
            ))}
          </div>
          {how === 'script' ? (
            <div className="space-y-3 text-sm text-muted">
              <p>Send text:</p>
              <CopyField label="the text command" value={`curl ${address} \\\n  -H 'content-type: application/json' \\\n  -d '{"text": "What should I cook tonight?"}'`} />
              <p>Send a file, up to 4 MB:</p>
              <CopyField label="the file command" value={`curl ${address} -F 'text=What does this say?' -F file=@letter.pdf`} />
            </div>
          ) : (
            <ol className="space-y-2.5 text-sm text-muted">
              {steps.map((s, i) => (
                <li key={i} className="flex gap-3">
                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-bg-subtle text-[11.5px] font-semibold text-text tabular-nums">{i + 1}</span>
                  <span className="min-w-0">{s}</span>
                </li>
              ))}
            </ol>
          )}
          {how === 'files' && <p className="mt-3 text-[12.5px] text-faint">One photo or file at a time, up to 4 MB.</p>}
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- watched folders

function WatchedFolders({ agent }: { agent: Agent }) {
  const d = useDesktop();
  const toast = useToast();
  const confirm = useConfirm();
  const can = !!d?.watchedFolders;
  const [rows, setRows] = useState<WatchedFolder[] | null>(null);
  const [editing, setEditing] = useState<WatchedFolder | 'new' | null>(null);
  const load = useCallback(() => {
    d?.watchedFolders?.().then(setRows, () => {});
  }, [d]);
  useEffect(() => {
    if (!d?.watchedFolders) return;
    load();
    return d.onStatus(load); // sent when a folder started a task, among others
  }, [d, load]);
  const act = async (p?: Promise<WatchedFolder[]>) => {
    try {
      const r = await p;
      if (r) setRows(r);
    } catch (e) {
      toast(ipcMessage(e), 'error');
    }
  };
  const mine = (rows ?? []).filter((r) => r.agentId === agent.id);
  return (
    <Section
      title="When a file arrives in a folder"
      about={
        can
          ? `Drop a PDF or a scan in a folder on this computer and ${agent.name} starts on it, right here.`
          : d
            ? 'This needs a newer version of the Wren app. Update it, then set this up here.'
            : `Drop a PDF or a scan in a folder and ${agent.name} starts on it. Set this up in the Wren app on the computer that has the folder.`
      }
      action={
        can && (
          <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
            <Plus className="h-4 w-4" aria-hidden /> Watch a folder
          </Button>
        )
      }
    >
      {can && !!mine.length && (
        <List>
          {mine.map((w) => (
            <Row
              key={w.id}
              icon={FolderInput}
              title={w.folder}
              off={w.paused}
              problem={w.problem}
              sub={
                <>
                  <span className="mb-0.5 line-clamp-2 block text-text/80">{w.instructions}</span>
                  {w.lastAt ? (
                    <>
                      Last started {timeAgo(w.lastAt)}
                      {w.lastSessionId && (
                        <>
                          <Dot />
                          <Link href={`/app/s/${w.lastSessionId}`} className="underline decoration-border-strong underline-offset-2 hover:text-text">
                            last task
                          </Link>
                        </>
                      )}
                    </>
                  ) : (
                    'Waiting for the first new file'
                  )}
                </>
              }
              actions={
                <More
                  what={w.folder}
                  items={[
                    { label: 'Edit', icon: Pencil, onSelect: () => setEditing(w) },
                    { label: w.paused ? 'Turn on' : 'Pause', icon: w.paused ? Play : Pause, onSelect: () => void act(d?.setWatchedFolder?.(w.id, { paused: !w.paused })) },
                    {
                      label: 'Stop watching',
                      icon: Trash2,
                      danger: true,
                      onSelect: async () => {
                        if (await confirm({ title: 'Stop watching this folder?', body: 'The folder and its files stay as they are.', confirmLabel: 'Stop watching', danger: true })) void act(d?.unwatchFolder?.(w.id));
                      },
                    },
                  ]}
                />
              }
            />
          ))}
        </List>
      )}
      {editing && <WatchForm agent={agent} watch={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={setRows} />}
    </Section>
  );
}

/** What the desktop app refused with, without Electron's wrapping. */
const ipcMessage = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

function WatchForm({ agent, watch, onClose, onSaved }: { agent: Agent; watch: WatchedFolder | null; onClose: () => void; onSaved: (r: WatchedFolder[]) => void }) {
  const d = useDesktop();
  const toast = useToast();
  const [instructions, setInstructions] = useState(watch?.instructions ?? '');
  const [saving, setSaving] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!instructions.trim() || saving) return;
    setSaving(true);
    try {
      const r = watch ? await d?.setWatchedFolder?.(watch.id, { instructions }) : await d?.watchFolder?.(agent.id, instructions);
      if (r) {
        onSaved(r);
        onClose();
      } else setSaving(false); // the folder dialog was cancelled: what they wrote stays
    } catch (err) {
      toast(ipcMessage(err), 'error');
      setSaving(false);
    }
  };
  return (
    <Dialog open busy={saving} onClose={onClose} title={watch ? `Edit ${watch.folder}` : 'Watch a folder'}>
      <form onSubmit={save} className="space-y-4">
        <div>
          <Label htmlFor="watch-do">What should {agent.name} do with each new file?</Label>
          <Textarea id="watch-do" value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={4000} rows={4} autoFocus placeholder="Rename it by date and company, move it to the right folder in Documents, and tell me what it is." />
          <p className="mt-1.5 text-[12.5px] text-faint">
            Files that arrive together start one task. {agent.name} asks you before anything sensitive. Have it save results outside this folder, or each result counts as a new file.
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saving} disabled={!instructions.trim()}>
            {watch ? 'Save' : 'Choose folder…'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
