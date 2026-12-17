import { describe, expect, it } from 'vitest';
import {
  allowBody,
  alwaysBody,
  answersBody,
  answersMap,
  ARM_MS,
  denyBody,
  DISARMED,
  escToken,
  hiddenCount,
  oneClick,
  outcome,
  parseRequest,
  press,
  segments,
  stillArmed,
  summarise,
  visible,
  type Question,
} from './decide';

const REQ = {
  id: 'r1', tool: 'Bash', agent: null, input: { command: 'git push' },
  suggestions: [{ index: 0, kind: 'rule', text: 'Bash(git push:*)' }, { index: 1, kind: 'directory', text: '/srv/x' }],
  can_always: true, questions: null, state: 'pending', since: '2026-12-17T10:00:00Z',
};

describe('reading a request', () => {
  it('keeps the contract shape', () => {
    const r = parseRequest(REQ)!;
    expect([r.id, r.tool, r.can_always, r.suggestions.length, r.state]).toEqual(['r1', 'Bash', true, 2, 'pending']);
  });
  it('rejects what is not a request, drops bad suggestions, and needs suggestions for always', () => {
    expect(parseRequest(null)).toBeNull();
    expect(parseRequest({ tool: 'Bash' })).toBeNull();
    const r = parseRequest({ ...REQ, suggestions: [{ index: 'x', kind: 'rule', text: 'a' }, { index: 0, kind: 'setMode', text: 'b' }] })!;
    expect([r.suggestions, r.can_always]).toEqual([[], false]);
    expect(parseRequest({ ...REQ, can_always: 'yes' })!.can_always).toBe(false);
  });
  it('reads subagents and questions (from the request, or from the input)', () => {
    expect(parseRequest({ ...REQ, agent: { id: 'a1', type: 'tester' } })!.agent).toEqual({ id: 'a1', type: 'tester' });
    const q = [{ question: 'Red or blue?', header: 'Colour', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }], multiSelect: false }];
    expect(parseRequest({ ...REQ, tool: 'AskUserQuestion', questions: q })!.questions![0].options).toEqual([{ label: 'Red', description: 'warm' }, { label: 'Blue', description: '' }]);
    expect(parseRequest({ ...REQ, tool: 'AskUserQuestion', input: { questions: q } })!.questions!.length).toBe(1);
    expect(parseRequest({ ...REQ, questions: [{ nope: 1 }] })!.questions).toBeNull();
  });
});

describe('showing untrusted text exactly', () => {
  it('turns control, bidi and invisible characters into visible tokens', () => {
    const t = 'rm -rf /tmp/a\u202E\u200Bb\x1b[31m\rX';
    const segs = segments(t);
    expect(segs.filter((x) => x.t === 'esc').map((x) => x.v)).toEqual(['\\u202E', '\\u200B', '\\x1B', '\\x0D']);
    expect(visible(t)).toBe('rm -rf /tmp/a\\u202E\\u200Bb\\x1B[31m\\x0DX');
    expect(hiddenCount(t)).toBe(4);
  });
  it('keeps newlines, tabs and ordinary non-ASCII text as they are', () => {
    expect(segments('a\n\tb é 漢字 مرحبا 🙂')).toEqual([{ t: 'text', v: 'a\n\tb é 漢字 مرحبا 🙂' }]);
    expect(hiddenCount('plain')).toBe(0);
  });
  it('writes tokens for every range', () => {
    expect(escToken(0x7f)).toBe('\\x7F');
    expect(escToken(0x2066)).toBe('\\u2066');
    expect(escToken(0xe0041)).toBe('\\u{E0041}');
    expect(visible('\u2066x\u2069\u00ad\ufeff\u{e0041}')).toBe('\\u2066x\\u2069\\xAD\\uFEFF\\u{E0041}');
  });
});

describe('what a request wants, per tool', () => {
  it('Bash: the command in full and its description', () => {
    expect(summarise('Bash', { command: 'npm test', description: 'Run tests' })).toEqual({ kind: 'command', command: 'npm test', description: 'Run tests' });
  });
  it('Write: path and a short preview', () => {
    const w = summarise('Write', { file_path: '/a/b.md', content: Array.from({ length: 25 }, (_, i) => 'l' + i).join('\n') });
    expect(w.kind === 'file' && [w.path, w.preview.split('\n').length, w.more, w.diff]).toEqual(['/a/b.md', 10, 15, null]);
  });
  it('Edit: path and the change', () => {
    const e = summarise('Edit', { file_path: '/a.ts', old_string: 'x = 1', new_string: 'x = 2' });
    expect(e.kind === 'file' && e.diff).toEqual({ del: 'x = 1', add: 'x = 2', more: 0 });
  });
  it('anything else, or a surprising shape: indented JSON', () => {
    const j = summarise('mcp__db__query', { sql: 'select 1' });
    expect(j).toEqual({ kind: 'json', json: '{\n  "sql": "select 1"\n}', description: '' });
    expect(summarise('Bash', { cmd: 'x' }).kind).toBe('json');
    expect(summarise('WebFetch', { url: 'https://x', prompt: 'p' }).kind).toBe('url');
  });
});

describe('the decision body (section 3.3)', () => {
  it('allow, deny with and without a reason', () => {
    expect(allowBody()).toEqual({ behavior: 'allow', always: null, answers: null, message: null });
    expect(denyBody('  not on main  ')).toEqual({ behavior: 'deny', always: null, answers: null, message: 'not on main' });
    expect(denyBody('   ').message).toBeNull();
    expect(denyBody('x'.repeat(1500)).message!.length).toBe(1000);
  });
  it('always only for an offered index and when allowed', () => {
    const r = parseRequest(REQ)!;
    expect(alwaysBody(r, 1)).toEqual({ behavior: 'allow', always: 1, answers: null, message: null });
    expect(alwaysBody(r, 2)).toBeNull();
    expect(alwaysBody({ ...r, can_always: false }, 0)).toBeNull();
  });
  it('answers', () => {
    expect(answersBody({ 'Q?': 'A' })).toEqual({ behavior: 'allow', always: null, answers: { 'Q?': 'A' }, message: null });
  });
});

describe('the answers map', () => {
  const qs: Question[] = [
    { question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false },
    { question: 'Which toppings?', header: 'Toppings', options: [{ label: 'Ham', description: '' }, { label: 'Olives', description: '' }, { label: 'Basil', description: '' }], multiSelect: true },
  ];
  it('keys by question text; multiSelect labels joined with ", " in option order', () => {
    expect(answersMap(qs, [['Blue'], ['Basil', 'Ham']], ['', ''])).toEqual({ 'Which colour?': 'Blue', 'Which toppings?': 'Ham, Basil' });
  });
  it('typed text wins, trimmed', () => {
    expect(answersMap(qs, [['Blue'], ['Ham']], ['  Green  ', ''])).toEqual({ 'Which colour?': 'Green', 'Which toppings?': 'Ham' });
  });
  it('null until every question is answered; labels not offered are ignored', () => {
    expect(answersMap(qs, [['Blue'], []], ['', ''])).toBeNull();
    expect(answersMap(qs, [['Purple'], ['Ham']], ['', ''])).toBeNull();
  });
  it('one click answers only one single-choice question', () => {
    expect(oneClick(qs.slice(0, 1))).toBe(true);
    expect(oneClick(qs)).toBe(false);
    expect(oneClick(qs.slice(1))).toBe(false);
  });
});

describe('A then A, D then D', () => {
  it('a single press never decides; the same key again within 3 s does', () => {
    const one = press(DISARMED, 'a', 1000);
    expect(one.fire).toBeNull();
    expect(stillArmed(one.state, 1000 + ARM_MS)).toBe(true);
    expect(press(one.state, 'A', 2500).fire).toBe('allow');
    const d = press(press(DISARMED, 'd', 0).state, 'd', 10);
    expect(d.fire).toBe('deny');
  });
  it('times out after 3 s, and a different key re-arms instead of firing', () => {
    const one = press(DISARMED, 'a', 0);
    expect(press(one.state, 'a', ARM_MS + 1).fire).toBeNull();
    expect(stillArmed(one.state, ARM_MS + 1)).toBe(false);
    const mixed = press(one.state, 'd', 100);
    expect([mixed.fire, mixed.state.key]).toEqual([null, 'd']);
    expect(press(mixed.state, 'a', 200).fire).toBeNull();
    expect(press(one.state, 'x', 50)).toEqual({ state: DISARMED, fire: null });
  });
});

describe('what the hub answered', () => {
  it('words each case', () => {
    expect(outcome(200, { ok: true })).toEqual({ kind: 'sent' });
    expect(outcome(410, { error: 'gone' })).toEqual({ kind: 'final', text: 'Already answered at the terminal.' });
    expect(outcome(409, {})).toEqual({ kind: 'final', text: 'Already decided.' });
    expect(outcome(401, null)).toEqual({ kind: 'signin' });
    expect(outcome(500, { error: 'internal' })).toEqual({ kind: 'failed', text: 'The hub answered 500 (internal).' });
    expect(outcome(0, null).kind).toBe('failed');
  });
});
