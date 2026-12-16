// Phase 1.3 fixtures for the mock hub: which sessions have a terminal or a transcript,
// the host agents, a canned transcript (docs/PHASE1.md 11.4) and a pretend terminal.
// Not part of the production bundle.

/** Hosts with an agent in the mock (fyre follows in 1.4, so it has none). */
export const AGENT_HOSTS = { pyra: '0.1.0', feng: '0.1.0' };

/**
 * Per session id: [terminal, transcript]. Sessions not listed have neither and must look
 * exactly as in 1.2. Only hosts with an agent can have either.
 */
const CAPS = {
  'qs-editor': [true, true],
  'tintean-lead': [true, true],
  'sparks-producer': [false, true], // not in tmux: transcript only
  'songs-arranger': [true, true],
  'qs-author': [true, false], // terminal only
  'aether-tester': [true, true],
  'ifec-reviewer': [false, true],
  'loose-scratch': [true, true],
  'nr-1': [true, true],
  'ac-songs-arr': [true, true],
  'ac-tintean-test': [true, true],
};

/** The 1.3 fields for a session, given whether its host's agent is connected. */
export function termFields(s, agentUp) {
  const c = CAPS[s.id];
  const up = agentUp && AGENT_HOSTS[s.host] !== undefined;
  return {
    terminal: up && c && c[0] && s.label ? { host: s.host, tmux: s.label } : null,
    transcript: !!(up && c && c[1]),
  };
}

export function agentFor(host, agentUp, sinceIso) {
  if (AGENT_HOSTS[host] === undefined) return undefined;
  const base = { connected: agentUp, since: sinceIso, version: AGENT_HOSTS[host], node: 'v26.15.0', tmux: '3.5a', claude: '2.4.1', caps: ['inventory', 'transcripts', 'terminals', 'keys'] };
  // 1.4 (PHASE1.md 16): pyra's own Node is below the floor; feng's agent is embedded in
  // Electron (agent-shell style) and its terminals are the shell's own, not tmux.
  if (host === 'pyra') return { ...base, node: 'v24.11.1', terminal_kind: 'tmux', node_ok: false };
  if (host === 'feng') return { ...base, version: '0.2.0', node: '24.9.0', system_node: '26.15.0', runtime: { name: 'Electron', version: '45.7.0' }, terminal_kind: 'shell', tmux: null, node_ok: true };
  return base;
}

// ---- transcript -----------------------------------------------------------------

const LONG_ANSWER = [
  'I looked at how the roster sync handles a realm transfer today. When a character moves realm, the sync sees a new GUID, so it creates a new member row and the old one is marked as left after 14 days. Attendance is keyed on the member row, so the history stays with the old row and the transferred player starts from zero.',
  '',
  'There are two reasonable designs:',
  '',
  '1. Keep the history: match the transfer by battle tag and character name within a 48-hour window, then re-point the old attendance rows at the new member. This needs the officer to confirm when the match is ambiguous (two alts with the same name on different realms).',
  '2. Start fresh: keep today’s behaviour, but show the old record read-only on the new member’s page, so the officer can still see it when deciding loot priority.',
  '',
  'Option 1 is closer to what the officers asked for in the Discord thread, but it touches the loot priority calculation, which reads attendance for the last 8 weeks. Option 2 is a smaller change and cannot corrupt existing data.',
  '',
  'I would lean towards option 1 with the confirmation step, because a raid team that transfers together would otherwise lose two months of history at once, and that is exactly when attendance matters most for the new loot rules.',
].join('\n');

const LONG_RESULT = Array.from({ length: 24 }, (_, k) => `  ✓ roster sync ${k < 12 ? 'keeps' : 'rebuilds'} attendance for case ${k + 1} (${3 + (k % 5)} ms)`).join('\n') + '\n\n Test Files  3 passed (3)\n      Tests  38 passed (38)';

function script(s) {
  const goal = s.last_prompt || s.title || 'Have a look at the open issues';
  return [
    ['user', 'text', '', goal],
    ['assistant', 'text', '', 'I’ll start by reading the code involved, then run the tests before changing anything.'],
    ['assistant', 'tool_use', 'Read', 'src/roster/sync.ts'],
    ['tool', 'tool_result', 'Read', 'export async function syncRoster(guild: Guild, members: Member[]) {\n  const known = await db.members.byGuild(guild.id);\n  … (214 lines)'],
    ['assistant', 'tool_use', 'Grep', 'attendance.*member_id'],
    ['tool', 'tool_result', 'Grep', 'src/attendance/store.ts:41\nsrc/loot/priority.ts:88\nsrc/roster/sync.ts:132'],
    ['assistant', 'text', '', LONG_ANSWER],
    ['assistant', 'tool_use', 'Bash', 'npm test -- roster'],
    ['tool', 'tool_result', 'Bash', LONG_RESULT],
    ['user', 'text', '', 'Keep history, but ask the officer when the match is ambiguous. And print <b>this</b> <img src=x onerror=alert(1)> exactly as typed.'],
    ['assistant', 'text', '', 'Understood. I will render that text as text: <b>this</b> <img src=x onerror=alert(1)>. Next I’ll write the matching rule.'],
    ['assistant', 'tool_use', 'Edit', 'src/roster/transfer.ts'],
    ['tool', 'tool_result', 'Edit', 'The file src/roster/transfer.ts has been updated.'],
    ['system', 'text', '', 'Context compacted.'],
    ['assistant', 'other', '', ''],
  ];
}

/** About 430 items over line numbers 1..~520 (some lines give nothing: thinking, images). */
export function transcriptFor(s, now, n = 430) {
  const lines = script(s);
  const out = [];
  let line = 1;
  let t = now - n * 20_000;
  for (let k = 0; k < n; k++) {
    if (k % 6 === 5) line++; // a dropped line (thinking only)
    const [role, kind, tool, text] = lines[k % lines.length];
    const cap = kind === 'tool_result' ? 1500 : 4000;
    out.push({ i: line, ts: new Date(t).toISOString(), role, kind, tool: tool || null, text: text.slice(0, cap), truncated: k % 97 === 50 });
    line++;
    t += 20_000;
  }
  return out;
}

let addSeq = 0;
/** One more item, as the session goes on. */
export function nextItem(items, now) {
  const last = items.length ? items[items.length - 1].i : 0;
  addSeq++;
  const pick = [
    ['assistant', 'tool_use', 'Bash', 'npm test -- transfer'],
    ['tool', 'tool_result', 'Bash', `✓ ${30 + addSeq} passed`],
    ['assistant', 'text', '', `Step ${addSeq}: the transfer match now covers renamed characters as well.`],
  ][addSeq % 3];
  return { i: last + 1, ts: new Date(now).toISOString(), role: pick[0], kind: pick[1], tool: pick[2] || null, text: pick[3], truncated: false };
}

/**
 * Paging as the agent does it (agent/src/transcript.ts readTranscript):
 *   neither         : the newest `limit` items
 *   after=<i>       : items with i > after, oldest first
 *   before=<i>      : the newest `limit` items with i < before
 * `next` is the last line covered (pass as `after`), `more` says whether lines follow it,
 * `first` is the first line covered (pass as `before`). The hub in 1.3 relays only
 * found/items/next and drops `before` (see docs/OPEN-QUESTIONS.md, phase 1.3 ui); set
 * HUB_LIKE=1 in the mock hub's environment to answer exactly like that.
 */
export function page(items, q, hubLike = false) {
  const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 200));
  let got;
  const lastLine = items.length ? items[items.length - 1].i : null;
  if (q.has('after')) {
    const after = Number(q.get('after'));
    got = items.filter((x) => x.i > after).slice(0, limit);
  } else if (q.has('before') && !hubLike) {
    const before = Number(q.get('before'));
    got = items.filter((x) => x.i < before).slice(-limit);
  } else {
    got = items.slice(-limit);
  }
  const next = got.length ? got[got.length - 1].i : q.has('after') ? Number(q.get('after')) : lastLine;
  const res = { found: true, items: got, next };
  if (hubLike) return res;
  return { ...res, more: lastLine !== null && next !== null && lastLine > next, first: got.length ? (got[0].i <= items[0].i ? 1 : got[0].i) : null };
}

// ---- terminal -----------------------------------------------------------------------

const E = '\x1b[';
const rgb = (r, g, b) => `${E}38;2;${r};${g};${b}m`;
const R = `${E}0m`;

/** A coloured, Claude-Code-like screen; lines end in a bare LF, as capture-pane gives them. */
export function snapshotFor(s, cols) {
  const w = Math.max(40, Math.min(cols, 110));
  const bar = '─'.repeat(w - 2);
  const L = [
    `${rgb(217, 119, 87)}╭${bar}╮${R}`,
    `${rgb(217, 119, 87)}│${R} ${rgb(217, 119, 87)}✻${R} ${E}1mWelcome to Claude Code${R}${' '.repeat(Math.max(0, w - 27))}${rgb(217, 119, 87)}│${R}`,
    `${rgb(217, 119, 87)}│${R}   ${E}2mcwd: ${s.cwd}${R}${' '.repeat(Math.max(0, w - 10 - s.cwd.length))}${rgb(217, 119, 87)}│${R}`,
    `${rgb(217, 119, 87)}╰${bar}╯${R}`,
    '',
    `${E}2m>${R} ${s.last_prompt || s.title || 'Have a look at the open issues'}`,
    '',
    `${E}32m⏺${R} ${E}1mRead${R}(src/roster/sync.ts)`,
    `  ${E}2m⎿  Read 214 lines${R}`,
    '',
    `${E}32m⏺${R} ${E}1mBash${R}(npm test -- roster)`,
    `  ${E}2m⎿${R}  ${E}32m✓ 38 passed${R}  ${E}2m·${R}  ${E}31m✗ 0 failed${R}  ${E}38;5;214m▲ 2 skipped${R}`,
    '',
    `${E}32m⏺${R} The matching rule is in ${E}36msrc/roster/transfer.ts${R}. ${E}3mitalic${R}, ${E}4munderlined${R}, ${E}7minverse${R}.`,
    '',
  ];
  return L.join('\n') + '\n';
}

export function tickLine(n) {
  const t = new Date();
  const hh = [t.getHours(), t.getMinutes(), t.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
  const kinds = [
    `${E}36m⏺${R} Working… ${E}2m(${(n * 137) % 9000} tokens · esc to interrupt)${R}`,
    `${E}32m⏺${R} ${E}1mBash${R}(npm test -- transfer) ${E}2m⎿${R} ${E}32m✓ ${30 + (n % 9)} passed${R}`,
    `${E}35m⏺${R} ${E}1mEdit${R}(src/roster/transfer.ts) ${E}2m+${n % 7} -${n % 3}${R}`,
  ];
  return `${E}2m${hh}${R}  ${kinds[n % kinds.length]}\r\n`;
}
