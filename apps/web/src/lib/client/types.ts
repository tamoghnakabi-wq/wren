import type { AgentTools, ModelRef, PlanItem, Risk } from '@wren/core/types';
import type { TaskModel } from '../task-model';

export interface Profile {
  id: string;
  display_name: string | null;
  email: string | null;
  timezone: string;
  settings: { openaiAccess?: "chatgpt" | "api"; openaiAllowFallback?: boolean; chatgptWelcomed?: boolean; tzChecked?: boolean; notifyOnComplete?: boolean; notifyOnApproval?: boolean; resumeAfterLimits?: boolean; morningSummary?: boolean; morningHour?: number; morningLimits?: boolean; seenVersion?: string };
  onboarded_at: string | null;
}

export interface Agent {
  id: string;
  name: string;
  icon: string;
  color: string;
  instructions: string;
  model: ModelRef & { baseUrl?: string };
  runtime: 'cloud' | 'desktop';
  device_id: string | null;
  tools: Partial<AgentTools>;
  autonomy: 'careful' | 'balanced' | 'autonomous';
  memory_enabled: boolean;
  /** Lessons the agent wrote down about how to work here (memory.add_lesson), as the user edited them. */
  playbook?: string;
  archived_at: string | null;
  last_active_at: string | null;
  created_at: string;
}

/** A goal the user works towards with one agent (Goals page). */
export interface Goal {
  id: string;
  user_id: string;
  agent_id: string;
  session_id: string | null;
  title: string;
  details: string;
  steps: { text: string; done: boolean }[];
  status: 'active' | 'paused' | 'done';
  check_in: 'none' | 'daily' | 'weekly';
  next_check_in: string | null;
  last_check_in: string | null;
  note: string;
  created_at: string;
  updated_at: string;
}

export type SessionStatus = 'idle' | 'queued' | 'running' | 'waiting' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface Session {
  id: string;
  agent_id: string;
  title: string;
  status: SessionStatus;
  runtime: 'cloud' | 'desktop';
  device_id: string | null;
  last_event_at: string;
  archived_at: string | null;
  created_at: string;
  /** Set when another agent asked this task (task.ask_agent): the task that asked. */
  parent_session_id?: string | null;
  /** The task this one was carried on from, with another agent (handOff). */
  handed_from?: string | null;
  /** The same task given to two agents: both have this id, and /app/compare/<id> shows them side by side. */
  compare_id?: string | null;
  /** The model this task uses instead of its agent's (lib/task-model.ts). */
  model?: TaskModel | null;
}

/** One file a task changed on a computer: no contents, which only that computer has. */
export interface FileChange {
  n: number;
  kind: 'added' | 'edited' | 'deleted' | 'moved';
  path: string;
  /** Where a moved file was. */
  from?: string;
  add: number;
  del: number;
  binary?: boolean;
  size: number;
  undoable: boolean;
  /** Put back to how it was before the task. */
  undone: boolean;
}

/** What a task changed on the computer it ran on (run_changes). */
export interface RunChanges {
  run_id: string;
  session_id: string;
  device_id: string | null;
  files: FileChange[];
  total: number;
  /** The folders held more files than Wren keeps track of. */
  partial: boolean;
  /** Another task worked in them at the same time. */
  shared: boolean;
  created_at: string;
  updated_at: string;
}

/** A private address that starts a task for an agent (start_links); the address itself is never stored. */
export interface StartLink {
  id: string;
  agent_id: string;
  name: string;
  instructions: string;
  paused: boolean;
  uses: number;
  last_used_at: string | null;
  last_session_id: string | null;
  created_at: string;
}

export interface Run {
  id: string;
  session_id: string;
  agent_id: string;
  status: SessionStatus;
  runtime: 'cloud' | 'desktop';
  device_id: string | null;
  /** How it started: 'user', 'schedule', 'agent' (another agent asked), 'link' or 'folder'. */
  trigger: string;
  model: ModelRef;
  step: number;
  error: string | null;
  result: string | null;
  usage: { input_tokens?: number; output_tokens?: number; cached_tokens?: number; requests?: number };
  cancel_requested: boolean;
  pause_requested: boolean;
  /** Paused by a usage limit: when it carries on by itself (null: it waits for the user). */
  wake_at?: string | null;
  /** A cloud run ended, but its commands and browser tab aren't confirmed stopped yet (the cron retries). */
  cleanup_pending?: boolean;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

export interface EventRow {
  id: string;
  seq: number;
  session_id: string;
  run_id: string | null;
  type: 'message' | 'tool' | 'status' | 'plan' | 'reasoning';
  status: string | null;
  data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface Approval {
  id: string;
  agent_id: string;
  session_id: string;
  run_id: string;
  event_id: string | null;
  tool: string;
  title: string;
  detail: { args?: Record<string, unknown>; reason?: string | null; localOnly?: boolean };
  risk: Risk;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  created_at: string;
  expires_at: string;
}

export interface Artifact {
  id: string;
  agent_id: string | null;
  session_id: string | null;
  name: string;
  mime: string;
  size: number;
  kind: 'file' | 'screenshot' | 'upload' | 'page';
  source: string;
  created_at: string;
}

export interface Device {
  id: string;
  name: string;
  platform: string;
  arch: string | null;
  app_version: string | null;
  capabilities: DeviceCapabilities;
  policy: { folders?: string[]; shell?: boolean; remoteApprovals?: boolean; browser?: boolean };
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** A model a computer reported. Its effort levels come from the device, so the picker keeps only ones Wren knows. */
export interface ReportedModel {
  id: string;
  name: string;
  description?: string;
  efforts?: string[];
}

export interface ReportedEngineCaps {
  installed: boolean;
  version?: string;
  loggedIn?: boolean;
  plan?: string;
  untrusted?: string;
  models?: ReportedModel[];
}

export interface DeviceCapabilities {
  /** `models[].efforts`: the reasoning levels each plan model lists (desktop app 0.1.46+). */
  chatgpt?: { signedIn: boolean; email?: string; planUsage?: boolean; models?: ReportedModel[] };
  /** `models`: what the CLI itself lists for the signed-in account (desktop app 0.1.43+), with Claude Code's effort levels (0.1.46+). */
  claudeCode?: ReportedEngineCaps;
  codex?: ReportedEngineCaps;
  grokBuild?: ReportedEngineCaps;
  opencode?: ReportedEngineCaps;
  local?: { baseUrl: string; reachable: boolean; name?: string; models?: { id: string; name: string }[] };
  browser?: { available: boolean; name?: string };
}

export interface Connection {
  id: string;
  kind: 'model' | 'service';
  provider: string;
  label: string;
  config: Record<string, unknown>;
  secret_hint: string | null;
  status: 'active' | 'error' | 'disabled';
  last_error: string | null;
  created_at: string;
}

export interface Schedule {
  id: string;
  agent_id: string;
  name: string;
  prompt: string;
  /** A repeating schedule's cron expression; null for a one-off one. */
  cron: string | null;
  /** A one-off schedule's time; null for a repeating one. */
  run_at: string | null;
  /** The task an agent set it in (task.schedule). */
  source_session_id: string | null;
  timezone: string;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_session_id: string | null;
}

export interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string;
  url: string | null;
  session_id: string | null;
  read_at: string | null;
  created_at: string;
}

export interface RunLive {
  run_id: string;
  session_id: string;
  image: string | null;
  url: string | null;
  title: string | null;
  updated_at: string;
}

export type { PlanItem };

export const isLiveDevice = (d: Pick<Device, 'last_seen_at'>) => !!d.last_seen_at && Date.now() - new Date(d.last_seen_at).getTime() < 3 * 60 * 1000;
