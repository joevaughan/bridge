#!/usr/bin/env node
// A fake decide hook for development (docs/PHASE2.md section 3.2), so the
// screen's request cards can be exercised by hand without Claude Code. It is
// the fake hook the tests use (src/fake-decide.ts), so build first: `npm run build`.
//
// By default it first plays the reporting hook (posts SessionStart and the
// PermissionRequest event to /hooks/claude, so the session and its card exist),
// then posts a made-up Bash request with one "always" suggestion (an addRules
// rule) to /hooks/decide, which answers at once with its id, and long-polls. With --question it asks an
// AskUserQuestion instead. When the hub answers it prints to stdout exactly what
// the real hook would print to Claude Code (or nothing), and the outcome to stderr.
// Ctrl-C tells the hub the hook is gone (as a denial at the terminal would), at any
// moment after the POST.
//
//   BRIDGE_HOOK_TOKEN=<pyra's token> node scripts/fake-decide.mjs \
//     [--hub http://localhost:8700] [--host pyra] [--label demo] [--session <id>] \
//     [--question] [--command 'curl -s https://example.test/status'] [--agent-id <id>] \
//     [--no-always] [--session-rules off] [--no-report] [--token-file ~/.bridge-token]
//
// The hub must be in sign-in mode and list the host in BRIDGE_HOST_TOKENS.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'fake-decide.js');
if (!fs.existsSync(built)) {
  console.error('dist/fake-decide.js is missing: run `npm run build` first.');
  process.exit(1);
}
const { bashInput, questionInput, runFakeDecide, decideCall } = createRequire(import.meta.url)(built);

const { values } = parseArgs({
  options: {
    hub: { type: 'string', default: 'http://localhost:8700' },
    host: { type: 'string', default: 'pyra' },
    label: { type: 'string', default: 'demo' },
    session: { type: 'string', default: '' },
    question: { type: 'boolean', default: false },
    command: { type: 'string', default: 'curl -s https://example.test/status' },
    'agent-id': { type: 'string', default: '' },
    'no-always': { type: 'boolean', default: false },
    'session-rules': { type: 'string', default: 'on' },
    'no-report': { type: 'boolean', default: false },
    'token-file': { type: 'string', default: '' },
  },
});

let token = process.env.BRIDGE_HOOK_TOKEN ?? '';
if (values['token-file']) token = fs.readFileSync(values['token-file'].replace(/^~(?=$|\/)/, os.homedir()), 'utf8').trim();
if (!token) {
  console.error('Give the host token in BRIDGE_HOOK_TOKEN or with --token-file.');
  process.exit(1);
}
const hub = values.hub.replace(/\/+$/, '');
const sessionId = values.session || crypto.randomUUID();
const agentId = values['agent-id'] || null;
const input = values.question
  ? questionInput(sessionId, { agentId })
  : bashInput(sessionId, { command: values.command, agentId, agentType: agentId ? 'general-purpose' : null, canAlways: !values['no-always'] });
const log = (l) => console.error(`fake-decide: ${l}`);

async function report(name, extra) {
  const r = await fetch(hub + '/hooks/claude', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Bridge-Host': values.host, 'X-Bridge-Label': values.label, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId, hook_event_name: name, cwd: input.body.cwd, ...(agentId ? { agent_id: agentId } : {}), ...extra }),
  });
  log(`reported ${name}: ${r.status}`);
}

let currentId = null;
let stopping = false;
const ac = new AbortController();
const stop = async (sig) => {
  if (stopping) return;
  stopping = true;
  log(`${sig}: telling the hub this hook is gone`);
  ac.abort();
  if (currentId) {
    await decideCall(hub, `/hooks/decide/${currentId}/gone`, { method: 'POST', token, host: values.host, signal: AbortSignal.timeout(1000) }).catch(() => {});
  }
  process.exit(0);
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => void stop(sig));

if (!values['no-report']) {
  await report('SessionStart', {});
  await report('PermissionRequest', { tool_name: input.body.tool_name, tool_input: input.body.tool_input, permission_mode: 'default' });
}
log(`session ${sessionId}: ${input.body.tool_name} request posted (pid ${process.pid})`);
const result = await runFakeDecide(hub, input, {
  token,
  host: values.host,
  label: values.label,
  sessionRules: values['session-rules'] !== 'off',
  signal: ac.signal,
  onState: (s) => {
    if (s.id) currentId = s.id;
    log(`hub: ${JSON.stringify(s.state === 'decided' ? { state: s.state, id: s.id } : s)}`);
  },
});
// Stopping: stop() tells the hub and exits; do not exit before it has.
if (stopping) await new Promise(() => {});
if (result.final === 'decided') {
  if (result.printed) {
    log('the real hook would print (stdout):');
    process.stdout.write(JSON.stringify(result.printed) + '\n');
  } else {
    log('decision invalid for this hook: nothing printed (the terminal dialog stays in charge)');
  }
} else {
  log(`no decision (${result.final}${result.states.length ? `: ${JSON.stringify(result.states[result.states.length - 1])}` : ''}): nothing printed`);
}
process.exit(0);
