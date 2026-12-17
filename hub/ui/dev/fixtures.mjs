// Realistic fixtures for the mock hub. Shapes follow docs/CONTRACT.md 1.3-1.4 and
// docs/PHASE1.md 1.2, 1.3 and 2 exactly. Not part of the production bundle.
//
// Scenarios:
//   rich        8 projects in 3 workspaces, ~11 open sessions: 2 blocking (one a
//               question with 3 options), 2 done (one idle), working (one with 4
//               subagents), ready, stale, 2 unregistered, and one ended (hidden).
//   allclear    registry loaded; a few sessions working or ready, nothing waiting.
//   noregistry  no registry (source null); every session unregistered.
//   empty       registry loaded, no sessions at all.
//   many        14 projects, to review the densest layout.

const MIN = 60_000;

export const WORKSPACES = [
  { id: 'studio', name: 'Studio' },
  { id: 'drveoj', name: 'DrVeoj' },
  { id: 'tintean', name: 'Tinteán' },
];

export const PROJECTS = [
  { id: 'quills-and-swoon', name: 'Quills & Swoon', workspace: 'studio', colour: '#B197FC' },
  { id: 'songs', name: 'Songs', workspace: 'studio', colour: '#A3E635' },
  { id: 'sparks-and-shrapnel', name: 'Sparks & Shrapnel', workspace: 'studio', colour: '#FB7185' },
  { id: 'tintean', name: 'Tinteán', workspace: 'tintean', colour: '#38BDF8' },
  { id: 'lattice', name: 'Lattice', workspace: 'drveoj', colour: '#2DD4BF' },
  { id: 'back-issues', name: 'Back Issues', workspace: 'drveoj', colour: '#E879F9' },
  { id: 'aetherui', name: 'AetherUI', workspace: 'drveoj', colour: '#818CF8' },
  { id: 'ifec', name: 'IFEC', workspace: 'drveoj', colour: '#F472B6' },
];

const EXTRA = [
  ['seanchai', 'Seanchaí', '#C084FC'],
  ['la-nua', 'Lá Nua', '#4ADE80'],
  ['taisce', 'Taisce', '#22D3EE'],
  ['moot', 'moot.so', '#F9A8D4'],
  ['toee', 'Temple of Elemental Evil', '#94A3B8'],
  ['command-center', 'Command Center', '#60A5FA'],
];

export function registryFor(scenario, now) {
  const loaded = new Date(now - 7 * MIN).toISOString();
  if (scenario === 'noregistry') {
    return { source: null, loaded_at: null, error: null, workspaces: [], projects: [] };
  }
  let projects = PROJECTS;
  if (scenario === 'many') {
    projects = [...PROJECTS, ...EXTRA.map(([id, name, colour]) => ({ id, name, workspace: 'drveoj', colour }))];
  }
  return {
    source: 'github',
    loaded_at: loaded,
    error: scenario === 'regerror' ? 'projects[3].colour: expected #RRGGBB' : null,
    workspaces: WORKSPACES,
    projects: projects.map((p, slot) => ({ ...p, slot })),
  };
}

let seq = 0;
const uid = (s) => `${s}-${(++seq).toString(16).padStart(4, '0')}-4c1e-9b2a-${(0x5f3a00 + seq).toString(16)}`;

export function session(reg, now, o) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  const pi = reg.projects.findIndex((p) => p.id === o.pid);
  const p = pi >= 0 ? reg.projects[pi] : null;
  const ws = p ? reg.workspaces.find((w) => w.id === p.workspace) : null;
  const project = o.project ?? (o.label ? o.label.split('/')[0] : o.cwd.split(/[\\/]/).pop());
  const role = o.label && o.label.includes('/') ? o.label.slice(o.label.indexOf('/') + 1) : '';
  const blocking = o.status === 'needs_permission' || o.status === 'needs_input';
  return {
    id: o.id ?? uid(project.slice(0, 4)),
    host: o.host,
    label: o.label ?? '',
    project,
    role,
    cwd: o.cwd,
    title: o.title ?? '',
    model: 'claude-opus-4-5',
    permission_mode: 'default',
    status: o.status,
    status_since: ago(o.since ?? 3),
    detail: o.detail ?? '',
    last_prompt: o.prompt ?? '',
    idle: !!o.idle,
    subagents: o.subagents ?? 0,
    need_kind: blocking ? (o.need_kind ?? 'permission') : '',
    need_tool: blocking ? (o.need_tool ?? '') : '',
    need_agent: '',
    need_options: o.options ?? [],
    started_at: ago(o.started ?? 90),
    last_event_at: ago(o.last ?? Math.min(o.since ?? 3, 1)),
    ended_at: o.status === 'ended' ? ago(o.since ?? 3) : null,
    end_reason: o.status === 'ended' ? (o.end_reason ?? 'prompt_input_exit') : null,
    stale: !!o.stale,
    project_id: p ? p.id : null,
    project_name: p ? p.name : project,
    workspace_id: p ? p.workspace : null,
    workspace_name: ws ? ws.name : null,
    colour: p ? p.colour : null,
    slot: p ? pi : null,
  };
}

export function sessionsFor(scenario, reg, now) {
  const S = (o) => session(reg, now, o);
  if (scenario === 'empty') return [];
  if (scenario === 'allclear') {
    return [
      S({ id: 'ac-lattice-lead', pid: 'lattice', host: 'fyre', label: 'lattice/lead-dev', cwd: 'E:\\src\\veoj\\lattice', status: 'working', since: 6, prompt: 'Profile the frame-time spikes when the raid frames redraw', subagents: 2 }),
      S({ id: 'ac-songs-arr', pid: 'songs', host: 'pyra', label: 'songs/arranger', cwd: '/home/joe/src/songs', status: 'working', since: 11, prompt: 'Draft a second-verse arrangement for the reel in D' }),
      S({ id: 'ac-tintean-test', pid: 'tintean', host: 'pyra', label: 'tintean/tester', cwd: '/home/joe/src/tintean', status: 'ready', since: 2 }),
    ];
  }
  if (scenario === 'noregistry') {
    return [
      S({ id: 'nr-1', host: 'pyra', label: 'tintean/lead-dev', cwd: '/home/joe/src/tintean', status: 'needs_permission', need_tool: 'Bash', since: 3, detail: 'Bash: git push origin main', title: 'Roster sync fix' }),
      S({ id: 'nr-2', host: 'fyre', label: 'lattice/lead-dev', cwd: 'E:\\src\\veoj\\lattice', status: 'working', since: 8, prompt: 'Profile the frame-time spikes', subagents: 1 }),
      S({ id: 'nr-3', host: 'feng', label: '', cwd: '/Users/joe/src/dotfiles', status: 'done', since: 4, detail: 'Updated the zsh prompt and linked the new git config.' }),
      S({ id: 'nr-4', host: 'pyra', label: 'scratch', cwd: '/home/joe/scratch', status: 'ready', since: 1 }),
    ];
  }
  const base = [
    S({
      id: 'qs-editor', pid: 'quills-and-swoon', host: 'pyra', label: 'quills-and-swoon/editor', cwd: '/home/joe/src/quills-and-swoon',
      status: 'needs_permission', need_tool: 'Bash', since: 12, title: 'Tighten chapter 3 pacing',
      detail: 'Bash: rsync -av --delete ./drafts/ staging:/srv/quills/drafts/', prompt: 'Tighten the pacing in chapter 3 and publish the draft to staging',
    }),
    S({
      id: 'tintean-lead', pid: 'tintean', host: 'pyra', label: 'tintean/lead-dev', cwd: '/home/joe/src/tintean',
      status: 'needs_input', need_kind: 'question', need_tool: 'AskUserQuestion', since: 4, title: 'Roster sync design',
      detail: 'Should a realm transfer keep the player’s attendance history, or start a fresh record?',
      options: ['Keep history', 'Fresh record', 'Ask the officer each time'],
    }),
    S({
      id: 'sparks-producer', pid: 'sparks-and-shrapnel', host: 'feng', label: 'sparks-and-shrapnel/producer', cwd: '/Users/joe/src/sparks-and-shrapnel',
      status: 'done', since: 2, detail: 'Sprint summary is ready in notes/sprint-14.md. Eleven of fourteen stories landed; the mixer, save-slot UI and localisation pass carry over.',
    }),
    S({
      id: 'back-writer', pid: 'back-issues', host: 'fyre', label: 'back-issues/writer', cwd: 'E:\\src\\veoj\\back-issues',
      status: 'done', idle: true, since: 26, detail: 'Two gossip features drafted for issue 7 and filed under content/issue-07.',
    }),
    S({ id: 'lattice-lead', pid: 'lattice', host: 'fyre', label: 'lattice/lead-dev', cwd: 'E:\\src\\veoj\\lattice', status: 'working', since: 9, subagents: 4, prompt: 'Refactor the aura tracker so each frame owns its own pool' }),
    S({ id: 'lattice-test', pid: 'lattice', host: 'fyre', label: 'lattice/tester', cwd: 'E:\\src\\veoj\\lattice', status: 'working', since: 3, prompt: 'Write regression tests for the pooled aura frames' }),
    S({ id: 'songs-arranger', pid: 'songs', host: 'pyra', label: 'songs/arranger', cwd: '/home/joe/src/songs', status: 'working', since: 14, prompt: 'Arrange the second verse of the reel for banjo and pipes' }),
    S({ id: 'qs-author', pid: 'quills-and-swoon', host: 'pyra', label: 'quills-and-swoon/author', cwd: '/home/joe/src/quills-and-swoon', status: 'working', since: 5, prompt: 'Draft chapter 5’s opening so it fits either ending' }),
    S({ id: 'back-editor', pid: 'back-issues', host: 'fyre', label: 'back-issues/editor', cwd: 'E:\\src\\veoj\\back-issues', status: 'working', since: 7, prompt: 'Copy-edit the horoscope page' }),
    S({ id: 'aether-tester', pid: 'aetherui', host: 'feng', label: 'aetherui/tester', cwd: '/Users/joe/src/aetherui', status: 'ready', since: 1 }),
    S({ id: 'ifec-reviewer', pid: 'ifec', host: 'pyra', label: 'ifec/reviewer', cwd: '/home/joe/src/ifec', status: 'working', since: 900, last: 860, stale: true, prompt: 'Review the cooldown tracker PR' }),
    S({ id: 'loose-scratch', host: 'pyra', label: 'scratch', cwd: '/home/joe/scratch', status: 'working', since: 2, prompt: 'Try parsing the combat log with a streaming reader' }),
    S({ id: 'loose-dotfiles', host: 'feng', label: '', cwd: '/Users/joe/src/dotfiles', status: 'ready', since: 6 }),
    S({ id: 'ended-one', pid: 'songs', host: 'pyra', label: 'songs/lyricist', cwd: '/home/joe/src/songs', status: 'ended', since: 18, end_reason: 'prompt_input_exit' }),
  ];
  if (scenario === 'many') {
    base.push(
      S({ id: 'seanchai-narr', pid: 'seanchai', host: 'pyra', label: 'seanchai/narrator', cwd: '/home/joe/src/seanchai', status: 'working', since: 4, prompt: 'Score the narration pacing' }),
      S({ id: 'toee-dm', pid: 'toee', host: 'feng', label: 'toee/dungeon-master', cwd: '/Users/joe/src/toee', status: 'done', since: 9, detail: 'Hommlet session notes written up.' }),
      S({ id: 'cc-shell', pid: 'command-center', host: 'fyre', label: 'command-center/agent-shell', cwd: 'E:\\src\\agent-shell', status: 'needs_input', need_kind: 'plan', since: 1, detail: 'Plan ready for approval' }),
    );
  }
  return base;
}

export function hostsFor(scenario, now) {
  const ago = (m) => new Date(now - m * MIN).toISOString();
  if (scenario === 'empty') return [
    { host: 'feng', last_seen: ago(190), last_kind: 'ping' },
    { host: 'fyre', last_seen: ago(4), last_kind: 'ping' },
    { host: 'pyra', last_seen: ago(12), last_kind: 'event' },
  ];
  return [
    { host: 'feng', last_seen: ago(2), last_kind: 'event' },
    { host: 'fyre', last_seen: ago(1), last_kind: 'event' },
    { host: 'pyra', last_seen: ago(0.2), last_kind: 'event' },
  ];
}

/** Timeline items (oldest first) consistent with the sessions above. */
export function timelineFor(scenario, sessions, now) {
  if (scenario === 'empty') return [];
  const by = Object.fromEntries(sessions.map((s) => [s.id, s]));
  const rows = [];
  const add = (min, sid, kind, from, to, summary = '') => {
    const s = by[sid];
    if (!s) return;
    rows.push({ min, sid, kind, from, to, summary, s });
  };
  if (scenario === 'rich' || scenario === 'many' || scenario === 'regerror') {
    add(95, 'songs-arranger', 'asked', 'working', 'needs_input', 'Which key for the reel?');
    add(70, 'songs-arranger', 'working', 'needs_input', 'working', 'D major, keep the pipes in');
    add(58, 'back-writer', 'started', null, 'ready');
    add(57, 'back-writer', 'working', 'ready', 'working', 'Draft two gossip features for issue 7');
    add(52, 'qs-editor', 'asked', 'working', 'needs_permission', 'Bash: git push origin drafts');
    add(49, 'qs-editor', 'working', 'needs_permission', 'working', 'Tighten the pacing in chapter 3 and publish the draft to staging');
    add(44, 'ended-one', 'ended', 'done', 'ended', 'prompt_input_exit');
    add(40, 'lattice-lead', 'finished', 'working', 'done', 'Aura tracker benchmark: 38% fewer allocations per frame');
    add(36, 'lattice-lead', 'working', 'done', 'working', 'Refactor the aura tracker so each frame owns its own pool');
    add(26, 'back-writer', 'finished', 'working', 'done', 'Two gossip features drafted for issue 7');
    add(16, 'qs-author', 'started', null, 'ready');
    add(12, 'qs-editor', 'asked', 'working', 'needs_permission', 'Bash: rsync -av --delete ./drafts/ staging:/srv/quills/drafts/');
    add(9, 'lattice-test', 'started', null, 'ready');
    add(4, 'tintean-lead', 'asked', 'working', 'needs_input', 'Should a realm transfer keep the player’s attendance history, or start a fresh record?');
    add(2, 'sparks-producer', 'finished', 'working', 'done', 'Sprint summary is ready in notes/sprint-14.md');
    add(1, 'aether-tester', 'started', null, 'ready');
  } else if (scenario === 'allclear') {
    add(40, 'ac-songs-arr', 'started', null, 'ready');
    add(31, 'ac-lattice-lead', 'finished', 'working', 'done', 'Frame-time profile captured');
    add(28, 'ac-lattice-lead', 'working', 'done', 'working', 'Profile the frame-time spikes when the raid frames redraw');
    add(2, 'ac-tintean-test', 'started', null, 'ready');
  } else if (scenario === 'noregistry') {
    add(20, 'nr-3', 'finished', 'working', 'done', 'Updated the zsh prompt');
    add(3, 'nr-1', 'asked', 'working', 'needs_permission', 'Bash: git push origin main');
  }
  return rows.map((r, i) => itemFor(i + 1, new Date(now - r.min * MIN).toISOString(), r.kind, r.from, r.to, r.summary, r.s));
}

export function itemFor(id, ts, kind, from, to, summary, s) {
  return {
    id, ts, kind, from_status: from, to_status: to, summary: String(summary ?? '').slice(0, 140),
    session_id: s.id, host: s.host, project: s.project, role: s.role,
    project_id: s.project_id, project_name: s.project_name ?? '', colour: s.colour,
  };
}
