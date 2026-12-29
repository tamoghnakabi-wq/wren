import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, screen, session, shell, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { deviceJson, publicJson } from './api';
import { menuTemplate, updateMenuItem, updatePrompts, type Prompt } from './appmenu';
import { clearCapabilitiesCache } from './capabilities';
import { clampWindowBounds, loadWindowState, parseDeepLink, safeAppPath, saveWindowState, windowBackground, type ThemeChoice } from './desktop-ux';
import { guardWindow, loadPage } from './window-guard';
import * as chatgpt from './chatgpt';
import { APP_ORIGIN, changedPolicy, dataDir, APP_URL, loadDevice, loadPolicy, permissionsReduced, readJson, readPolicy, saveDevice, savePolicy, writeJson, type Policy } from './config';
import { stopAllEngines } from '../engines/common';
import { engineProgram } from '../engines/program';
import { closeBrowser, stopAllJobs } from './host';
import { clearAgentTemp } from './sandbox';
import { engineLoginScript, type LoginEngine } from './login';
import { accountName, createPairing, linkQuestion, type LinkedTo, type PairAnswer, type PairStart } from './pairing';
import { KeepAwake } from './keepawake';
import { giveBack, retryGiveBacks } from './revoke';
import { allowedRoots, isConfined } from './paths';
import { DeviceRunner, setApproveScript, type NotifiedApproval } from './runner';
import { FolderWatcher, readWatches } from './watch';
import { Updater } from './updater';
import { approveScriptPath } from '../engines/claude-code';
import { changeDiff, changedPath, changesWorker, putBack, setChangesDist, taskChanges } from './changes';
import { localUsage, workerPath as localUsageWorker } from './local-usage';
import { planLimits } from './plan-limits';
import { dropHandover, takeHandover } from './handover';
import { approvalText, visible } from '@wren/core';

const DIST = __dirname;
setApproveScript(approveScriptPath(DIST));
setChangesDist(DIST);

/** The Electron version package.json pins, set by scripts/build.mjs. */
declare const __WREN_ELECTRON__: string | undefined;

// `Wren --selftest`: boot, check the packaged pieces, print JSON, exit (used by CI on each OS).
if (process.argv.includes('--selftest')) {
  app.whenReady().then(async () => {
    const { existsSync } = await import('node:fs');
    const { safeStorage } = await import('electron');
    let playwright = false;
    try {
      await import('playwright-core');
      playwright = true;
    } catch {
      playwright = false;
    }
    const approve = approveScriptPath(DIST);
    // `--update` also downloads the latest release through the updater's real path (network; CI).
    let updateDownload: { version: string; bytes: number } | { error: string } | undefined;
    if (process.argv.includes('--update')) updateDownload = await new Updater(() => {}).selfTestDownload().catch((e: Error) => ({ error: e.message }));
    // `--proctree`: something a command leaves running is found and stopped (CI, on each OS).
    // It also checks that an installer still at work is recognised by its process (W-96).
    const proctree = process.argv.includes('--proctree')
      ? await Promise.all([procTreeSelfTest(), installerSelfTest()]).then(
          ([tree, installer]) => ({ ...tree, installer, ok: tree.ok && installer.ok }),
          (e: Error) => ({ ok: false, error: e.message }),
        )
      : undefined;
    // `--browser`: the agent browser is found by its own report and stopped with all it started (CI, on each OS).
    const browser = process.argv.includes('--browser') ? await browserSelfTest().catch((e: Error) => ({ ok: false, error: e.message })) : undefined;
    const result = {
      version: app.getVersion(),
      // The packaged Electron must be the one package.json pins (a stale pin in electron-builder.json
      // once shipped an older one in every release).
      electron: process.versions.electron,
      electronExpected: typeof __WREN_ELECTRON__ === 'string' ? __WREN_ELECTRON__ : null,
      platform: process.platform,
      arch: process.arch,
      appUrl: APP_URL,
      safeStorage: safeStorage.isEncryptionAvailable(),
      playwright,
      // The approval server Claude Code starts: it must run, read its private file and pass on a decision.
      approveHelper: existsSync(approve) && (await approveHelperSelfTest(approve).catch(() => false)),
      grokHook: existsSync(approve.replace(/mcp-approve\.mjs$/, 'grok-hook.mjs')),
      localUsageWorker: existsSync(localUsageWorker(DIST)),
      changesWorker: existsSync(changesWorker()),
      preload: existsSync(join(DIST, 'preload.js')),
      ...(updateDownload && { updateDownload }),
      ...(proctree && { proctree }),
      ...(browser && { browser }),
    };
    process.stdout.write(JSON.stringify(result) + '\n');
    app.exit(result.electron === result.electronExpected && result.playwright && result.approveHelper && result.grokHook && result.localUsageWorker && result.changesWorker && result.preload && !(updateDownload && 'error' in updateDownload) && (!proctree || proctree.ok) && (!browser || browser.ok) ? 0 : 1);
  });
}
/** Start the approval server like Claude Code would and ask it once; true when Wren's answer comes back. */
async function approveHelperSelfTest(script: string): Promise<boolean> {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { createServer } = await import('node:http');
  const dir = mkdtempSync(join(tmpdir(), 'wren-approve-test-'));
  const bridge = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.end(JSON.stringify(req.headers.authorization === 'Bearer selftest' ? { behavior: 'allow' } : { behavior: 'deny', message: 'wrong token' })));
  });
  await new Promise<void>((r) => bridge.listen(0, '127.0.0.1', () => r()));
  const port = (bridge.address() as { port: number }).port;
  writeFileSync(join(dir, 'approval.json'), JSON.stringify({ url: `http://127.0.0.1:${port}/approve`, token: 'selftest' }));
  const child = spawn(process.execPath, [script], { env: { ELECTRON_RUN_AS_NODE: '1', WREN_APPROVAL_FILE: join(dir, 'approval.json') }, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), 20_000);
      child.on('error', () => resolve(false));
      let buf = '';
      child.on('exit', () => resolve(false));
      child.stdout.on('data', (d) => {
        buf += d;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let m: { id?: number; result?: { content?: { text?: string }[] } };
          try {
            m = JSON.parse(line);
          } catch {
            continue;
          }
          if (m.id === 1) {
            send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'ls' } } } });
          } else if (m.id === 2) {
            resolve(/"behavior":"allow"/.test(m.result?.content?.[0]?.text ?? ''));
          }
        }
      });
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wren-selftest', version: '1' } } });
    });
  } finally {
    clearTimeout(timer);
    child.kill();
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A stand-in installer recorded the way launchInstaller records the real one: recognised while it
 * runs, not once it has ended. On macOS it is started like the real one (bash running a script, the
 * only form that counts, W-120) and is also found without its pid (W-109); on Windows it is a
 * long-running system program. Uses its own marker in a temporary folder, never the data folder's
 * (a real update may be pending there) (W-107).
 */
async function installerSelfTest(): Promise<Record<string, unknown> & { ok: boolean }> {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'wren-installer-test-'));
  const marker = join(dir, 'update-pending.json');
  const win = process.platform === 'win32';
  const script = join(dir, 'install.sh');
  if (!win) writeFileSync(script, 'sleep 30\n', { mode: 0o700 });
  const cmd = win ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE') : '/bin/bash';
  const recorded = win ? cmd : script;
  // macOS: its own process group, so stopping it also stops the script's `sleep`.
  const child = spawn(cmd, win ? ['-n', '30', '127.0.0.1'] : [script], { stdio: 'ignore', windowsHide: true, detached: !win });
  const stop = () => {
    try {
      if (win) child.kill();
      else if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  };
  try {
    await new Promise<void>((ok, fail) => (child.once('spawn', ok), child.once('error', fail)));
    const probe = new Updater(() => {});
    writeFileSync(marker, JSON.stringify({ version: '0.0.0', pid: child.pid, installer: recorded, at: Date.now() }));
    const running = probe.installerState(marker);
    let withoutPid: string | undefined;
    if (!win) {
      writeFileSync(marker, JSON.stringify({ version: '0.0.0', installer: recorded, at: Date.now() }));
      withoutPid = probe.installerState(marker);
      writeFileSync(marker, JSON.stringify({ version: '0.0.0', pid: child.pid, installer: recorded, at: Date.now() }));
    }
    stop();
    await new Promise((r) => child.once('exit', r));
    const after = probe.installerState(marker);
    return { ok: running === 'running' && (win || withoutPid === 'running') && after === 'gone', running, withoutPid, after };
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Opens the agent browser (headless here) the way the host does, then has Playwright fail to close it:
 * Wren must find the browser by its own report and stop it with everything it started (W-138, W-139).
 */
async function browserSelfTest(): Promise<Record<string, unknown> & { ok: boolean }> {
  const { chromium } = await import('playwright-core');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { adoptBrowser, browserProcess, closeBrowser } = await import('./host');
  const { treeAlive } = await import('./proctree');
  const profile = mkdtempSync(join(tmpdir(), 'wren-browser-test-'));
  try {
    for (const channel of process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge', 'chromium']) {
      const start = Date.now();
      const context = await chromium.launchPersistentContext(profile, { channel, headless: true }).catch(() => null);
      if (!context) continue;
      await context.newPage();
      const proc = await browserProcess(context, start);
      if (!proc) {
        await context.close().catch(() => {});
        return { ok: false, channel, found: false };
      }
      adoptBrowser({ controller: {} as never, close: () => new Promise<void>(() => {}), proc }); // as if Playwright hung
      const stopped = await closeBrowser(1000);
      const gone = !(await treeAlive(proc));
      return { ok: stopped && gone, channel, found: true, stopped, gone };
    }
    return { ok: false, error: 'no Chrome or Edge to test with' };
  } finally {
    await new Promise((r) => setTimeout(r, 500));
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* a temp folder */
    }
  }
}

/**
 * Starts a command that launches a hidden long-running child and exits at once. macOS/Linux: the
 * child is still counted as the command's (its process group) and is stopped. Windows: inside the
 * Job Object the child ends with the command; without it, it is found by parent id and stopped.
 */
async function procTreeSelfTest(): Promise<Record<string, unknown> & { ok: boolean }> {
  const { spawn } = await import('node:child_process');
  const { killTree, tracked, treeAlive } = await import('./proctree');
  const exited = (p: import('node:child_process').ChildProcess) => new Promise((r) => (p.exitCode !== null ? r(null) : p.once('exit', r)));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  if (process.platform !== 'win32') {
    const p = tracked(spawn('/bin/bash', ['-c', 'perl -e "select(undef,undef,undef,60)" & exit 0'], { detached: true, stdio: 'ignore' }));
    await exited(p);
    const leftover = await treeAlive(p);
    const stopped = await killTree(p, 0);
    const gone = !(await treeAlive(p));
    return { ok: leftover && stopped && gone, leftover, stopped, gone };
  }
  const { jobLibrary, spawnContained } = await import('./winjob');
  const child = "Start-Process -WindowStyle Hidden powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 120'; 'started'";
  const dll = await jobLibrary();
  // With the same minimal environment agent commands get (agentEnv, W-108).
  const { agentEnv, toolEnv } = await import('./shellenv');
  const contained = await spawnContained(child, process.cwd(), agentEnv(process.env, await toolEnv()));
  await exited(contained);
  await sleep(2000);
  const endedWithCommand = !(await treeAlive(contained));
  const plain = tracked(spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', child], { windowsHide: true, stdio: 'ignore' }));
  await exited(plain);
  await sleep(1000);
  const orphanFound = await treeAlive(plain);
  const orphanStopped = (await killTree(plain, 0)) && !(await treeAlive(plain));
  return { ok: !!dll && endedWithCommand && orphanFound && orphanStopped, jobLibrary: !!dll, endedWithCommand, orphanFound, orphanStopped };
}

app.setName('Wren');
if (process.platform === 'win32') app.setAppUserModelId('app.wren.desktop');
if (process.env.WREN_DATA_DIR) app.setPath('userData', process.env.WREN_DATA_DIR);
if (!process.argv.includes('--selftest')) {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('wren', process.execPath, [resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient('wren');
  }
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let badgeCount = 0;
let pendingDeepLink: string | null = process.argv.map(parseDeepLink).find(Boolean) ?? null;

// Retain active native Notification instances so V8 GC cannot drop their click handlers before click.
const activeNotifications = new Set<Notification>();
const recentNotifTags = new Map<string, number>();

function showNativeNotification(opts: { title: string; body?: string; url?: string; urgency?: 'normal' | 'critical' | 'low'; tag?: string; approval?: NotifiedApproval }): boolean {
  if (!Notification.isSupported()) return false;
  const now = Date.now();
  if (opts.tag) {
    const prev = recentNotifTags.get(opts.tag);
    if (prev && now - prev < 15_000) return false;
    recentNotifTags.set(opts.tag, now);
    if (recentNotifTags.size > 100) {
      for (const [k, ts] of recentNotifTags) if (now - ts >= 15_000) recentNotifTags.delete(k);
    }
  }
  const n = new Notification({
    title: opts.title.slice(0, 200),
    body: (opts.body ?? '').slice(0, 1000),
    ...(process.platform === 'linux' && opts.urgency ? { urgency: opts.urgency } : {}),
    ...(opts.approval ? { actions: [{ type: 'button' as const, text: opts.approval.whole ? 'Approve' : 'Review' }, { type: 'button' as const, text: 'Deny' }] } : {}),
  });
  activeNotifications.add(n);
  const drop = () => activeNotifications.delete(n);
  n.once('close', drop);
  n.once('failed', drop);
  n.once('click', () => {
    drop();
    showWindow(opts.url ? safeAppPath(opts.url) : undefined);
  });
  n.once('action', (e, i) => {
    drop();
    const first = (e.actionIndex ?? i) === 0;
    if (opts.approval && !(first && !opts.approval.whole)) void answerApproval(opts.approval, first, opts.url);
    else showWindow(opts.url ? safeAppPath(opts.url) : undefined); // Review
  });
  n.show();
  return true;
}

/** The screen is locked: whoever pressed Approve on it may not be the user. */
let locked = false;

/** Approve or Deny pressed on an approval's notification. */
async function answerApproval(a: NotifiedApproval, approve: boolean, url?: string) {
  const open = () => showWindow(url ? safeAppPath(url) : undefined);
  if (approve && (locked || powerMonitor.getSystemIdleState(60) === 'locked')) return open(); // there once it's unlocked
  if (!a.runId) {
    // A task that runs elsewhere: the page answers, signed in as the user.
    if (!win || win.isDestroyed()) return open();
    return win.webContents.send('wren:approval', { id: a.id, approve, url });
  }
  try {
    await runner.decide(a.runId, a.id, approve);
  } catch (e) {
    showNativeNotification({ title: approve ? 'Couldn’t approve it' : 'Couldn’t deny it', body: (e as Error).message, url });
  }
}

function setBadge(count: number) {
  const next = Number.isFinite(count) && count > 0 ? Math.min(999, Math.floor(count)) : 0;
  if (next === badgeCount) return;
  badgeCount = next;
  if (process.platform === 'darwin') {
    app.dock?.setBadge(next ? String(next) : '');
    tray?.setTitle(next ? String(next) : '');
  } else if (process.platform === 'linux') {
    app.setBadgeCount(next);
  }
  updateTray();
}

// The computer stays awake while agents work on it (Settings: "Stay awake while agents work").
const keepAwake = new KeepAwake(powerSaveBlocker);
const runner: DeviceRunner = new DeviceRunner(
  () => {
    keepAwake.update(runner.state.running > 0, loadPolicy().keepAwake);
    pushStatus();
    folders.soon(); // a task that ended may free its folder for the next files
  },
  (sessionId) => showWindow(`/app/s/${sessionId}`),
  (n) => void showNativeNotification(n),
);
// Folders whose new files start a task here (watch.ts).
const folders = new FolderWatcher({
  load: () => readWatches(readJson('watch.json', [])),
  save: (w) => writeJson('watch.json', w),
  deviceId: () => loadDevice()?.deviceId ?? null,
  allowed: (folder) => isConfined(folder, allowedRoots(loadPolicy().folders)),
  start: (b) => deviceJson('/api/device/start', b, { signal: AbortSignal.timeout(45_000) }),
  working: (runId) => runner.isWorking(runId),
  changed: () => pushStatus(),
  notify: (n) => void showNativeNotification(n),
  log: (m) => console.log(`[wren folders] ${m}`),
});
const updater = new Updater(() => pushStatus());
// Check for Updates… in the menu bar and the tray: each choice gets an answer in a dialog.
const updates = updatePrompts({
  version: app.getVersion(),
  check: () => updater.check(),
  state: () => updater.state,
  install: () => installUpdate(),
  running: () => runner.state.running,
  show: askUser,
});

const primary = process.argv.includes('--selftest') || app.requestSingleInstanceLock();
if (!primary) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const link = argv.map(parseDeepLink).find(Boolean) ?? undefined;
    showWindow(link);
  });
  app.on('open-url', (e, url) => {
    e.preventDefault();
    const link = parseDeepLink(url);
    if (!link) return;
    if (app.isReady()) showWindow(link);
    else pendingDeepLink = link;
  });
}

function computerName(): string {
  try {
    if (process.platform === 'darwin') return execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim();
  } catch {
    /* fall through */
  }
  return hostname().replace(/\.local$/, '');
}

// ------------------------------------------------------------------ status

function status() {
  const d = loadDevice();
  const caps = runner.state.capabilities;
  const st = chatgpt.status();
  return {
    version: app.getVersion(),
    platform: process.platform,
    linked: !!d,
    deviceId: d?.deviceId,
    deviceName: runner.state.deviceName ?? computerName(),
    account: runner.state.account ?? d?.account,
    connected: runner.state.connected,
    runningRuns: runner.state.running,
    lastError: runner.state.lastError,
    chatgpt: st,
    engines: {
      claudeCode: caps?.claudeCode ?? { installed: false },
      codex: caps?.codex ?? { installed: false },
      grokBuild: caps?.grokBuild ?? { installed: false },
      opencode: caps?.opencode ?? { installed: false },
    },
    local: caps?.local ?? { baseUrl: loadPolicy().localModelUrl, reachable: false, models: [] },
    update: updater.state,
  };
}

function pushStatus() {
  if (win && !win.isDestroyed()) win.webContents.send('wren:status', status());
  updateTray();
  updateAppMenu();
  updates.changed(updater.state);
}

/** A dialog in front: on Wren's window when it's showing, otherwise on its own (Wren may be in the tray). */
async function askUser(p: Prompt): Promise<number> {
  // Always the answer to something the user chose (from the menu bar or the tray), so Wren comes forward.
  if (process.platform === 'darwin') app.focus({ steal: true });
  const opts: Electron.MessageBoxOptions = { type: p.type, title: 'Wren', message: p.message, detail: p.detail, buttons: p.buttons, defaultId: 0, cancelId: p.buttons.length - 1 };
  const r = win && !win.isDestroyed() && win.isVisible() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response;
}

// ------------------------------------------------------------------ window

/** One of Wren's pages in its window. */
function load(path: string) {
  if (win && !win.isDestroyed()) void loadPage(win.webContents, `${APP_URL}${path}`, showOffline).catch(() => {});
}

function showOffline(desc: string, url: string) {
  if (win && !win.isDestroyed()) void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(offlinePage(desc, url))}`).catch(() => {});
}

function showWindow(path?: string) {
  const target = path ? safeAppPath(path) : undefined;
  if (!win || win.isDestroyed()) {
    createWindow(target ?? '/app');
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  win.focus();
  // Come back the way it was closed.
  if (restoreFullScreen) {
    restoreFullScreen = false;
    win.setFullScreen(true);
  }
  if (target) {
    const now = win.webContents.getURL();
    const inApp = URL.canParse(now) && new URL(now).origin === APP_ORIGIN && new URL(now).pathname.startsWith('/app');
    if (inApp) {
      void win.webContents
        .executeJavaScript(`window.dispatchEvent(new CustomEvent('wren:navigate', { detail: ${JSON.stringify(target)} }))`)
        .catch(() => load(target));
    } else {
      load(target);
    }
  }
}

/**
 * Close-to-tray. On macOS, hiding a full-screen window leaves its Space black
 * with the app still frontmost, so leave full screen first and hide after.
 */
let restoreFullScreen = false;
function hideWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isFullScreen()) {
    restoreFullScreen = true;
    win.once('leave-full-screen', () => win?.hide());
    win.setFullScreen(false);
    return;
  }
  win.hide();
}

function createWindow(path = '/app') {
  const saved = loadWindowState(dataDir());
  if (saved.theme) nativeTheme.themeSource = saved.theme;
  const bounds = clampWindowBounds(
    saved.bounds,
    screen.getAllDisplays().map((d) => d.workArea),
  );
  win = new BrowserWindow({
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    minWidth: 380,
    minHeight: 560,
    title: 'Wren',
    backgroundColor: windowBackground(saved.theme, nativeTheme.shouldUseDarkColors),
    // macOS: no grey title bar; the page runs to the top edge with the window buttons over it (the web app leaves
    // room for them and a strip to drag the window by when the bridge says `titleBar: 'hidden'`).
    // The window is glass there too: macOS blurs what's behind it, in the app's theme (nativeTheme.themeSource), solid
    // while another app is in front or with Reduce transparency on.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, vibrancy: 'sidebar' as const, visualEffectState: 'followWindow' as const } : {}),
    show: false,
    webPreferences: {
      preload: join(DIST, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      partition: 'persist:wren',
      spellcheck: true,
      additionalArguments: [`--wren-origin=${APP_ORIGIN}`, ...(process.platform === 'darwin' ? ['--wren-titlebar=hidden', '--wren-glass=native'] : [])],
    },
  });
  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    if (bounds.maximized) win.maximize();
    win.show();
  });

  let boundsTimer: NodeJS.Timeout | undefined;
  const persistBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win || win.isDestroyed() || win.isFullScreen()) return;
      const b = win.isMaximized() ? win.getNormalBounds() : win.getBounds();
      saveWindowState(dataDir(), { bounds: { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() } });
    }, 300);
  };
  win.on('resize', persistBounds);
  win.on('move', persistBounds);
  win.on('maximize', persistBounds);
  win.on('unmaximize', persistBounds);
  win.on('closed', () => clearTimeout(boundsTimer));

  // Native right-click menu: spellcheck, clipboard, links, and dev inspection.
  win.webContents.on('context-menu', (_e, params) => {
    const items: MenuItemConstructorOptions[] = [];
    if (params.misspelledWord) {
      for (const s of params.dictionarySuggestions.slice(0, 5)) {
        items.push({ label: s, click: () => win?.webContents.replaceMisspelling(s) });
      }
      if (params.dictionarySuggestions.length) items.push({ type: 'separator' });
      items.push({ label: 'Add to Dictionary', click: () => win?.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord) });
      items.push({ type: 'separator' });
    }
    if (params.linkURL && /^https?:\/\//i.test(params.linkURL)) {
      items.push(
        { label: 'Open Link in Browser', click: () => void shell.openExternal(params.linkURL) },
        { label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) },
        { type: 'separator' },
      );
    }
    if (params.isEditable) {
      items.push(
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText) {
      items.push({ role: 'copy' });
    }
    if (!app.isPackaged) {
      if (items.length) items.push({ type: 'separator' });
      items.push({ label: 'Inspect Element', click: () => win?.webContents.inspectElement(params.x, params.y) });
    }
    // Trim trailing separator if nothing followed it.
    while (items.length && items[items.length - 1]?.type === 'separator') items.pop();
    if (items.length && win && !win.isDestroyed()) Menu.buildFromTemplate(items).popup({ window: win });
  });

  // Trackpad swipe (macOS) and mouse side buttons (Windows/Linux) navigate Back/Forward.
  win.on('swipe', (_e, dir) => {
    if (!win || win.isDestroyed()) return;
    if (dir === 'left' && win.webContents.navigationHistory.canGoBack()) win.webContents.navigationHistory.goBack();
    else if (dir === 'right' && win.webContents.navigationHistory.canGoForward()) win.webContents.navigationHistory.goForward();
  });
  win.on('app-command', (_e, cmd) => {
    if (!win || win.isDestroyed()) return;
    if (cmd === 'browser-backward' && win.webContents.navigationHistory.canGoBack()) win.webContents.navigationHistory.goBack();
    else if (cmd === 'browser-forward' && win.webContents.navigationHistory.canGoForward()) win.webContents.navigationHistory.goForward();
  });

  // Only our own origin may load in the window (also through a redirect); everything else opens in the browser.
  guardWindow(win.webContents, {
    origin: APP_ORIGIN,
    openExternal: (url) => void shell.openExternal(url),
    offline: showOffline,
  });
  load(safeAppPath(path));
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      hideWindow();
      if (process.platform === 'win32' && !trayHintShown) {
        trayHintShown = true;
        showNativeNotification({ title: 'Wren is still running', body: 'Agents keep working in the background. Use the tray icon to open or quit Wren.' });
      }
    }
  });
}
let trayHintShown = false;

// The Wren mark (ink bird on a light tile, amber eye) for the offline page, which can't load the site's assets.
const OFFLINE_MARK =
  '<svg width="44" height="44" viewBox="0 0 32 32" aria-hidden="true" style="display:block;margin:0 auto"><rect width="32" height="32" rx="8" fill="#f4f4f2"/><g transform="translate(-1.6 -1.5)"><path d="M8.5 19.2c0-4.6 3.6-8.3 8.1-8.3 2.2 0 4 .8 5.3 2.2l3.7-1.6-1.9 3.4c.4 1 .6 2.1.6 3.3 0 .5 0 .9-.1 1.4l2 2.6-3.2-.6c-1.5 2.1-3.9 3.4-6.6 3.4H8.5l2.6-2.4c-1.6-.9-2.6-2-2.6-3.4Z" fill="#131313"/><circle cx="20.2" cy="15.6" r="1.35" fill="#ffb23f"/></g></svg>';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function offlinePage(desc: string, url: string) {
  let target = `${APP_URL}/app`;
  try {
    const parsed = new URL(url);
    if (parsed.origin === APP_ORIGIN) target = parsed.href;
  } catch {
    /* keep default */
  }
  const safeDesc = escapeHtml(desc);
  const safeHref = escapeHtml(target);
  // A strip across the top to drag the window by (macOS has no title bar on it).
  return `<!doctype html><title>Wren</title><body style="font-family:system-ui,-apple-system,sans-serif;background:#000000;color:#f4f4f2;display:grid;place-items:center;height:100vh;margin:0"><div style="position:fixed;inset:0 0 auto 0;height:38px;-webkit-app-region:drag"></div><div style="text-align:center;max-width:420px;padding:0 24px">${OFFLINE_MARK}<h2 style="font-weight:700;font-size:28px;letter-spacing:-0.02em;margin:20px 0 0">Can’t reach Wren</h2><p style="color:#a6a6a2;line-height:1.55">${safeDesc}. Check your connection — agents already running on this computer keep going.</p><a href="${safeHref}" style="display:inline-block;margin-top:12px;padding:11px 20px;border-radius:10px;background:#f4f4f2;color:#000000;font:600 15px system-ui,-apple-system,sans-serif;text-decoration:none">Try again</a></div></body>`;
}

/** Settings… (⌘, / Ctrl+,): Wren's window on its Settings page, reloaded only if it's elsewhere. */
function openSettings() {
  const now = win && !win.isDestroyed() ? win.webContents.getURL() : '';
  const there = URL.canParse(now) && new URL(now).origin === APP_ORIGIN && new URL(now).pathname === '/app/settings';
  showWindow(there ? undefined : '/app/settings');
}

/** What’s New… in the menu bar: opens the release notes dialog in Wren's window. */
function openWhatsNew() {
  const now = win && !win.isDestroyed() ? win.webContents.getURL() : '';
  const inApp = URL.canParse(now) && new URL(now).origin === APP_ORIGIN && new URL(now).pathname.startsWith('/app');
  if (inApp && win && !win.isDestroyed()) {
    showWindow();
    void win.webContents.executeJavaScript("window.dispatchEvent(new Event('wren:whats-new'))").catch(() => {});
  } else {
    showWindow('/app?whats-new=1');
  }
}

// ------------------------------------------------------------------ menu bar

let appMenuKey = '';

/** The menu bar, rebuilt when its update item changes (not on every download progress report). */
function updateAppMenu() {
  if (!app.isReady()) return;
  const key = JSON.stringify(updateMenuItem(updater.state));
  if (key === appMenuKey) return;
  appMenuKey = key;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate({
        platform: process.platform,
        appName: app.name,
        update: updater.state,
        onUpdate: () => void updates.choose(),
        onSettings: () => openSettings(),
        onWhatsNew: () => openWhatsNew(),
        onNewTask: () => showWindow('/app?compose=1'),
        onNavigate: (dir) => {
          if (!win || win.isDestroyed()) return;
          if (dir === 'back' && win.webContents.navigationHistory.canGoBack()) win.webContents.navigationHistory.goBack();
          else if (dir === 'forward' && win.webContents.navigationHistory.canGoForward()) win.webContents.navigationHistory.goForward();
        },
        onShow: () => showWindow(),
      }),
    ),
  );
}

// ------------------------------------------------------------------ tray

function trayIcon() {
  const img = nativeImage.createFromPath(join(DIST, '..', 'build', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

let trayKey = '';

function updateTray() {
  if (!tray) return;
  const s = status();
  const u = updater.state;
  const lines = [s.linked ? (s.connected ? s.account?.guest ? 'Connected' : `Connected as ${s.account?.email ?? 'you'}` : 'Connecting…') : 'Not linked yet', s.runningRuns ? `${s.runningRuns} task${s.runningRuns > 1 ? 's' : ''} running here` : 'No tasks running here'];
  const updateLabel = u.ready ? `Restart to update to ${u.version}` : u.downloading ? `Downloading update ${u.version}…` : 'Check for updates…';
  // Status is pushed every second while an update downloads; rebuild the menu only when it changes.
  const key = JSON.stringify([lines, updateLabel, badgeCount]);
  if (key === trayKey) return;
  trayKey = key;
  tray.setToolTip(`Wren${badgeCount ? ` (${badgeCount} unread)` : ''} — ${lines.join(' · ')}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...lines.map((l) => ({ label: l, enabled: false })),
      { type: 'separator' },
      { label: 'Open Wren', click: () => showWindow() },
      { label: 'New task', click: () => showWindow('/app?compose=1') },
      { label: badgeCount ? `Inbox (${badgeCount})` : 'Inbox', click: () => showWindow('/app/inbox') },
      { label: 'Settings…', click: () => openSettings() },
      { type: 'separator' },
      { label: updateLabel, enabled: !u.downloading, click: () => void updates.choose() },
      { type: 'separator' },
      { label: 'Stop all tasks on this computer', enabled: s.runningRuns > 0, click: () => runner.abortAll() },
      { label: 'Quit Wren', click: () => quit() },
    ]),
  );
}

function quit() {
  app.quit(); // cleanup happens in before-quit, which every way of quitting goes through
}

/**
 * Stop everything this app started before it exits, however Wren is quit (⌘Q, menu, tray, an
 * update, logging out): runs end and report, then every engine CLI and command is stopped and
 * waited for, forced stops included. Quitting holds off until then, for at most QUIT_WAIT_MS.
 */
const QUIT_WAIT_MS = 15_000;
let cleanedUp = false;
let cleaning: Promise<void> | null = null;
function shutdown(e: Electron.Event) {
  quitting = true;
  keepAwake.stop();
  folders.stop();
  if (cleanedUp) return;
  e.preventDefault();
  cleaning ??= (async () => {
    // Runs first (they stop their own work), then the browser, engines and commands side by side, so
    // a browser that won't close doesn't hold up the rest (W-124).
    const all = (async () => {
      const runs = await runner.suspend(8_000).catch(() => false);
      const [browser, engines, jobs] = await Promise.all([closeBrowser(), stopAllEngines().catch(() => false), stopAllJobs().catch(() => false)]);
      return runs && browser && engines && jobs;
    })().catch(() => false); // an error is "not confirmed", never a quit that doesn't happen
    const confirmed = await Promise.race([all, new Promise<false>((r) => setTimeout(() => r(false), QUIT_WAIT_MS))]);
    // Quitting never waits longer than that (W-78). What couldn't be confirmed stopped is reported at the
    // next start, not taken as done.
    if (!confirmed) {
      try {
        writeFileSync(join(dataDir(), 'quit-unconfirmed.json'), JSON.stringify({ at: Date.now() }));
      } catch {
        /* best effort */
      }
    }
    cleanedUp = true;
    app.quit();
    // A quit that began with SIGTERM (kill, a process manager) stalls here: Electron asks again
    // (before-quit) but never closes. Cleanup has had its turn, so save the session and exit.
    setTimeout(() => {
      session.fromPartition('persist:wren').flushStorageData();
      app.exit(0);
    }, 5000).unref();
  })();
}

function installUpdate() {
  // Every run, engine CLI and command is confirmed stopped before the update is staged; the rest
  // of the cleanup runs when the app quits. If anything won't stop, nothing is installed.
  return updater.install(
    async () => {
      const runsDone = await runner.suspend();
      const [browser, engines, jobs] = await Promise.all([closeBrowser(), stopAllEngines(), stopAllJobs()]);
      return runsDone && browser && engines && jobs;
    },
    () => runner.resume(),
  );
}

// ------------------------------------------------------------------ pairing

/** Development only: link without asking (`WREN_AUTOPAIR=1`); a packaged Wren always asks. */
const autopair = () => process.env.WREN_AUTOPAIR === '1' && !app.isPackaged;

/**
 * Whoever approves a pairing code gets this computer, and anything running in the page can start one.
 * So the user says here which account it goes to (W-142).
 */
async function confirmLink(account: LinkedTo | undefined): Promise<boolean> {
  if (autopair()) return true;
  const q = linkQuestion(account, !!account?.guest && !!account.id && (await windowUser()) === account.id);
  const opts: Electron.MessageBoxOptions = { type: 'question', title: 'Wren', message: q.message, detail: q.detail, buttons: ['Cancel', q.button], defaultId: 0, cancelId: 0 };
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response === 1;
}

/** Who is using Wren in the app's own window, as the server sees it; undefined when it can't be told. */
async function windowUser(): Promise<string | undefined> {
  try {
    const res = await session.fromPartition('persist:wren').fetch(`${APP_URL}/api/me`, { credentials: 'include', signal: AbortSignal.timeout(8000) });
    return res.ok ? ((await res.json()) as { id?: string }).id : undefined;
  } catch {
    return undefined;
  }
}

const pairing = createPairing({
  start: () =>
    publicJson<PairStart>('/api/device/pair/start', {
      name: computerName().slice(0, 60),
      platform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux',
      arch: process.arch,
      appVersion: app.getVersion(),
    }),
  poll: (pairId, pollSecret) => publicJson<PairAnswer>('/api/device/pair/poll', { pairId, pollSecret }),
  confirm: confirmLink,
  linked: () => !!loadDevice(),
  save: (d) => {
    // Throws only if it couldn't be stored (then the token is given back). Once stored, it is linked:
    // starting work can't undo that (W-153).
    saveDevice({ deviceId: d.deviceId!, token: d.token, channel: d.channel!, account: d.account, supabase: d.supabase!, appUrl: APP_URL });
    try {
      runner.start();
      pushStatus();
    } catch (e) {
      console.error('[wren] starting after linking failed', e);
    }
  },
  revoke: async (token) => void (await giveBack(token)), // retried later if the server can't be reached
});

// ------------------------------------------------------------------ IPC

function fromApp(e: IpcMainInvokeEvent) {
  if (!e.senderFrame || e.senderFrame !== e.sender.mainFrame) return false;
  const url = e.senderFrame.url ?? '';
  try {
    return new URL(url).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function handle(channel: string, fn: (...args: unknown[]) => unknown) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!fromApp(e)) throw new Error('Not allowed');
    return fn(...args);
  });
}

async function confirmGrants(what: string[]): Promise<boolean> {
  const opts: Electron.MessageBoxOptions = {
    type: 'question',
    title: 'Wren',
    message: 'Allow agents on this computer to:',
    detail: what.map((w) => `• ${w}`).join('\n'),
    buttons: ['Cancel', 'Allow'],
    defaultId: 0,
    cancelId: 0,
  };
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response === 1;
}

function registerIpc() {
  handle('status', () => status());
  handle('link', () => {
    // Moving a linked computer to another account starts with Unlink (which asks here).
    if (loadDevice()) throw new Error('This computer is already linked. Unlink it first.');
    if (pairing.confirming) throw new Error('Answer the question in Wren’s window first.');
    return pairing.start();
  });
  handle('unlink', async () => {
    const ok = await dialog.showMessageBox({ type: 'question', message: 'Unlink this computer?', detail: `It’s linked to ${accountName(runner.state.account ?? loadDevice()?.account)}. Tasks stop running here until you link it again.`, buttons: ['Cancel', 'Unlink'], defaultId: 0, cancelId: 0 });
    if (ok.response !== 1) return;
    runner.abortAll();
    runner.stop();
    pairing.cancel();
    // Its token stops working on the server too (which ends its tasks there); recorded before it's
    // forgotten here, so a failure is retried rather than lost (W-148).
    const d = loadDevice();
    const back = d ? giveBack(d.token, d.appUrl) : Promise.resolve('confirmed' as const);
    saveDevice(null);
    pushStatus();
    const result = await back;
    if (result !== 'confirmed') {
      const body =
        result === 'pending'
          ? 'Wren couldn’t reach its server to cancel this computer’s sign-in yet. It will keep trying; you can also remove the computer in Settings on the web.'
          : 'Wren couldn’t cancel this computer’s sign-in. Remove the computer in Settings on the web.';
      showNativeNotification({ title: 'Unlinked on this computer', body, url: '/app/settings' });
    }
  });
  handle('getPolicy', () => loadPolicy());
  handle('setPolicy', async (p) => {
    const { before, next } = await changedPolicy({ ...(p as Partial<Policy>) }, confirmGrants);
    savePolicy(next);
    app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
    keepAwake.update(runner.state.running > 0, next.keepAwake);
    if (permissionsReduced(before, next)) runner.permissionsReduced();
    void runner.tick();
    return next;
  });
  handle('addFolder', async () => {
    const opts: Electron.OpenDialogOptions = { title: 'Allow agents to use a folder', buttonLabel: 'Allow folder', properties: ['openDirectory', 'createDirectory'] };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    const cur = loadPolicy();
    if (!r.canceled && r.filePaths[0] && !cur.folders.includes(r.filePaths[0])) {
      cur.folders.push(r.filePaths[0]);
      savePolicy(cur);
      void runner.tick();
    }
    return cur;
  });
  // Dragging a folder onto Settings -> Folders: still asks natively before granting access (W-142).
  handle('addDroppedFolder', async (rawPath) => {
    const cur = loadPolicy();
    if (typeof rawPath !== 'string' || !rawPath.trim()) return cur;
    const p = resolve(rawPath.trim());
    let isDir = false;
    try {
      isDir = existsSync(p) && statSync(p).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new Error('Drop a folder, not a file.');
    if (cur.folders.includes(p)) return cur;
    if (!(await confirmGrants([`Use the folder ${p}`]))) return cur;
    cur.folders.push(p);
    savePolicy(cur);
    void runner.tick();
    return cur;
  });
  handle('chatgptSignIn', async () => {
    try {
      const s = await chatgpt.signIn();
      clearCapabilitiesCache();
      void runner.refreshCapabilities();
      pushStatus();
      showWindow();
      return { ok: true, ...s };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });
  handle('chatgptSignOut', async () => {
    const r = await chatgpt.signOut();
    clearCapabilitiesCache();
    void runner.refreshCapabilities();
    pushStatus();
    // Everything that went wrong is said, not just the first (W-185).
    const remote = 'Remote revocation wasn’t confirmed. You can also disconnect Wren in ChatGPT Settings → Apps.';
    let note: { title: string; body: string } | null = null;
    if (!r.cleared && r.recorded) note = { title: 'Signed out of ChatGPT, but its sign-in is still stored', body: `Wren won’t use it, also after a restart, and removes it as soon as it can write to its data folder.${r.revoked ? '' : ` ${remote}`}` };
    else if (!r.cleared) note = { title: 'Signed out of ChatGPT in this session only', body: `Wren couldn’t remove its stored sign-in or record the sign-out, so after Wren restarts it may be used again.${r.revoked ? '' : ' Remote revocation wasn’t confirmed either.'} Disconnect Wren in ChatGPT Settings → Apps, and check that Wren’s data folder can be written.` };
    else if (!r.revoked) note = { title: 'Signed out of ChatGPT on this computer', body: remote };
    if (note) showNativeNotification({ ...note, url: '/app/connections' });
    return r;
  });
  handle('openEngineLogin', (engine) => {
    const valid: LoginEngine = engine === 'codex' || engine === 'grok-build' || engine === 'opencode' ? engine : 'claude-code';
    return openEngineLogin(valid);
  });
  handle('refreshCapabilities', async () => {
    clearCapabilitiesCache();
    await runner.refreshCapabilities();
    return status();
  });
  handle('notify', (raw) => {
    if (!raw || typeof raw !== 'object') return false;
    const n = raw as { title?: unknown; body?: unknown; url?: unknown; tag?: unknown; approval?: { id?: unknown; whole?: unknown } };
    const asked = n.approval && typeof n.approval.id === 'string' && /^[0-9a-f-]{36}$/i.test(n.approval.id) ? { id: n.approval.id, whole: n.approval.whole === true } : undefined;
    if (typeof n.title !== 'string' || !n.title.trim()) return false;
    return showNativeNotification({
      title: n.title.trim(),
      body: typeof n.body === 'string' ? n.body : undefined,
      url: typeof n.url === 'string' ? n.url : undefined,
      tag: typeof n.tag === 'string' ? n.tag : undefined,
      approval: asked,
    });
  });
  handle('testNotification', () => ({
    ok: showNativeNotification({
      title: 'Notifications are on',
      body: 'Wren will tell you when agents finish, ask a question, or need approval.',
      url: '/app/settings',
    }),
  }));
  handle('setBadge', (count) => {
    setBadge(typeof count === 'number' ? count : 0);
  });
  handle('setTheme', (theme) => {
    const next: ThemeChoice = theme === 'light' || theme === 'dark' ? theme : 'system';
    nativeTheme.themeSource = next;
    saveWindowState(dataDir(), { theme: next });
    if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground(next, nativeTheme.shouldUseDarkColors));
  });
  handle('checkUpdate', () => updater.check());
  handle('installUpdate', () => installUpdate());
  // Remote approvals off: the web page can only *open* this native prompt; the user answers it here.
  handle('decideApproval', async (runId, approvalId) => {
    const id = /^[0-9a-f-]{36}$/i;
    if (typeof runId !== 'string' || typeof approvalId !== 'string' || !id.test(runId) || !id.test(approvalId)) return { error: 'Invalid approval.' };
    try {
      const a = await deviceJson<{ title: string; status: string; reason: string | null; args: Record<string, unknown>; agentName: string }>(`/api/device/runs/${runId}/approval-info`, { id: approvalId });
      if (a.status !== 'pending') return { error: `This request was already ${a.status}.` };
      const opts: Electron.MessageBoxOptions = {
        type: 'warning',
        title: 'Wren approval',
        message: `${a.agentName} wants to: ${visible(a.title)}`,
        detail: `${a.reason ? `This ${visible(a.reason)}.\n\n` : ''}${approvalText(a.args, 800)}`,
        buttons: ['Deny', 'Approve'],
        defaultId: 0,
        cancelId: 0,
      };
      const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
      await deviceJson(`/api/device/runs/${runId}/decide`, { id: approvalId, approve: r.response === 1 });
      return { decided: true };
    } catch (e) {
      return { error: (e as Error).message };
    }
  });
  handle('openExternal', (url) => {
    if (typeof url === 'string' && /^https:\/\//.test(url)) void shell.openExternal(url);
  });
  // Usage of the other AI apps on this computer (Usage page). Only totals reach the page.
  handle('localUsage', (opts) => localUsage(DIST, dataDir(), { refresh: (opts as { refresh?: unknown } | undefined)?.refresh === true }));
  // Files a task changed here, and putting them back. The page names a task and a number in its list; where the
  // file is and what goes in it come from this computer's own record.
  handle('taskChanges', (runId) => taskChanges(runId));
  handle('changeDiff', (runId, n) => changeDiff(runId, n));
  handle('putBack', (runId, ns, opts) => {
    const o = (opts ?? {}) as { to?: unknown; force?: unknown };
    return putBack(runId, ns, o.to, o.force === true);
  });
  handle('showChanged', (runId, n) => shell.showItemInFolder(changedPath(runId, n)));
  // Watched folders: the page names an agent and what it should do; which folder is chosen here, in this
  // computer's own dialog, and one agents can't use yet is asked about like any other.
  handle('watchedFolders', () => folders.list());
  handle('watchFolder', async (agentId, instructions) => {
    if (typeof agentId !== 'string' || !/^[0-9a-f-]{36}$/i.test(agentId) || typeof instructions !== 'string' || !instructions.trim()) throw new Error('Say what the agent should do with each new file.');
    const opts: Electron.OpenDialogOptions = { title: 'Choose a folder to watch', message: 'A task starts whenever a new file arrives in this folder.', buttonLabel: 'Watch folder', properties: ['openDirectory', 'createDirectory'] };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    const folder = r.canceled ? undefined : r.filePaths[0];
    if (!folder) return null;
    const cur = loadPolicy();
    if (!isConfined(folder, allowedRoots(cur.folders))) {
      if (!(await confirmGrants([`Use the folder ${folder}`]))) return null;
      cur.folders.push(folder);
      savePolicy(cur);
      void runner.tick();
    }
    folders.add(folder, agentId, instructions);
    return folders.list();
  });
  handle('setWatchedFolder', (id, p) => {
    const o = (p ?? {}) as { instructions?: unknown; paused?: unknown };
    folders.set(String(id), { instructions: typeof o.instructions === 'string' ? o.instructions : undefined, paused: typeof o.paused === 'boolean' ? o.paused : undefined });
    return folders.list();
  });
  handle('unwatchFolder', (id) => {
    folders.remove(String(id));
    return folders.list();
  });
  // How much of each app's plan limits is used (Usage page). Asked from the app itself; the page never sends it on.
  handle('planLimits', (opts) => planLimits(loadPolicy().folders, { refresh: (opts as { refresh?: unknown } | undefined)?.refresh === true }));
}

/**
 * Sign in to an engine's CLI in a terminal, outside any sandbox: only the program a run would start, checked
 * the same way first and started by its full path (W-183). Returns why not, if it won't.
 */
async function openEngineLogin(engine: LoginEngine): Promise<{ error?: string }> {
  const names: Record<LoginEngine, string> = { 'claude-code': 'Claude Code', codex: 'Codex', 'grok-build': 'Grok Build', opencode: 'OpenCode' };
  const name = names[engine];
  const refuse = (error: string) => {
    showNativeNotification({ title: `Couldn’t sign in to ${name}`, body: error, url: '/app/connections' });
    return { error };
  };
  const found = await engineProgram(engine, loadPolicy().folders);
  if (!found) return refuse(`${name} isn’t installed on this computer.`);
  if ('untrusted' in found) return refuse(`Wren won’t start ${name}: ${found.untrusted}. Install it with its own installer.`);
  // cmd reads these characters itself, even inside a path (Windows only).
  if (process.platform === 'win32' && /["%^&|<>()!]/.test(found.program)) return refuse(`Wren can’t start ${found.program} in a terminal safely. Run it yourself to sign in.`);
  if (process.platform === 'darwin') {
    // In Wren's data folder, out of agents' reach (W-172); removed after a while (or at a start after that).
    const { file, dir } = engineLoginScript(dataDir(), engine, found.program);
    void shell
      .openPath(file)
      .then((err) => err, (e: Error) => e.message)
      .then((err) => {
        if (err) showNativeNotification({ title: 'Couldn’t open Terminal to sign in', body: err, url: '/app/connections' });
      });
    setTimeout(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* removed at a later start */
      }
    }, 10 * 60_000).unref();
  } else if (process.platform === 'win32') {
    const winArgs = engine === 'codex' || engine === 'grok-build' ? ['login'] : engine === 'opencode' ? ['auth', 'login'] : [];
    spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k', found.program, ...winArgs], { detached: true, stdio: 'ignore' }).unref();
  }
  return {};
}

// ------------------------------------------------------------------ lifecycle

/** The last quit couldn't confirm every agent run, engine and command stopped (W-124): say so once. */
function reportUnconfirmedQuit() {
  try {
    const f = join(dataDir(), 'quit-unconfirmed.json');
    if (!existsSync(f)) return;
    rmSync(f, { force: true });
  } catch {
    return; // never in the way of starting
  }
  console.warn('[wren] the last quit could not confirm that every agent process stopped');
  showNativeNotification({ title: 'Wren', body: 'When Wren last quit, it couldn’t confirm that every agent command had stopped. If something is still running, you can end it in Activity Monitor (Task Manager on Windows).' });
}

/** The saved permissions couldn't be read, so agents here get none until the user turns them on again (W-201): say so once. */
function reportUnreadablePolicy() {
  console.warn('[wren] policy.json could not be read; agents get no permissions until they are turned on again');
  showNativeNotification({ title: 'Wren couldn’t read this computer’s settings', body: 'Agents on this computer can’t use the terminal, the browser, the screen, remote approvals or any folders until you turn them on again in Settings.', url: '/app/settings' });
}

/** No installer from an earlier Wren is at work, or it finished within `ms`. */
async function installerFinished(ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (!updater.installerRunning()) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

if (!process.argv.includes('--selftest')) app.whenReady().then(async () => {
  if (!primary) return; // quitting: another Wren is running (and owns the data folder)
  // Just updated: take over the saved sign-ins before anything reads one, so macOS has nothing to ask.
  await takeHandover(app.getVersion()).catch((e) => console.warn('[wren] the saved sign-ins could not be handed over:', (e as Error).message));
  // Opened again while an update is being installed: start nothing (no agents, no window) and let
  // the installer finish; it opens the new version itself (W-96). Opening that new version is the
  // installer's last step, so one that is just finishing gets a few seconds to exit first.
  if (!(await installerFinished(8000))) {
    showNativeNotification({ title: 'Wren is updating', body: 'It opens again by itself in a moment.' });
    setTimeout(() => app.exit(0), 1500);
    return;
  }
  dropHandover(); // left by an update that didn't happen
  // Device tokens given back while the server couldn't be reached: retried now and every 10 minutes (W-148).
  void retryGiveBacks().catch(() => {});
  setInterval(() => void retryGiveBacks().catch(() => {}), 10 * 60_000).unref();
  // Engine runs keep files in the data folder (Grok's hook plugin, Claude Code's approval files) and remove
  // them when they end; a crash can leave some behind (W-137). No run has started yet, so none are in use.
  for (const d of ['engines', 'approvals', 'run-secrets']) {
    try {
      rmSync(join(dataDir(), d), { recursive: true, force: true });
    } catch {
      /* never in the way of starting */
    }
  }
  // Runs' temp folders (their commands' TMPDIR), left by a crash.
  clearAgentTemp();
  // Engine sign-in scripts: a Terminal opened before a restart may not have read its script yet, so only
  // those older than the 10 minutes they're kept for.
  try {
    const login = join(dataDir(), 'login');
    for (const d of existsSync(login) ? readdirSync(login) : []) {
      if (Date.now() - statSync(join(login, d)).mtimeMs > 10 * 60_000) rmSync(join(login, d), { recursive: true, force: true });
    }
  } catch {
    /* never in the way of starting */
  }
  // Only Wren's own page, in its own frame, gets anything: notifications and writing to the clipboard.
  // Electron asks the check handler for what a page only queries, so both answer the same way.
  const allowed = (permission: string, ...urls: (string | undefined)[]) =>
    (permission === 'notifications' || permission === 'clipboard-sanitized-write') && urls.every((u) => !!u && URL.canParse(u) && new URL(u).origin === APP_ORIGIN);
  const wren = session.fromPartition('persist:wren');
  wren.setPermissionRequestHandler((wc, permission, cb, details) => cb(allowed(permission, wc.getURL(), details.requestingUrl)));
  // A check without a page (Wren's service worker, for notifications) answers by the asking origin alone.
  wren.setPermissionCheckHandler((wc, permission, origin) => allowed(permission, wc ? wc.getURL() : origin, origin));
  registerIpc();
  updateAppMenu();
  // The login shell's PATH, read once now: its folders are among what agents may not change.
  void import('./shellenv').then((m) => m.toolEnv()).catch(() => {});
  const initialPath = pendingDeepLink ?? '/app';
  pendingDeepLink = null;
  createWindow(initialPath);
  tray = new Tray(trayIcon());
  tray.on('click', () => showWindow());
  updateTray();
  powerMonitor.on('lock-screen', () => (locked = true));
  powerMonitor.on('unlock-screen', () => (locked = false));
  folders.start();
  if (loadDevice()) runner.start();
  else {
    // Still detect installed CLIs and local models so Settings/Connections show them even before linking.
    void runner.refreshCapabilities().catch(() => {});
    if (autopair()) {
      // Development/test aid: print a pairing code to approve from a signed-in session.
      pairing.start().then((p) => console.log(`WREN_PAIR_CODE=${p.userCode}`), (e) => console.error('pairing failed', e));
    }
  }
  const { policy, state } = readPolicy();
  if (state === 'unreadable') reportUnreadablePolicy();
  if (policy.launchAtLogin) app.setLoginItemSettings({ openAtLogin: true });
  try {
    updater.cleanup();
  } catch {
    /* best effort */
  }
  reportUnconfirmedQuit();
  setTimeout(() => void updater.check(), 15_000);
  setInterval(() => void updater.check(), 4 * 60 * 60_000);
});

app.on('activate', () => showWindow());
app.on('before-quit', (e) => shutdown(e));
app.on('window-all-closed', () => {
  // Keep running in the background (tray / menu bar) so agents can keep working.
});
