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
const { FakeAgent, DEFAULT_TRANSCRIPT } = createRequire(import.meta.url)(built);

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
  },
});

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
      });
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
connect();
