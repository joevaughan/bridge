import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEvent, Session, excerpt, deriveProjectRole, permissionDetail,
  waitingSessions, visibleSessions, isStale, countSessions, toApi,
  dismissSession, DISMISS_REASON,
} from './state';

const H = { host: 'pyra', label: '' };
const T0 = '2026-12-16T10:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60000).toISOString();

function run(events: Array<[Record<string, unknown>, number?, { host: string; label: string }?]>): Session {
  let s: Session | undefined;
  for (const [ev, min, h] of events) {
    s = applyEvent(s, h ?? H, { session_id: 's1', cwd: '/home/joe/src/lattice', ...ev }, at(min ?? 0));
  }
  return s!;
}
const ev = (name: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: name, ...extra });

test('new session is created on any first event', () => {
  assert.equal(run([[ev('SessionStart', { model: 'opus' })]]).status, 'ready');
  assert.equal(run([[ev('UserPromptSubmit', { prompt: 'hi' })]]).status, 'working');
  assert.equal(run([[ev('Stop', { last_assistant_message: 'x' })]]).status, 'done');
  assert.equal(run([[ev('SessionEnd', { reason: 'logout' })]]).status, 'ended');
  assert.equal(run([[ev('Whatever')]]).status, 'ready');
});

test('SessionStart on new session records model and title, status ready', () => {
  const s = run([[ev('SessionStart', { source: 'startup', model: 'claude-x', session_title: 'My title' })]]);
  assert.equal(s.model, 'claude-x');
  assert.equal(s.title, 'My title');
  assert.equal(s.status, 'ready');
  assert.equal(s.started_at, T0);
});

test('SessionStart does not reset working / needs / done, but updates model and title', () => {
  for (const mid of [
    ev('UserPromptSubmit', { prompt: 'p' }),
    ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }),
    ev('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: {} }),
    ev('Stop', { last_assistant_message: 'done!' }),
  ]) {
    const before = run([[ev('SessionStart')], [mid, 1]]);
    const after = run([[ev('SessionStart')], [mid, 1], [ev('SessionStart', { source: 'compact', model: 'm2', session_title: 't2' }), 5]]);
    assert.equal(after.status, before.status);
    assert.equal(after.status_since, before.status_since);
    assert.equal(after.detail, before.detail);
    assert.equal(after.model, 'm2');
    assert.equal(after.title, 't2');
  }
});

test('SessionStart on an ended session returns it to ready', () => {
  const s = run([[ev('UserPromptSubmit')], [ev('SessionEnd', { reason: 'clear' }), 1], [ev('SessionStart', { source: 'resume' }), 2]]);
  assert.equal(s.status, 'ready');
  assert.equal(s.ended_at, null);
  assert.equal(s.end_reason, null);
  assert.equal(s.status_since, at(2));
});

test('UserPromptSubmit -> working, stores trimmed single-line last_prompt <= 140', () => {
  const s = run([[ev('UserPromptSubmit', { prompt: '  line one\nline two ' + 'x'.repeat(300) })]]);
  assert.equal(s.status, 'working');
  assert.ok(!s.last_prompt.includes('\n'));
  assert.equal(Array.from(s.last_prompt).length, 140);
  assert.ok(s.last_prompt.endsWith('\u2026'));
  assert.ok(s.last_prompt.startsWith('line one line two'));
});

test('PostToolUse, PostToolUseFailure, PermissionDenied -> working', () => {
  for (const n of ['PostToolUse', 'PostToolUseFailure', 'PermissionDenied']) {
    const s = run([[ev('Stop', { last_assistant_message: 'a' })], [ev(n, { tool_name: 'Bash' }), 3]]);
    assert.equal(s.status, 'working', n);
    assert.equal(s.status_since, at(3), n);
    assert.equal(s.detail, '', n);
  }
});

test('SubagentStart/Stop never change the status: a finished session stays finished', () => {
  // Claude Code's own helpers after a turn (about 1 s after Stop, and after ~3 min of quiet) arrive as these.
  for (const n of ['SubagentStart', 'SubagentStop']) {
    const done = run([[ev('UserPromptSubmit', { prompt: 'p' })], [ev('Stop', { last_assistant_message: 'All done.' }), 1], [ev(n, { agent_id: 'x' }), 2]]);
    assert.equal(done.status, 'done', n);
    assert.equal(done.status_since, at(1), n);
    assert.equal(done.detail, 'All done.', n);
    assert.equal(done.last_event_at, at(2), n);
    const ready = run([[ev('SessionStart')], [ev(n, { agent_id: 'x' }), 2]]);
    assert.equal(ready.status, 'ready', n);
    const ended = run([[ev('SessionEnd', { reason: 'other' })], [ev(n, { agent_id: 'x' }), 2]]);
    assert.equal(ended.status, 'ended', n);
    assert.equal(ended.ended_at, at(0), n);
    const working = run([[ev('UserPromptSubmit', { prompt: 'p' })], [ev(n, { agent_id: 'x' }), 2]]);
    assert.equal(working.status, 'working', n);
    assert.equal(working.status_since, at(0), n);
  }
});

test('after a finished turn, the things that do mean work still move it to working', () => {
  const base: Array<[Record<string, unknown>, number?]> = [[ev('Stop', { last_assistant_message: 'a' })], [ev('SubagentStop', { agent_id: 'x' }), 1]];
  // a background agent's result arrives as a prompt
  const woken = run([...base, [ev('UserPromptSubmit', { prompt: '<task-notification> <task-id>b1</task-id>' }), 5]]);
  assert.equal(woken.status, 'working');
  assert.equal(woken.status_since, at(5));
  const tool = run([...base, [ev('PostToolUse', { tool_name: 'Bash', agent_id: 'bg' }), 5]]);
  assert.equal(tool.status, 'working');
});

test('PermissionRequest -> needs_permission with Bash command detail', () => {
  const s = run([[ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build\n&& ls' } })]]);
  assert.equal(s.status, 'needs_permission');
  assert.equal(s.detail, 'Bash: rm -rf build && ls');
  assert.equal(s.need_kind, 'permission');
  assert.equal(s.need_tool, 'Bash');
});

test('permission detail: Edit/Write/Read use file_path, others compact JSON', () => {
  assert.equal(permissionDetail('Edit', { file_path: '/a/b.ts', old_string: 'x' }), 'Edit: /a/b.ts');
  assert.equal(permissionDetail('Write', { file_path: 'C:\\x\\y.md' }), 'Write: C:\\x\\y.md');
  assert.equal(permissionDetail('Read', { file_path: '/etc/hosts' }), 'Read: /etc/hosts');
  assert.equal(permissionDetail('WebFetch', { url: 'https://e.com', prompt: 'p' }), 'WebFetch: {"url":"https://e.com","prompt":"p"}');
  assert.equal(permissionDetail('Foo', undefined), 'Foo');
  const long = permissionDetail('Bash', { command: 'a'.repeat(1000) });
  assert.equal(Array.from(long).length, 280);
});

test('Notification permission_prompt: keeps existing needs_permission detail, else uses message', () => {
  const kept = run([
    [ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } })],
    [ev('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' }), 1],
  ]);
  assert.equal(kept.status, 'needs_permission');
  assert.equal(kept.detail, 'Bash: make');
  assert.equal(kept.status_since, at(0));
  const fresh = run([
    [ev('UserPromptSubmit')],
    [ev('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }), 1],
  ]);
  assert.equal(fresh.status, 'needs_permission');
  assert.equal(fresh.detail, 'Claude needs your permission to use Bash');
  assert.equal(fresh.status_since, at(1));
});

test('PreToolUse AskUserQuestion -> needs_input with first question', () => {
  const s = run([[ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }, { question: 'Other?' }] } })]]);
  assert.equal(s.status, 'needs_input');
  assert.equal(s.detail, 'Which DB?');
  assert.equal(s.need_kind, 'question');
});

test('PreToolUse ExitPlanMode -> needs_input "Plan ready for approval"; other tools ignored', () => {
  const s = run([[ev('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: { plan: 'secret' } })]]);
  assert.equal(s.status, 'needs_input');
  assert.equal(s.detail, 'Plan ready for approval');
  assert.equal(s.need_kind, 'plan');
  const other = run([[ev('UserPromptSubmit')], [ev('PreToolUse', { tool_name: 'Bash', tool_input: {} }), 1]]);
  assert.equal(other.status, 'working');
});

test('Notification elicitation_dialog / elicitation_url_dialog / agent_needs_input -> needs_input with message', () => {
  for (const t of ['elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']) {
    const s = run([[ev('UserPromptSubmit')], [ev('Notification', { notification_type: t, message: 'Pick one' }), 1]]);
    assert.equal(s.status, 'needs_input', t);
    assert.equal(s.detail, 'Pick one', t);
  }
});

test('other notifications change nothing', () => {
  for (const t of ['auth_success', 'elicitation_complete', 'agent_completed', 'plugin_notification', 'nope']) {
    const s = run([[ev('UserPromptSubmit')], [ev('Notification', { notification_type: t, message: 'm' }), 1]]);
    assert.equal(s.status, 'working', t);
    assert.equal(s.status_since, at(0), t);
  }
});

test('Stop -> done with excerpt of last_assistant_message', () => {
  const s = run([[ev('UserPromptSubmit')], [ev('Stop', { last_assistant_message: 'All  done.\n\nTests pass.' }), 2]]);
  assert.equal(s.status, 'done');
  assert.equal(s.detail, 'All done. Tests pass.');
  assert.equal(s.status_since, at(2));
});

test('Stop with subagents or background_tasks appends the background note, within 280 chars', () => {
  const a = run([[ev('SubagentStart', { agent_id: 'a1' })], [ev('Stop', { last_assistant_message: 'Finished' }), 1]]);
  assert.equal(a.status, 'done');
  assert.ok(a.detail.endsWith('background work still running'));
  assert.ok(a.detail.startsWith('Finished'));
  const b = run([[ev('Stop', { last_assistant_message: 'y'.repeat(900), background_tasks: [{ id: 1 }] })]]);
  assert.ok(b.detail.endsWith('background work still running'));
  assert.ok(Array.from(b.detail).length <= 280);
  const c = run([[ev('Stop', { last_assistant_message: 'ok', background_tasks: [] })]]);
  assert.equal(c.detail, 'ok');
});

test('idle: idle_prompt sets idle only when done; any move to working clears it', () => {
  const notDone = run([[ev('UserPromptSubmit')], [ev('Notification', { notification_type: 'idle_prompt' }), 1]]);
  assert.equal(notDone.idle, false);
  const done = run([[ev('Stop', { last_assistant_message: 'x' })], [ev('Notification', { notification_type: 'idle_prompt' }), 1]]);
  assert.equal(done.idle, true);
  assert.equal(done.status, 'done');
  assert.equal(done.status_since, at(0));
  const back = run([[ev('Stop', { last_assistant_message: 'x' })], [ev('Notification', { notification_type: 'idle_prompt' }), 1], [ev('UserPromptSubmit'), 2]]);
  assert.equal(back.idle, false);
  assert.equal(back.status, 'working');
});

test('SessionEnd -> ended with reason and ended_at; events after it revive the session', () => {
  const s = run([[ev('UserPromptSubmit')], [ev('SessionEnd', { reason: 'logout' }), 4]]);
  assert.equal(s.status, 'ended');
  assert.equal(s.ended_at, at(4));
  assert.equal(s.end_reason, 'logout');
  const r = run([[ev('SessionEnd', { reason: 'other' })], [ev('UserPromptSubmit'), 1]]);
  assert.equal(r.status, 'working');
  assert.equal(r.ended_at, null);
});

test('subagent counter increments, decrements and floors at 0; agent_id events apply to the parent', () => {
  const s = run([
    [ev('SubagentStart', { agent_id: 'a', agent_type: 'x' })],
    [ev('SubagentStart', { agent_id: 'b' }), 1],
    [ev('PostToolUse', { agent_id: 'a', tool_name: 'Read' }), 2],
    [ev('SubagentStop', { agent_id: 'a' }), 3],
  ]);
  assert.equal(s.subagents, 1);
  assert.equal(s.status, 'working');
  const floor = run([[ev('SubagentStop')], [ev('SubagentStop'), 1], [ev('SubagentStop'), 2]]);
  assert.equal(floor.subagents, 0);
});

test('status_since changes only when status changes', () => {
  const s = run([[ev('UserPromptSubmit')], [ev('PostToolUse'), 5], [ev('PostToolUse'), 6]]);
  assert.equal(s.status_since, at(0));
  assert.equal(s.last_event_at, at(6));
  const p = run([
    [ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'a' } })],
    [ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'b' } }), 3],
  ]);
  assert.equal(p.status_since, at(0));
  assert.equal(p.detail, 'Bash: b');
});

test('unknown event name stores nothing in state but still touches last_event_at', () => {
  const base = run([[ev('UserPromptSubmit')]]);
  const s = run([[ev('UserPromptSubmit')], [ev('FutureEvent', { x: 1 }), 9]]);
  assert.equal(s.status, base.status);
  assert.equal(s.status_since, base.status_since);
  assert.equal(s.last_event_at, at(9));
});

test('applyEvent does not mutate the previous row', () => {
  const a = run([[ev('UserPromptSubmit')]]);
  const copy = { ...a };
  applyEvent(a, H, { session_id: 's1', hook_event_name: 'Stop', last_assistant_message: 'z' }, at(1));
  assert.deepEqual(a, copy);
});

test('label: latest non-empty wins; empty label keeps the old one', () => {
  const s = run([
    [ev('SessionStart'), 0, { host: 'pyra', label: 'a/b' }],
    [ev('UserPromptSubmit'), 1, { host: 'pyra', label: '' }],
  ]);
  assert.equal(s.label, 'a/b');
  const t = run([
    [ev('SessionStart'), 0, { host: 'pyra', label: 'a/b' }],
    [ev('UserPromptSubmit'), 1, { host: 'pyra', label: 'c/d' }],
  ]);
  assert.equal(t.label, 'c/d');
  assert.equal(t.project, 'c');
  assert.equal(t.role, 'd');
});

test('project/role derivation: label, POSIX cwd, Windows cwd', () => {
  assert.deepEqual(deriveProjectRole('quills-and-swoon/editor', '/x'), { project: 'quills-and-swoon', role: 'editor' });
  assert.deepEqual(deriveProjectRole('a/b/c', ''), { project: 'a', role: 'b/c' });
  assert.deepEqual(deriveProjectRole('', '/home/joe/src/tintean'), { project: 'tintean', role: '' });
  assert.deepEqual(deriveProjectRole('', '/home/joe/src/tintean/'), { project: 'tintean', role: '' });
  assert.deepEqual(deriveProjectRole('', 'E:\\src\\veoj\\Lattice'), { project: 'Lattice', role: '' });
  assert.deepEqual(deriveProjectRole('', 'E:\\src\\veoj\\Lattice\\'), { project: 'Lattice', role: '' });
  assert.deepEqual(deriveProjectRole('', 'C:/Users/joe/proj'), { project: 'proj', role: '' });
  assert.deepEqual(deriveProjectRole('', '/'), { project: '', role: '' });
  assert.deepEqual(deriveProjectRole('', 'E:\\'), { project: '', role: '' });
  const s = run([[ev('SessionStart', { cwd: 'E:\\src\\veoj\\Lattice' })]]);
  assert.equal(s.project, 'Lattice');
  assert.equal(s.role, '');
});

test('excerpt: single line, trimmed, ellipsis when cut, non-strings ignored', () => {
  assert.equal(excerpt('  a \n b\t c  ', 50), 'a b c');
  assert.equal(excerpt('abcdefghij', 5), 'abcd\u2026');
  assert.equal(excerpt(undefined, 5), '');
  assert.equal(excerpt({ a: 1 }, 5), '');
});

function row(id: string, status: Session['status'], since: number, lastEvent = since): Session {
  const s = applyEvent(undefined, H, { session_id: id, hook_event_name: 'SessionStart', cwd: '/p/' + id }, at(since));
  return { ...s, status, status_since: at(since), last_event_at: at(lastEvent) };
}

test('stale rule: no event for 12h and not ended -> stale, leaves waiting and counts', () => {
  const now = Date.parse(at(13 * 60));
  const fresh = row('fresh', 'needs_input', 12 * 60, 12 * 60);
  const old = row('old', 'needs_permission', 0, 0);
  const ended = row('ended', 'ended', 0, 0);
  assert.equal(isStale(old, now), true);
  assert.equal(isStale(fresh, now), false);
  assert.equal(isStale(ended, now), false);
  const w = waitingSessions([fresh, old], now);
  assert.deepEqual(w.map((x) => x.id), ['fresh']);
  const vis = visibleSessions([fresh, old], now);
  assert.equal(vis.find((x) => x.id === 'old')!.stale, true);
  const c = countSessions(vis);
  assert.equal(c.blocking, 1);
});

test('ended sessions drop out after 30 minutes', () => {
  const e = { ...row('e', 'ended', 0), ended_at: at(0) };
  assert.equal(visibleSessions([e], Date.parse(at(29))).length, 1);
  assert.equal(visibleSessions([e], Date.parse(at(31))).length, 0);
});

test('waiting ordering: blocking first, then oldest status_since first; working/ready/ended excluded', () => {
  const now = Date.parse(at(60));
  const list = [
    row('done-old', 'done', 1),
    row('block-new', 'needs_input', 30),
    row('work', 'working', 2),
    row('done-new', 'done', 20),
    row('block-old', 'needs_permission', 10),
    row('ready', 'ready', 3),
    row('end', 'ended', 4),
  ];
  const w = waitingSessions(list, now).map((s) => s.id);
  assert.deepEqual(w, ['block-old', 'block-new', 'done-old', 'done-new']);
});

test('toApi adds stale flag and keeps booleans/ints', () => {
  const a = toApi(row('x', 'done', 0), Date.parse(at(1)));
  assert.equal(a.stale, false);
  assert.equal(typeof a.idle, 'boolean');
  assert.equal(typeof a.subagents, 'number');
});

// ---- blocking states are not cleared by unrelated activity ----------------

const PERM_BASH = ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } });

test('label without a slash is the project, role empty', () => {
  assert.deepEqual(deriveProjectRole('tintean', '/x/y'), { project: 'tintean', role: '' });
  assert.deepEqual(deriveProjectRole('', '/x/y'), { project: 'y', role: '' });
  const s = run([[ev('UserPromptSubmit'), 0, { host: 'pyra', label: 'solo' }]]);
  assert.equal(s.project, 'solo');
  assert.equal(s.role, '');
});

test('parallel subagents: one waits on Bash permission, another subagent PostToolUse keeps it blocking', () => {
  const s = run([
    [ev('UserPromptSubmit')],
    [ev('SubagentStart', { agent_id: 'a1' }), 1],
    [ev('SubagentStart', { agent_id: 'a2' }), 1],
    [{ ...PERM_BASH, agent_id: 'a1' }, 2],
    [ev('PostToolUse', { agent_id: 'a2', tool_name: 'Bash' }), 3],
    [ev('PostToolUse', { tool_name: 'Bash' }), 4],
  ]);
  assert.equal(s.status, 'needs_permission');
  assert.equal(s.status_since, at(2));
  assert.equal(s.need_agent, 'a1');
  assert.equal(s.detail, 'Bash: make');
  assert.equal(s.last_event_at, at(4));
  const cleared = run([
    [{ ...PERM_BASH, agent_id: 'a1' }, 2],
    [ev('PostToolUse', { agent_id: 'a1', tool_name: 'Bash' }), 5],
  ]);
  assert.equal(cleared.status, 'working');
  assert.equal(cleared.need_agent, '');
});

test('main-agent parallel batch: PostToolUse(Read) keeps Bash permission pending; PostToolUse(Bash) clears it', () => {
  const pending = run([[PERM_BASH, 0], [ev('PostToolUse', { tool_name: 'Read' }), 1], [ev('PostToolUseFailure', { tool_name: 'Grep' }), 2]]);
  assert.equal(pending.status, 'needs_permission');
  assert.equal(pending.status_since, at(0));
  assert.equal(pending.need_agent, '');
  const cleared = run([[PERM_BASH, 0], [ev('PostToolUse', { tool_name: 'Read' }), 1], [ev('PostToolUse', { tool_name: 'Bash' }), 2]]);
  assert.equal(cleared.status, 'working');
  assert.equal(cleared.status_since, at(2));
  assert.equal(cleared.need_tool, '');
  const denied = run([[PERM_BASH, 0], [ev('PermissionDenied', { tool_name: 'Bash' }), 3]]);
  assert.equal(denied.status, 'working');
});

test('AskUserQuestion is cleared by PostToolUse(AskUserQuestion), not by other tools', () => {
  const q = ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q?' }] } });
  const still = run([[q], [ev('PostToolUse', { tool_name: 'Read' }), 1]]);
  assert.equal(still.status, 'needs_input');
  assert.equal(still.need_tool, 'AskUserQuestion');
  const done = run([[q], [ev('PostToolUse', { tool_name: 'AskUserQuestion' }), 1]]);
  assert.equal(done.status, 'working');
  const plan = run([[ev('PreToolUse', { tool_name: 'ExitPlanMode', tool_input: {} })], [ev('PostToolUse', { tool_name: 'Edit' }), 1]]);
  assert.equal(plan.status, 'needs_input');
});

test('a need raised only by a Notification (need_tool empty) is cleared by any tool event from the same context', () => {
  const n = ev('Notification', { notification_type: 'permission_prompt', message: 'needs permission' });
  const other = run([[ev('UserPromptSubmit')], [n, 1], [ev('PostToolUse', { agent_id: 'zz', tool_name: 'Read' }), 2]]);
  assert.equal(other.status, 'needs_permission');
  const same = run([[ev('UserPromptSubmit')], [n, 1], [ev('PostToolUse', { tool_name: 'Read' }), 2]]);
  assert.equal(same.status, 'working');
  const sub = run([[ev('UserPromptSubmit')], [{ ...n, agent_id: 's9' }, 1], [ev('PostToolUse', { agent_id: 's9', tool_name: 'Whatever' }), 2]]);
  assert.equal(sub.status, 'working');
});

test('SubagentStart/Stop adjust the counter but never change a blocking status', () => {
  const s = run([[PERM_BASH], [ev('SubagentStart', { agent_id: 'a' }), 1], [ev('SubagentStart', { agent_id: 'b' }), 2], [ev('SubagentStop', { agent_id: 'a' }), 3]]);
  assert.equal(s.status, 'needs_permission');
  assert.equal(s.status_since, at(0));
  assert.equal(s.subagents, 1);
  const q = run([[ev('PreToolUse', { tool_name: 'ExitPlanMode' })], [ev('SubagentStop', { agent_id: 'a' }), 1]]);
  assert.equal(q.status, 'needs_input');
  assert.equal(q.subagents, 0);
});

test('while blocking: UserPromptSubmit -> working, Stop -> done, SessionEnd -> ended', () => {
  assert.equal(run([[PERM_BASH], [ev('UserPromptSubmit'), 1]]).status, 'working');
  const d = run([[PERM_BASH], [ev('Stop', { last_assistant_message: 'x' }), 1]]);
  assert.equal(d.status, 'done');
  assert.equal(d.need_agent, '');
  assert.equal(run([[PERM_BASH], [ev('SessionEnd', { reason: 'other' }), 1]]).status, 'ended');
});

test('a new need replaces the old one (latest wins); status_since kept when status value is the same', () => {
  const s = run([
    [{ ...PERM_BASH, agent_id: 'a1' }, 0],
    [ev('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/f' }, agent_id: 'a2' }), 5],
  ]);
  assert.equal(s.status, 'needs_permission');
  assert.equal(s.status_since, at(0));
  assert.equal(s.need_tool, 'Edit');
  assert.equal(s.need_agent, 'a2');
  assert.equal(s.detail, 'Edit: /f');
  const t = run([[PERM_BASH, 0], [ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: {} }), 5]]);
  assert.equal(t.status, 'needs_input');
  assert.equal(t.status_since, at(5));
});

test('Notification needs_input keeps an existing needs_input detail/kind/tool, fills otherwise', () => {
  const q = ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }] } });
  const kept = run([[q], [ev('Notification', { notification_type: 'elicitation_dialog', message: 'Claude needs input' }), 1]]);
  assert.equal(kept.detail, 'Which DB?');
  assert.equal(kept.need_kind, 'question');
  assert.equal(kept.need_tool, 'AskUserQuestion');
  const filled = run([[ev('UserPromptSubmit')], [ev('Notification', { notification_type: 'elicitation_dialog', message: 'Pick' }), 1]]);
  assert.equal(filled.detail, 'Pick');
  assert.equal(filled.need_kind, 'notification');
});

test('dismissSession ends any open session by hand; a later event revives it', () => {
  for (const first of [
    ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }),
    ev('UserPromptSubmit', { prompt: 'go' }),
    ev('Stop', { last_assistant_message: 'done' }),
  ]) {
    const before = run([[first]]);
    const d = dismissSession(before, at(5));
    assert.equal(d.status, 'ended');
    assert.equal(d.ended_at, at(5));
    assert.equal(d.end_reason, DISMISS_REASON);
    assert.equal(d.need_kind, '');
    assert.equal(d.last_event_at, before.last_event_at, 'not a hook event');
    assert.notEqual(before.status, 'ended', 'prev is not mutated');
    const back = applyEvent(d, H, { session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'again' }, at(6));
    assert.equal(back.status, 'working');
    assert.equal(back.ended_at, null);
    assert.equal(back.end_reason, null);
  }
  const ended = run([[ev('SessionEnd', { reason: 'logout' })]]);
  assert.deepEqual(dismissSession(ended, at(9)), ended, 'already ended: unchanged');
});

test('need_options: AskUserQuestion options of the first question, cleared with the need', () => {
  const opts = [{ label: 'Keep' }, { label: 'Fresh ' + 'x'.repeat(100) }, { label: 'C' }, { label: 'D' }, { label: 'E' }];
  const q = ev('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q?', options: opts }, { question: 'Q2', options: [{ label: 'zz' }] }] } });
  const asked = run([[ev('UserPromptSubmit')], [q, 1]]);
  assert.equal(asked.status, 'needs_input');
  assert.equal(asked.need_options.length, 4);
  assert.equal(asked.need_options[0], 'Keep');
  assert.equal(asked.need_options[1].length, 60);
  assert.equal(run([[ev('UserPromptSubmit')], [q, 1], [ev('UserPromptSubmit'), 2]]).need_options.length, 0);
  assert.deepEqual(run([[ev('UserPromptSubmit')], [q, 1], [ev('Stop', { last_assistant_message: 'x' }), 2]]).need_options, []);
  assert.deepEqual(run([[ev('UserPromptSubmit')], [ev('PermissionRequest', { tool_name: 'Bash', tool_input: {} }), 1]]).need_options, []);
  assert.deepEqual(run([[ev('UserPromptSubmit')], [q, 1], [ev('PermissionRequest', { tool_name: 'Bash', tool_input: {} }), 2]]).need_options, []);
});
