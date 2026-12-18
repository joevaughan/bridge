#!/usr/bin/env node
// A fake host agent for development (docs/PHASE1.md section 11.6), so the
// screen's terminal and transcript drawers can be exercised without tmux. It is
// the fake agent the tests use (src/fake-agent.ts), so build first: `npm run build`.
//
// It connects to a hub with a host token, reports a made-up inventory (one tmux
// session per --tmux name, each with a Claude process in it), serves a canned
// transcript for every session id given with --session, and runs pretend
// terminals: the snapshot is one line, input is echoed back (keys mode only),
// and a `tick <n>` line is printed every --tick-ms. It reconnects when the hub
// goes away. Nothing on this machine is read or run.
//
//   BRIDGE_AGENT_TOKEN=<pyra's token> node scripts/fake-agent.mjs \
//     [--hub http://localhost:8700] [--host pyra] [--tmux demo,lattice/dev] \
//     [--cwd /home/dev/demo] [--session <bridge session id>,...] [--tick-ms 1000] \
//     [--refuse-keys] [--token-file ~/.bridge-token]
//
// The hub must list the host in BRIDGE_HOST_TOKENS. Give a --tmux name equal to a
// session's label (X-Bridge-Label) to see the Terminal button on that card.
//
// 2.3 (docs/PHASE2.md sections 13 and 14): --launch and --steer advertise those
// caps (with --roots, --modes and --default-mode for hello's `launch`). Launches
// answer as the real agent would, then --launch-behavior run|trust|fail|silent
// (--launch-fail-code, --launch-delay-ms); a launched session posts its
// SessionStart (with its pane) to the hub, so its card can be steered.
// --steer-session <session id>:<pane> posts a SessionStart in that pane (idle) so a
// card exists to steer. Steering ops answer from each pane's pretend state, which
// you change on stdin:   pane %7 working | pane %7 idle plan | pane %7 idle default some-typed-text
// (states: idle working permission question trust bypass exit_dialog overlay unknown).
// --op-delay-ms slows steering answers (to see "busy"); --mode-stuck makes mode
// changes fail with mode_not_set.
//
// fyre (Windows, psmux): --platform win32 says so in hello; then the defaults are
// Windows-looking (roots E:\src,C:\Users\joev.8TY20; folder E:\src\demo; folder
// names with spaces and & ; $ ( ) # '), the socket is psmux's made-up
// /tmp/psmux-38308/bridgeprobe, and hook events also carry tmux_session (psmux pane
// ids are not unique). --socket and --dirs override; --roots and --cwd as before.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'fake-agent.js');
if (!fs.existsSync(built)) {
  console.error('dist/fake-agent.js is missing: run `npm run build` first.');
  process.exit(1);
}
const { FakeAgent, DEFAULT_TRANSCRIPT, FAKE_SOCKET } = createRequire(import.meta.url)(built);
/** Pane states set on stdin (kept across reconnections). */
const panes = new Map();

const { values } = parseArgs({
  options: {
    hub: { type: 'string', default: 'http://localhost:8700' },
    host: { type: 'string', default: 'pyra' },
    tmux: { type: 'string', default: 'demo' },
    cwd: { type: 'string', default: '/home/dev/demo' },
    session: { type: 'string', default: '' },
    'tick-ms': { type: 'string', default: '1000' },
    'refuse-keys': { type: 'boolean', default: false },
    'token-file': { type: 'string', default: '' },
    launch: { type: 'boolean', default: false },
    steer: { type: 'boolean', default: false },
    roots: { type: 'string', default: '/' },
    modes: { type: 'string', default: 'default,acceptEdits,plan,auto' },
    'default-mode': { type: 'string', default: 'default' },
    'launch-behavior': { type: 'string', default: 'run' },
    'launch-fail-code': { type: 'string', default: 'exited' },
    'launch-delay-ms': { type: 'string', default: '1500' },
    'op-delay-ms': { type: 'string', default: '0' },
    'mode-stuck': { type: 'boolean', default: false },
    'steer-session': { type: 'string', default: '' },
    platform: { type: 'string', default: '' },
    socket: { type: 'string', default: '' },
    dirs: { type: 'string', default: '' },
  },
});
const split = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
const win = values.platform === 'win32';
if (win) {
  // Windows-looking defaults, unless given.
  if (values.roots === '/') values.roots = 'E:\\src,C:\\Users\\joev.8TY20';
  if (values.cwd === '/home/dev/demo') values.cwd = 'E:\\src\\demo';
}
const socket = values.socket || (win ? '/tmp/psmux-38308/bridgeprobe' : FAKE_SOCKET);
const dirs = values.dirs ? split(values.dirs) : win ? ['My Projects', 'quills-and-swoon', 'a&b', "joe's stuff", 'x (1)', '#scratch'] : undefined;
if (!['run', 'trust', 'fail', 'silent'].includes(values['launch-behavior'])) {
  console.error('--launch-behavior must be run, trust, fail or silent');
  process.exit(1);
}
const caps = ['inventory', 'transcripts', 'terminals', 'keys', ...(values.launch ? ['launch'] : []), ...(values.steer ? ['steer'] : [])];

let token = process.env.BRIDGE_AGENT_TOKEN ?? '';
if (values['token-file']) {
  const f = values['token-file'].replace(/^~(?=$|\/)/, os.homedir());
  token = fs.readFileSync(f, 'utf8').trim();
}
if (!token) {
  console.error('Give the host token in BRIDGE_AGENT_TOKEN or with --token-file.');
  process.exit(1);
}
const tickMs = Number(values['tick-ms']);
if (!Number.isInteger(tickMs) || tickMs < 0) {
  console.error('--tick-ms must be a whole number of milliseconds (0 = no ticks)');
  process.exit(1);
}
const names = values.tmux.split(',').map((s) => s.trim()).filter(Boolean);
const tmux = names.map((name, i) => ({ name, cwd: names.length === 1 ? values.cwd : `${values.cwd}/${i}`, claude: true }));
const transcripts = {};
for (const id of values.session.split(',').map((s) => s.trim()).filter(Boolean)) transcripts[id] = DEFAULT_TRANSCRIPT;

const log = (l) => console.error(l);
let agent = null;
let stopping = false;
const delays = [1000, 2000, 5000, 10000];
let attempt = 0;

async function connect() {
  while (!stopping) {
    try {
      agent = await FakeAgent.connect({
        url: values.hub,
        host: values.host,
        token,
        tmux,
        transcripts,
        tickMs,
        refuseKeys: values['refuse-keys'],
        log,
        caps,
        launch: { modes: split(values.modes), default_mode: values['default-mode'], roots: split(values.roots) },
        launchBehavior: values['launch-behavior'],
        launchFailCode: values['launch-fail-code'],
        launchDelayMs: Number(values['launch-delay-ms']),
        opDelayMs: Number(values['op-delay-ms']) || 0,
        modeSticks: !values['mode-stuck'],
        hookEvents: true,
        ...(values.platform ? { platform: values.platform } : {}),
        socket,
        sendSessionName: win,
        ...(dirs ? { dirs } : {}),
      });
      // Pane states survive a reconnection.
      for (const [k, v] of panes) agent.setPane(k, v);
      if (values['steer-session']) {
        const [sid, pane] = values['steer-session'].split(':');
        if (!panes.has(pane)) agent.setPane(pane, { state: 'idle', mode: 'default', input: '' });
        const r = await fetch(values.hub.replace(/\/+$/, '') + '/hooks/claude', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'X-Bridge-Host': values.host, 'X-Bridge-Label': 'demo', 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: sid, hook_event_name: 'SessionStart', cwd: values.cwd, tmux_pane: pane, tmux_socket: socket, ...(win ? { tmux_session: 'demo' } : {}) }),
        });
        log(`fake-agent: session ${sid} in pane ${pane} reported (${r.status})`);
      }
      attempt = 0;
      log(`fake-agent: connected to ${values.hub} as ${values.host} (pid ${process.pid}); tmux: ${names.join(', ')}`);
      await agent.closed();
      if (stopping) return;
      log(`fake-agent: disconnected (code ${agent.closeCode})`);
    } catch (e) {
      log(`fake-agent: ${e.message}`);
    }
    const wait = delays[Math.min(attempt++, delays.length - 1)];
    await new Promise((r) => setTimeout(r, wait));
  }
}

const stop = () => {
  if (stopping) return;
  stopping = true;
  const done = agent ? agent.close() : Promise.resolve();
  done.then(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
// stdin: `pane %7 <state> [mode] [input text…]` sets what a pane pretends to show.
import('node:readline').then(({ createInterface }) => {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const m = /^pane\s+(%\d+)\s+(\w+)(?:\s+(\w+))?(?:\s+(.*))?$/.exec(line.trim());
    if (!m) return log('fake-agent: stdin: pane %N <state> [mode] [input]');
    const st = { state: m[2], mode: m[3] ?? (m[2] === 'idle' || m[2] === 'working' ? 'default' : null), input: m[4] ?? '' };
    panes.set(m[1], st);
    agent?.setPane(m[1], st);
    log(`fake-agent: pane ${m[1]} now ${JSON.stringify(st)}`);
  });
});
connect();
