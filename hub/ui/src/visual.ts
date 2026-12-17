// Status-to-visual mapping of the map (PHASE1.md section 3.2, table).
import type { Session, Status } from './types';
import { waitsOnYou } from './reports';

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
export function statusVisual(s: Pick<Session, 'status' | 'stale'> & Partial<Pick<Session, 'request' | 'ask' | 'report' | 'needs_you'>>): NodeVisual {
  if (s.stale) return { shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 0.5, word: 'stale' };
  // 2.1 / 2.2: a request, a question or a blocked report waits on you whatever the hook status says.
  if (!isBlockingStatus(s.status) && waitsOnYou(s))
    return { shape: 'filled', fill: 'amber', motion: 'ping', tether: 'bright', opacity: 1, word: s.ask ? 'blocking: asked a question' : 'blocking: needs you' };
  switch (s.status) {
    case 'working':
      return { shape: 'filled', fill: 'project', motion: 'breathe', tether: 'none', opacity: 1, word: 'working' };
    case 'done':
      return { shape: 'ring', fill: 'project', motion: 'none', tether: 'dim', opacity: 1, word: 'finished, your turn' };
    case 'needs_permission':
      return { shape: 'filled', fill: 'amber', motion: 'ping', tether: 'bright', opacity: 1, word: 'blocking: needs permission' };
    case 'needs_input':
      return { shape: 'filled', fill: 'amber', motion: 'ping', tether: 'bright', opacity: 1, word: 'blocking: needs input' };
    case 'interrupted':
      return { shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 1, word: 'interrupted from the Bridge' };
    case 'ready':
    default:
      return { shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 1, word: 'ready' };
  }
}
