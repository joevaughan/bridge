#!/usr/bin/env node
// Posts a realistic scenario to a running hub so the page can be reviewed.
// Usage: npm run demo -- http://localhost:8700 [token]   (or BRIDGE_TOKEN in env)
const base = (process.argv[2] || process.env.HUB_URL || 'http://localhost:8700').replace(/\/+$/, '');
const token = process.argv[3] || process.env.BRIDGE_TOKEN || '';

// Minutes ago used as the event time. Honoured by the hub only with BRIDGE_ALLOW_BACKDATE=1.
let clock = 0;
const ago = (m) => new Date(Date.now() - m * 60000).toISOString();

async function send(host, label, session_id, hook_event_name, extra = {}, cwd) {
  const headers = { 'Content-Type': 'application/json', 'X-Bridge-Host': host };
  if (label) headers['X-Bridge-Label'] = label;
  headers['X-Bridge-Time'] = ago(clock);
  if (token) headers.Authorization = `Bearer ${token}`;
  const body = {
    session_id,
    transcript_path: `/tmp/${session_id}.jsonl`,
    cwd,
    permission_mode: 'default',
    hook_event_name,
    ...extra,
  };
  const r = await fetch(`${base}/hooks/claude`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (r.status !== 200) throw new Error(`${hook_event_name} for ${session_id}: HTTP ${r.status}`);
}

const MODEL = 'claude-opus-4-5';
const start = (h, l, id, cwd, title) =>
  send(h, l, id, 'SessionStart', { source: 'startup', model: MODEL, session_title: title }, cwd);
const prompt = (h, l, id, cwd, p, title) =>
  send(h, l, id, 'UserPromptSubmit', { prompt: p, session_title: title }, cwd);

async function main() {
  // 1. fyre: Bash permission (blocking)
  {
    const [h, l, id, cwd] = ['fyre', 'quills-and-swoon/editor', 'demo-qs-editor', 'E:\\src\\quills-and-swoon'];
    clock = 45;
    await start(h, l, id, cwd, 'Tighten chapter 3 pacing');
    await prompt(h, l, id, cwd, 'Tighten the pacing in chapter 3 and publish the draft to the staging bucket', 'Tighten chapter 3 pacing');
    clock = 14;
    await send(h, l, id, 'PostToolUse', { tool_name: 'Read' }, cwd);
    clock = 12;
    await send(h, l, id, 'PermissionRequest', {
      tool_name: 'Bash',
      tool_input: { command: 'rsync -av --delete ./drafts/ staging:/srv/quills/drafts/', description: 'Sync drafts to staging' },
    }, cwd);
  }
  // 2. pyra: AskUserQuestion (blocking)
  {
    const [h, l, id, cwd] = ['pyra', 'tintean/lead-dev', 'demo-tintean-lead', '/home/joe/src/tintean'];
    clock = 30;
    await start(h, l, id, cwd, 'Roster sync design');
    await prompt(h, l, id, cwd, 'Design how the roster sync should handle players who change realm', 'Roster sync design');
    clock = 4;
    await send(h, l, id, 'PreToolUse', {
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [{
          question: 'Should a realm transfer keep the player\u2019s attendance history, or start a fresh record?',
          header: 'Realm moves',
          options: [{ label: 'Keep history', description: 'Merge into one record' }, { label: 'Fresh record', description: 'Archive the old one' }],
          multiSelect: false,
        }],
      },
    }, cwd);
  }
  // 3. fyre: finished (your turn)
  {
    const [h, l, id, cwd] = ['fyre', 'sparks-and-shrapnel/producer', 'demo-sparks-producer', 'E:\\src\\sparks-and-shrapnel'];
    clock = 60;
    await start(h, l, id, cwd, 'Sprint summary');
    await prompt(h, l, id, cwd, 'Summarise this sprint for the Friday call', 'Sprint summary');
    clock = 5;
    await send(h, l, id, 'PostToolUse', { tool_name: 'Read' }, cwd);
    clock = 2;
    await send(h, l, id, 'Stop', {
      last_assistant_message: 'Sprint summary is ready in notes/sprint-14.md. Eleven of fourteen stories landed; the three carried over are the audio mixer, the save-slot UI and the localisation pass. Risks: the mixer depends on the middleware licence arriving on Thursday.',
      background_tasks: [],
    }, cwd);
  }
  // 4. feng: finished and idle (your turn, idle)
  {
    const [h, l, id, cwd] = ['feng', 'back-issues/writer', 'demo-back-issues-writer', '/Users/joe/src/back-issues'];
    clock = 90;
    await start(h, l, id, cwd, 'Issue 7 gossip column');
    await prompt(h, l, id, cwd, 'Draft the gossip column for issue 7, keep it sly but kind', 'Issue 7 gossip column');
    clock = 31;
    await send(h, l, id, 'Stop', {
      last_assistant_message: 'Draft of the issue 7 column is in drafts/issue-07-gossip.md (640 words). I leaned on the lost-and-found rumour; say if you want a different lead item.',
    }, cwd);
    clock = 30;
    await send(h, l, id, 'Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }, cwd);
  }
  // 5. pyra: working with subagents
  {
    const [h, l, id, cwd] = ['pyra', 'lattice/tester', 'demo-lattice-tester', '/home/joe/src/lattice'];
    clock = 50;
    await start(h, l, id, cwd, 'Run the full regression sweep');
    await prompt(h, l, id, cwd, 'Run the full regression sweep across the grid renderer and report flaky tests', 'Run the full regression sweep');
    clock = 25;
    await send(h, l, id, 'SubagentStart', { agent_id: 'sub-1', agent_type: 'general-purpose' }, cwd);
    await send(h, l, id, 'SubagentStart', { agent_id: 'sub-2', agent_type: 'general-purpose' }, cwd);
    clock = 1;
    await send(h, l, id, 'PostToolUse', { tool_name: 'Bash', agent_id: 'sub-1', agent_type: 'general-purpose' }, cwd);
  }
  // 6. fyre: no label, project from Windows cwd (working)
  {
    const [h, id, cwd] = ['fyre', 'demo-unlabelled', 'E:\\src\\veoj\\Lattice'];
    clock = 9;
    await start(h, '', id, cwd, 'Fix tooltip anchoring');
    await prompt(h, '', id, cwd, 'Fix the tooltip anchoring on the minimap, it drifts at 150% scale', 'Fix tooltip anchoring');
    clock = 1;
    await send(h, '', id, 'PostToolUse', { tool_name: 'Edit' }, cwd);
  }
  // 7. feng: ended
  {
    const [h, l, id, cwd] = ['feng', 'sparks-and-shrapnel/designer', 'demo-sparks-designer', '/Users/joe/src/sparks-and-shrapnel'];
    clock = 20;
    await start(h, l, id, cwd, 'Palette tweaks');
    await prompt(h, l, id, cwd, 'Try three warmer palette options for the title screen', 'Palette tweaks');
    clock = 6;
    await send(h, l, id, 'Stop', { last_assistant_message: 'Three options saved under art/palettes.' }, cwd);
    clock = 3;
    await send(h, l, id, 'SessionEnd', { reason: 'prompt_input_exit' }, cwd);
  }

  const all = await (await fetch(`${base}/api/sessions`)).json().catch(() => null);
  const mine = (all ? all.sessions : []).filter((x) => x.id.startsWith('demo-'));
  const n = (f) => mine.filter(f).length;
  const blocking = n((x) => x.status === 'needs_permission' || x.status === 'needs_input');
  console.log(
    `posted demo scenario to ${base}: blocking=${blocking} yourTurn=${n((x) => x.status === 'done')} ` +
      `(idle ${n((x) => x.status === 'done' && x.idle)}) working=${n((x) => x.status === 'working')} ended=${n((x) => x.status === 'ended')}`,
  );
}

main().catch((e) => {
  console.error(`demo failed: ${e.message}`);
  process.exit(1);
});
