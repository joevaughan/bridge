import { describe, expect, it } from 'vitest';
import { rowWhat, agentNote, nodeNote, terminalKindTitle, attachCommand, cardDomId, fmtElapsed, headline, hostDots, lanes, mergeTimeline, ribbonItems, ribbonPhrase, shq, waitingLine } from './model';
import type { Session, TimelineItem } from './types';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60000).toISOString();

function S(p: Partial<Session>): Session {
  return {
    id: 'x', host: 'pyra', label: '', project: 'p', role: '', cwd: '/', title: '', model: '', permission_mode: 'default',
    status: 'working', status_since: ago(5), detail: '', last_prompt: '', idle: false, subagents: 0,
    need_kind: '', need_tool: '', need_agent: '', need_options: [], started_at: ago(30), last_event_at: ago(1),
    ended_at: null, end_reason: null, stale: false, project_id: null, project_name: 'p', workspace_id: null,
    workspace_name: null, colour: null, slot: null, ...p,
  };
}

function T(id: number, kind: TimelineItem['kind'], min: number, session_id = 'a', summary = ''): TimelineItem {
  return { id, ts: ago(min), kind, from_status: null, to_status: '', summary, session_id, host: 'pyra', project: 'p', role: 'editor', project_id: null, project_name: 'p', colour: null };
}

describe('headline (Phase 0 wording)', () => {
  it('words each need', () => {
    expect(headline(S({ status: 'needs_permission', need_tool: 'Bash' }))).toBe('Permission: Bash');
    expect(headline(S({ status: 'needs_permission', detail: 'Edit: src/a.ts' }))).toBe('Permission: Edit');
    expect(headline(S({ status: 'needs_permission' }))).toBe('Permission needed');
    expect(headline(S({ status: 'needs_input', need_kind: 'plan' }))).toBe('Plan ready for approval');
    expect(headline(S({ status: 'needs_input', need_kind: 'question' }))).toBe('Asked you a question');
    expect(headline(S({ status: 'needs_input' }))).toBe('Needs input');
    expect(headline(S({ status: 'done' }))).toBe('Finished');
  });
});

describe('lanes', () => {
  it('splits sessions, oldest first, stale last and out of the counts, ended dropped', () => {
    const l = lanes([
      S({ id: 'b2', status: 'needs_input', status_since: ago(2) }),
      S({ id: 'b1', status: 'needs_permission', status_since: ago(9) }),
      S({ id: 'd', status: 'done' }),
      S({ id: 'w', status: 'working' }),
      S({ id: 'r', status: 'ready' }),
      S({ id: 's', status: 'needs_input', stale: true }),
      S({ id: 'e', status: 'ended' }),
    ]);
    expect(l.needs.map((s) => s.id)).toEqual(['b1', 'b2']);
    expect(l.turn.map((s) => s.id)).toEqual(['d']);
    expect(l.working.map((s) => s.id)).toEqual(['r', 'w', 's']); // same start: by id; stale last
    expect(l.open).toHaveLength(6);
    expect(l.counts).toEqual({ blocking: 2, yourTurn: 1, working: 1 });
  });
  it('writes the beacon line', () => {
    expect(waitingLine(0, 0)).toBe('All clear. Nothing is waiting on you.');
    expect(waitingLine(2, 1)).toBe('3 waiting, 2 blocking');
  });
});

describe('ribbon', () => {
  it('shows the last hour, oldest first, and working only after asked or finished', () => {
    const items = [
      T(1, 'asked', 90, 'a'), // too old, but makes item 2 an answer
      T(2, 'working', 50, 'a'),
      T(3, 'started', 40, 'b'),
      T(4, 'working', 39, 'b'), // plain start of work: hidden
      T(5, 'finished', 20, 'b'),
      T(6, 'working', 10, 'b'), // you answered: shown
      T(7, 'asked', 5, 'c'),
    ];
    expect(ribbonItems([...items].reverse(), NOW).map((i) => i.id)).toEqual([2, 3, 5, 6, 7]);
  });
  it('phrases chips from kind, role and summary', () => {
    expect(ribbonPhrase(T(1, 'asked', 1, 'a', 'Which ending?'))).toBe('Editor asked: Which ending?');
    expect(ribbonPhrase(T(1, 'working', 1, 'a', 'go with B'))).toBe('Editor resumed: go with B');
    // 4.1: a person's interrupt from the Bridge is a timeline item too.
    expect(ribbonPhrase({ ...T(1, 'interrupted', 1, 'a'), by: 'joe' })).toBe('Editor interrupted from the Bridge');
    expect(ribbonPhrase({ ...T(1, 'interrupted', 1, 'a'), by: 'controller' })).toBe('Controller: interrupted');
    expect(ribbonPhrase(T(1, 'ended', 1, 'a', 'logout'))).toBe('Editor ended (logout)');
    expect(ribbonPhrase({ ...T(1, 'started', 1), role: '', project_name: 'Lattice' })).toBe('Lattice started');
  });
  it('merges by id', () => {
    expect(mergeTimeline([T(2, 'asked', 1), T(1, 'asked', 2)], [T(3, 'asked', 0), T(2, 'finished', 1)]).map((i) => [i.id, i.kind])).toEqual([[1, 'asked'], [2, 'finished'], [3, 'asked']]);
  });
});

describe('small helpers', () => {
  it('formats elapsed time as Phase 0', () => {
    expect(fmtElapsed(42_000)).toBe('42 s');
    expect(fmtElapsed(12 * 60_000)).toBe('12 min');
    expect(fmtElapsed(65 * 60_000)).toBe('1 h 05 min');
    expect(fmtElapsed(26 * 3600_000)).toBe('1 d 2 h');
  });
  it('quotes the attach hint and skips fyre', () => {
    expect(shq("it's")).toBe("'it'\\''s'");
    expect(attachCommand(S({ label: 'tintean/lead-dev', host: 'pyra' }))).toBe("tmux attach -t '=tintean/lead-dev'");
    expect(attachCommand(S({ label: 'x/y', host: 'fyre' }))).toBe('');
    expect(attachCommand(S({ label: '', host: 'pyra' }))).toBe('');
  });
  it('builds safe DOM ids', () => {
    expect(cardDomId('abc-123')).toBe('s-abc-123');
    expect(cardDomId('a b/"c')).toMatch(/^s-[A-Za-z0-9_-]+$/);
  });
  it('lists fyre, pyra, feng always and greys hosts not heard for 15 minutes', () => {
    const d = hostDots([{ host: 'pyra', last_seen: ago(1), last_kind: 'event' }, { host: 'vanka', last_seen: ago(200), last_kind: 'ping' }], [], NOW);
    expect(d.map((h) => [h.host, h.up, h.age])).toEqual([['fyre', false, 'never'], ['pyra', true, ''], ['feng', false, 'never'], ['vanka', false, '3 h 20 min']]);
  });
});

describe('host agent in the tooltip (1.3)', () => {
  const hosts = [{ host: 'pyra', last_seen: ago(1), last_kind: 'event' as const }];
  it('says nothing new when the hub reports no agents', () => {
    const d = hostDots(hosts, [], NOW);
    expect(d.find((h) => h.host === 'pyra')!.label).toBe('pyra: active, last heard 1 min ago');
    expect(agentNote('pyra', null)).toBe('');
  });
  it('adds "agent connected · v…" or "no agent"', () => {
    const agents = { pyra: { connected: true, version: '0.1.0' }, feng: { connected: false, version: '0.1.0' } };
    const d = hostDots(hosts, [], NOW, agents);
    expect(d.find((h) => h.host === 'pyra')!.label).toBe('pyra: active, last heard 1 min ago · agent connected · v0.1.0');
    expect(d.find((h) => h.host === 'feng')!.label).toBe('feng: never heard from · no agent');
    expect(d.find((h) => h.host === 'fyre')!.label).toBe('fyre: never heard from · no agent');
    expect(agentNote('pyra', { pyra: { connected: true } })).toBe('agent connected');
    expect(agentNote('pyra', { pyra: { connected: true, version: 'v2.0.1' } })).toBe('agent connected · v2.0.1');
  });
});

describe('host agent Node and runtime in the tooltip (1.4)', () => {
  const hosts = [{ host: 'pyra', last_seen: ago(1), last_kind: 'event' as const }];
  it('shows the Node version, preferring system_node', () => {
    expect(nodeNote({ connected: true, node: 'v26.15.0' })).toBe('Node 26.15.0');
    expect(nodeNote({ connected: true, node: '24.0.0', system_node: '26.16.1', node_ok: true })).toBe('Node 26.16.1');
  });
  it('names an embedding runtime, but not plain Node', () => {
    expect(nodeNote({ connected: true, node: '24.9.0', system_node: '26.15.0', runtime: { name: 'Electron', version: '45.7.0' } })).toBe('Node 26.15.0 in Electron 45.7.0');
    expect(nodeNote({ connected: true, node: '26.15.0', runtime: { name: 'node', version: '26.15.0' } })).toBe('Node 26.15.0');
    expect(nodeNote({ connected: true, runtime: { name: 'Electron' } })).toBe('in Electron');
  });
  it('says when Node is below the floor', () => {
    expect(nodeNote({ connected: true, node: '24.1.0', node_ok: false })).toBe('Node 24.1.0 is below 26.15.0');
    const d = hostDots(hosts, [], NOW, { pyra: { connected: true, version: '0.2.0', node: '24.1.0', node_ok: false } });
    const pyra = d.find((h) => h.host === 'pyra')!;
    expect(pyra.label).toBe('pyra: active, last heard 1 min ago · agent connected · v0.2.0 · Node 24.1.0 is below 26.15.0');
    expect(pyra.nodeLow).toBe(true);
  });
  it('tolerates every 1.4 field being absent', () => {
    expect(nodeNote(undefined)).toBe('');
    expect(nodeNote({ connected: true })).toBe('');
    const d = hostDots(hosts, [], NOW, { pyra: { connected: true, version: '0.1.0' } });
    expect(d.find((h) => h.host === 'pyra')!).toMatchObject({ label: 'pyra: active, last heard 1 min ago · agent connected · v0.1.0', nodeLow: false });
    expect(hostDots(hosts, [], NOW).every((h) => !h.nodeLow)).toBe(true);
  });
  it('titles the drawer chip from terminal_kind', () => {
    expect([terminalKindTitle('tmux'), terminalKindTitle('shell'), terminalKindTitle(undefined), terminalKindTitle('screen')]).toEqual(['tmux session', 'shell terminal', '', '']);
  });
});

describe('a pending request is waiting on you (2.1)', () => {
  it('puts the session in Needs you whatever its status, and only there', () => {
    const req = { id: 'r', tool: 'Bash', agent: null, input: {}, suggestions: [], can_always: false, questions: null, state: 'pending' as const, since: '' };
    const l = lanes([S({ id: 'w', status: 'working', request: req }), S({ id: 'd', status: 'done', request: req }), S({ id: 'x', status: 'working' })]);
    expect(new Set(l.needs.map((s) => s.id))).toEqual(new Set(['w', 'd']));
    expect(l.turn).toEqual([]);
    expect(l.working.map((s) => s.id)).toEqual(['x']);
    expect(l.counts.blocking).toBe(2);
  });
});

describe('questions and blocked reports wait on you (2.2)', () => {
  it('a question or an unread blocked report puts the session in Needs you; a read one does not', () => {
    const ask = { id: 'q', question: 'Which?', context: '', options: [], agent: null, since: '', host: 'pyra', session_id: 'a', label: '', cwd: '' };
    const blocked = { id: 'r', kind: 'blocked' as const, title: 'x', at: '', unread: true };
    const l = lanes([
      S({ id: 'a', status: 'working', ask }),
      S({ id: 'b', status: 'done', report: blocked }),
      S({ id: 'c', status: 'done', report: { ...blocked, unread: false } }),
      S({ id: 'd', status: 'working', report: { ...blocked, kind: 'review' } }),
    ]);
    expect(new Set(l.needs.map((s) => s.id))).toEqual(new Set(['a', 'b']));
    expect(l.turn.map((s) => s.id)).toEqual(['c']);
    expect(l.working.map((s) => s.id)).toEqual(['d']);
  });
});

describe('interrupted from the Bridge (2.3)', () => {
  it('counts as your turn (as the hub counts it), worded as interrupted', () => {
    const l = lanes([S({ id: 'i', status: 'interrupted' }), S({ id: 'w', status: 'working' })]);
    expect(l.turn.map((s) => s.id)).toEqual(['i']);
    expect(l.working.map((s) => s.id)).toEqual(['w']);
    expect([l.counts.working, l.counts.yourTurn, l.counts.blocking]).toEqual([1, 1, 0]);
    expect(rowWhat(S({ status: 'interrupted', last_prompt: 'x' }))).toBe('Interrupted from the Bridge');
  });
});
