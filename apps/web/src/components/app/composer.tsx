'use client';

import { ArchiveRestore, ArrowUp, ChevronDown, Cloud, Columns2, Laptop, Link2, Loader2, Paperclip, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore, type ClipboardEvent, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { api } from '@/lib/client/api';
import { MAX_MESSAGE_CHARS, PASTE_AS_FILE_CHARS, pastedFileName, READABLE_TEXT_BYTES } from '@/lib/client/paste';
import { droppedFiles, FOLDER_DROPPED, uploadFile, type Attachment } from '@/lib/client/upload';
import { sourceInfo } from '@/lib/client/sources';
import { putAside, readDrafts, STASH_EVENT, takeBack } from '@/lib/client/stash';
import { giveBack, keepUnsent, MAX_FILES, mergeUnsent, onGiveBack, unsentAccount, unsentFor, type Unsent } from '@/lib/client/unsent';
import { isLiveDevice, type Agent } from '@/lib/client/types';
import { AgentAvatar } from '../agent-avatar';
import { cx, formatBytes, useToast } from '../ui';
import { useApp } from './provider';
import { ChatGPTPlanBadge, useUsesChatGPTPlan } from './chatgpt-ui';
import { ANSWER_EVENT, DROP_FILES_EVENT, FILL_EVENT, type AnswerDetail } from './composer-events';

/** Sent with the text the user chose to quote from an agent's answer (the task page's composer adds it). */
export const QUOTE_EVENT = 'wren:quote';
export { ANSWER_EVENT, FILL_EVENT };

const subscribeStash = (cb: () => void) => {
  window.addEventListener('storage', cb);
  window.addEventListener(STASH_EVENT, cb);
  return () => {
    window.removeEventListener('storage', cb);
    window.removeEventListener(STASH_EVENT, cb);
  };
};
/** Focus the box with the caret at the end (after React has put the new text in). */
const caretToEnd = (ta: RefObject<HTMLTextAreaElement | null>) =>
  requestAnimationFrame(() => {
    const el = ta.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });
const stashKeys = () => (/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S');

export function Composer({
  agent,
  onAgentChange,
  sessionId,
  placeholder,
  autoFocus,
  focusKey,
  onSent,
  onSending,
  onSendFailed,
  working,
  stopping,
  onStop,
  compact,
  initialText,
  recall,
}: {
  agent?: Agent;
  onAgentChange?: (a: Agent) => void;
  sessionId?: string;
  placeholder?: string;
  autoFocus?: boolean | 'desktop';
  /** Focuses the box again each time it changes (New task pressed while already here). */
  focusKey?: number;
  /** `compareId`: the task went to two agents, and /app/compare/<id> shows both answers. */
  onSent?: (r: { sessionId: string; runId: string; compareId?: string; localId?: string }) => void;
  onSending?: (pending: { localId: string; text: string; attachments: Attachment[] }) => void;
  onSendFailed?: (localId: string) => void;
  working?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  compact?: boolean;
  /** A draft from a prompt link (`/app?prompt=…`): filled in, never sent until the user sends it. */
  initialText?: string;
  /** What ↑ in an empty box brings back: the user's last message in this task. */
  recall?: string;
}) {
  const { agents, devices, userId } = useApp();
  const toast = useToast();
  // What was typed here before looking at another page comes back (a prompt link's draft goes first).
  const boxKey = sessionId ?? (onAgentChange ? 'new' : undefined);
  const unsentKey = initialText ? undefined : boxKey;
  const [text, setText] = useState(() => (initialText ?? unsentFor(unsentKey)?.text ?? '').slice(0, MAX_MESSAGE_CHARS));
  // A draft someone else may have written (a link can come from anywhere): said so until it's sent.
  const [fromLink, setFromLink] = useState(() => !!initialText?.trim() || !!unsentFor(unsentKey)?.fromLink);
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<Attachment[]>(() => unsentFor(unsentKey)?.files ?? []);
  const filesRef = useRef<Attachment[]>(files);
  // Starting a task opens its page, which would drop anything typed here meanwhile, so the box holds
  // still until then. In a task, a follow-up leaves the box at once and the next one can be written.
  const holding = busy && !sessionId;
  // What's being sent isn't an unsent draft: looking at another page meanwhile doesn't bring it back here.
  useEffect(() => keepUnsent(unsentKey, holding ? { text: '', files: [] } : { text, files, ...(fromLink ? { fromLink: true } : {}) }), [unsentKey, holding, text, files, fromLink]);
  // A message that couldn't be sent, or a file still uploading, may come back when this box has gone (giveBack).
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pendingUploads = useRef(0);
  const pendingNames = useRef<string[]>([]);
  const [uploading, setUploading] = useState(0);
  // A second agent to give the same task to (lib/compare.ts), so the user can keep the better answer.
  const [alsoId, setAlsoId] = useState<string | null>(null);
  const also = alsoId && alsoId !== agent?.id && onAgentChange ? agents.find((a) => a.id === alsoId) : undefined;
  const [runtime, setRuntime] = useState<'cloud' | 'desktop' | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // Drafts put aside with ⌘S (lib/client/stash.ts): how many, for the button that brings one back.
  const drafts = useSyncExternalStore(
    subscribeStash,
    () => {
      try {
        return readDrafts(localStorage, userId).length;
      } catch {
        return 0;
      }
    },
    () => 0,
  );

  useEffect(() => {
    if (!autoFocus) return;
    if (autoFocus === 'desktop' && !window.matchMedia('(pointer: fine)').matches) return;
    ta.current?.focus();
  }, [autoFocus, focusKey, sessionId]);
  // A different agent starts from its own default runtime.
  const [runtimeFor, setRuntimeFor] = useState(agent?.id);
  if (runtimeFor !== agent?.id) {
    setRuntimeFor(agent?.id);
    setRuntime(undefined);
  }

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [text]);

  const desktopOnly = !!sourceInfo(agent?.model?.source)?.desktopOnly;
  const effectiveRuntime = desktopOnly ? 'desktop' : runtime ?? agent?.runtime ?? 'cloud';
  const device = devices.find((d) => d.id === agent?.device_id) ?? devices[0];
  const deviceOnline = device ? isLiveDevice(device) : false;
  const usesPlan = useUsesChatGPTPlan(agent, effectiveRuntime);

  const updateFiles = (next: Attachment[] | ((cur: Attachment[]) => Attachment[])) => {
    setFiles((cur) => {
      const updated = typeof next === 'function' ? next(cur) : next;
      filesRef.current = updated;
      return updated;
    });
  };

  function takeBackUnsent(d: Unsent) {
    setText((cur) => mergeUnsent(d, { text: cur, files: [] }).text);
    updateFiles((cur) => mergeUnsent(d, { text: '', files: cur }).files);
    if (d.fromLink) setFromLink(true);
  }
  useEffect(() => onGiveBack(boxKey, takeBackUnsent));

  // Long text pasted in becomes an attached file; an image pasted on its own (a screenshot) is attached too.
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (holding || !agent) return;
    const pasted = e.clipboardData.getData('text/plain');
    if (!pasted) {
      const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
      if (!images.length) return;
      e.preventDefault();
      void upload(images.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `Pasted image${images.length > 1 ? ` ${i + 1}` : ''}.${f.type.split('/')[1] || 'png'}`, { type: f.type }))));
      return;
    }
    if (pasted.length <= PASTE_AS_FILE_CHARS) return;
    e.preventDefault();
    if (new TextEncoder().encode(pasted).length > READABLE_TEXT_BYTES) {
      toast('That’s over 1 MB of text, more than an agent can read from a message. Save it in a file the agent can open instead.', 'error');
      return;
    }
    const existingNames = [...filesRef.current.map((f) => f.name), ...pendingNames.current];
    void upload([new File([pasted], pastedFileName(existingNames), { type: 'text/plain' })]);
  }

  async function upload(list: File[]) {
    const since = unsentAccount();
    const slots = Math.max(0, MAX_FILES - filesRef.current.length - pendingUploads.current);
    if (list.length > slots) toast('A message can have up to 10 files.', 'error');
    const batch = list.slice(0, slots);
    if (!batch.length) return;
    pendingUploads.current += batch.length;
    for (const f of batch) pendingNames.current.push(f.name);
    setUploading((n) => n + batch.length);
    for (const f of batch) {
      try {
        const a = await uploadFile(f);
        if (mounted.current) updateFiles((cur) => [...cur, a]);
        else giveBack(boxKey, { text: '', files: [a] }, since);
      } catch (e) {
        toast((e as Error).message, 'error');
      } finally {
        pendingUploads.current = Math.max(0, pendingUploads.current - 1);
        const idx = pendingNames.current.indexOf(f.name);
        if (idx >= 0) pendingNames.current.splice(idx, 1);
        setUploading((n) => Math.max(0, n - 1));
      }
    }
  }

  // ⌘S / Ctrl+S puts the draft aside and empties the box; in an empty box it brings back the newest one.
  function stash() {
    if (holding || !agent) return;
    const keys = stashKeys();
    try {
      if (text.trim() || files.length) {
        if (uploading) return toast('Wait for the files to finish uploading, then put the draft aside.', 'error');
        putAside(localStorage, userId, { text, files, ...(fromLink ? { fromLink: true } : {}) });
        setText('');
        updateFiles([]);
        setFromLink(false);
        toast(`Draft put aside. Press ${keys} in an empty box to bring it back.`);
      } else {
        const back = takeBack(localStorage, userId);
        if (!back) return toast(`No drafts put aside. ${keys} puts aside the one you’re writing.`);
        setText(back.draft.text);
        updateFiles(back.draft.files);
        setFromLink(!!back.draft.fromLink);
        if (back.left) toast(`Brought back a draft. ${back.left} more ${back.left === 1 ? 'is' : 'are'} put aside.`);
        caretToEnd(ta);
      }
      window.dispatchEvent(new Event(STASH_EVENT));
    } catch {
      toast('This browser won’t keep drafts (its storage is off or full).', 'error');
    }
  }

  // A quote from an agent's answer (the task page's Quote button) goes at the end of the draft.
  useEffect(() => {
    if (!sessionId) return;
    const onQuote = (e: Event) => {
      const quote = String((e as CustomEvent<string>).detail ?? '').trim();
      if (!quote || holding) return;
      const block = `${quote
        .split('\n')
        .map((l) => `> ${l}`.trimEnd())
        .join('\n')}\n\n`;
      setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${block}` : block).slice(0, MAX_MESSAGE_CHARS));
      caretToEnd(ta);
    };
    window.addEventListener(QUOTE_EVENT, onQuote);
    return () => window.removeEventListener(QUOTE_EVENT, onQuote);
  }, [sessionId, holding]);

  useEffect(() => {
    if (sessionId) return;
    const onFill = (e: Event) => {
      const t = String((e as CustomEvent<string>).detail ?? '').slice(0, MAX_MESSAGE_CHARS);
      if (!t || holding) return;
      setText((cur) => (cur.trim() ? cur : t));
      // Placeholders in [brackets] are for the user to fill in: the first one is selected.
      requestAnimationFrame(() => {
        const el = ta.current;
        if (!el) return;
        el.focus();
        const at = el.value.indexOf('[');
        const end = at >= 0 ? el.value.indexOf(']', at) : -1;
        if (at >= 0 && end > at) el.setSelectionRange(at, end + 1);
        else el.setSelectionRange(el.value.length, el.value.length);
      });
    };
    window.addEventListener(FILL_EVENT, onFill);
    return () => window.removeEventListener(FILL_EVENT, onFill);
  }, [sessionId, holding]);

  // A tapped answer goes through the same send as a typed one (busy state, errors), without touching the draft.
  const sendRef = useRef<(answer?: string) => Promise<boolean>>(async () => false);
  useEffect(() => {
    sendRef.current = send;
  });
  useEffect(() => {
    if (!sessionId) return;
    const onAnswer = (e: Event) => {
      const detail = (e as CustomEvent<AnswerDetail>).detail;
      const answer = (typeof detail === 'string' ? detail : detail?.text ?? '').trim();
      const onDone = typeof detail === 'object' && detail ? detail.onDone : undefined;
      if (!answer || holding) {
        onDone?.(false);
        return;
      }
      void sendRef.current(answer).then((sent) => onDone?.(sent));
    };
    window.addEventListener(ANSWER_EVENT, onAnswer);
    return () => window.removeEventListener(ANSWER_EVENT, onAnswer);
  }, [sessionId, holding]);

  // Files dropped anywhere on the task page are forwarded into this composer's upload queue.
  const uploadRef = useRef<(list: File[]) => Promise<void>>(async () => {});
  useEffect(() => {
    uploadRef.current = upload;
  });
  useEffect(() => {
    if (!sessionId) return;
    const onDropFiles = (e: Event) => {
      const dropped = (e as CustomEvent<File[]>).detail;
      if (!Array.isArray(dropped) || !dropped.length || holding) return;
      void uploadRef.current(dropped);
    };
    window.addEventListener(DROP_FILES_EVENT, onDropFiles);
    return () => window.removeEventListener(DROP_FILES_EVENT, onDropFiles);
  }, [sessionId, holding]);

  async function send(answer?: unknown): Promise<boolean> {
    // `answer`: a tapped option (a string); a click event or nothing means the box's own text.
    const tapped = typeof answer === 'string' ? answer : null;
    if (!agent || busy) return false;
    if (uploading) {
      toast('Your files are still uploading. Send it once they’re done.');
      return false;
    }
    if (tapped === null && !text.trim() && !files.length) return false;
    if (tapped === null && text.length > MAX_MESSAGE_CHARS) {
      toast(`A message can be up to ${MAX_MESSAGE_CHARS.toLocaleString()} characters. Paste longer text and it’s attached as a file.`, 'error');
      return false;
    }
    setBusy(true);
    // What's being sent leaves the box right away, so anything typed or attached meanwhile is a new
    // draft that the answer can't wipe. If sending fails, it comes back (ahead of the new draft).
    const sentText = tapped ?? text;
    const sentFiles = tapped === null ? files : [];
    const since = unsentAccount();
    const localId = sessionId ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : undefined;
    if (sessionId && tapped === null) {
      setText('');
      updateFiles([]);
    }
    if (localId) onSending?.({ localId, text: sentText.trim(), attachments: sentFiles });
    try {
      const r = await api<{ sessionId: string; runId: string; compareId?: string }>('/api/tasks', {
        body: { agentId: agent.id, sessionId, text: sentText, attachments: sentFiles, runtime: sessionId ? undefined : runtime, compareWith: sessionId ? undefined : also?.id },
      });
      if (!sessionId) {
        setText('');
        updateFiles([]);
      }
      if (tapped === null) setFromLink(false);
      onSent?.({ ...r, localId });
      if (sessionId && tapped === null && window.matchMedia('(pointer: fine)').matches) {
        requestAnimationFrame(() => ta.current?.focus());
      }
      return true;
    } catch (e) {
      if (localId) onSendFailed?.(localId);
      if (tapped === null) {
        const back: Unsent = { text: sentText, files: sentFiles, ...(fromLink ? { fromLink: true } : {}) };
        if (!mounted.current) giveBack(boxKey, back, since);
        else if (sessionId) takeBackUnsent(back);
      }
      toast(mounted.current || tapped !== null ? (e as Error).message : `${(e as Error).message} Your message is back in the box you wrote it in.`, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={cx(
        'rounded-[22px] border bg-surface shadow-card transition-[border-color,box-shadow] duration-200 focus-within:border-border-strong focus-within:shadow-pop',
        dragging ? 'border-brand ring-4 ring-[var(--ring)]' : 'border-border',
        compact ? 'p-2' : 'p-3',
      )}
      // Only files: text dragged into the box is the browser's to put in.
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (!holding) setDragging(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
      onDrop={(e) => {
        setDragging(false);
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (holding) return;
        const { files: dropped, folders } = droppedFiles(e.dataTransfer);
        if (folders) toast(FOLDER_DROPPED, 'error');
        void upload(dropped);
      }}
    >
      {dragging && <p className="px-2 pb-1 text-[12.5px] font-medium text-brand-ink">Drop to attach</p>}
      {fromLink && !dragging && (
        <p className="flex items-start gap-1.5 px-2 pb-1.5 text-[12.5px] text-muted">
          <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="flex-1">This message came from a link. Read it before you send it.</span>
          <button type="button" onClick={() => setFromLink(false)} className="text-faint hover:text-text" aria-label="Dismiss">
            <X className="h-3.5 w-3.5" />
          </button>
        </p>
      )}
      {!!files.length && (
        <div className="mb-2 flex flex-wrap gap-1.5 px-1">
          {files.map((f) => (
            <span key={f.artifactId} className="pop-in inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-subtle py-1 pr-1.5 pl-2.5 text-[12.5px]">
              <span className="max-w-[160px] truncate">{f.name}</span>
              <span className="text-faint">{formatBytes(f.size)}</span>
              <button onClick={() => updateFiles((c) => c.filter((x) => x !== f))} disabled={holding} className="text-faint hover:text-text disabled:opacity-50" aria-label={`Remove ${f.name}`}>
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={ta}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (!e.target.value.trim()) setFromLink(false); // the linked draft is gone, so the warning is too
        }}
        onPaste={paste}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
            e.preventDefault();
            send();
          }
          if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            stash();
            return;
          }
          // ↑ in an empty box brings back the last message, to send again or change.
          if (e.key === 'ArrowUp' && !text && recall && !holding && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            const el = e.currentTarget;
            setText(recall);
            // Caret to the end, unless typing has already begun (then it's where the typing put it).
            requestAnimationFrame(() => el.value === recall && el.setSelectionRange(recall.length, recall.length));
          }
        }}
        rows={compact ? 1 : 2}
        placeholder={placeholder ?? (agent ? (also ? `What should ${agent.name} and ${also.name} answer?` : `What should ${agent.name} do?`) : 'Create an agent to get started')}
        className="block w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 text-[15px] leading-relaxed text-text scrollbar-thin placeholder:text-faint focus:outline-none"
        aria-label="Task description"
        disabled={!agent}
        readOnly={holding}
        aria-busy={holding || undefined}
      />
      <div className="mt-1 flex items-center gap-1.5">
        {!sessionId && onAgentChange && (
          <AgentPicker
            agents={agents}
            value={agent?.id}
            onPick={onAgentChange}
            label={agent ? `Agent: ${agent.name}. Change agent` : 'Choose agent'}
            className="flex h-8 items-center gap-1.5 rounded-full border border-border px-1.5 pr-2.5 text-[13px] font-medium whitespace-nowrap transition-colors hover:bg-bg-subtle"
          >
            {(open) => (
              <>
                {agent ? <AgentAvatar icon={agent.icon} color={agent.color} size={22} seed={agent.id} /> : null}
                <span className={cx('max-w-[90px] truncate sm:max-w-[140px]', also && 'hidden sm:inline')}>{agent?.name ?? 'Choose agent'}</span>
                <ChevronDown className={cx('h-3.5 w-3.5 text-faint transition-transform', open && 'rotate-180')} aria-hidden />
              </>
            )}
          </AgentPicker>
        )}
        {!sessionId && onAgentChange && agent && agents.length > 1 && (
          <span className={cx('flex h-8 items-center', also && 'pop-in rounded-full border border-border')}>
            <AgentPicker
              agents={agents.filter((a) => a.id !== agent.id)}
              value={also?.id}
              onPick={(a) => {
                setAlsoId(a.id);
                caretToEnd(ta);
              }}
              title="Ask a second agent too, and compare the answers"
              label={also ? `Also asking ${also.name}. Change` : 'Ask a second agent too, and compare the answers'}
              className={cx('flex h-8 items-center gap-1.5 rounded-full text-[13px] font-medium whitespace-nowrap transition-colors hover:bg-bg-subtle', also ? 'pr-1 pl-1.5' : 'w-8 justify-center text-faint hover:text-text')}
            >
              {() =>
                also ? (
                  <>
                    <AgentAvatar icon={also.icon} color={also.color} size={22} seed={also.id} />
                    <span className="hidden max-w-[90px] truncate sm:inline sm:max-w-[140px]">{also.name}</span>
                  </>
                ) : (
                  <Columns2 className="h-4 w-4" aria-hidden />
                )
              }
            </AgentPicker>
            {also && (
              <button type="button" onClick={() => setAlsoId(null)} aria-label={`Don’t ask ${also.name}`} className="mr-1 rounded-full p-1 text-faint transition-colors hover:bg-bg-subtle hover:text-text">
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            )}
          </span>
        )}
        {!sessionId && agent && (
          <button
            type="button"
            onClick={() => !desktopOnly && setRuntime(effectiveRuntime === 'cloud' ? 'desktop' : 'cloud')}
            title={desktopOnly ? 'This model only runs on your computer' : 'Where this task runs'}
            aria-label={desktopOnly ? `Runs on ${device?.name ?? 'your computer'} (this model only runs there)` : `Runs on ${effectiveRuntime === 'cloud' ? 'the cloud computer' : device?.name ?? 'your computer'}. Switch to ${effectiveRuntime === 'cloud' ? 'your computer' : 'the cloud'}`}
            className="flex h-8 min-w-0 items-center gap-1.5 rounded-full border border-border px-2.5 text-[13px] whitespace-nowrap text-muted transition-colors hover:bg-bg-subtle hover:text-text"
          >
            {effectiveRuntime === 'cloud' ? <Cloud className="h-3.5 w-3.5 shrink-0" /> : <Laptop className="h-3.5 w-3.5 shrink-0" />}
            <span className="max-w-[110px] truncate sm:max-w-[180px]">{effectiveRuntime === 'cloud' ? 'Cloud' : device?.name ?? 'Computer'}</span>
            {effectiveRuntime === 'desktop' && <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', deviceOnline ? 'bg-success' : 'bg-border-strong')} />}
          </button>
        )}
        <button type="button" onClick={() => fileInput.current?.click()} disabled={holding} className="flex h-8 w-8 items-center justify-center rounded-full text-faint transition-colors hover:bg-bg-subtle hover:text-text disabled:opacity-50" aria-label={uploading ? 'Uploading files' : 'Attach files'} title="Attach files">
          {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Paperclip className="h-4 w-4" />}
        </button>
        {drafts > 0 && !text && !files.length && (
          <button
            type="button"
            onClick={stash}
            disabled={holding || !agent}
            className="flex h-8 items-center gap-1 rounded-full px-2 text-[12.5px] text-faint transition-colors hover:bg-bg-subtle hover:text-text disabled:opacity-50"
            aria-label={`Bring back a draft you put aside (${drafts} put aside)`}
            title={`Bring back a draft you put aside (${stashKeys()})`}
          >
            <ArchiveRestore className="h-4 w-4" aria-hidden />
            <span className="tabular-nums">{drafts}</span>
          </button>
        )}
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            // Copied out before the box is emptied, so choosing the same file again (after removing it) counts as a change.
            const picked = Array.from(e.target.files ?? []);
            e.target.value = '';
            upload(picked);
          }}
        />
        <div className="flex-1" />
        {sessionId && working && onStop && !text.trim() && !files.length && !busy && !uploading ? (
          <button
            type="button"
            onClick={onStop}
            disabled={stopping}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-fg transition-[opacity,transform] duration-150 hover:opacity-90 enabled:active:scale-90 disabled:opacity-50"
            aria-label={stopping ? 'Stopping' : 'Stop'}
            title="Stop"
          >
            {stopping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-3.5 w-3.5 fill-current" />}
          </button>
        ) : (
          <button
            type="button"
            onClick={send}
            disabled={!agent || busy || (!text.trim() && !files.length) || !!uploading}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-fg transition-[opacity,transform] duration-150 hover:opacity-90 enabled:active:scale-90 disabled:opacity-30"
            aria-label={busy ? 'Sending' : 'Send'}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4.5 w-4.5" strokeWidth={2.4} />}
          </button>
        )}
      </div>
      {also && agent && (
        <p className="mt-2 px-2 text-[12.5px] text-muted">
          {agent.name} and {also.name} both answer, and you keep the better one. Neither changes your files or sends anything while you compare.
        </p>
      )}
      {usesPlan && <ChatGPTPlanBadge />}
      {!sessionId && agent && effectiveRuntime === 'desktop' && !deviceOnline && (
        <p className="mt-2 px-2 text-[12.5px] text-warning">{device ? `${device.name} is offline — the task will start when it comes online.` : 'No computer is linked yet — install the desktop app to run tasks locally.'}</p>
      )}
    </div>
  );
}

/** A button that opens a list of agents to pick from. */
function AgentPicker({ agents, value, onPick, label, title, className, children }: { agents: Agent[]; value?: string; onPick: (a: Agent) => void; label: string; children: (open: boolean) => ReactNode } & Pick<ComponentProps<'button'>, 'title' | 'className'>) {
  const [open, setOpen] = useState(false);
  // The list drops down from the composer (it sits near the top of the home page), unless there
  // isn't room below and there's more above: then it opens upward, so no agent ends up off screen.
  const [down, setDown] = useState(true);
  // If neither side has room for every agent (a short window), the list shrinks to fit and scrolls.
  const [max, setMax] = useState(320);
  // Moved left by this much on a narrow phone, where it would reach past the edge.
  const [shift, setShift] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  // The list closes on a click elsewhere or Escape (focus goes back to its button).
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      box.current?.querySelector<HTMLElement>('[aria-haspopup]')?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    (box.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? box.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div className="relative" ref={box}>
      <button
        type="button"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const need = Math.min(320, agents.length * 53 + 10);
          const below = window.innerHeight - r.bottom;
          const fits = below >= need + 8 || below >= r.top;
          setDown(fits);
          setShift(Math.min(0, document.documentElement.clientWidth - 12 - (r.left + 256)));
          setMax(Math.max(120, Math.min(320, (fits ? below : r.top) - 12)));
          setOpen((v) => !v);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={title}
        className={className}
        disabled={!agents.length}
      >
        {children(open)}
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="Choose an agent"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const list = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
            const i = list.indexOf(document.activeElement as HTMLElement);
            list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
          }}
          style={{ maxHeight: max, left: shift }}
          className={cx('pop-in absolute z-20 w-64 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-pop scrollbar-thin', down ? 'top-10 origin-top-left' : 'bottom-10 origin-bottom-left')}
        >
          {agents.map((a) => (
            <button
              key={a.id}
              type="button"
              role="option"
              aria-selected={a.id === value}
              onClick={() => {
                onPick(a);
                setOpen(false);
              }}
              className={cx('flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-bg-subtle focus:outline-none focus-visible:bg-bg-subtle', a.id === value && 'bg-bg-subtle')}
            >
              <AgentAvatar icon={a.icon} color={a.color} size={28} seed={a.id} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{a.name}</span>
                <span className="block truncate text-[12px] text-faint">{a.runtime === 'desktop' ? 'On your computer' : 'Cloud computer'}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
