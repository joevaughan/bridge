// Increment 1.4 (PHASE1.md sections 15.4 and 16): the new optional hello fields
// and /api/hosts[].agent.node_ok.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startLive, LiveCtx, post, E, httpReq, PYRA_TOKEN, FENG_TOKEN } from './testkit';
import { NODE_FLOOR, parseVersion, nodeOk } from './live';
import { parseAgentFrame } from './wire';

const HELLO = { t: 'hello', v: 1, host: 'pyra', agent_version: '1', node: 'v26.15.0', os: { platform: 'linux', release: '6' }, tmux: null, claude: null, caps: [] };

test('NODE_FLOOR is the Node policy floor, and versions parse leniently', () => {
  assert.equal(NODE_FLOOR, '26.15.0');
  assert.deepEqual(parseVersion('v26.15.0'), [26, 15, 0]);
  assert.deepEqual(parseVersion('26.15.0-nightly20261201abc'), [26, 15, 0]);
  assert.deepEqual(parseVersion('24.11.1'), [24, 11, 1]);
  assert.deepEqual(parseVersion('v27'), [27, 0, 0]);
  assert.equal(parseVersion('garbage'), null);
  assert.equal(parseVersion(''), null);
  assert.equal(parseVersion(null), null);
  const cases: Array<[string | null | undefined, string | undefined, boolean | undefined]> = [
    [undefined, 'v26.15.0', true],
    [undefined, '24.11.1', false],
    [undefined, '26.15.0-nightly', true],
    [undefined, 'garbage', undefined],
    [undefined, undefined, undefined],
    ['24.11.1', 'v26.15.0', false],
    ['v26.16.2', '24.0.0', true],
    [null, 'v26.15.0', true],
    ['garbage', 'v26.15.0', undefined],
    [undefined, '26.14.99', false],
    [undefined, '27.0.0', true],
  ];
  for (const [sys, node, want] of cases) assert.equal(nodeOk(sys, node), want, `${sys} / ${node}`);
});

test('hello: the 1.4 fields are validated; unknown keys are ignored', () => {
  const parse = (extra: Record<string, unknown>) => parseAgentFrame(JSON.stringify({ ...HELLO, ...extra }));
  const full = parse({ runtime: { name: 'electron', version: '39.0.0', x: 1 }, system_node: null, terminal_kind: 'shell', future_field: { a: 1 } });
  assert.deepEqual(full, { ...HELLO, caps: [], runtime: { name: 'electron', version: '39.0.0' }, system_node: null, terminal_kind: 'shell' });
  const none = parse({});
  assert.ok(none && !('runtime' in none) && !('system_node' in none) && !('terminal_kind' in none));
  assert.ok(!('runtime' in parse({ runtime: null })!));
  for (const bad of [
    { runtime: 'node' },
    { runtime: { name: '', version: '1' } },
    { runtime: { name: 'node' } },
    { runtime: { name: 'x'.repeat(33), version: '1' } },
    { system_node: 26 },
    { system_node: '' },
    { system_node: 'x'.repeat(65) },
    { terminal_kind: 'x'.repeat(33) },
    { terminal_kind: false },
  ]) {
    assert.equal(parse(bad), null, JSON.stringify(bad));
  }
});

async function agentInfo(c: LiveCtx, host: string) {
  const r = await httpReq(c.base, '/api/hosts', { headers: { Cookie: c.cookie } });
  return JSON.parse(r.body).hosts.find((h: any) => h.host === host).agent;
}

test('/api/hosts agent: the 1.4 fields only when sent; node_ok from system_node, else node', async () => {
  const c = await startLive();
  try {
    for (const h of ['pyra', 'feng']) {
      await post(c.base, E(`s-${h}`, 'SessionStart'), { Authorization: `Bearer ${h === 'pyra' ? PYRA_TOKEN : FENG_TOKEN}`, 'X-Bridge-Host': h });
    }
    // A 1.3 agent: no new fields; node_ok from `node`.
    await c.agent({ node: 'v26.15.0' });
    let a = await agentInfo(c, 'pyra');
    assert.deepEqual(Object.keys(a), ['connected', 'since', 'version', 'node', 'tmux', 'claude', 'caps', 'node_ok']);
    assert.equal(a.node_ok, true);
    // A 1.4 agent in Electron with an old system Node.
    await c.agent({ host: 'feng', token: FENG_TOKEN, node: 'v22.20.0', runtime: { name: 'electron', version: '39.2.0' }, systemNode: '24.11.1', terminalKind: 'shell', helloExtra: { later: true } });
    a = await agentInfo(c, 'feng');
    assert.deepEqual(
      { runtime: a.runtime, system_node: a.system_node, terminal_kind: a.terminal_kind, node_ok: a.node_ok },
      { runtime: { name: 'electron', version: '39.2.0' }, system_node: '24.11.1', terminal_kind: 'shell', node_ok: false },
    );
    assert.ok(!('later' in a));
    // Replacing the connection replaces the fields.
    const cases: Array<[Record<string, unknown>, boolean | undefined, string[]]> = [
      [{ node: '26.15.0-nightly' }, true, []],
      [{ node: 'garbage' }, undefined, []],
      [{ node: 'v24.11.1', systemNode: null, terminalKind: null }, false, ['system_node', 'terminal_kind']],
      [{ node: 'garbage', systemNode: 'v26.15.0', terminalKind: 'tmux' }, true, ['system_node', 'terminal_kind']],
    ];
    for (const [opts, want, present] of cases) {
      await c.agent(opts);
      a = await agentInfo(c, 'pyra');
      assert.equal(a.node_ok, want, JSON.stringify(opts));
      assert.equal('node_ok' in a, want !== undefined);
      for (const k of ['runtime', 'system_node', 'terminal_kind']) assert.equal(k in a, present.includes(k), `${k} for ${JSON.stringify(opts)}`);
    }
    // A malformed 1.4 field makes the hello malformed: the agent is not taken in.
    const logs = c.logs.length;
    await assert.rejects(c.agent({ host: 'feng', token: FENG_TOKEN, systemNode: 26 as any }));
    assert.ok(c.logs.slice(logs).some((l) => l.includes('feng sent a malformed frame')));
  } finally {
    await c.close();
  }
});
