// Status-to-visual mapping of the map (PHASE1.md section 3.2, table).
import type { Session, Status } from './types';

export type NodeShape = 'filled' | 'ring';
export type NodeFill = 'project' | 'amber';
export type NodeMotion = 'breathe' | 'ping' | 'none';
export type Tether = 'none' | 'dim' | 'bright';

export interface NodeVisual {
  shape: NodeShape;
  fill: NodeFill;
  motion: NodeMotion;
  tether: Tether;
  opacity: number;
  /** Short word for legends and aria labels. */
  word: string;
}

export function isOpen(status: Status): boolean {
  return status !== 'ended';
}

export function isBlockingStatus(status: Status): boolean {
  return status === 'needs_permission' || status === 'needs_input';
}

/**
 * | Status                          | Node                                  | Tether                          |
 * | working                         | filled, project colour, breathing     | none                            |
 * | ready                           | hollow ring, project colour           | none                            |
 * | done                            | hollow ring, project colour           | thin, dim, amber, static        |
 * | needs_permission / needs_input  | filled amber with a pulsing ring      | bright amber, flowing dashes    |
 * Stale sessions are drawn like `ready`, at half opacity (and are not waiting).
 */
export function statusVisual(s: Pick<Session, 'status' | 'stale'>): NodeVisual {
  if (s.stale) return { shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 0.5, word: 'stale' };
  switch (s.status) {
    case 'working':
      return { shape: 'filled', fill: 'project', motion: 'breathe', tether: 'none', opacity: 1, word: 'working' };
    case 'done':
      return { shape: 'ring', fill: 'project', motion: 'none', tether: 'dim', opacity: 1, word: 'finished, your turn' };
    case 'needs_permission':
      return { shape: 'filled', fill: 'amber', motion: 'ping', tether: 'bright', opacity: 1, word: 'blocking: needs permission' };
    case 'needs_input':
      return { shape: 'filled', fill: 'amber', motion: 'ping', tether: 'bright', opacity: 1, word: 'blocking: needs input' };
    case 'ready':
    default:
      return { shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 1, word: 'ready' };
  }
}
