import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Less" did nothing on Goals, Schedules, Connections and Usage: the list was held open while the page was one
// of the four behind "More". Closed is closed on every page now, and the page you're on keeps its own row.

let path = '/app';
vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {}, replace() {}, refresh() {} }), usePathname: () => path }));
vi.mock('../src/components/app/provider', () => ({
  useApp: () => ({ approvals: [], unread: 0, notifications: [], active: [], recent: [], agents: [], agentById: () => undefined, devices: [], desktop: null, profile: { display_name: 'Tam' }, email: 'tam@example.test', guest: false }),
}));
vi.mock('../src/components/agent-avatar', () => ({ AgentAvatar: () => null, sessionMood: () => 'idle' }));
vi.mock('../src/components/app/command-palette', () => ({ openPalette: () => {} }));
vi.mock('../src/components/app/shortcuts', () => ({ openShortcuts: () => {} }));
vi.mock('../src/components/app/sign-out', () => ({ signOutHere: async () => {} }));
vi.mock('../src/components/app/whats-new', () => ({ openWhatsNew: () => {}, useHasWhatsNew: () => false }));
vi.mock('@/lib/client/api', () => ({ api: async () => ({}) }));
vi.mock('@/lib/client/chat-groups', () => import('../src/lib/client/chat-groups'));
vi.mock('@/lib/client/layout', () => import('../src/lib/client/layout'));
vi.mock('@/lib/client/platform', () => import('../src/lib/client/platform'));
vi.mock('@/lib/client/settings-sections', () => import('../src/lib/client/settings-sections'));
vi.mock('@/lib/client/settings-window', () => import('../src/lib/client/settings-window'));
vi.mock('@/lib/client/task-queries', () => ({ preloadOn: () => ({}) }));
vi.mock('@/lib/client/types', () => ({ isLiveDevice: () => false }));
vi.mock('@/lib/client/windows', () => import('../src/lib/client/windows'));
vi.mock('@/lib/next-path', () => import('../src/lib/next-path'));
vi.mock('@/lib/cx', () => import('../src/lib/cx'));

/** The pages in the bar that aren't hidden, and what the button under them says, with "More" closed. */
async function closedOn(at: string) {
  path = at;
  const { SidebarContent } = await import('../src/components/app/sidebar');
  const nav = /<nav[^>]*aria-label="Main"[^>]*>(.*?)<\/nav>/s.exec(renderToString(createElement(SidebarContent)))![1];
  const rows = [...nav.matchAll(/<a([^>]*)>.*?<span[^>]*>([^<]+)<\/span>/gs)].filter((m) => !/class="[^"]*(?<![\w:-])hidden(?![\w-])/.test(m[1])).map((m) => m[2]);
  return { rows, button: />(More|Less)<\/span><\/button>/.exec(nav)![1], open: /aria-expanded="(\w+)"/.exec(nav)![1] };
}

describe('the bar’s “More”, closed', () => {
  beforeEach(() => vi.resetModules());

  it('hides the four pages behind it', async () => {
    expect(await closedOn('/app')).toEqual({ rows: ['Home', 'Inbox', 'Agents', 'Files'], button: 'More', open: 'false' });
  });

  it.each([
    ['/app/goals', 'Goals'],
    ['/app/schedules', 'Schedules'],
    ['/app/connections', 'Connections'],
    ['/app/usage', 'Usage'],
  ])('stays closed on %s, which keeps its own row', async (at, label) => {
    expect(await closedOn(at)).toEqual({ rows: ['Home', 'Inbox', 'Agents', 'Files', label], button: 'More', open: 'false' });
  });
});
