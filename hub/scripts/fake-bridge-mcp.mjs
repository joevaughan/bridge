#!/usr/bin/env node
// A stand-in for the Bridge MCP server (docs/PHASE2.md sections 8 and 9) for
// development, so the screen's question cards and reports can be exercised by
// hand without Claude Code. It makes the server's calls to the hub (it is the
// client the tests use, src/fake-mcp.ts; build first: `npm run build`); it does
// not speak MCP.
//
//   BRIDGE_HOOK_TOKEN=<pyra's token> node scripts/fake-bridge-mcp.mjs --report blocked
//   BRIDGE_HOOK_TOKEN=<pyra's token> node scripts/fake-bridge-mcp.mjs --ask
//
// Options: [--hub http://localhost:8700] [--host pyra] [--label demo]
//   [--session <id> | --no-session] [--tool-use-id <id>] [--ask-id <uuid>]
//   [--title …] [--question …] [--no-options] [--no-start] [--token-file ~/.bridge-token]
//
// --report <done|review|blocked|progress> posts one made-up report and exits.
// --ask posts a question with two options and long-polls; it prints the result
// text the model would get (section 8.3) when answered. Ctrl-C tells the hub
// the question is gone. By default the session is first started on the hub with
// a SessionStart event (as the reporting hook would), so it has a card.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'fake-mcp.js');
if (!fs.existsSync(built)) {
  console.error('dist/fake-mcp.js is missing: run `npm run build` first.');
  process.exit(1);
}
const { reportBody, askBody, postReport, runAsk, goneAsk, resultText } = createRequire(import.meta.url)(built);

const { values } = parseArgs({
  options: {
    hub: { type: 'string', default: 'http://localhost:8700' },
    host: { type: 'string', default: 'pyra' },
    label: { type: 'string', default: 'demo' },
    session: { type: 'string', default: '' },
    'no-session': { type: 'boolean', default: false },
    'tool-use-id': { type: 'string', default: '' },
    'ask-id': { type: 'string', default: '' },
    report: { type: 'string', default: '' },
    ask: { type: 'boolean', default: false },
    title: { type: 'string', default: '' },
    question: { type: 'string', default: '' },
    'no-options': { type: 'boolean', default: false },
    'no-start': { type: 'boolean', default: false },
    'token-file': { type: 'string', default: '' },
  },
});

const log = (l) => console.error(`fake-bridge-mcp: ${l}`);
let token = process.env.BRIDGE_HOOK_TOKEN ?? '';
if (values['token-file']) token = fs.readFileSync(values['token-file'].replace(/^~(?=$|\/)/, os.homedir()), 'utf8').trim();
if (!token) {
  console.error('Give the host token in BRIDGE_HOOK_TOKEN or with --token-file.');
  process.exit(1);
}
if (!values.ask && !values.report) {
  console.error('Give --report <done|review|blocked|progress> or --ask.');
  process.exit(1);
}
const hub = values.hub.replace(/\/+$/, '');
const sessionId = values['no-session'] ? null : values.session || crypto.randomUUID();
const conn = { base: hub, token, host: values.host };
const identity = { session_id: sessionId, label: values.label, cwd: '/home/dev/demo', tool_use_id: values['tool-use-id'] || null };

if (sessionId && !values['no-start']) {
  const r = await fetch(hub + '/hooks/claude', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Bridge-Host': values.host, 'X-Bridge-Label': values.label, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId, hook_event_name: 'SessionStart', cwd: identity.cwd }),
  });
  log(`SessionStart for ${sessionId}: ${r.status}`);
}

if (values.report) {
  const r = await postReport(conn, reportBody(identity, { kind: values.report, ...(values.title ? { title: values.title } : {}) }));
  log(`report ${values.report}: ${r.status} ${JSON.stringify(r.body)}`);
  console.log(r.status === 200 && r.body && r.body.ok ? 'Reported to the Bridge.' : r.status === 429 ? 'The Bridge refused the report: too many reports this hour.' : 'The Bridge could not be reached; the report was not recorded. Carry on.');
  process.exit(0);
}

const body = askBody(identity, {
  ...(values['ask-id'] ? { id: values['ask-id'] } : {}),
  ...(values.question ? { question: values.question } : {}),
  ...(values['no-options'] ? { options: null } : {}),
});
const ac = new AbortController();
let stopping = false;
const stop = async (sig) => {
  if (stopping) return;
  stopping = true;
  log(`${sig}: telling the hub the question is gone`);
  ac.abort();
  await goneAsk(conn, body.id).catch(() => {});
  process.exit(0);
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => void stop(sig));
log(`asking ${body.id} (session ${sessionId ?? 'none'}, pid ${process.pid})`);
const r = await runAsk(conn, body, { signal: ac.signal, onState: (s) => log(`hub: ${JSON.stringify(s.state === 'answered' ? { state: s.state } : s)}`) });
// Stopping: stop() tells the hub and exits; do not exit before it has.
if (stopping) await new Promise(() => {});
if (r.final === 'answered') console.log(resultText(body.options, r.answer));
else console.log('The Bridge could not be reached, so the question was not delivered. Ask in the conversation instead.');
process.exit(0);
