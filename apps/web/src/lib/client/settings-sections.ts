export type SettingsTab = 'general' | 'models' | 'notifications' | 'computer' | 'permissions' | 'security';

export const SETTINGS_LOC_EVENT = 'wren:settings-loc';
export const notifySettingsLocation = () => {
  if (typeof window !== 'undefined') setTimeout(() => window.dispatchEvent(new Event(SETTINGS_LOC_EVENT)), 0);
};

export interface SettingsTabMeta {
  id: SettingsTab;
  label: string;
  subtitle: string;
  desktopOnly?: boolean;
}

export interface SettingsSearchItem {
  id: string;
  tab: SettingsTab;
  sectionId: string;
  title: string;
  description: string;
  keywords: string;
  desktopOnly?: boolean;
}

export const SETTINGS_TABS: SettingsTabMeta[] = [
  { id: 'general', label: 'General', subtitle: 'Profile details, time zone, appearance, and release notes.' },
  { id: 'models', label: 'Models & limits', subtitle: 'Model billing, plan usage limits, and local model servers.' },
  { id: 'notifications', label: 'Notifications', subtitle: 'Desktop alerts, browser push notifications, and what to be told about.' },
  { id: 'computer', label: 'This computer', subtitle: 'Local permissions, folders, startup behavior, and desktop updates.', desktopOnly: true },
  { id: 'permissions', label: 'Permissions', subtitle: 'Actions you chose to always allow from approval cards.' },
  { id: 'security', label: 'Security & account', subtitle: 'Password, two-step sign-in, data export, and deleting your account.' },
];

export const SETTINGS_INDEX: SettingsSearchItem[] = [
  {
    id: 'profile',
    tab: 'general',
    sectionId: 'profile',
    title: 'Profile & time zone',
    description: 'Display name, email address, and the time zone used by schedules and agents.',
    keywords: 'name display email timezone clock schedules now',
  },
  {
    id: 'appearance',
    tab: 'general',
    sectionId: 'appearance',
    title: 'Appearance',
    description: 'Light, dark, or as your system is, and the theme Wren is in.',
    keywords: 'theme themes dark light system mode color colour black white graphite midnight evergreen aubergine rosewood espresso blue green purple red brown',
  },
  {
    id: 'about',
    tab: 'general',
    sectionId: 'about',
    title: 'What’s new & shortcuts',
    description: 'Release notes for recent updates and keyboard shortcuts.',
    keywords: 'changelog release notes updates version keyboard shortcuts hotkeys',
  },
  {
    id: 'model-access',
    tab: 'models',
    sectionId: 'model-access',
    title: 'Model access',
    description: 'Choose between your ChatGPT plan or OpenAI API key, fallback, and ChatGPT sign-in.',
    keywords: 'openai chatgpt plus pro api key billing fallback sign in plan',
  },
  {
    id: 'usage-limits',
    tab: 'models',
    sectionId: 'usage-limits',
    title: 'Usage limits',
    description: 'Automatically carry on with paused tasks once a plan limit resets.',
    keywords: 'rate limit quota reset resume auto continue claude codex grok opencode chatgpt',
  },
  {
    id: 'local-model',
    tab: 'models',
    sectionId: 'local-model',
    title: 'Local model server',
    description: 'Configure LM Studio, Ollama, or another OpenAI-compatible server and re-scan local CLIs.',
    keywords: 'ollama lm studio localhost 1234 11434 local models url refresh scan cli',
    desktopOnly: true,
  },
  {
    id: 'notifications-delivery',
    tab: 'notifications',
    sectionId: 'notifications',
    title: 'Desktop & browser alerts',
    description: 'Test native desktop alerts, toggle browser Web Push, and remove old browser subscriptions.',
    keywords: 'push alerts safari chrome browser sound test subscribe device phone',
  },
  {
    id: 'notifications-events',
    tab: 'notifications',
    sectionId: 'notifications',
    title: 'Notification triggers',
    description: 'Choose whether to be alerted when a long or scheduled task finishes or when approval is needed.',
    keywords: 'complete finish approval permission alert toggle reply chat message quiet schedule',
  },
  {
    id: 'morning-summary',
    tab: 'notifications',
    sectionId: 'morning',
    title: 'Morning summary',
    description: 'One message a day with what finished, what waits for you, what runs today, and how much of your plans is used.',
    keywords: 'digest daily brief report recap overnight plan limits left hour time',
  },
  {
    id: 'device-link',
    tab: 'computer',
    sectionId: 'computer',
    title: 'Linked computer',
    description: 'View linked computer status and unlink this Mac or PC from your account.',
    keywords: 'device unlink disconnect pair desktop mac pc',
    desktopOnly: true,
  },
  {
    id: 'updates',
    tab: 'computer',
    sectionId: 'updates',
    title: 'Desktop updates',
    description: 'Check for new Wren desktop releases or restart to install a downloaded update.',
    keywords: 'update upgrade version download restart install check',
    desktopOnly: true,
  },
  {
    id: 'folders',
    tab: 'computer',
    sectionId: 'folders',
    title: 'Allowed folders',
    description: 'Choose or drag folders that agents may read and edit on this computer.',
    keywords: 'folder directory path sandbox files drag drop access',
    desktopOnly: true,
  },
  {
    id: 'capabilities',
    tab: 'computer',
    sectionId: 'folders',
    title: 'Terminal, browser, screen & remote approvals',
    description: 'Control shell commands, separate Chrome automation, screen capture, and phone approvals.',
    keywords: 'terminal shell bash browser chrome screenshot screen capture remote approvals phone',
    desktopOnly: true,
  },
  {
    id: 'system-behavior',
    tab: 'computer',
    sectionId: 'system',
    title: 'Stay awake & start at login',
    description: 'Prevent sleep while agents work and launch Wren automatically when you log in.',
    keywords: 'sleep awake caffeinate power startup autostart boot launch login',
    desktopOnly: true,
  },
  {
    id: 'permissions',
    tab: 'permissions',
    sectionId: 'permissions',
    title: 'Always-allowed actions',
    description: 'Review or remove actions you previously allowed on approval cards.',
    keywords: 'approval rules always allow revoke agent tool permissions',
  },
  {
    id: 'security',
    tab: 'security',
    sectionId: 'security',
    title: 'Password & two-step sign-in',
    description: 'Change your password and manage authenticator apps, email codes, and recovery codes.',
    keywords: 'password 2fa mfa totp authenticator recovery codes email verification security',
  },
  {
    id: 'account',
    tab: 'security',
    sectionId: 'account',
    title: 'Sign out, export & delete account',
    description: 'Sign out on this device, download a copy of your data, or permanently delete your account.',
    keywords: 'sign out logout export download backup json delete remove account',
  },
];

const HASH_TO_TAB: Record<string, { tab: SettingsTab; sectionId: string }> = {
  profile: { tab: 'general', sectionId: 'profile' },
  appearance: { tab: 'general', sectionId: 'appearance' },
  theme: { tab: 'general', sectionId: 'appearance' },
  about: { tab: 'general', sectionId: 'about' },
  'model-access': { tab: 'models', sectionId: 'model-access' },
  'usage-limits': { tab: 'models', sectionId: 'usage-limits' },
  'local-model': { tab: 'models', sectionId: 'local-model' },
  models: { tab: 'models', sectionId: 'model-access' },
  notifications: { tab: 'notifications', sectionId: 'notifications' },
  morning: { tab: 'notifications', sectionId: 'morning' },
  push: { tab: 'notifications', sectionId: 'notifications' },
  computer: { tab: 'computer', sectionId: 'computer' },
  'this-computer': { tab: 'computer', sectionId: 'computer' },
  updates: { tab: 'computer', sectionId: 'updates' },
  folders: { tab: 'computer', sectionId: 'folders' },
  system: { tab: 'computer', sectionId: 'system' },
  permissions: { tab: 'permissions', sectionId: 'permissions' },
  security: { tab: 'security', sectionId: 'security' },
  password: { tab: 'security', sectionId: 'security' },
  account: { tab: 'security', sectionId: 'account' },
};

const VALID_TABS = new Set<SettingsTab>(SETTINGS_TABS.map((t) => t.id));

export function visibleTabs(hasDesktop: boolean): SettingsTabMeta[] {
  return SETTINGS_TABS.filter((t) => hasDesktop || !t.desktopOnly);
}

/** Resolves a URL hash (e.g. `#updates`) and query string (e.g. `?tab=models`) into a valid tab and optional anchor id. */
export function resolveSettingsTarget(hash: string, search: string, hasDesktop: boolean): { tab: SettingsTab; sectionId: string | null } {
  const cleanHash = hash.replace(/^#/, '').trim().toLowerCase();
  if (cleanHash && HASH_TO_TAB[cleanHash]) {
    const match = HASH_TO_TAB[cleanHash];
    if (match.tab === 'computer' && !hasDesktop) return { tab: 'general', sectionId: null };
    return match;
  }
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const rawTab = params.get('tab')?.trim().toLowerCase() as SettingsTab | undefined;
  if (rawTab && VALID_TABS.has(rawTab)) {
    if (rawTab === 'computer' && !hasDesktop) return { tab: 'general', sectionId: null };
    return { tab: rawTab, sectionId: null };
  }
  return { tab: 'general', sectionId: null };
}

/** Filters settings across visible categories by all space-separated tokens, ranking title matches first. */
export function searchSettings(query: string, hasDesktop: boolean): SettingsSearchItem[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return [];
  const tabLabels = new Map(SETTINGS_TABS.map((t) => [t.id, t.label.toLowerCase()]));
  const scored: { item: SettingsSearchItem; score: number }[] = [];
  for (const item of SETTINGS_INDEX) {
    if (item.desktopOnly && !hasDesktop) continue;
    const title = item.title.toLowerCase();
    const desc = item.description.toLowerCase();
    const tabLabel = tabLabels.get(item.tab) ?? '';
    const haystack = `${title} ${desc} ${item.keywords.toLowerCase()} ${tabLabel}`;
    if (!tokens.every((t) => haystack.includes(t))) continue;
    let score = 0;
    for (const t of tokens) {
      if (title.startsWith(t)) score += 6;
      else if (title.includes(t)) score += 4;
      else if (tabLabel.includes(t)) score += 2;
      else score += 1;
    }
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}
