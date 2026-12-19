// Shapes of the hub's read API, as promised by docs/CONTRACT.md (Phase 0,
// sections 1.3 and 1.4) and docs/PHASE1.md (sections 1.2, 1.3 and 2).
// The UI relies on nothing else.
import type { DecisionRequest } from './decide';
import type { Ask, SessionReport } from './reports';
import type { SessionReview } from './review';
import type { CtlAnswer } from './controller';
import type { SentAttachment } from './attach';

export type Status = 'ready' | 'working' | 'needs_permission' | 'needs_input' | 'done' | 'ended' | 'interrupted';

export interface Session {
  id: string;
  host: string;
  label: string;
  project: string;
  role: string;
  cwd: string;
  title: string;
  model: string;
  permission_mode: string;
  status: Status;
  status_since: string;
  detail: string;
  last_prompt: string;
  idle: boolean;
  subagents: number;
  need_kind: string;
  need_tool: string;
  need_agent: string;
  need_options: string[];
  started_at: string;
  last_event_at: string;
  ended_at: string | null;
  end_reason: string | null;
  stale: boolean;
  // Phase 1 resolution against the registry (PHASE1.md 1.2).
  project_id: string | null;
  project_name: string;
  workspace_id: string | null;
  workspace_name: string | null;
  colour: string | null;
  slot: number | null;
  // Phase 1.3 (PHASE1.md 12): only present when a host agent is connected to the hub.
  /** The tmux session the hub can open for this session, or null. */
  terminal?: TerminalRef | null;
  /** The hub can read this session's transcript through the host's agent. */
  transcript?: boolean;
  /** Phase 2.1 (PHASE2.md 4): a pending permission request or question the hook is waiting on. */
  request?: DecisionRequest | null;
  /** Phase 2.2 (PHASE2.md 9): a question the agent is waiting on, for a signed-in person only. */
  ask?: Ask | null;
  /** Phase 2.2: the session's latest report. */
  report?: SessionReport | null;
  /** Phase 3.1 (PHASE3.md 3.4): the oldest pending review, for a signed-in person only. */
  review?: SessionReview | null;
  /** 2.2: the hub says this session waits on you (pending question or unread blocked report). */
  needs_you?: boolean;
  /** 2.3: the host can steer it and the hub holds its pane. */
  steer?: boolean;
  /** 4.1 (PHASE4.md 4): this is the controller's own session. */
  controller?: boolean;
  /** 4.1: the controller started this session. */
  started_by?: 'controller' | null;
  /** 4.1: the latest question of this session the controller answered (last 24 h), persons only. */
  answered_by_controller?: CtlAnswer | null;
  /** 4.1b: attachments sent to this session lately, with `fetched_at` once its tool saved them. */
  attachments_recent?: SentAttachment[];
}

/** 2.3: what a host lets the Bridge do (PHASE2.md 16). */
export interface HostCaps {
  can: { launch: boolean; steer: boolean };
  launch: { modes: string[]; default_mode: string; roots: string[] } | null;
  /** Not in the contract: a hub may add the agent's steer.modes; else the launch modes are used. */
  steer: { modes: string[] } | null;
  /** fyre: the host's platform as the hub states it (`platform`, or the agent's `os.platform`), else null. */
  platform: string | null;
}

export interface TerminalRef {
  host: string;
  tmux: string;
}

/** `/api/hosts[].agent` (1.3); absent until an agent has ever connected for that host. */
export interface HostAgent {
  connected: boolean;
  since?: string;
  version?: string;
  node?: string;
  tmux?: string | null;
  claude?: string | null;
  caps?: string[];
  // 1.4 (PHASE1.md 16), all optional.
  /** The runtime the agent runs in when embedded, e.g. Electron. */
  runtime?: { name: string; version?: string };
  /** The host's own Node, when the agent knows it (preferred over `node`). */
  system_node?: string;
  /** What the host's terminals are: 'tmux' or 'shell'. */
  terminal_kind?: string;
  /** Node is at least the 26.15.0 floor; absent when unknown. */
  node_ok?: boolean;
}

export interface HostSeen {
  host: string;
  last_seen: string;
  last_kind: 'event' | 'ping';
  /** How its latest event was authenticated (1.2); absent on an older hub. */
  token?: 'own' | 'shared' | 'none';
  /** The host agent, from /api/hosts (1.3); absent on older hubs and for hosts never seen by an agent. */
  agent?: HostAgent;
  can?: unknown;
  launch?: unknown;
  steer?: unknown;
}

export interface StateEvent {
  blocking: number;
  yourTurn: number;
  working: number;
  sessions: Session[];
  hosts?: HostSeen[];
}

export interface Workspace {
  id: string;
  name: string;
}

export interface Project {
  id: string;
  name: string;
  workspace: string;
  colour: string;
  slot: number;
}

export interface Registry {
  source: 'file' | 'github' | null;
  loaded_at: string | null;
  error: string | null;
  workspaces: Workspace[];
  projects: Project[];
}

export type TimelineKind = 'started' | 'working' | 'asked' | 'finished' | 'ended' | 'dismissed' | 'interrupted';

export interface TimelineItem {
  id: number;
  ts: string;
  kind: TimelineKind;
  from_status: string | null;
  to_status: string;
  summary: string;
  session_id: string;
  host: string;
  project: string;
  role: string;
  project_id: string | null;
  project_name: string;
  colour: string | null;
  /** 4.1: the controller's prompt or interrupt made this item. */
  by?: string;
  /** Not in the contract: a hub may say which act it was. */
  action?: string;
}
