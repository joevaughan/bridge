// Shapes of the hub's read API, as promised by docs/CONTRACT.md (Phase 0,
// sections 1.3 and 1.4) and docs/PHASE1.md (sections 1.2, 1.3 and 2).
// The UI relies on nothing else.

export type Status = 'ready' | 'working' | 'needs_permission' | 'needs_input' | 'done' | 'ended';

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
}

export interface HostSeen {
  host: string;
  last_seen: string;
  last_kind: 'event' | 'ping';
  /** How its latest event was authenticated (1.2); absent on an older hub. */
  token?: 'own' | 'shared' | 'none';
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

export type TimelineKind = 'started' | 'working' | 'asked' | 'finished' | 'ended' | 'dismissed';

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
}
