// Transitions and timeline items (PHASE1.md section 2). Pure: no I/O here.
import { Session, excerpt } from './state';
import { Registry, projectFields } from './registry';

export type TransitionKind = 'started' | 'working' | 'asked' | 'finished' | 'ended' | 'dismissed' | 'interrupted';

export const SUMMARY_MAX = 140;

/** A transition before the store gives it an id. */
export interface NewTransition {
  ts: string;
  session_id: string;
  host: string;
  from_status: string;
  to_status: string;
  kind: TransitionKind;
  summary: string;
  /** 4.1: `controller` on the transition its prompt caused. */
  by?: string | null;
}

export interface Transition extends NewTransition {
  id: number;
}

export interface TimelineItem {
  id: number;
  ts: string;
  kind: TransitionKind;
  from_status: string;
  to_status: string;
  summary: string;
  session_id: string;
  host: string;
  project: string;
  role: string;
  project_id: string | null;
  project_name: string;
  colour: string | null;
  by?: string;
}

/**
 * The transition an event caused, or null when the status did not change (a
 * change of need within the same status is not a transition). `prev` is
 * undefined for a session never seen before.
 */
export function eventTransition(prev: Session | undefined, next: Session, ts: string): NewTransition | null {
  const base = { ts, session_id: next.id, host: next.host, to_status: next.status };
  if (!prev) return { ...base, from_status: '', kind: 'started', summary: '' };
  if (prev.status === next.status) return null;
  const from_status = prev.status;
  if (prev.status === 'ended') return { ...base, from_status, kind: 'started', summary: '' };
  switch (next.status) {
    case 'working':
      return { ...base, from_status, kind: 'working', summary: excerpt(next.last_prompt, SUMMARY_MAX) };
    case 'needs_permission':
    case 'needs_input':
      return { ...base, from_status, kind: 'asked', summary: excerpt(next.detail, SUMMARY_MAX) };
    case 'done':
      return { ...base, from_status, kind: 'finished', summary: excerpt(next.detail, SUMMARY_MAX) };
    case 'ended':
      return { ...base, from_status, kind: 'ended', summary: excerpt(next.end_reason, SUMMARY_MAX) };
    default:
      return null;
  }
}

/** The transition of ending a session by hand from the dismiss endpoint. */
export function dismissTransition(prev: Session, ts: string): NewTransition {
  return {
    ts,
    session_id: prev.id,
    host: prev.host,
    from_status: prev.status,
    to_status: 'ended',
    kind: 'dismissed',
    summary: '',
  };
}

/** Resolves a transition for the API. `session` is undefined once the session row is gone. */
export function toItem(t: Transition, session: Session | undefined, reg: Registry | null): TimelineItem {
  const pf = session ? projectFields(reg, session) : null;
  return {
    id: t.id,
    ts: t.ts,
    kind: t.kind,
    from_status: t.from_status,
    to_status: t.to_status,
    summary: t.summary,
    session_id: t.session_id,
    host: t.host,
    project: session ? session.project : '',
    role: session ? session.role : '',
    project_id: pf ? pf.project_id : null,
    project_name: pf ? pf.project_name : '',
    colour: pf ? pf.colour : null,
    ...(t.by ? { by: t.by } : {}),
  };
}
