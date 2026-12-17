// Phase 2.2 fixtures for the mock hub (scenario "rich", signed in only): sessions with
// questions, and a believable day of reports (docs/PHASE2.md sections 8 to 10).
import { session } from './fixtures.mjs';

const MIN = 60_000;

const LONG_CONTEXT = [
  'I am rebuilding the AetherUI unit frames on the new pooled renderer. Two things came up that change the plan.',
  '',
  'First, the raid frames redraw every aura on every UNIT_AURA event. With 40 players and the pooled renderer that is about 1,900 texture updates a second in a busy pull, and the frame time on your test log goes from 4.1 ms to 9.8 ms. Batching per frame (redraw at most once per OnUpdate) brings it back to 4.6 ms, but it means auras can appear up to one frame late.',
  '',
  'Second, the private-aura API only lets addons anchor Blizzard\u2019s own icons. We cannot style them, so they will look different from our icons whatever we do. We can either leave them as they are in a separate row, or hide our own icons for the same spells so the row is consistent.',
  '',
  'I have not changed anything yet. The branch is aura-batching, with the batching behind a setting that is off.',
  'Path of the profiling log: /Users/joe/src/aetherui/profiling/raid-40-pull-3.log',
].join('\n');

/** Extra sessions for "rich": one per kind of question. */
export function askSessions(reg, now) {
  const S = (o) => session(reg, now, o);
  return [
    S({ id: 'ask-songs', pid: 'songs', host: 'pyra', label: 'songs/lyricist', cwd: '/home/joe/src/songs', status: 'done', since: 6, prompt: 'Write the third verse of the reel', detail: 'Waiting for your answer.' }),
    S({ id: 'ask-aether', pid: 'aetherui', host: 'feng', label: 'aetherui/lead-dev', cwd: '/Users/joe/src/aetherui', status: 'done', since: 11, prompt: 'Move the raid frames onto the pooled renderer' }),
    S({ id: 'ask-back', pid: 'back-issues', host: 'fyre', label: 'back-issues/researcher', cwd: 'E:\\src\\veoj\\back-issues', status: 'working', since: 4, prompt: 'Research the gossip column for issue 8', subagents: 1 }),
    S({ id: 'ask-quills', pid: 'quills-and-swoon', host: 'pyra', label: 'quills-and-swoon/publisher', cwd: '/home/joe/src/quills-and-swoon', status: 'needs_permission', need_tool: 'Bash', since: 3, detail: 'Bash: pandoc …' }),
  ];
}

export function asksFor(now) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  return new Map([
    ['ask-songs', {
      id: 'ak-songs', question: 'Which key should the third verse modulate to?',
      context: 'The first two verses are in D. The pipes sit best in D or G; the banjo part Chris wrote for verse two is easier in G.',
      options: [{ label: 'Stay in D', description: 'Simplest for the pipes; no new fingering for anyone.' }, { label: 'Up to G', description: 'Lifts the last verse; Chris\u2019s part fits it as written.' }, { label: 'E for the last chorus only', description: 'A late lift; needs a two-bar bridge.' }],
      agent: null, since: ago(5),
    }],
    ['ask-aether', { id: 'ak-aether', question: 'Should I batch aura redraws per frame, and what should happen to private auras?', context: LONG_CONTEXT, options: [], agent: null, since: ago(9) }],
    ['ask-back', {
      id: 'ak-back', question: 'Is the \u201cmystery buyer of the Ashbringer replica\u201d story fair game, or too close to a real guild drama?',
      context: 'The researcher subagent found the story on two realm forums. The names are in-game only, but one thread links to a real streamer.',
      options: [{ label: 'Use it, in-game names only', description: 'Keep it light; no links.' }, { label: 'Drop it', description: 'Pick the next story on the list.' }],
      agent: { id: 'agent-31c', type: 'researcher' }, since: ago(3),
    }],
    ['ask-quills', {
      id: 'ak-quills', question: 'Publish the EPUB to the staging shelf only, or to the public preview as well?',
      context: 'The build is ready. The public preview is what the beta readers see.',
      options: [{ label: 'Staging only', description: '' }, { label: 'Staging and preview', description: 'Beta readers get it tonight.' }],
      agent: null, since: ago(2),
    }],
  ]);
}

/** A permission request alongside the question on ask-quills (a subagent's, while the main agent waits). */
export function requestsFor(now) {
  return new Map([
    ['ask-quills', {
      id: 'rq-quills', tool: 'Bash', agent: { id: 'agent-9e2', type: 'builder' },
      input: { command: 'pandoc chapters/*.md -o build/quills-and-swoon.epub --metadata-file=meta.yaml', description: 'Build the EPUB' },
      suggestions: [{ index: 0, kind: 'rule', text: 'Bash(pandoc chapters/*.md:*)' }], can_always: true, questions: null, state: 'pending', since: new Date(now - 2 * MIN).toISOString(),
    }],
  ]);
}

/** About 25 reports over the day, newest last in this list (the hub sorts). */
export function reportsFor(now) {
  const at = (m) => new Date(now - m * MIN).toISOString();
  let n = 0;
  const R = (min, session_id, host, label, kind, title, summary, extra = {}) => ({
    id: 'rp-' + String(++n).padStart(3, '0'), session_id, host, label, kind, title, summary, artifacts: [], next: '', at: at(min), unread: false, ...extra,
  });
  return [
    R(560, 'lattice-lead', 'fyre', 'lattice/lead-dev', 'done', 'Nightly build passed on all three game versions', 'Retail, Classic and Classic Era builds passed lint and the 212 unit tests. Packaged zips are in dist/.', { artifacts: [{ path: 'E:\\src\\veoj\\lattice\\dist\\Lattice-2.4.0.zip', what: 'retail package' }] }),
    R(520, 'qs-author', 'pyra', 'quills-and-swoon/author', 'progress', 'Chapter 4 outline: 9 of 14 scenes drafted', 'Scenes 1 to 9 are drafted at about 1,800 words each. The market scene is longer than planned.'),
    R(495, 'songs-arranger', 'pyra', 'songs/arranger', 'progress', 'First verse arranged for banjo and pipes', 'Pipes take the melody; banjo plays the off-beat. Bars 9 to 12 still need a fill.'),
    R(470, 'back-writer', 'fyre', 'back-issues/writer', 'done', 'Horoscope page for issue 7 written', 'Twelve signs, all under 60 words, all with a realm joke.'),
    R(440, 'tintean-lead', 'pyra', 'tintean/lead-dev', 'progress', 'Roster sync: matching rule half done', 'Battle tag plus name matching works for single-realm guilds; transfers next.'),
    R(410, 'aether-tester', 'feng', 'aetherui/tester', 'done', 'Visual regression suite green', '48 screenshots compared against the baseline; no differences above 0.5%.'),
    R(380, 'ifec-reviewer', 'pyra', 'ifec/reviewer', 'done', 'Reviewed the cooldown tracker PR', 'Two small comments, both on naming. Approved otherwise.', { artifacts: [{ path: '/home/joe/src/ifec/review/pr-41.md', what: 'review notes' }] }),
    R(350, 'sparks-producer', 'feng', 'sparks-and-shrapnel/producer', 'progress', 'Sprint 14: 9 of 14 stories landed', 'The mixer and save-slot UI are at risk; localisation is on track.'),
    R(330, 'lattice-test', 'fyre', 'lattice/tester', 'done', 'Pooled aura frame tests written', '42 new cases; three found real bugs, now fixed on the branch.'),
    R(300, null, 'pyra', '', 'done', 'Weekly backup of the shared folder verified', 'Restored a random sample of 20 files to /tmp and compared checksums: all match.'),
    R(270, 'qs-editor', 'pyra', 'quills-and-swoon/editor', 'progress', 'Chapter 3 pacing pass: halfway', 'Cut about 900 words from the opening; the market scene is next.'),
    R(240, 'songs-arranger', 'pyra', 'songs/arranger', 'review', 'Reel in D, mix v3 ready to listen to', 'Pipes brought forward 2 dB, banjo panned slightly left, the second-verse fill rewritten. Listen especially to bars 33 to 40, where the pipes and the fiddle overlap.', {
      artifacts: [{ path: '/home/joe/src/songs/mixes/reel-in-d-v3.wav', what: 'the mix, 24-bit WAV' }, { path: '/home/joe/src/songs/mixes/reel-in-d-v3-notes.md', what: 'what changed since v2' }],
      next: 'If the overlap still bothers you, I can duck the fiddle there instead.', unread: true,
    }),
    R(215, 'back-editor', 'fyre', 'back-issues/editor', 'done', 'Copy-edited the horoscope page', 'Fixed 14 typos and evened out the sign lengths.'),
    R(190, 'loose-scratch', 'pyra', 'scratch', 'progress', 'Streaming combat-log reader: parses 1 GB in 41 s', 'Memory stays under 80 MB. Next: handle the new 11.1 event types.'),
    R(160, 'tintean-lead', 'pyra', 'tintean/lead-dev', 'done', 'Attendance export fixed for transferred players', 'Players who moved realm no longer appear twice in the CSV export.'),
    R(140, 'lattice-lead', 'fyre', 'lattice/lead-dev', 'progress', 'Aura tracker refactor: frames own their pools', 'Allocations per frame down 38% in the benchmark; the raid frames are next.'),
    R(120, 'back-writer', 'fyre', 'back-issues/writer', 'review', 'Chapter draft: \u201cThe Waiting Room\u201d feature, 2,400 words', 'The issue 8 lead feature is drafted: a goblin auctioneer\u2019s diary, in five entries. The fourth entry may be too long; I marked two cuts with [CUT?].', {
      artifacts: [{ path: 'E:\\src\\veoj\\back-issues\\content\\issue-08\\the-waiting-room.md', what: 'the chapter draft' }, { path: 'E:\\src\\veoj\\back-issues\\content\\issue-08\\art-brief.md', what: 'art brief for the header' }],
      next: 'Tell me which cuts to keep; then I will hand it to the editor.', unread: true,
    }),
    R(95, 'sparks-producer', 'feng', 'sparks-and-shrapnel/producer', 'done', 'Sprint 14 summary written', 'Eleven of fourteen stories landed; the mixer, save-slot UI and localisation pass carry over.', { artifacts: [{ path: '/Users/joe/src/sparks-and-shrapnel/notes/sprint-14.md', what: 'sprint summary' }] }),
    R(70, 'qs-author', 'pyra', 'quills-and-swoon/author', 'done', 'Chapter 5 opening drafted to fit either ending', '1,100 words; the letter scene works for both endings.', { artifacts: [{ path: '/home/joe/src/quills-and-swoon/chapters/05-opening.md', what: 'chapter 5 opening' }] }),
    R(48, 'aether-tester', 'feng', 'aetherui/tester', 'progress', 'Frame-time profile captured for a 40-player pull', 'Average 9.8 ms with the pooled renderer, 4.1 ms before. Profile attached.', { artifacts: [{ path: '/Users/joe/src/aetherui/profiling/raid-40-pull-3.log', what: 'profiler log' }] }),
    R(33, 'lattice-test', 'fyre', 'lattice/tester', 'blocked', 'Cannot run the Classic tests: the 1.15 client files are missing', 'The Classic test run needs the 1.15 interface files under E:\\wow\\classic\\_classic_\\Interface, and the folder is empty since the client update this morning. Retail and Classic Era tests pass.', {
      next: 'Repair the Classic client in the launcher (Options, Scan and Repair), then tell me and I will rerun.', unread: true,
    }),
    R(26, 'songs-arranger', 'pyra', 'songs/arranger', 'progress', 'Second verse: fill rewritten', 'The fill now answers the pipes instead of doubling them.'),
    R(18, 'ifec-reviewer', 'pyra', 'ifec/reviewer', 'progress', 'Looking at the cooldown tracker\u2019s update loop', 'The loop runs every frame; a 0.1 s throttle looks safe.'),
    R(12, 'ask-quills', 'pyra', 'quills-and-swoon/publisher', 'progress', 'EPUB build: 14 of 14 chapters converted', 'Images and the table of contents are in; the cover is waiting on the builder subagent.', { unread: true }),
    R(9, 'tintean-lead', 'pyra', 'tintean/lead-dev', 'done', 'Realm-transfer matching rule written, behind a setting', 'Off by default; the officer is asked when a match is ambiguous.', { unread: true }),
    R(285, 'qs-editor', 'pyra', 'quills-and-swoon/editor', 'progress', 'Market scene cut from 3,100 to 2,200 words \u202e(odd title test)', 'A title with a right-to-left override, to show that agent text cannot reorder itself.'),
  ];
}

let liveN = 0;
/** A report pushed live by /__dev/report. */
export function liveReport(now, s, kind, title) {
  liveN++;
  return {
    id: 'rp-live-' + liveN, session_id: s ? s.id : null, host: s ? s.host : 'pyra', label: s ? s.label : '', kind: kind || 'done',
    title: title || `Live report ${liveN}: the nightly build finished`, summary: 'Pushed live by the mock hub, to show a report arriving.', artifacts: [], next: '',
    at: new Date(now).toISOString(), unread: true,
  };
}

/** Questions that belong to no session the hub knows (GET /api/asks only). */
export function orphanAsksFor(now) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  return [
    { id: 'ak-orphan-1', session_id: null, host: 'feng', label: '', cwd: '/Users/joe/src/dotfiles', question: 'Replace the old zsh prompt theme, or keep both behind a switch?', context: 'This session has no Bridge hooks yet, so it is not on the map.', options: [{ label: 'Replace it', description: '' }, { label: 'Keep both', description: 'A PROMPT_THEME variable picks one.' }], agent: null, since: ago(7) },
    { id: 'ak-orphan-2', session_id: 'f3e1c0de-0000-4000-8000-000000000042', host: 'pyra', label: 'taisce/analyst', cwd: '/home/joe/src/taisce', question: 'Should the monthly rebalance run on the 1st or on the first trading day?', context: '', options: [], agent: null, since: ago(1) },
  ];
}

/** Answers stored but never picked up: one whose session still exists, one with none. */
export function undeliveredFor(now) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  return [
    { id: 'ak-old-1', host: 'pyra', session_id: 'songs-arranger', label: 'songs/arranger', question: 'Should the reel end on the pipes alone, or with the whole band for the last two bars?', answer: { text: 'Whole band for the last two bars, pipes hold the final note.', option: null }, answered_by: 'joe', answered_at: ago(50), reason: 'server_gone' },
    { id: 'ak-old-3', host: 'pyra', session_id: 'ask-quills', label: 'quills-and-swoon/publisher', question: 'Use the 2024 cover or the new one for the preview build?', answer: { text: 'The new one.', option: null }, answered_by: 'joe', answered_at: ago(40), reason: 'server_gone' },
    { id: 'ak-old-2', host: 'feng', session_id: null, label: '', question: 'Rename the dotfiles branch to main?', answer: { text: '', option: 0 }, answered_by: 'joe', answered_at: ago(80), reason: 'session_ended' },
  ];
}
