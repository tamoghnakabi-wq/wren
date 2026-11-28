'use client';

import { Check, ClipboardCopy } from 'lucide-react';
import { useState } from 'react';
import { api } from '@/lib/client/api';
import { MEMORY_IMPORT_PROMPT, splitMemories, type FoundMemory } from '@/lib/client/memory-import';
import { Button, cx, Dialog, Textarea, useToast } from '../ui';

// "Bring over what another AI knows" (as Muse offers it): copy a prompt into ChatGPT, Claude or Gemini, paste its
// answer back, tick the memories to keep, save. Nothing is saved until the user has looked at each one.

export function MemoryImport({ agentId, agentName, onClose, onSaved }: { agentId: string; agentName: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [answer, setAnswer] = useState('');
  const [found, setFound] = useState<FoundMemory[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const kept = found?.filter((f) => f.keep) ?? [];

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(MEMORY_IMPORT_PROMPT);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Couldn’t copy. Select the text and copy it yourself.', 'error');
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const r = await api<{ added: number; skipped: number }>(`/api/agents/${agentId}/memories`, { body: { facts: kept.map((k) => k.text) } });
      toast(`${agentName} now remembers ${r.added} more thing${r.added === 1 ? '' : 's'}${r.skipped ? ` (${r.skipped} already known)` : ''}.`, 'success');
      onSaved();
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error');
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      busy={saving}
      title={found ? 'Check what to keep' : 'Bring over what another AI knows'}
      footer={
        found ? (
          <>
            <Button variant="ghost" onClick={() => setFound(null)} disabled={saving}>
              Back
            </Button>
            <Button onClick={save} loading={saving} disabled={!kept.length}>
              Save {kept.length} {kept.length === 1 ? 'memory' : 'memories'}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              disabled={!answer.trim()}
              onClick={() => {
                const f = splitMemories(answer);
                if (!f.length) toast('No memories found in that. Paste the list the other AI wrote.', 'error');
                else setFound(f);
              }}
            >
              Next
            </Button>
          </>
        )
      }
    >
      {!found ? (
        <div className="space-y-4">
          <div>
            <p className="text-sm">
              <span className="font-medium">1.</span> Copy this and send it to ChatGPT, Claude or Gemini, where you’ve talked the most.
            </p>
            <div className="relative mt-2">
              <pre className="max-h-40 overflow-auto rounded-xl border border-border bg-bg-subtle p-3 pr-24 text-[12.5px] leading-relaxed whitespace-pre-wrap">{MEMORY_IMPORT_PROMPT}</pre>
              <Button size="sm" variant="secondary" className="absolute top-2 right-2" onClick={copy}>
                {copied ? <Check className="h-4 w-4" /> : <ClipboardCopy className="h-4 w-4" />} {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </div>
          <div>
            <label htmlFor="memory-answer" className="text-sm">
              <span className="font-medium">2.</span> Paste its answer here.
            </label>
            <Textarea id="memory-answer" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={8} maxLength={40000} className="mt-2" placeholder="- I'm a software engineering student…" />
            <p className="mt-1.5 text-[12.5px] text-muted">You’ll see each memory before anything is saved.</p>
          </div>
        </div>
      ) : (
        <div>
          <p className="mb-3 text-sm text-muted">
            {agentName} gets these with every task. Untick anything that’s wrong or you’d rather it didn’t know{found.some((f) => !f.keep) ? '; lines that look like a password or key start unticked' : ''}.
          </p>
          <ul className="max-h-[50vh] divide-y divide-border overflow-auto rounded-xl border border-border">
            {found.map((f, i) => (
              <li key={i}>
                <label className="flex cursor-pointer items-start gap-3 px-3.5 py-2.5 hover:bg-bg-subtle">
                  <input type="checkbox" checked={f.keep} onChange={() => setFound((cur) => cur!.map((x, j) => (j === i ? { ...x, keep: !x.keep } : x)))} className="mt-0.5 h-4 w-4 accent-[var(--color-text)]" />
                  <span className={cx('text-sm', !f.keep && 'text-faint line-through')}>{f.text}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Dialog>
  );
}
