import { EFFORTS, isEffort, type Effort } from '@wren/core/types';

// Model sources as presented in the product. The honesty notes here are shown
// in the UI wherever a user picks how an agent's model is paid for.

export interface SourceInfo {
  id: string;
  label: string;
  provider: 'openai' | 'anthropic' | 'xai' | 'vercel' | 'local' | 'wren' | 'test';
  short: string;
  detail: string;
  desktopOnly?: boolean;
  usesSubscription?: boolean;
  needs?: 'api-key' | 'device' | 'none';
}

export const SOURCES: SourceInfo[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    short: 'ChatGPT plan or API key',
    detail:
      'On your computer, Wren can use your ChatGPT Plus/Pro plan through the official “Sign in with ChatGPT”. In the cloud, OpenAI only allows API-key billing, so cloud runs use your OpenAI API key. Choose which you prefer in Settings.',
    usesSubscription: true,
    needs: 'none',
  },
  {
    id: 'codex',
    label: 'Codex',
    provider: 'openai',
    short: 'Your existing Codex login, automatic on your computer',
    detail:
      'Automatically uses your existing Codex CLI login (ChatGPT plan or OpenAI API key) on your computer — no extra sign-in inside Wren. Runs OpenAI’s official Codex CLI inside Wren’s sandbox and never reads your credentials.',
    desktopOnly: true,
    usesSubscription: true,
    needs: 'device',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    provider: 'anthropic',
    short: 'Your existing Claude login, automatic on your computer',
    detail:
      'Automatically uses Anthropic’s Claude Code CLI already signed in on your computer. Usage counts toward your Claude plan. Anthropic does not allow Claude subscriptions in third-party clouds, so this only runs on your computer and Wren never sees your Claude credentials.',
    desktopOnly: true,
    usesSubscription: true,
    needs: 'device',
  },
  {
    id: 'anthropic',
    label: 'Anthropic API',
    provider: 'anthropic',
    short: 'Claude models with your API key',
    detail: 'Uses your Anthropic Console API key (pay-as-you-go). Works in the cloud and on your computer.',
    needs: 'api-key',
  },
  {
    id: 'grok-build',
    label: 'Grok Build',
    provider: 'xai',
    short: 'Your existing Grok login, automatic on your computer',
    detail:
      'Automatically uses xAI’s Grok Build CLI already signed in on your computer. xAI has not published a way for third-party apps to use Grok subscriptions directly, so Wren only drives the official CLI and never handles your xAI login.',
    desktopOnly: true,
    usesSubscription: true,
    needs: 'device',
  },
  { id: 'xai', label: 'xAI API', provider: 'xai', short: 'Grok models with your API key', detail: 'Uses your xAI API key (pay-as-you-go). Works in the cloud and on your computer.', needs: 'api-key' },
  {
    id: 'opencode',
    label: 'OpenCode',
    provider: 'local',
    short: 'Your OpenCode accounts & models, automatic on your computer',
    detail:
      'Automatically uses whichever providers and accounts are already signed into OpenCode on your computer. Runs OpenCode’s official CLI inside Wren’s sandbox and routes every action through Wren approvals.',
    desktopOnly: true,
    needs: 'device',
  },
  { id: 'gateway', label: 'Vercel AI Gateway', provider: 'vercel', short: 'Hundreds of models, one key', detail: 'Uses your Vercel AI Gateway API key. Billed by Vercel.', needs: 'api-key' },
  {
    id: 'local',
    label: 'Local model',
    provider: 'local',
    short: 'LM Studio, Ollama… on your computer',
    detail: 'Uses any OpenAI-compatible model server running on your computer. Free and private; quality depends on the model.',
    desktopOnly: true,
    needs: 'device',
  },
  { id: 'platform', label: 'Wren credits', provider: 'wren', short: 'Provided by this Wren instance', detail: 'Model usage paid by the operator of this Wren instance (enabled per account).', needs: 'none' },
  { id: 'test', label: 'Test model', provider: 'test', short: 'Scripted, for automated tests', detail: 'Deterministic scripted model used by end-to-end tests.', needs: 'none' },
];

export const sourceInfo = (id: string | undefined) => SOURCES.find((s) => s.id === id);

export interface ModelChoice {
  id: string;
  name: string;
  description?: string;
  /** The effort levels the model lists itself ([] when it takes none); absent when nothing said. */
  efforts?: string[];
}

/** What the engines offer before any computer has reported its CLI's own list (desktop app 0.1.42 and older). */
export const ENGINE_MODELS: Record<string, ModelChoice[]> = {
  'claude-code': [
    { id: 'default', name: 'Plan default' },
    { id: 'opus', name: 'Opus (latest)' },
    { id: 'fable', name: 'Fable (latest)' },
    { id: 'sonnet', name: 'Sonnet (latest)' },
    { id: 'haiku', name: 'Haiku (latest)' },
  ],
  codex: [{ id: 'default', name: 'Codex default' }],
  'grok-build': [{ id: 'default', name: 'Grok Build default' }],
  opencode: [{ id: 'default', name: 'OpenCode default' }],
};

/** Starter OpenAI models shown before Sign in with ChatGPT or an OpenAI API key loads the account's live catalog. */
export const OPENAI_FALLBACK_MODELS: ModelChoice[] = [
  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
  { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra' },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
  { id: 'gpt-5.5', name: 'GPT-5.5' },
  { id: 'gpt-5.4', name: 'GPT-5.4' },
  { id: 'gpt-4.1', name: 'GPT-4.1' },
  { id: 'o3', name: 'o3' },
  { id: 'o4-mini', name: 'o4-mini' },
];

/**
 * Merges live OpenAI API models with ChatGPT-plan models (borrowing reasoning effort metadata from the
 * ChatGPT catalog onto matching API models). Falls back to `OPENAI_FALLBACK_MODELS` only when neither
 * credential has reported any models yet, and always preserves the agent's current model id if set.
 */
export function mergeOpenAIModels(opts: {
  apiModels: ModelChoice[];
  chatgptModels: ModelChoice[];
  current?: string;
}): { models: ModelChoice[]; isFallback: boolean } {
  const seen = new Set(opts.apiModels.map((m) => m.id));
  const planEfforts = new Map(opts.chatgptModels.filter((m) => m.efforts).map((m) => [m.id, m.efforts]));
  const merged = [
    ...opts.chatgptModels.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true))),
    ...opts.apiModels.map((m) => (m.efforts || !planEfforts.has(m.id) ? m : { ...m, efforts: planEfforts.get(m.id) })),
  ];
  const isFallback = merged.length === 0;
  const models = isFallback ? [...OPENAI_FALLBACK_MODELS] : merged;
  if (opts.current && !models.some((m) => m.id === opts.current)) {
    models.push({ id: opts.current, name: opts.current });
  }
  return { models, isFallback };
}

/**
 * Claude Code names its models briefly ("Opus") and starts the description with the version ("Opus 5.5 ·
 * Best for everyday, complex tasks"): the picker shows "Opus 5.5" and keeps the rest as the description.
 */
export function engineChoice(m: ModelChoice): ModelChoice {
  const parts = (m.description ?? '').split(' · ').map((s) => s.trim()).filter(Boolean);
  const head = parts[0];
  if (parts.length < 2 || !/\d/.test(head) || head.length > 32) return m;
  const name = head.toLowerCase().startsWith(m.name.toLowerCase()) ? head : `${m.name} – ${head}`;
  return { ...m, name, description: parts.slice(1).join(' · ') };
}

/**
 * The models an engine offers: what the desktop app read from the CLI on each of the user's computers
 * (merged, first seen wins), or the built-in list until one has reported. Grok Build lists only model
 * ids, so its "default" (whatever Grok picks) stays first. The agent's current model is always kept.
 */
export function engineModels(source: string, reported: (ModelChoice[] | undefined)[], current?: string): ModelChoice[] {
  const fallback = ENGINE_MODELS[source] ?? [];
  const got = reported.flatMap((l) => (Array.isArray(l) ? l : [])).filter((m) => typeof m?.id === 'string' && m.id && typeof m.name === 'string');
  const list: ModelChoice[] = [];
  const add = (m: ModelChoice) => void (list.some((x) => x.id === m.id) || list.push(m));
  if (got.length) {
    if (!got.some((m) => m.id === 'default')) add(fallback.find((m) => m.id === 'default') ?? { id: 'default', name: 'Default' });
    got.forEach((m) => add(engineChoice(m)));
  } else fallback.forEach(add);
  if (current) add({ id: current, name: current });
  return list;
}

export const EFFORT_LABEL: Record<Effort, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
};

/**
 * The brains Wren sets an effort for, with the levels to offer when the model doesn't list its own (desktop app
 * 0.1.45 and older; Grok Build, whose CLI lists none) and the level Wren or the CLI uses when none is chosen.
 * xAI, AI Gateway and Wren credits are sent without one, and local servers and the test model take none.
 */
const SOURCE_EFFORTS: Record<string, { levels: Effort[]; byDefault?: Effort }> = {
  'claude-code': { levels: ['low', 'medium', 'high'] },
  codex: { levels: ['low', 'medium', 'high', 'xhigh'], byDefault: 'medium' },
  'grok-build': { levels: ['low', 'medium', 'high', 'xhigh'], byDefault: 'high' },
  openai: { levels: ['low', 'medium', 'high'], byDefault: 'medium' },
  anthropic: { levels: ['low', 'medium', 'high'] },
};

/**
 * The effort levels to offer for a model: those it lists itself (Claude Code and the ChatGPT plan through the
 * desktop app, Anthropic's API through its model list), else the brain's usual ones. Null when there is nothing to
 * choose. The agent's current level stays listed, so a saved choice is never shown as something else.
 */
export function effortChoices(source: string, chosen: ModelChoice | undefined, current?: string): { levels: Effort[]; byDefault?: Effort } | null {
  const base = SOURCE_EFFORTS[source];
  if (!base) return null;
  const own = chosen?.efforts;
  const listed = Array.isArray(own) ? EFFORTS.filter((e) => own.includes(e)) : null;
  const levels = new Set<Effort>(listed ?? base.levels);
  if (isEffort(current)) levels.add(current);
  if (!levels.size) return null;
  return { levels: EFFORTS.filter((e) => levels.has(e)), byDefault: base.byDefault };
}

export function modelLabel(source: string | undefined, model: string | undefined): string {
  if (!model) return 'No model';
  const s = sourceInfo(source);
  const m = model === 'default' ? 'default model' : model.replace(/^[a-z]+\//, '');
  return s ? `${m} · ${s.label}` : m;
}
