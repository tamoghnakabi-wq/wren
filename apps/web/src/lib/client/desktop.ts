'use client';

import { useSyncExternalStore } from 'react';

// Bridge exposed by the Wren desktop app's preload script. Everything here is
// optional: the same web app runs in browsers, where `window.wren` is absent.

export interface DesktopPolicy {
  folders: string[];
  shell: boolean;
  browser: boolean;
  screen: boolean;
  remoteApprovals: boolean;
  localModelUrl: string;
  /** Desktop 0.1.49 and later. */
  keepAwake?: boolean;
  /** Start Wren automatically when logging in to this computer. */
  launchAtLogin?: boolean;
}

export interface DesktopEngineStatus {
  installed: boolean;
  version?: string;
  loggedIn?: boolean;
  plan?: string;
  untrusted?: string;
}

export interface DesktopStatus {
  version: string;
  platform: 'darwin' | 'win32' | 'linux';
  linked: boolean;
  lastError?: string;
  deviceId?: string;
  deviceName?: string;
  account?: { email?: string };
  connected: boolean;
  runningRuns: number;
  chatgpt: { signedIn: boolean; email?: string; planUsage?: boolean; error?: string };
  engines: {
    claudeCode: DesktopEngineStatus;
    codex?: DesktopEngineStatus;
    grokBuild: DesktopEngineStatus;
    opencode?: DesktopEngineStatus;
  };
  local: { baseUrl: string; reachable: boolean; name?: string; models: { id: string; name: string }[] };
  /** `received`, `total` and `retryAt` come from desktop 0.1.9 and later; `notes` from 0.1.61+. */
  update?: { available: boolean; version?: string; downloading?: boolean; received?: number; total?: number; ready?: boolean; error?: string; retryAt?: number; notes?: string };
}

/** Another AI app whose usage logs the desktop reads (Usage → This Mac). */
export type LocalApp = 'claude-code' | 'codex' | 'grok-build' | 'antigravity' | 'opencode';

/** One day × app × model × speed × prompt size, summed by the desktop app (main/local-usage). */
export interface LocalUsageRow {
  day: string;
  app: LocalApp;
  model: string;
  speed: 'standard' | 'fast' | 'ultrafast';
  /** The largest prompt size (tokens) its requests were over, for long-prompt prices; 0 for none. */
  tier: number;
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
  reasoning: number;
  /** The cost the app itself recorded, or null when it didn't. */
  costUsd: number | null;
}

/** What the desktop read from the other AI apps' logs on this computer (desktop 0.1.53+). */
export interface LocalUsageReport {
  version: 1;
  generatedAt: number;
  /** This computer's calendar days, oldest first; the last is today: 90 of them, or (desktop 0.1.57+, `allTime`) every day since the first one any app was used. */
  days: string[];
  /** The report covers all of the logs (desktop 0.1.57+), so the page offers "All time". */
  allTime?: true;
  apps: { id: LocalApp; found: boolean; files: number; unreadable: number }[];
  rows: LocalUsageRow[];
  /** A session's app and the last day it used a model. */
  sessions: [LocalApp, string][];
  seconds: number;
}

/** One of an app's plan limits (desktop `main/plan-limits.ts`). */
export interface LimitWindow {
  /** `session`, `weekly`, or `weekly:<model>`. */
  id: string;
  label: string;
  /** The window's length, to judge the pace; null when unknown. */
  minutes: number | null;
  /** Share used, 0–100. */
  used: number;
  /** When it resets (ms since 1970), or null. */
  resetsAt: number | null;
}

/** How much of each app's plan limits is used, as the app itself says (desktop 0.1.54+). */
export interface PlanLimitsReport {
  version: 1;
  generatedAt: number;
  apps: {
    /** Claude Code always; Codex and Grok Build from desktop 0.1.55. */
    app: 'claude-code' | 'codex' | 'grok-build';
    state: 'ok' | 'none' | 'missing' | 'untrusted' | 'old' | 'unavailable' | 'failed';
    plan?: string;
    windows: LimitWindow[];
    /** Full resets the plan holds to use later (Codex). */
    resetsBanked?: number;
    note?: string;
  }[];
}

export interface WrenDesktop {
  /** 'hidden' when the window has no title bar (macOS, desktop 0.1.52+); lib/prefs.ts marks the page from it. */
  titleBar?: 'hidden';
  status(): Promise<DesktopStatus>;
  link(): Promise<{ userCode: string; pairId: string }>;
  unlink(): Promise<void>;
  getPolicy(): Promise<DesktopPolicy>;
  setPolicy(p: Partial<DesktopPolicy>): Promise<DesktopPolicy>;
  addFolder(): Promise<DesktopPolicy>;
  /** Allow a folder dragged onto Settings (asks natively before saving). Added in 0.1.61. */
  addDroppedFolder?(file: File): Promise<DesktopPolicy>;
  chatgptSignIn(): Promise<{ ok: boolean; error?: string; email?: string; planUsage?: boolean }>;
  chatgptSignOut(): Promise<void>;
  openEngineLogin(engine: 'claude-code' | 'codex' | 'grok-build' | 'opencode'): Promise<{ error?: string } | void>;
  /** Re-scan installed CLIs and local model servers now. Added in 0.1.61. */
  refreshCapabilities?(): Promise<DesktopStatus>;
  checkUpdate(): Promise<DesktopStatus['update']>;
  installUpdate(): Promise<'started' | 'failed' | 'busy' | void>;
  openExternal(url: string): Promise<void>;
  /** Show a native OS notification owned by Wren desktop. Added in 0.1.61. */
  notify?(n: { title: string; body?: string; url?: string; tag?: string }): Promise<boolean>;
  /** Send a native test notification from Wren desktop. Added in 0.1.61. */
  testNotification?(): Promise<{ ok: boolean }>;
  /** Update the Dock / taskbar unread count badge. Added in 0.1.61. */
  setBadge?(count: number): Promise<void>;
  /** Sync nativeTheme and window background with Wren's theme choice. Added in 0.1.61. */
  setTheme?(theme: 'system' | 'light' | 'dark'): Promise<void>;
  /** Show this computer's native approval prompt for one of its runs (remote approvals off). Added in 0.1.3. */
  decideApproval?(runId: string, approvalId: string): Promise<{ decided?: boolean; error?: string }>;
  onStatus(cb: (s: DesktopStatus) => void): () => void;
  /** Usage of the other AI apps on this computer, read from their logs (0.1.53+). Never sent to Wren. */
  localUsage?(opts?: { refresh?: boolean }): Promise<LocalUsageReport>;
  /** How much of the AI apps' plan limits is used, asked from the apps (0.1.54+). Never sent to Wren. */
  planLimits?(opts?: { refresh?: boolean }): Promise<PlanLimitsReport>;
}

declare global {
  interface Window {
    wren?: WrenDesktop;
  }
}

export const desktop = (): WrenDesktop | undefined => (typeof window !== 'undefined' ? window.wren : undefined);

/** The desktop bridge, available only after mount (keeps server and client renders identical). */
export function useDesktop(): WrenDesktop | undefined {
  return useSyncExternalStore(noSubscribe, () => window.wren, () => undefined);
}
function noSubscribe() {
  return () => {};
}
