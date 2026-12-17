import { describe, expect, it } from 'vitest';
import {
  afterClear,
  folderProblem,
  hostPlatform,
  isUnc,
  middle,
  pathKind,
  tidyPath,
  applyLaunchEvent,
  completions,
  failureCode,
  firstPrompt,
  joinPath,
  labelOf,
  launchBody,
  launchProblems,
  launchRefusal,
  launchWords,
  modeName,
  offeredModes,
  outcomeWords,
  parseFolders,
  parseLaunch,
  parseLaunches,
  promptBody,
  promptProblem,
  refusal,
  roleProblem,
  splitPath,
} from './steer';

describe('modes', () => {
  it('names the ring and never offers bypass or dont ask', () => {
    expect(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', null].map(modeName)).toEqual(['manual', 'accept edits', 'plan', 'auto', "don't ask", 'unknown']);
    expect(offeredModes(['default', 'bypassPermissions', 'plan', 'dontAsk'])).toEqual(['default', 'plan']);
    expect(offeredModes(undefined)).toEqual(['default', 'acceptEdits', 'plan', 'auto']);
  });
});

describe('prompt text (the agent rules, checked before sending)', () => {
  it('accepts ordinary prompts, multi-line included', () => {
    expect(promptProblem('Run the tests again')).toBeNull();
    expect(promptProblem('line one\nline two\r\n')).toBeNull();
  });
  it('refuses short, long, ! or / first, and control characters', () => {
    expect(promptProblem(' a ')).toMatch(/at least two/);
    expect(promptProblem('x'.repeat(8001))).toMatch(/8,000/);
    expect(promptProblem('  !rm -rf /')).toMatch(/! or \//);
    expect(promptProblem('/exit')).toMatch(/! or \//);
    expect(promptProblem('a\tb')).toMatch(/control/);
    expect(promptProblem('a\x1b[31mb')).toMatch(/control/);
  });
  it('an empty first prompt is fine', () => {
    expect(firstPrompt('  ')).toEqual({ prompt: null, problem: null });
    expect(firstPrompt(' Hello there ')).toEqual({ prompt: 'Hello there', problem: null });
    expect(firstPrompt('/init').problem).toMatch(/! or \//);
    expect(promptBody('  hi there  ', true)).toEqual({ text: 'hi there', clear: true });
  });
});

describe('labels and the launch form', () => {
  it('checks roles and builds labels', () => {
    expect([roleProblem(''), roleProblem('lead-dev'), roleProblem('Lead'), roleProblem('-x'), roleProblem('a'.repeat(41))].map((x) => x === null)).toEqual([true, true, false, false, false]);
    expect([labelOf('songs', 'arranger'), labelOf('songs', ''), labelOf(null, 'x')]).toEqual(['songs/arranger', 'songs', '']);
  });
  const ok = { host: 'pyra', cwd: '/home/joe/src/songs', mode: 'plan', project: 'songs', role: 'arranger', prompt: '', modes: ['default', 'plan'] };
  it('builds the body of 16', () => {
    expect(launchBody(ok)).toEqual({ host: 'pyra', cwd: '/home/joe/src/songs', mode: 'plan', project: 'songs', role: 'arranger', prompt: null });
    expect(launchBody({ ...ok, project: null, role: '', prompt: ' Start with the tests ' })).toEqual({ host: 'pyra', cwd: '/home/joe/src/songs', mode: 'plan', project: null, role: null, prompt: 'Start with the tests' });
  });
  it('says what the hub would refuse, field by field', () => {
    expect(launchProblems(ok)).toEqual({});
    const p = launchProblems({ ...ok, host: '', cwd: 'relative/x', mode: 'auto', role: 'Bad Role', prompt: '!ls' });
    expect(Object.keys(p).sort()).toEqual(['cwd', 'host', 'mode', 'prompt', 'role']);
    // Without a project the role is not sent, so it is not checked either.
    expect(launchProblems({ ...ok, project: null, role: 'Bad Role' })).toEqual({});
    expect(launchProblems({ ...ok, cwd: '' }).cwd).toMatch(/Choose a project/);
  });
});

describe('refusals and outcomes in words', () => {
  const codes = ['dialog_open', 'unknown_state', 'input_not_empty', 'refused_prefix', 'bad_text', 'state_changed', 'busy', 'not_working', 'work_running', 'still_running', 'mode_fixed', 'mode_not_set', 'not_claude', 'not_steerable', 'host_offline', 'not_allowed', 'timeout'];
  it('has words for every code, none of them the generic sentence', () => {
    for (const c of codes) expect(refusal(c).text).not.toMatch(/could not do that/);
    expect(refusal('surprise').text).toBe('The Bridge could not do that (surprise).');
  });
  it('gives each its next step', () => {
    expect(refusal('input_not_empty').next).toBe('send_anyway');
    expect(refusal('work_running', { stops: ['1 shell', 'npm run dev'] })).toEqual({ text: 'Background work is still running: 1 shell; npm run dev. Ending stops it.', next: 'end_anyway' });
    expect(refusal('dialog_open', { state: 'permission' }).text).toBe('Answer its dialog first (a permission dialog is open).');
    expect(refusal('unknown_state').next).toBe('open_terminal');
    expect(refusal('mode_not_set', { mode: 'plan', wanted: 'auto' }).text).toBe('The terminal now says plan, not auto.');
    expect(refusal('timeout').text).toMatch(/may or may not/);
  });
  it('reads the code from any failed answer', () => {
    expect(failureCode(409, { error: 'dialog_open', state: 'question' })).toBe('dialog_open');
    expect(failureCode(409, { error: { code: 'work_running', stops: [] } })).toBe('work_running');
    expect(failureCode(504, null)).toBe('timeout');
    expect(failureCode(0, null)).toBe('unreachable');
    expect(failureCode(404, null)).toBe('not_found');
    expect(failureCode(500, {})).toBe('http_500');
  });
  it('words outcomes', () => {
    expect(outcomeWords('queued')).toBe('Queued: it runs when the current turn ends.');
    expect(outcomeWords('no_effect')).toMatch(/already stopped/);
  });
});

describe('launches', () => {
  it('reads launches and applies live events', () => {
    const l = parseLaunches({ launches: [{ id: 'a', host: 'pyra', cwd: '/x', mode: 'plan', label: '', state: 'starting', session_id: 's1' }, { nope: 1 }] });
    expect(l.map((x) => [x.id, x.state, x.session_id])).toEqual([['a', 'starting', 's1']]);
    const ev = parseLaunch({ id: 'a', host: 'pyra', state: 'needs_trust', cwd: '/x' })!;
    expect(applyLaunchEvent(l, ev)[0]).toMatchObject({ state: 'needs_trust', session_id: 's1', mode: 'plan' });
    expect(applyLaunchEvent([], ev).length).toBe(1);
  });
  it('words every state and code', () => {
    expect(launchWords('needs_trust', '', '/home/joe/new')).toBe('Claude Code asks whether to trust /home/joe/new. It will be able to read and run what is in it.');
    expect(launchWords('declined', '', '/x')).toMatch(/not trusted/);
    for (const c of ['exited', 'timeout', 'claude_not_found']) expect(launchWords('failed', c)).not.toMatch(/did not start \(/);
    for (const c of ['host_offline', 'not_allowed', 'too_many', 'bad_cwd', 'outside_roots', 'bad_mode', 'bad_label', 'bad_text', 'tmux_failed']) expect(launchRefusal(c, 'pyra')).not.toMatch(/did not start \(/);
  });
});

describe('folder completion', () => {
  it('splits and joins paths', () => {
    expect(splitPath('/home/joe/sr')).toEqual({ parent: '/home/joe', partial: 'sr', sep: '/' });
    expect(splitPath('/home/joe/')).toEqual({ parent: '/home/joe', partial: '', sep: '/' });
    expect(splitPath('/ho')).toEqual({ parent: '/', partial: 'ho', sep: '/' });
    expect(splitPath('rel')).toBeNull();
    expect([joinPath('/', 'home'), joinPath('/home', 'joe')]).toEqual(['/home', '/home/joe']);
  });
  it('completes by prefix and hides dot-folders unless asked', () => {
    const d = ['.git', 'quills', 'scratch', 'songs', 'src'];
    expect(completions(d, 's')).toEqual(['scratch', 'songs', 'src']);
    expect(completions(d, 'SO')).toEqual(['songs']);
    expect(completions(d, '')).toEqual(['quills', 'scratch', 'songs', 'src']);
    expect(completions(d, '.')).toEqual(['.git']);
  });
  it('reads the hub folders shape', () => {
    const f = parseFolders({ host: 'pyra', projects: [{ id: 'songs', name: 'Songs', cwd: '/home/joe/src/songs' }, { id: 'x' }], recent: [{ cwd: '/home/joe/scratch', last_seen: 't' }, { cwd: '/home/joe/src/songs', last_seen: 't' }] });
    expect(f.map((x) => [x.path, x.project, x.kind])).toEqual([['/home/joe/src/songs', 'songs', 'registry'], ['/home/joe/scratch', null, 'recent']]);
  });
  it('words a launch the Bridge lost touch with, and the hub-only codes', () => {
    expect(launchWords('unknown', '', '/x', 'pyra')).toBe('The Bridge lost touch with pyra while starting this. Check its terminal.');
    expect(parseLaunch({ id: 'a', state: 'unknown' })!.state).toBe('unknown');
    for (const c of ['bad_role', 'refused_prefix', 'not_waiting']) expect(launchRefusal(c)).not.toMatch(/did not start \(/);
  });
  it('reads folders, tolerant of shapes', () => {
    const f = parseFolders({ folders: [{ path: '/a', project: 'songs', kind: 'registry' }, { path: '/b', kind: 'recent', at: 'x' }, '/c', { nope: 1 }] });
    expect(f.map((x) => [x.path, x.project, x.kind])).toEqual([['/a', 'songs', 'registry'], ['/b', null, 'recent'], ['/c', null, 'recent']]);
  });
});

describe('Windows and POSIX paths (fyre)', () => {
  it('tells the kinds apart', () => {
    expect(['/home/joe', 'E:\\src', 'e:/src', 'C:\\', '\\\\nas\\share', '//nas/share', 'src', 'E:'].map(pathKind)).toEqual(['posix', 'windows', 'windows', 'windows', 'unc', 'unc', null, null]);
    expect([isUnc('\\\\nas\\share'), isUnc('E:\\x')]).toEqual([true, false]);
  });
  it('splits Windows paths with either separator, keeping the one typed', () => {
    expect(splitPath('E:\\src\\veoj\\qu', true)).toEqual({ parent: 'E:\\src\\veoj', partial: 'qu', sep: '\\' });
    expect(splitPath('E:\\', true)).toEqual({ parent: 'E:\\', partial: '', sep: '\\' });
    expect(splitPath('E:\\sr', true)).toEqual({ parent: 'E:\\', partial: 'sr', sep: '\\' });
    expect(splitPath('E:/src/veoj/', true)).toEqual({ parent: 'E:/src/veoj', partial: '', sep: '/' });
    expect(splitPath('C:\\Users\\joev.8TY20\\My Proj', true)).toEqual({ parent: 'C:\\Users\\joev.8TY20', partial: 'My Proj', sep: '\\' });
    expect(splitPath('/home/joe', true)).toBeNull();
    expect(splitPath('E:\\src', false)).toBeNull();
    expect(splitPath('/home/joe/sr')).toEqual({ parent: '/home/joe', partial: 'sr', sep: '/' });
  });
  it('joins one level at a time, names with spaces and & ; $ ( ) # \' untouched', () => {
    expect(joinPath('E:\\', 'src', '\\')).toBe('E:\\src');
    expect(joinPath('C:\\Users\\joev.8TY20', "Joe's & Co; $(x) #1", '\\')).toBe("C:\\Users\\joev.8TY20\\Joe's & Co; $(x) #1");
    expect(joinPath('E:/src', 'veoj', '/')).toBe('E:/src/veoj');
  });
  it('tidies trailing separators but keeps roots', () => {
    expect(['E:\\src\\veoj\\', 'E:\\', 'E:/', '/home/joe/', '/', ' C:\\My Projects '].map(tidyPath)).toEqual(['E:\\src\\veoj', 'E:\\', 'E:/', '/home/joe', '/', 'C:\\My Projects']);
  });
  it('says what is wrong for this host, in words', () => {
    expect(folderProblem('E:\\src\\veoj', true)).toBeNull();
    expect(folderProblem('C:/Users/joev.8TY20/My Projects', true)).toBeNull();
    expect(folderProblem('/home/joe', true)).toMatch(/runs Windows/);
    expect(folderProblem('E:\\src', false)).toMatch(/not Windows/);
    expect(folderProblem('\\\\nas\\share', true)).toMatch(/Network paths/);
    expect(folderProblem('src\\x', true)).toMatch(/drive/);
    expect(launchProblems({ host: 'fyre', cwd: 'E:\\src\\x', mode: 'default', project: null, role: '', prompt: '', modes: ['default'], win: true })).toEqual({});
  });
  it('knows the platform from the hub first, then roots, then folders', () => {
    expect(hostPlatform('win32', ['/x'])).toEqual({ win: true, from: 'hub' });
    expect(hostPlatform('linux', ['E:\\src'])).toEqual({ win: false, from: 'hub' });
    expect(hostPlatform(null, ['E:\\src', 'C:\\Users\\joev.8TY20'])).toEqual({ win: true, from: 'roots' });
    expect(hostPlatform(null, [], ['E:\\src\\veoj'])).toEqual({ win: true, from: 'folders' });
    expect(hostPlatform(null, ['/'])).toEqual({ win: false, from: 'roots' });
    expect(hostPlatform(undefined, null)).toEqual({ win: false, from: 'default' });
  });
  it('shortens long paths in the middle, keeping the last folder', () => {
    const w = middle('C:\\Users\\joev.8TY20\\My Projects\\Clients\\2026\\Very Long Folder Name Here\\quills-and-swoon', 48);
    expect(w.length).toBeLessThanOrEqual(48);
    expect(w.endsWith('\\quills-and-swoon')).toBe(true);
    expect(w).toContain('…');
    expect(middle('/home/joe/src/a/b/c/d/e/f/g/h/i/j/k/quills-and-swoon', 30).endsWith('/quills-and-swoon')).toBe(true);
    expect(middle('/short')).toBe('/short');
  });
});

describe('Send anyway that cleared and then failed', () => {
  const w = { text: 'The terminal changed while sending, so nothing was sent. Try again.', next: 'none' as const };
  it('adds that the box was cleared, only then', () => {
    expect(afterClear(w, true, { error: 'state_changed', cleared: true }).text).toBe(w.text + ' The text that was in its terminal has been cleared; yours is still here.');
    expect(afterClear(w, true, { error: 'state_changed' })).toBe(w);
    expect(afterClear(w, false, { cleared: true })).toBe(w);
  });
});
