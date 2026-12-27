import { contextBridge, ipcRenderer, webUtils } from 'electron';

// Exposes window.wren to the Wren web app only (checked against the origin the
// main process passed in). Each call is re-checked in the main process.

const origin = (process.argv.find((a) => a.startsWith('--wren-origin=')) ?? '').slice('--wren-origin='.length);
/** 'hidden' when the window has no title bar (macOS, 0.1.52+): the page makes room for the window buttons. */
const titleBar = process.argv.includes('--wren-titlebar=hidden') ? 'hidden' : undefined;
/** 'native' when the window itself is glass (macOS, 0.1.69+): the page leaves its background out behind the sidebar. */
const glass = process.argv.includes('--wren-glass=native') ? 'native' : undefined;

if (origin && location.origin === origin) {
  const invoke = (ch: string, ...args: unknown[]) => ipcRenderer.invoke(ch, ...args);
  contextBridge.exposeInMainWorld('wren', {
    titleBar,
    glass,
    status: () => invoke('status'),
    link: () => invoke('link'),
    unlink: () => invoke('unlink'),
    getPolicy: () => invoke('getPolicy'),
    setPolicy: (p: unknown) => invoke('setPolicy', p),
    addFolder: () => invoke('addFolder'),
    addDroppedFolder: (file: File) => {
      const p = webUtils?.getPathForFile ? webUtils.getPathForFile(file) : '';
      return invoke('addDroppedFolder', p);
    },
    chatgptSignIn: () => invoke('chatgptSignIn'),
    chatgptSignOut: () => invoke('chatgptSignOut'),
    openEngineLogin: (engine: string) => invoke('openEngineLogin', engine),
    refreshCapabilities: () => invoke('refreshCapabilities'),
    checkUpdate: () => invoke('checkUpdate'),
    installUpdate: () => invoke('installUpdate'),
    openExternal: (url: string) => invoke('openExternal', url),
    notify: (n: { title: string; body?: string; url?: string; tag?: string; approval?: { id: string; whole: boolean } }) => invoke('notify', n),
    testNotification: () => invoke('testNotification'),
    setBadge: (count: number) => invoke('setBadge', count),
    setTheme: (theme: string) => invoke('setTheme', theme),
    taskChanges: (runId: string) => invoke('taskChanges', runId),
    changeDiff: (runId: string, n: number) => invoke('changeDiff', runId, n),
    putBack: (runId: string, ns: number[] | null, opts: { to: 'before' | 'after'; force?: boolean }) => invoke('putBack', runId, ns, { to: opts.to, force: opts.force === true }),
    showChanged: (runId: string, n: number) => invoke('showChanged', runId, n),
    watchedFolders: () => invoke('watchedFolders'),
    watchFolder: (agentId: string, instructions: string) => invoke('watchFolder', agentId, instructions),
    setWatchedFolder: (id: string, p: { instructions?: string; paused?: boolean }) => invoke('setWatchedFolder', id, { instructions: p.instructions, paused: p.paused }),
    unwatchFolder: (id: string) => invoke('unwatchFolder', id),
    localUsage: (opts?: { refresh?: boolean }) => invoke('localUsage', { refresh: opts?.refresh === true }),
    planLimits: (opts?: { refresh?: boolean }) => invoke('planLimits', { refresh: opts?.refresh === true }),
    decideApproval: (runId: string, approvalId: string) => invoke('decideApproval', runId, approvalId),
    onApprovalAnswer: (cb: (a: unknown) => void) => {
      const listener = (_e: unknown, a: unknown) => cb(a);
      ipcRenderer.on('wren:approval', listener);
      return () => ipcRenderer.removeListener('wren:approval', listener);
    },
    onStatus: (cb: (s: unknown) => void) => {
      const listener = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on('wren:status', listener);
      return () => ipcRenderer.removeListener('wren:status', listener);
    },
  });
}
