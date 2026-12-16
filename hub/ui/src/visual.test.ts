import { describe, expect, it } from 'vitest';
import { statusVisual } from './visual';
import type { Status } from './types';

const v = (status: Status, stale = false) => statusVisual({ status, stale });

describe('statusVisual (PHASE1.md 3.2 table)', () => {
  it('working: filled in the project colour, breathing, no tether', () => {
    expect(v('working')).toMatchObject({ shape: 'filled', fill: 'project', motion: 'breathe', tether: 'none', opacity: 1 });
  });
  it('ready: hollow ring in the project colour, no tether', () => {
    expect(v('ready')).toMatchObject({ shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 1 });
  });
  it('done: hollow ring in the project colour, thin dim static tether', () => {
    expect(v('done')).toMatchObject({ shape: 'ring', fill: 'project', motion: 'none', tether: 'dim', opacity: 1 });
  });
  it.each(['needs_permission', 'needs_input'] as Status[])('%s: filled amber, pulsing ring, bright flowing tether', (s) => {
    expect(v(s)).toMatchObject({ shape: 'filled', fill: 'amber', motion: 'ping', tether: 'bright', opacity: 1 });
  });
  it.each(['working', 'ready', 'done', 'needs_permission', 'needs_input'] as Status[])('stale %s: drawn like ready at half opacity, never tethered', (s) => {
    expect(v(s, true)).toMatchObject({ shape: 'ring', fill: 'project', motion: 'none', tether: 'none', opacity: 0.5 });
  });
  it('only waiting statuses are amber, only blocking ones move toward you', () => {
    const all: Status[] = ['ready', 'working', 'needs_permission', 'needs_input', 'done'];
    expect(all.filter((s) => v(s).fill === 'amber')).toEqual(['needs_permission', 'needs_input']);
    expect(all.filter((s) => v(s).tether !== 'none')).toEqual(['needs_permission', 'needs_input', 'done']);
  });
});
