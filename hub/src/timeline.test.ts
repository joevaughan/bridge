import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, dismissSession, Session } from './state';
import { eventTransition, dismissTransition, toItem, NewTransition } from './timeline';
import { parseRegistry, Registry } from './registry';

const H = { host: 'pyra', label: 'lattice/tester' };
const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60000).toISOString();

/** Feeds events through the state machine and returns every transition they caused. */
function trace(events: Array<[Record<string, unknown>, number?]>): { last: Session; ts: NewTransition[] } {
  let s: Session | undefined;
  const ts: NewTransition[] = [];
  for (const [ev, min] of events) {
    const next = applyEvent(s, H, { session_id: 's1', cwd: '/home/joe/src/lattice', ...ev }, at(min ?? 0));
    const t = eventTransition(s, next, at(min ?? 0));
    if (t) ts.push(t);
    s = next;
  }
  return { last: s!, ts };
}
const ev = (name: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: name, ...extra });
const kinds = (ts: NewTransition[]) => ts.map((t) => t.kind);

test('first sight is `started`, whatever the event, with an empty summary', () => {
  for (const [name, to] of [['SessionStart', 'ready'], ['UserPromptSubmit', 'working'], ['Stop', 'done']] as const) {
    const { ts } = trace([[ev(name, { prompt: 'x', last_assistant_message: 'y' })]]);
    assert.equal(ts.length, 1);
    assert.deepEqual([ts[0].kind, ts[0].from_status, ts[0].to_status, ts[0].summary], ['started', '', to, '']);
    assert.deepEqual([ts[0].session_id, ts[0].host, ts[0].ts], ['s1', 'pyra', at(0)]);
  }
});

test('working: the last prompt, one line, at most 140 characters', () => {
  const { ts } = trace([[ev('SessionStart')], [ev('UserPromptSubmit', { prompt: 'fix\nthe   thing ' + 'x'.repeat(300) }), 1]]);
  assert.deepEqual(kinds(ts), ['started', 'working']);
  assert.equal(ts[1].from_status, 'ready');
  assert.equal(ts[1].summary.length, 140);
  assert.match(ts[1].summary, /^fix the thing x+…$/);
});

test('asked: the detail, for permissions and questions', () => {
  const { ts } = trace([
    [ev('UserPromptSubmit', { prompt: 'go' })],
    [ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }), 1],
    [ev('PostToolUse', { tool_name: 'Bash' }), 2],
    [ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Keep history?', options: [] }] } }), 3],
  ]);
  assert.deepEqual(kinds(ts), ['started', 'asked', 'working', 'asked']);
  assert.equal(ts[1].summary, 'Bash: rm -rf build');
  assert.equal(ts[1].to_status, 'needs_permission');
  assert.equal(ts[3].summary, 'Keep history?');
  assert.equal(ts[3].from_status, 'working');
  assert.equal(ts[3].to_status, 'needs_input');
});

test('finished: the detail; ended: the end reason', () => {
  const { ts } = trace([
    [ev('UserPromptSubmit', { prompt: 'go' })],
    [ev('Stop', { last_assistant_message: 'All done. ' + 'y'.repeat(300) }), 1],
    [ev('SessionEnd', { reason: 'logout' }), 2],
  ]);
  assert.deepEqual(kinds(ts), ['started', 'finished', 'ended']);
  assert.equal(ts[1].summary.length, 140);
  assert.match(ts[1].summary, /^All done\. y+…$/);
  assert.deepEqual([ts[2].from_status, ts[2].to_status, ts[2].summary], ['done', 'ended', 'logout']);
});

test('a change of need while the status stays the same is not a transition', () => {
  const { ts } = trace([
    [ev('UserPromptSubmit', { prompt: 'go' })],
    [ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'a' } }), 1],
    [ev('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/x' } }), 2],
    [ev('Notification', { notification_type: 'permission_prompt', message: 'm' }), 3],
    [ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'q' }] } }), 4], // needs_permission -> needs_input: a status change
    [ev('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: {} }), 5], // needs_input -> needs_input: not
    [ev('PostToolUse', { tool_name: 'Read' }), 6], // unrelated activity: stays blocked
    [ev('SubagentStart', { agent_id: 'a1' }), 7],
    [ev('Stop', { last_assistant_message: 'x' }), 8],
    [ev('Notification', { notification_type: 'idle_prompt' }), 9],
    [ev('Stop', { last_assistant_message: 'again' }), 10],
  ]);
  assert.deepEqual(kinds(ts), ['started', 'asked', 'asked', 'finished']);
  assert.deepEqual(ts.map((t) => t.ts), [at(0), at(1), at(4), at(8)]);
});

test('unknown events and repeated SessionEnd are not transitions', () => {
  const { ts } = trace([
    [ev('SessionStart')], [ev('Whatever'), 1], [ev('SessionStart', { source: 'compact' }), 2],
    [ev('SessionEnd', { reason: 'other' }), 3], [ev('SessionEnd', { reason: 'other' }), 4],
  ]);
  assert.deepEqual(kinds(ts), ['started', 'ended']);
});

test('revival after ended is `started`, from ended, for SessionStart and for any other event', () => {
  const a = trace([[ev('UserPromptSubmit')], [ev('SessionEnd', { reason: 'clear' }), 1], [ev('SessionStart', { source: 'resume' }), 2]]);
  assert.deepEqual(kinds(a.ts), ['started', 'ended', 'started']);
  assert.deepEqual([a.ts[2].from_status, a.ts[2].to_status, a.ts[2].summary], ['ended', 'ready', '']);
  const b = trace([[ev('SessionEnd', { reason: 'clear' })], [ev('PostToolUse', { tool_name: 'Bash' }), 1]]);
  assert.deepEqual(kinds(b.ts), ['started', 'started']);
  assert.deepEqual([b.ts[1].from_status, b.ts[1].to_status], ['ended', 'working']);
});

test('dismissTransition: kind dismissed, from the old status, empty summary', () => {
  const { last } = trace([[ev('UserPromptSubmit')], [ev('PermissionRequest', { tool_name: 'Bash', tool_input: {} }), 1]]);
  const t = dismissTransition(last, at(5));
  assert.deepEqual(t, { ts: at(5), session_id: 's1', host: 'pyra', from_status: 'needs_permission', to_status: 'ended', kind: 'dismissed', summary: '' });
  assert.equal(dismissSession(last, at(5)).status, 'ended');
});

const REG: Registry = (parseRegistry(`version: 1
workspaces: [ { id: w, name: W } ]
projects:
  - { id: first, name: First, workspace: w, colour: "#B197FC" }
  - { id: lattice, name: Lattice App, workspace: w, colour: "#A3E635" }
`) as { ok: true; registry: Registry }).registry;

test('toItem: resolved project fields at read time; a vanished session gives an empty project_name', () => {
  const { last, ts } = trace([[ev('UserPromptSubmit', { prompt: 'go' })]]);
  const row = { ...ts[0], id: 7 };
  const item = toItem(row, last, REG);
  assert.deepEqual(item, {
    id: 7, ts: at(0), kind: 'started', from_status: '', to_status: 'working', summary: '', session_id: 's1', host: 'pyra',
    project: 'lattice', role: 'tester', project_id: 'lattice', project_name: 'Lattice App', colour: '#A3E635',
  });
  const unreg = toItem(row, last, null);
  assert.deepEqual([unreg.project_id, unreg.project_name, unreg.colour, unreg.project], [null, 'lattice', null, 'lattice']);
  const gone = toItem(row, undefined, REG);
  assert.deepEqual([gone.project_id, gone.project_name, gone.colour, gone.project, gone.role, gone.host, gone.session_id], [null, '', null, '', '', 'pyra', 's1']);
});
