'use client';

import Link from 'next/link';
import { Check, Cloud, Info, Laptop, ShieldCheck } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/client/api';
import { useLive } from '@/lib/client/live';
import { GUEST_SIGNUP } from '@/lib/next-path';
import type { Effort } from '@wren/core/types';
import { EFFORT_LABEL, ENGINE_MODELS, effortChoices, engineModels, mergeOpenAIModels, modelLabel, SOURCES, sourceInfo, type ModelChoice } from '@/lib/client/sources';
import { useDesktop } from '@/lib/client/desktop';
import type { Agent, Connection, Device } from '@/lib/client/types';
import { AGENT_COLORS, AgentAvatar } from '../agent-avatar';
import { CHARACTER_KEYS, CHARACTERS, characterFor, MOOD_LABEL, type CharacterKey, type Mood } from '@/lib/characters';
import { AgentCharacter } from '../agent-character';
import { Badge, Button, Card, cx, Input, Label, Select, Skeleton, Spinner, Switch, Textarea, useToast } from '../ui';
import { AppLogo } from './app-logo';
import { useApp } from './provider';

export interface AgentDraft {
  name: string;
  icon: string;
  color: string;
  instructions: string;
  model: { source: string; model: string; connectionId?: string; effort?: Effort };
  runtime: 'cloud' | 'desktop';
  deviceId: string | null;
  tools: { computer: boolean; browser: boolean; web: boolean; github: boolean; memory: boolean; notify: boolean; screen: boolean; mcp: string[]; agents: string[] };
  autonomy: 'careful' | 'balanced' | 'autonomous';
  memoryEnabled: boolean;
}

export const emptyDraft = (): AgentDraft => ({
  name: '',
  icon: 'pip',
  color: 'violet',
  instructions: '',
  model: { source: '', model: '' },
  runtime: 'cloud',
  deviceId: null,
  tools: { computer: true, browser: true, web: true, github: false, memory: true, notify: true, screen: false, mcp: [], agents: [] },
  autonomy: 'balanced',
  memoryEnabled: true,
});

export function draftFromAgent(a: Agent): AgentDraft {
  const d = emptyDraft();
  return {
    name: a.name,
    icon: characterFor(a.icon),
    color: a.color,
    instructions: a.instructions,
    model: { source: a.model?.source ?? '', model: a.model?.model ?? '', connectionId: a.model?.connectionId, effort: a.model?.effort },
    runtime: a.runtime,
    deviceId: a.device_id,
    tools: { ...d.tools, ...(a.tools as object) } as AgentDraft['tools'],
    autonomy: a.autonomy,
    memoryEnabled: a.memory_enabled,
  };
}

export function toPayload(d: AgentDraft) {
  return {
    name: d.name.trim(),
    icon: d.icon,
    color: d.color,
    instructions: d.instructions,
    model: d.model.source && d.model.model ? { source: d.model.source, model: d.model.model, ...(d.model.connectionId ? { connectionId: d.model.connectionId } : {}), ...(d.model.effort ? { effort: d.model.effort } : {}) } : undefined,
    runtime: d.runtime,
    deviceId: d.deviceId,
    tools: d.tools,
    autonomy: d.autonomy,
    memoryEnabled: d.memoryEnabled,
  };
}

/** What the form still needs before it can be saved, in words. A provider without a model would be dropped on the way (toPayload). */
export const unfinished = (d: AgentDraft): string | null => (!d.name.trim() ? 'Give your agent a name.' : d.model.source && !d.model.model ? 'Choose a model for this agent.' : null);

const AUTONOMY = [
  { id: 'careful', title: 'Careful', body: 'Asks before anything that changes files, sends data, or acts on websites.' },
  { id: 'balanced', title: 'Balanced', body: 'Works freely; asks before deleting, publishing, sending, pushing or spending.' },
  { id: 'autonomous', title: 'Autonomous', body: 'Only stops for critical actions like credentials, payments or system changes.' },
] as const;

const TOOLS: { key: keyof AgentDraft['tools']; title: string; body: string; desktopOnly?: boolean }[] = [
  { key: 'computer', title: 'Computer', body: 'Terminal, code execution and files' },
  { key: 'browser', title: 'Browser', body: 'Browse and use websites' },
  { key: 'web', title: 'Web research', body: 'Read pages and search the web' },
  { key: 'github', title: 'GitHub', body: 'Issues, PRs and repos (connect GitHub first)' },
  { key: 'notify', title: 'Notifications', body: 'Message you about milestones' },
  { key: 'screen', title: 'Screen capture', body: 'See your screen (always asks)', desktopOnly: true },
];

/** `selfId`: the agent being edited (it can't ask itself). */
export function AgentForm({ draft, onChange, selfId }: { draft: AgentDraft; onChange: (d: AgentDraft) => void; selfId?: string }) {
  const { devices, userId, agents, guest } = useApp();
  const inApp = !!useDesktop();
  const others = agents.filter((a) => a.id !== selfId);
  const allAsked = others.slice(0, 20).every((a) => draft.tools.agents.includes(a.id));
  const set = <K extends keyof AgentDraft>(k: K, v: AgentDraft[K]) => onChange({ ...draft, [k]: v });
  const src = sourceInfo(draft.model.source);
  const isEngine = src?.id === 'claude-code' || src?.id === 'codex' || src?.id === 'grok-build' || src?.id === 'opencode';
  const connections = useLive<Connection>({ table: 'connections', eq: { user_id: userId } });
  const mcp = connections.rows.filter((c) => c.provider === 'mcp');

  useEffect(() => {
    if (src?.desktopOnly && draft.runtime !== 'desktop') onChange({ ...draft, runtime: 'desktop' });
  }, [src?.desktopOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  // Without an account there are no cloud computers: a new agent works on this person's own.
  useEffect(() => {
    if (guest && draft.runtime !== 'desktop') onChange({ ...draft, runtime: 'desktop' });
  }, [guest, draft.runtime]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-8">
      <section className="space-y-5">
        <CharacterStudio
          character={characterFor(draft.icon)}
          color={draft.color}
          name={draft.name}
          onCharacter={(k) => set('icon', k)}
          onColor={(c) => set('color', c)}
          nameField={<Input id="agent-name" value={draft.name} maxLength={60} placeholder="e.g. Scout" onChange={(e) => set('name', e.target.value)} />}
        />
        <div>
          <Label htmlFor="agent-instructions" hint="Who this agent is, how it should work, and anything it should always or never do.">
            Instructions
          </Label>
          <Textarea id="agent-instructions" value={draft.instructions} rows={5} maxLength={20000} onChange={(e) => set('instructions', e.target.value)} placeholder="You are my research assistant. Always cite sources…" />
        </div>
      </section>

      <section>
        <h3 className="mb-1 text-base font-semibold">Brain</h3>
        <p className="mb-3 text-[13px] text-muted">Which model the agent uses and who pays for it.</p>
        <ModelPicker draft={draft} onChange={onChange} connections={connections.rows} loadingConnections={connections.loading} />
      </section>

      <section>
        <h3 className="mb-1 text-base font-semibold">Where it works</h3>
        <p className="mb-3 text-[13px] text-muted">Each agent has its own cloud computer, or it can work on your Mac or PC.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <ChoiceCard on={draft.runtime === 'cloud'} disabled={!!src?.desktopOnly || guest} onClick={() => set('runtime', 'cloud')} icon={<Cloud className="h-5 w-5" />} title="Cloud computer" body="Keeps working when your computer is off. Isolated Linux VM with a browser." />
          <ChoiceCard on={draft.runtime === 'desktop'} onClick={() => set('runtime', 'desktop')} icon={<Laptop className="h-5 w-5" />} title="Your computer" body="Uses your files and apps with your permission. Needs the desktop app." />
        </div>
        {guest && (
          <p className="mt-2 text-[12.5px] text-muted">
            Cloud computers need an account.{' '}
            <Link href={GUEST_SIGNUP} className="font-medium text-text underline underline-offset-2">
              Create one
            </Link>
          </p>
        )}
        {!guest && src?.desktopOnly && <p className="mt-2 text-[12.5px] text-muted">{src.label} runs on your computer, so this agent works there.</p>}
        {draft.runtime === 'desktop' && (
          <div className="mt-3">
            {devices.length ? (
              <Select value={draft.deviceId ?? ''} onChange={(e) => set('deviceId', e.target.value || null)} aria-label="Computer">
                <option value="">Most recently active computer</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </Select>
            ) : (
              <p className="rounded-xl bg-warning-soft px-3 py-2 text-[13px] text-warning">
                {inApp ? (
                  <>
                    This computer isn’t linked yet. <Link href="/app" className="underline">Link it on Home</Link>.
                  </>
                ) : (
                  <>
                    No computer linked yet. <Link href="/download" className="underline">Install the desktop app</Link>
                    {guest ? ': it needs no account either.' : ' and sign in to link it.'}
                  </>
                )}
              </p>
            )}
          </div>
        )}
      </section>

      <section>
        <h3 className="mb-1 text-base font-semibold">Tools</h3>
        <p className="mb-3 text-[13px] text-muted">
          {isEngine
            ? `${src.label} uses its own built-in file, terminal, and web tools (controlled by This computer permissions in Settings), plus Wren’s Memory, Playbook, Pages, Secrets, and Schedules.`
            : 'What the agent is allowed to use.'}
        </p>
        <Card className="divide-y divide-border">
          {!isEngine &&
            TOOLS.filter((t) => !t.desktopOnly || draft.runtime === 'desktop').map((t) => (
              <div key={t.key} className="flex items-center gap-3 px-4 py-3">
                <div className="flex-1">
                  <p className="text-sm font-medium">{t.title}</p>
                  <p className="text-[12.5px] text-muted">{t.body}</p>
                </div>
                <Switch label={t.title} checked={!!draft.tools[t.key]} onChange={(v) => set('tools', { ...draft.tools, [t.key]: v })} />
              </div>
            ))}
          <div className="flex items-center gap-3 px-4 py-3">
            <div className="flex-1">
              <p className="text-sm font-medium">Memory</p>
              <p className="text-[12.5px] text-muted">Remembers your preferences across tasks</p>
            </div>
            <Switch label="Memory" checked={draft.memoryEnabled} onChange={(v) => onChange({ ...draft, memoryEnabled: v, tools: { ...draft.tools, memory: v } })} />
          </div>
          {!isEngine &&
            mcp.map((c) => (
              <div key={c.id} className="flex items-center gap-3 px-4 py-3">
                <div className="flex-1">
                  <p className="text-sm font-medium">{c.label}</p>
                  <p className="text-[12.5px] text-muted">Connected MCP server · {Array.isArray(c.config.tools) ? c.config.tools.length : 0} tools</p>
                </div>
                <Switch
                  label={c.label}
                  checked={draft.tools.mcp.includes(c.id)}
                  // Servers disconnected since are dropped from the list (it holds at most 10).
                  onChange={(v) => set('tools', { ...draft.tools, mcp: [...draft.tools.mcp.filter((x) => x !== c.id && mcp.some((m) => m.id === x)), ...(v ? [c.id] : [])] })}
                />
              </div>
            ))}
        </Card>
      </section>

      <section>
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <h3 className="text-base font-semibold">Other agents it can ask</h3>
          {others.length > 1 && (
            <button
              type="button"
              onClick={() => set('tools', { ...draft.tools, agents: allAsked ? [] : others.slice(0, 20).map((a) => a.id) })}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[12.5px] font-medium text-muted transition-colors hover:bg-bg-subtle hover:text-text"
            >
              {allAsked ? 'Turn all off' : 'Allow all'}
            </button>
          )}
        </div>
        <p className="mb-3 text-[13px] text-muted">For a second opinion or help, in the middle of a task. Each one answers with its own brain and tools, and with no more freedom than this agent has. Those left off can still be brought into a single task: name them with @ in your message.</p>
        {others.length ? (
          <Card className="divide-y divide-border">
            {others.map((a) => (
              <div key={a.id} className="flex items-center gap-3 px-4 py-3">
                <AgentAvatar icon={a.icon} color={a.color} size={32} still seed={a.id} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{a.name}</p>
                  <p className="truncate text-[12.5px] text-muted">{modelLabel(a.model?.source, a.model?.model)}</p>
                </div>
                <Switch
                  label={`Can ask ${a.name}`}
                  checked={draft.tools.agents.includes(a.id)}
                  // Agents removed since are dropped from the list (it holds at most 20).
                  onChange={(v) => set('tools', { ...draft.tools, agents: [...draft.tools.agents.filter((x) => x !== a.id && others.some((o) => o.id === x)), ...(v ? [a.id] : [])] })}
                />
              </div>
            ))}
          </Card>
        ) : (
          <p className="rounded-xl border border-dashed border-border px-4 py-3 text-[13px] text-muted">Once you have another agent, you can let this one ask it questions.</p>
        )}
      </section>

      <section>
        <h3 className="mb-1 flex items-center gap-2 text-base font-semibold">
          <ShieldCheck className="h-4.5 w-4.5" /> Approvals
        </h3>
        <p className="mb-3 text-[13px] text-muted">When the agent must stop and ask you first. You can approve from your phone.</p>
        <div className="grid gap-2 sm:grid-cols-3">
          {AUTONOMY.map((a) => (
            <ChoiceCard key={a.id} on={draft.autonomy === a.id} onClick={() => set('autonomy', a.id)} title={a.title} body={a.body} />
          ))}
        </div>
        <p className="mt-2 text-[12.5px] text-faint">Agents can never type passwords or card numbers, complete payments, or run catastrophic commands — whatever the setting.</p>
      </section>
    </div>
  );
}

function ChoiceCard({ on, onClick, icon, title, body, disabled }: { on: boolean; onClick: () => void; icon?: React.ReactNode; title: string; body: string; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} aria-pressed={on} onClick={onClick} className={cx('relative flex items-start gap-3 rounded-2xl border p-3.5 text-left transition-[border-color,box-shadow,background-color] duration-150 disabled:cursor-not-allowed disabled:opacity-40', on ? 'border-text bg-surface shadow-card' : 'border-border hover:border-border-strong hover:bg-surface/60')}>
      {icon && <span className="mt-0.5 text-muted">{icon}</span>}
      <span>
        <span className="block text-sm font-semibold">{title}</span>
        <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">{body}</span>
      </span>
      {on && <Check className="pop-in absolute top-3 right-3 h-4 w-4" aria-hidden />}
    </button>
  );
}

function engineCapOf(d: Pick<Device, 'capabilities'>, s: string) {
  return s === 'claude-code' ? d.capabilities?.claudeCode : s === 'codex' ? d.capabilities?.codex : s === 'grok-build' ? d.capabilities?.grokBuild : s === 'opencode' ? d.capabilities?.opencode : undefined;
}

function dedupeModels<T extends { id: string }>(list: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of list) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

function ModelPicker({ draft, onChange, connections, loadingConnections }: { draft: AgentDraft; onChange: (d: AgentDraft) => void; connections: Connection[]; loadingConnections: boolean }) {
  const { devices, desktop: desk, profile, flags } = useApp();
  const d = useDesktop();
  const toast = useToast();
  const [signingInChatGPT, setSigningInChatGPT] = useState(false);
  const source = draft.model.source;
  const keyFor = (p: string) => connections.find((c) => c.provider === p && c.kind === 'model' && c.status !== 'disabled');
  const keysForSource = useMemo(() => connections.filter((c) => c.provider === source && c.kind === 'model' && c.status !== 'disabled'), [connections, source]);
  const chatgptModels = useMemo(() => dedupeModels(devices.flatMap((dev) => dev.capabilities?.chatgpt?.models ?? [])), [devices]);
  const localModels = useMemo(() => dedupeModels(devices.flatMap((dev) => dev.capabilities?.local?.models ?? [])), [devices]);
  const codexReady = useMemo(() => devices.some((dev) => dev.capabilities?.codex?.loggedIn === true && !dev.capabilities.codex.untrusted), [devices]);
  const anyDevice = devices.length > 0;
  const engine = source === 'claude-code' || source === 'codex' || source === 'grok-build' || source === 'opencode';
  // CLI engines: the models each computer's CLI lists for the user's account.
  const engineList = useMemo(
    () => (engine ? engineModels(source, devices.map((dev) => engineCapOf(dev, source)?.models), draft.model.model || undefined) : null),
    [engine, source, devices, draft.model.model],
  );

  const available = SOURCES.filter((s) => {
    if (s.id === 'test') return flags.testModel;
    if (s.id === 'platform') return flags.platform;
    return true;
  });

  // Engines and local servers list their models right here; other providers are asked.
  // An agent still set to Wren credits while they're off (lib/platform-credits.ts): say so, ask for another brain.
  const creditsOff = source === 'platform' && !flags.platform;
  const known: ModelChoice[] | null = !source || creditsOff ? [] : engineList ?? (source === 'local' ? localModels : null);
  const knownNote = source === 'local' && !localModels.length ? 'No local models found. Start LM Studio or Ollama on your computer, then check Settings in the desktop app.' : null;
  const connKey = connections.map((c) => `${c.id}:${c.status}`).join(',');
  const chatgptKey = chatgptModels.map((m) => m.id).join(',');
  const fetchKey = known ? null : JSON.stringify([source, draft.model.connectionId, connKey, chatgptKey]);
  const [fetched, setFetched] = useState<{ key: string; models: ModelChoice[]; note: string | null; isFallback?: boolean } | null>(null);

  useEffect(() => {
    if (!fetchKey) return;
    let cancel = false;
    const params = new URLSearchParams({ source });
    if (draft.model.connectionId) params.set('connectionId', draft.model.connectionId);
    const wantApi = source !== 'openai' || !!keyFor('openai');
    (wantApi ? api<{ models: ModelChoice[]; error?: string; needsConnection?: boolean }>(`/api/models?${params}`) : Promise.resolve({ models: [] as ModelChoice[], needsConnection: true, error: undefined }))
      .then((r) => {
        if (cancel) return;
        let list = r.models;
        let isFallback = false;
        if (source === 'openai') {
          const merged = mergeOpenAIModels({ apiModels: list, chatgptModels, current: draft.model.model || undefined });
          list = merged.models;
          isFallback = merged.isFallback;
        }
        const note = r.error ?? (r.needsConnection && source !== 'openai' ? 'Add an API key for this provider in Connections to load its models.' : null);
        setFetched({ key: fetchKey, models: list, note, isFallback });
      })
      .catch((e) => !cancel && setFetched({ key: fetchKey, models: [], note: (e as Error).message }));
    return () => {
      cancel = true;
    };
  }, [fetchKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = fetched?.key === fetchKey ? fetched : null;
  const models: ModelChoice[] = known ?? current?.models ?? [];
  const openAIFallback = source === 'openai' && !!current?.isFallback;
  const chosen = models.find((m) => m.id === draft.model.model);
  const efforts = effortChoices(source, chosen, draft.model.effort);
  // A level the newly chosen model doesn't list is dropped, so it uses its own default rather than fail.
  const chooseModel = (id: string) => {
    const keep = draft.model.effort && effortChoices(source, models.find((m) => m.id === id))?.levels.includes(draft.model.effort);
    onChange({ ...draft, model: { ...draft.model, model: id, effort: keep ? draft.model.effort : undefined } });
  };
  const note = known ? knownNote : current?.note ?? null;
  const loading = !!fetchKey && !current;

  const status = (id: string): { tone: 'success' | 'warning' | 'neutral'; text: string } => {
    switch (id) {
      case 'openai': {
        const chat = devices.some((d) => d.capabilities?.chatgpt?.signedIn);
        const key = !!keyFor('openai');
        if (chat && key) return { tone: 'success', text: 'ChatGPT plan + API key' };
        if (chat) return { tone: 'success', text: 'ChatGPT plan on your computer' };
        if (key) return { tone: 'success', text: 'API key connected' };
        return { tone: 'warning', text: 'Sign in with ChatGPT or add a key' };
      }
      case 'claude-code':
      case 'codex':
      case 'grok-build':
      case 'opencode': {
        const caps = devices.map((d) => engineCapOf(d, id)).filter((c) => !!c?.installed);
        const ready = caps.find((c) => !c?.untrusted && c?.loggedIn === true);
        if (ready) {
          const n = ready.models?.length ?? 0;
          const text = ready.plan ? `Signed in automatically (${ready.plan})` : n ? `Ready automatically · ${n} model${n === 1 ? '' : 's'}` : 'Signed in automatically';
          return { tone: 'success', text };
        }
        const needLogin = caps.find((c) => !c?.untrusted && c?.loggedIn === false);
        if (needLogin) return { tone: 'warning', text: 'Installed — sign in to use' };
        if (caps.some((c) => !c?.untrusted)) return { tone: 'success', text: 'Found on your computer' };
        if (caps.some((c) => c?.untrusted)) return { tone: 'warning', text: 'Untrusted install' };
        return { tone: 'neutral', text: anyDevice ? 'Not installed' : 'Needs the desktop app' };
      }
      case 'local': {
        const localName = devices.find((d) => d.capabilities?.local?.reachable)?.capabilities?.local?.name;
        return localModels.length ? { tone: 'success', text: localName ? `${localName} · ${localModels.length} models` : `${localModels.length} models` } : { tone: 'neutral', text: anyDevice ? 'No server found' : 'Needs the desktop app' };
      }
      case 'anthropic':
      case 'xai':
      case 'gateway':
        return keyFor(id) ? { tone: 'success', text: 'Key connected' } : { tone: 'neutral', text: 'Add an API key' };
      default:
        return { tone: 'neutral', text: '' };
    }
  };

  return (
    <div className="space-y-3">
      {loadingConnections ? (
        <div className="grid gap-2 sm:grid-cols-2" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-[74px] rounded-xl" />
          ))}
        </div>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {available.map((s) => {
            const st = status(s.id);
            return (
              <button
                key={s.id}
                type="button"
                // An app on the computer has a model of its own to begin with; anywhere else it has to be chosen.
                onClick={() => onChange({ ...draft, model: { source: s.id, model: ENGINE_MODELS[s.id] ? 'default' : '', connectionId: undefined }, runtime: s.desktopOnly ? 'desktop' : draft.runtime })}
                className={cx('relative rounded-2xl border p-3.5 text-left transition', source === s.id ? 'border-text bg-surface shadow-card' : 'border-border hover:border-border-strong')}
              >
                <span className="flex items-center gap-2">
                  {(s.id === 'claude-code' || s.id === 'codex' || s.id === 'grok-build' || s.id === 'opencode') && <AppLogo app={s.id} className="h-4 w-4 shrink-0 text-text" />}
                  <span className="text-sm font-semibold">{s.label}</span>
                  {s.usesSubscription && <Badge tone="brand">Plan</Badge>}
                </span>
                <span className="mt-0.5 block text-[12.5px] text-muted">{s.short}</span>
                {st.text && <span className={cx('mt-1.5 block text-[11.5px] font-medium', st.tone === 'success' ? 'text-success' : st.tone === 'warning' ? 'text-warning' : 'text-faint')}>{st.text}</span>}
                {source === s.id && <Check className="absolute top-3 right-3 h-4 w-4" />}
              </button>
            );
          })}
        </div>
      )}
      {creditsOff && (
        <div role="alert" className="flex gap-2 rounded-xl bg-warning-soft px-3.5 py-2.5 text-[12.5px] leading-relaxed text-warning">
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <span>This agent uses Wren credits, which are turned off for now. Choose another brain above; until then its tasks can’t start.</span>
        </div>
      )}
      {source && !creditsOff && sourceInfo(source) && (
        <div className="flex flex-col gap-2.5 rounded-xl bg-bg-subtle px-3.5 py-2.5 text-[12.5px] leading-relaxed text-muted">
          <div className="flex gap-2">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {sourceInfo(source)!.detail}
              {source === 'openai' && (
                <>
                  {' '}
                  Current preference: <b className="text-text">{profile?.settings?.openaiAccess === 'api' ? 'API key' : 'ChatGPT plan'}</b> —{' '}
                  <Link href="/app/settings#model-access" className="underline underline-offset-2 hover:text-text">
                    change
                  </Link>
                  .
                  {!keyFor('openai') && (
                    <>
                      {' '}
                      <Link href="/app/connections" className="underline underline-offset-2 hover:text-text">
                        Add an OpenAI API key
                      </Link>
                      .
                    </>
                  )}
                  {codexReady && !desk?.chatgpt.signedIn && !keyFor('openai') && ' Already signed in to Codex? Pick Codex above to use its models automatically.'}
                </>
              )}
            </span>
          </div>
          {d && source === 'openai' && profile?.settings?.openaiAccess !== 'api' && !desk?.chatgpt.signedIn && (
            <div className="pl-6">
              <Button
                size="sm"
                loading={signingInChatGPT}
                onClick={async () => {
                  setSigningInChatGPT(true);
                  try {
                    const r = await d.chatgptSignIn();
                    if (!r.ok) toast(r.error ?? 'ChatGPT sign-in failed.', 'error');
                  } catch (e) {
                    toast((e as Error).message || 'ChatGPT sign-in failed.', 'error');
                  } finally {
                    setSigningInChatGPT(false);
                  }
                }}
              >
                Continue with ChatGPT
              </Button>
            </div>
          )}
        </div>
      )}
      {source && !creditsOff && keysForSource.length > 1 && (
        <div>
          <Label htmlFor="agent-key">API key</Label>
          <Select id="agent-key" value={draft.model.connectionId ?? ''} onChange={(e) => onChange({ ...draft, model: { ...draft.model, connectionId: e.target.value || undefined } })}>
            <option value="">Default ({keysForSource[0]!.label})</option>
            {keysForSource.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </Select>
        </div>
      )}
      {source && !creditsOff && (
        <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
          <div>
            <Label htmlFor="agent-model">Model</Label>
            {loading ? (
              <div className="flex h-10 items-center">
                <Spinner />
              </div>
            ) : models.length ? (
              <Select id="agent-model" value={draft.model.model} onChange={(e) => chooseModel(e.target.value)}>
                <option value="">Choose a model…</option>
                {draft.model.model && !models.some((m) => m.id === draft.model.model) && <option value={draft.model.model}>{draft.model.model}</option>}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {engine || m.name === m.id ? m.name : `${m.name} (${m.id})`}
                  </option>
                ))}
              </Select>
            ) : (
              <Input id="agent-model" placeholder="Model id" value={draft.model.model} onChange={(e) => onChange({ ...draft, model: { ...draft.model, model: e.target.value } })} />
            )}
            {chosen?.description && <p className="mt-1.5 text-[12.5px] text-muted">{chosen.description}</p>}
            {openAIFallback && !note && (
              <p className="mt-1.5 text-[12.5px] text-faint">
                Showing starter OpenAI models — sign in with ChatGPT or add an OpenAI API key to load your account’s full live catalog.
              </p>
            )}
            {note && <p className="mt-1.5 text-[12.5px] text-warning">{note}</p>}
          </div>
          {efforts && (
            <div>
              <Label htmlFor="agent-effort">Effort</Label>
              <Select id="agent-effort" value={draft.model.effort ?? ''} onChange={(e) => onChange({ ...draft, model: { ...draft.model, effort: (e.target.value || undefined) as Effort | undefined } })}>
                <option value="">{efforts.byDefault ? `Default (${EFFORT_LABEL[efforts.byDefault]})` : 'Default'}</option>
                {efforts.levels.map((e) => (
                  <option key={e} value={e}>
                    {EFFORT_LABEL[e]}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Pick the agent's character and colour, and preview every mood. */
function CharacterStudio({
  character,
  color,
  name,
  onCharacter,
  onColor,
  nameField,
}: {
  character: CharacterKey;
  color: string;
  name: string;
  onCharacter: (k: CharacterKey) => void;
  onColor: (c: string) => void;
  nameField: React.ReactNode;
}) {
  const [mood, setMood] = useState<Exclude<Mood, 'hello'>>('idle');
  const [greeted, setGreeted] = useState<CharacterKey | null>(null);
  const [hover, setHover] = useState<CharacterKey | null>(null);
  // A newly picked character says hello before showing the chosen mood.
  const greeting = greeted !== character;
  useEffect(() => {
    const t = setTimeout(() => setGreeted(character), 1800);
    return () => clearTimeout(t);
  }, [character]);
  const info = CHARACTERS[character];
  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-5 sm:flex-row sm:items-stretch">
        <div className="flex shrink-0 flex-col items-center justify-center rounded-2xl border border-border bg-bg-subtle px-6 pt-5 pb-4 sm:w-56">
          <AgentCharacter character={character} color={color} mood={greeting ? 'hello' : mood} size={104} seed="studio" title={`${info.name}, ${greeting ? 'saying hello' : MOOD_LABEL[mood].toLowerCase()}`} />
          <p className="mt-2 text-sm font-semibold">{name.trim() || info.name}</p>
          <p className="text-center text-[12px] text-muted">{info.blurb}</p>
          <div className="mt-3 grid w-full grid-cols-3 gap-1" role="radiogroup" aria-label="Preview a mood">
            {(Object.keys(MOOD_LABEL) as (keyof typeof MOOD_LABEL)[]).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mood === m}
                onClick={() => {
                  setGreeted(character);
                  setMood(m);
                }}
                className={cx('rounded-full py-1 text-[11.5px] font-medium whitespace-nowrap transition', mood === m && !greeting ? 'bg-surface text-text shadow-sm' : 'text-faint hover:text-text')}
              >
                {MOOD_LABEL[m]}
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0 flex-1 space-y-4">
          <div>
            <Label htmlFor="agent-name">Name</Label>
            {nameField}
          </div>
          <div>
            <p className="mb-1.5 text-sm font-medium text-text">Character</p>
            <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="Character">
              {CHARACTER_KEYS.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={character === k}
                  onClick={() => onCharacter(k)}
                  onMouseEnter={() => setHover(k)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(k)}
                  onBlur={() => setHover(null)}
                  className={cx('flex flex-col items-center rounded-xl border px-1 pt-1.5 pb-1 transition', character === k ? 'border-text bg-surface shadow-sm' : 'border-transparent hover:bg-bg-subtle')}
                >
                  <AgentCharacter character={k} color={color} size={44} mood={hover === k ? 'hello' : 'idle'} still={hover !== k && character !== k} seed={k} />
                  <span className={cx('text-[12px]', character === k ? 'font-medium text-text' : 'text-muted')}>{CHARACTERS[k].name}</span>
                </button>
              ))}
            </div>
          </div>
          <div>
            <p className="mb-1.5 text-sm font-medium text-text">Colour</p>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Colour">
              {Object.entries(AGENT_COLORS).map(([k, c]) => (
                <button key={k} type="button" role="radio" aria-checked={color === k} onClick={() => onColor(k)} className={cx('h-7 w-7 rounded-full ring-offset-2 ring-offset-bg transition-[box-shadow,transform] duration-150 hover:scale-110', color === k && 'ring-2')} style={{ background: c.bg, ['--tw-ring-color' as string]: c.ring }} aria-label={k[0].toUpperCase() + k.slice(1)} />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
