'use client';

import { NotebookPen } from 'lucide-react';
import { useState } from 'react';
import { api } from '@/lib/client/api';
import type { Agent } from '@/lib/client/types';
import { Button, EmptyState, Textarea, useToast } from '../ui';

// An agent's playbook (its Playbook tab): what it wrote down about how to work for this user (memory.add_lesson) —
// conventions, quirks of tools and sites, mistakes not to repeat — given with every new task. The user can edit or
// clear any of it. While they edit, a lesson the agent adds meanwhile isn't pulled in under them.

const MAX = 8000;

export function PlaybookTab({ agent }: { agent: Agent }) {
  const toast = useToast();
  const saved = agent.playbook ?? '';
  const [committed, setCommitted] = useState<{ base: string; text: string } | null>(null);
  if (committed && (saved !== committed.base || saved === committed.text)) setCommitted(null);
  const current = committed ? committed.text : saved;
  const [draft, setDraft] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const text = draft ?? current;

  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/agents/${agent.id}/playbook`, { method: 'PUT', body: { playbook: text } });
      toast('Playbook saved', 'success');
      setCommitted({ base: saved, text });
      setDraft(null);
      setEditing(false);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!editing && !current.trim())
    return (
      <EmptyState
        icon={<NotebookPen className="h-6 w-6" />}
        title="No lessons yet"
        action={
          <Button variant="secondary" onClick={() => setEditing(true)}>
            Write one
          </Button>
        }
      >
        When {agent.name} works out how to do something here — a convention, a quirk of a tool or site, a mistake not to repeat — it writes it down and reads it at the start of every task. You can add your own too.
      </EmptyState>
    );

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        Lessons {agent.name} wrote down about how to work for you. It reads them at the start of every task. Facts about you are under Memory.
      </p>
      {editing ? (
        <>
          <Textarea value={text} onChange={(e) => setDraft(e.target.value.slice(0, MAX))} maxLength={MAX} rows={14} className="font-mono text-[13px]" aria-label={`${agent.name}'s playbook`} autoFocus />
          <div className="flex items-center gap-2">
            <span className="flex-1 text-[12.5px] text-faint tabular-nums">
              {text.length.toLocaleString()} / {MAX.toLocaleString()} characters
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(null);
                setEditing(false);
              }}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button size="sm" onClick={save} loading={saving} disabled={draft === null || draft === current}>
              Save
            </Button>
          </div>
        </>
      ) : (
        <>
          <ul className="divide-y divide-border rounded-2xl border border-border bg-surface shadow-card">
            {current
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean)
              .map((l, i) => (
                <li key={i} className="flex items-start gap-3 px-4 py-2.5 text-sm">
                  <NotebookPen className="mt-0.5 h-4 w-4 shrink-0 text-faint" aria-hidden />
                  <span className="min-w-0 flex-1 break-words">{l.replace(/^[-*]\s+/, '')}</span>
                </li>
              ))}
          </ul>
          <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
            Edit
          </Button>
        </>
      )}
    </div>
  );
}
