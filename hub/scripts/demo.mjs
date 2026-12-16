#!/usr/bin/env node
// Posts a realistic scenario to a running hub so the screens can be reviewed.
// Usage: npm run demo -- http://localhost:8700 [token]   (or BRIDGE_TOKEN in env)
// Start the hub with BRIDGE_ALLOW_BACKDATE=1 and REGISTRY_FILE=scripts/demo-registry.yaml
// for varied ages, a timeline spread over the last hour, and registered projects.
const base = (process.argv[2] || process.env.HUB_URL || 'http://localhost:8700').replace(/\/+$/, '');
const token = process.argv[3] || process.env.BRIDGE_TOKEN || '';

const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
const MODEL = 'claude-opus-4-5';

// Every step is [minutes ago, session, hook event, extra fields]. They are sent oldest first so
// that the hub's timeline order matches the event times. The hub honours the event time only
// with BRIDGE_ALLOW_BACKDATE=1; without it every age is about zero.
const steps = [];

function session(id, host, label, cwd, title) {
  const s = { id, host, label, cwd, title };
  s.at = (m, event, extra = {}) => steps.push([m, s, event, extra]);
  s.start = (m) => s.at(m, 'SessionStart', { source: 'startup', model: MODEL, session_title: title });
  s.prompt = (m, p) => s.at(m, 'UserPromptSubmit', { prompt: p, session_title: title });
  s.tool = (m, tool_name, extra = {}) => s.at(m, 'PostToolUse', { tool_name, ...extra });
  s.stop = (m, text) => s.at(m, 'Stop', { last_assistant_message: text, background_tasks: [] });
  s.permission = (m, tool_name, tool_input) => s.at(m, 'PermissionRequest', { tool_name, tool_input });
  s.ask = (m, questions) => s.at(m, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions } });
  s.end = (m, reason = 'prompt_input_exit') => s.at(m, 'SessionEnd', { reason });
  return s;
}

// 1. fyre, label and path both match: working, answered a permission, now blocked on another.
{
  const s = session('demo-qs-editor', 'fyre', 'quills-and-swoon/editor', 'E:\\src\\veoj\\quills-and-swoon', 'Tighten chapter 3 pacing');
  s.start(58);
  s.prompt(57, 'Draft revision notes for chapter 2');
  s.tool(52, 'Read');
  s.stop(49, 'Revision notes for chapter 2 are in notes/ch2-revision.md: six cuts, two moved scenes, one new transition.');
  s.prompt(46, 'Tighten the pacing in chapter 3 and publish the draft to the staging bucket');
  s.tool(40, 'Read');
  s.permission(33, 'Bash', { command: 'git commit -am "ch3: tighten pacing"', description: 'Commit the edits' });
  s.tool(31, 'Bash');
  s.tool(14, 'Edit');
  s.permission(12, 'Bash', { command: 'rsync -av --delete ./drafts/ staging:/srv/quills/drafts/', description: 'Sync drafts to staging' });
}

// 2. pyra, label and path both match: asked, answered, finished, asked again (three options).
{
  const s = session('demo-tintean-lead', 'pyra', 'tintean/lead-dev', '/home/joe/src/tintean', 'Roster sync design');
  s.start(55);
  s.prompt(54, 'Design how the roster sync should handle players who change realm');
  s.ask(43, [{
    question: 'Should the sync poll the guild roster, or listen for the addon\u2019s export?',
    header: 'Sync source',
    options: [{ label: 'Poll the roster', description: 'Simple, a little stale' }, { label: 'Addon export', description: 'Exact, needs the addon' }],
    multiSelect: false,
  }]);
  s.at(41, 'PostToolUse', { tool_name: 'AskUserQuestion' });
  s.stop(22, 'Sketched the sync as a nightly job with a diff step. Open point: what a realm transfer does to attendance history.');
  s.prompt(19, 'Go on: settle the realm transfer question and update the design note');
  s.tool(9, 'Read');
  s.ask(4, [{
    question: 'Should a realm transfer keep the player\u2019s attendance history, or start a fresh record?',
    header: 'Realm moves',
    options: [
      { label: 'Keep history', description: 'Merge into one record' },
      { label: 'Fresh record', description: 'Archive the old one' },
      { label: 'Ask the officer', description: 'Flag it for a human decision each time' },
    ],
    multiSelect: false,
  }]);
}

// 3. fyre, label match: finished.
{
  const s = session('demo-sparks-producer', 'fyre', 'sparks-and-shrapnel/producer', 'E:\\src\\sparks-and-shrapnel', 'Sprint summary');
  s.start(60);
  s.prompt(59, 'Summarise this sprint for the Friday call');
  s.tool(5, 'Read');
  s.stop(2, 'Sprint summary is ready in notes/sprint-14.md. Eleven of fourteen stories landed; the three carried over are the audio mixer, the save-slot UI and the localisation pass. Risks: the mixer depends on the middleware licence arriving on Thursday.');
}

// 4. feng, label match: finished and idle.
{
  const s = session('demo-back-issues-writer', 'feng', 'back-issues/writer', '/Users/joe/src/back-issues', 'Issue 7 gossip column');
  s.start(59);
  s.prompt(58, 'Draft the gossip column for issue 7, keep it sly but kind');
  s.stop(31, 'Draft of the issue 7 column is in drafts/issue-07-gossip.md (640 words). I leaned on the lost-and-found rumour; say if you want a different lead item.');
  s.at(30, 'Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
}

// 5. pyra, label and path both match: working with subagents.
{
  const s = session('demo-lattice-tester', 'pyra', 'lattice/tester', '/home/joe/src/lattice', 'Run the full regression sweep');
  s.start(50);
  s.prompt(49, 'Run the full regression sweep across the grid renderer and report flaky tests');
  s.permission(36, 'Bash', { command: 'npm run test:grid -- --repeat 20' });
  s.tool(35, 'Bash');
  s.at(25, 'SubagentStart', { agent_id: 'sub-1', agent_type: 'general-purpose' });
  s.at(25, 'SubagentStart', { agent_id: 'sub-2', agent_type: 'general-purpose' });
  s.tool(1, 'Bash', { agent_id: 'sub-1', agent_type: 'general-purpose' });
}

// 6. fyre, NO label: resolved by path alone (a Windows path in another case).
{
  const s = session('demo-unlabelled', 'fyre', '', 'e:\\src\\veoj\\Lattice', 'Fix tooltip anchoring');
  s.start(9);
  s.prompt(8, 'Fix the tooltip anchoring on the minimap, it drifts at 150% scale');
  s.tool(1, 'Edit');
}

// 7. feng, label match: ended.
{
  const s = session('demo-sparks-designer', 'feng', 'sparks-and-shrapnel/designer', '/Users/joe/src/sparks-and-shrapnel', 'Palette tweaks');
  s.start(20);
  s.prompt(19, 'Try three warmer palette options for the title screen');
  s.stop(6, 'Three options saved under art/palettes.');
  s.end(3);
}

// 8. pyra, label only: the cwd is a scratch checkout outside every registered path.
{
  const s = session('demo-addon-ui', 'pyra', 'tintean-addon/ui', '/tmp/addon-scratch', 'Options panel layout');
  s.start(27);
  s.prompt(26, 'Lay out the addon options panel with the new tabs');
  s.permission(17, 'Bash', { command: 'npm run lint -- --fix' });
  s.tool(16, 'Bash');
  s.tool(2, 'Write');
}

// 9. feng, unregistered: neither the label nor the path is in the registry.
{
  const s = session('demo-unregistered', 'feng', 'scratch/explorer', '/Users/joe/tmp/scratch', 'Poke at the Lua API');
  s.start(24);
  s.prompt(23, 'Poke at the Lua API and list what the tooltip hooks give us');
  s.stop(6, 'Listed 14 tooltip hooks in scratch/hooks.md; only three fire for item links.');
}

async function send(at, s, hook_event_name, extra) {
  const headers = { 'Content-Type': 'application/json', 'X-Bridge-Host': s.host, 'X-Bridge-Time': ago(at) };
  if (s.label) headers['X-Bridge-Label'] = s.label;
  if (token) headers.Authorization = `Bearer ${token}`;
  const body = {
    session_id: s.id,
    transcript_path: `/tmp/${s.id}.jsonl`,
    cwd: s.cwd,
    permission_mode: 'default',
    hook_event_name,
    ...extra,
  };
  const r = await fetch(`${base}/hooks/claude`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (r.status !== 200) throw new Error(`${hook_event_name} for ${s.id}: HTTP ${r.status}`);
}

async function main() {
  // Oldest first (a stable sort keeps the order of events sent for the same minute).
  const ordered = steps.map((st, i) => [st, i]).sort((a, b) => b[0][0] - a[0][0] || a[1] - b[1]).map(([st]) => st);
  for (const [m, s, event, extra] of ordered) await send(m, s, event, extra);

  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  const all = await (await fetch(`${base}/api/sessions`, { headers: auth })).json().catch(() => null);
  const mine = (all ? all.sessions : []).filter((x) => x.id.startsWith('demo-'));
  const n = (f) => mine.filter(f).length;
  const blocking = n((x) => x.status === 'needs_permission' || x.status === 'needs_input');
  console.log(
    `posted demo scenario to ${base}: blocking=${blocking} yourTurn=${n((x) => x.status === 'done')} ` +
      `(idle ${n((x) => x.status === 'done' && x.idle)}) working=${n((x) => x.status === 'working')} ended=${n((x) => x.status === 'ended')}`,
  );
  const reg = mine.filter((x) => x.project_id);
  console.log(
    `projects: ${reg.length} registered (${[...new Set(reg.map((x) => x.project_id))].join(', ') || 'none'}), ` +
      `${mine.length - reg.length} unregistered` +
      (reg.length === 0 ? ' (start the hub with REGISTRY_FILE=scripts/demo-registry.yaml to see projects)' : ''),
  );
  const tl = await (await fetch(`${base}/api/timeline?limit=200`, { headers: auth })).json().catch(() => null);
  if (tl) console.log(`timeline: ${tl.items.length} transitions in the last hour or so`);
}

main().catch((e) => {
  console.error(`demo failed: ${e.message}`);
  process.exit(1);
});
