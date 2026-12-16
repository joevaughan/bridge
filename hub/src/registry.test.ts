import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRegistry, resolveProject, projectFields, pathCovers, pathSegments, labelProject, Registry } from './registry';

const HEAD = `version: 1
workspaces:
  - { id: w1, name: One }
  - { id: w2, name: Two }
`;

function ok(text: string): Registry {
  const r = parseRegistry(text);
  assert.equal(r.ok, true, r.ok ? '' : r.error);
  return (r as { ok: true; registry: Registry }).registry;
}

function bad(text: string): string {
  const r = parseRegistry(text);
  assert.equal(r.ok, false, 'expected a validation error');
  return (r as { ok: false; error: string }).error;
}

const project = (extra = '') => `  - id: p1\n    name: P One\n    workspace: w1\n    colour: "#B197FC"\n${extra}`;

test('parse: a full registry, slots follow the order of the file', () => {
  const reg = ok(`${HEAD}projects:
${project('    paths:\n      - { host: fyre, path: \'E:\\src\\p1\' }\n      - { path: /srv/p1 }\n')}  - id: p2
    name: P Two
    workspace: w2
    colour: "#38bdf8"
`);
  assert.deepEqual(reg.workspaces, [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }]);
  assert.deepEqual(reg.projects.map((p) => [p.id, p.slot, p.workspace]), [['p1', 0, 'w1'], ['p2', 1, 'w2']]);
  assert.deepEqual(reg.projects[0].paths, [{ host: 'fyre', path: 'E:\\src\\p1' }, { path: '/srv/p1' }]);
  assert.deepEqual(reg.projects[1].paths, []);
  assert.equal(reg.projects[1].colour, '#38bdf8');
});

test('parse: paths may be absent, null or empty; unknown keys are ignored', () => {
  const reg = ok(`version: 1
future: {anything: [1, 2]}
workspaces:
  - { id: w1, name: One, icon: x }
projects:
  - { id: a, name: A, workspace: w1, colour: "#B197FC", paths: null, owner: me }
  - { id: b, name: B, workspace: w1, colour: "#B197FC", paths: [] }
  - { id: c, name: C, workspace: w1, colour: "#B197FC", paths: [ { path: /x, host: null, note: hi } ] }
`);
  assert.equal(reg.projects.length, 3);
  assert.deepEqual(reg.projects[2].paths, [{ path: '/x' }]);
});

test('parse: errors name the offending path', () => {
  const p = (n: number, field: string) => `${HEAD}projects:\n` + Array.from({ length: n }, (_, i) =>
    `  - { id: p${i}, name: P, workspace: w1, colour: "#B197FC" }\n`).join('') + `  - ${field}\n`;
  assert.equal(bad(p(3, '{ id: p3, name: P, workspace: w1, colour: "B197FC" }')), 'projects[3].colour: expected #RRGGBB');
  assert.equal(bad(p(1, '{ id: p1, name: P, workspace: w1, colour: "#B197F" }')), 'projects[1].colour: expected #RRGGBB');
  assert.equal(bad(p(0, '{ id: p0, name: P, workspace: w1 }')), 'projects[0].colour: expected #RRGGBB');
  assert.equal(bad(p(0, '{ id: Bad_Id, name: P, workspace: w1, colour: "#B197FC" }')), 'projects[0].id: expected [a-z0-9][a-z0-9-]{0,39}');
  assert.equal(bad(p(0, `{ id: ${'a'.repeat(41)}, name: P, workspace: w1, colour: "#B197FC" }`)), 'projects[0].id: expected [a-z0-9][a-z0-9-]{0,39}');
  assert.equal(bad(p(0, '{ name: P, workspace: w1, colour: "#B197FC" }')), 'projects[0].id: expected [a-z0-9][a-z0-9-]{0,39}');
  assert.equal(bad(p(2, '{ id: p0, name: P, workspace: w1, colour: "#B197FC" }')), 'projects[2].id: duplicate id "p0"');
  assert.equal(bad(p(0, '{ id: x, name: P, workspace: nope, colour: "#B197FC" }')), 'projects[0].workspace: unknown workspace "nope"');
  assert.equal(bad(p(0, '{ id: x, name: P, colour: "#B197FC" }')), 'projects[0].workspace: expected a workspace id, got nothing');
  assert.match(bad(p(0, '{ id: x, name: "", workspace: w1, colour: "#B197FC" }')), /^projects\[0\]\.name: expected a non-empty string/);
  assert.match(bad(p(0, '{ id: x, name: P, workspace: w1, colour: "#B197FC", paths: { a: 1 } }')), /^projects\[0\]\.paths: expected a list/);
  assert.match(bad(p(0, '{ id: x, name: P, workspace: w1, colour: "#B197FC", paths: [ nope ] }')), /^projects\[0\]\.paths\[0\]: expected a mapping/);
  assert.match(bad(p(0, '{ id: x, name: P, workspace: w1, colour: "#B197FC", paths: [ { host: fyre } ] }')), /^projects\[0\]\.paths\[0\]\.path: expected a non-empty string/);
  assert.match(bad(p(0, '{ id: x, name: P, workspace: w1, colour: "#B197FC", paths: [ { path: "/" } ] }')), /^projects\[0\]\.paths\[0\]\.path: expected a path with at least one folder/);
  assert.match(bad(p(0, '{ id: x, name: P, workspace: w1, colour: "#B197FC", paths: [ { path: /a, host: [x] } ] }')), /^projects\[0\]\.paths\[0\]\.host: expected a non-empty string/);
});

test('parse: an unquoted colour is a YAML comment, so it is rejected, not guessed', () => {
  assert.equal(bad(`${HEAD}projects:\n  - id: a\n    name: A\n    workspace: w1\n    colour: #B197FC\n`), 'projects[0].colour: expected #RRGGBB');
});

test('parse: workspace, top-level and YAML errors', () => {
  assert.equal(bad('version: 1\nworkspaces:\n  - { id: A, name: x }\nprojects: []\n'), 'workspaces[0].id: expected [a-z0-9][a-z0-9-]{0,39}');
  assert.equal(bad('version: 1\nworkspaces:\n  - { id: a, name: x }\n  - { id: a, name: y }\nprojects: []\n'), 'workspaces[1].id: duplicate id "a"');
  assert.match(bad('version: 1\nworkspaces:\n  - { id: a }\nprojects: []\n'), /^workspaces\[0\]\.name: /);
  assert.equal(bad('version: 2\nworkspaces: []\nprojects: []\n'), 'version: expected 1');
  assert.equal(bad('workspaces: []\nprojects: []\n'), 'version: expected 1');
  assert.match(bad('version: 1\nprojects: []\n'), /^workspaces: expected a list/);
  assert.match(bad('version: 1\nworkspaces: []\n'), /^projects: expected a list/);
  assert.match(bad('- just\n- a list\n'), /^registry: expected a mapping at the top level/);
  assert.match(bad(''), /^registry: expected a mapping/);
  assert.match(bad('version: 1\nworkspaces: [\n'), /^yaml: /);
  assert.match(bad('a: 1\na: 2\n'), /^yaml: /, 'duplicate keys are a YAML error');
  assert.match(bad('x'.repeat(300 * 1024)), /larger than 256 KB/);
});

test('parse: an empty registry is valid', () => {
  const reg = ok('version: 1\nworkspaces: []\nprojects: []\n');
  assert.deepEqual(reg, { workspaces: [], projects: [] });
});

// ---- resolution -------------------------------------------------------------

const REG = ok(`${HEAD}projects:
  - id: tintean
    name: Tintean
    workspace: w1
    colour: "#38BDF8"
    paths:
      - { host: pyra, path: /home/joev/src/tintean }
      - { host: fyre, path: 'E:\\src\\Tintean\\' }
  - id: tin
    name: Tin
    workspace: w2
    colour: "#34D399"
    paths:
      - { path: /home/joev/src/tin }
  - id: mono
    name: Mono
    workspace: w1
    colour: "#E879F9"
    paths:
      - { path: /home/joev/src/mono }
  - id: mono-ui
    name: Mono UI
    workspace: w2
    colour: "#818CF8"
    paths:
      - { path: /home/joev/src/mono/ui/ }
      - { host: feng, path: /Users/joe/Src/Mono }
`);

const who = (cwd: string, host = 'pyra', label = '') => resolveProject(REG, { cwd, host, label })?.id ?? null;

test('resolve: label project wins over paths, role is ignored', () => {
  assert.equal(who('/home/joev/src/tintean', 'pyra', 'tin/lead'), 'tin');
  assert.equal(who('/nowhere', 'pyra', 'mono'), 'mono');
  assert.equal(who('/nowhere', 'pyra', 'mono/ui/extra'), 'mono');
  assert.equal(who('', 'pyra', 'tintean/dev'), 'tintean');
});

test('resolve: an unknown label falls through to the path', () => {
  assert.equal(who('/home/joev/src/tintean', 'pyra', 'scratch/x'), 'tintean');
  assert.equal(who('/home/joev/src/tintean', 'pyra', '/leading-slash'), 'tintean');
  assert.equal(who('/nowhere', 'pyra', 'scratch/x'), null);
});

test('resolve: label matching is exact', () => {
  assert.equal(who('/nowhere', 'pyra', 'Tintean/dev'), null);
  assert.equal(who('/nowhere', 'pyra', 'tintea/dev'), null);
});

test('resolve: the longest matching path wins, whatever the project order', () => {
  assert.equal(who('/home/joev/src/mono/ui/src/x'), 'mono-ui');
  assert.equal(who('/home/joev/src/mono/api'), 'mono');
  assert.equal(who('/home/joev/src/mono'), 'mono');
});

test('resolve: whole segments only', () => {
  assert.equal(who('/home/joev/src/tin'), 'tin');
  assert.equal(who('/home/joev/src/tintean'), 'tintean');
  assert.equal(who('/home/joev/src/tinted'), null);
  assert.equal(who('/home/joev/src/tin-extra'), null);
  assert.equal(who('/home/joev/src/tin/'), 'tin');
  assert.equal(who('/home/joev/src'), null, 'a parent folder is not inside a project');
  const only = ok(`${HEAD}projects:\n  - { id: t, name: T, workspace: w1, colour: "#B197FC", paths: [ { path: /home/joev/src/tin } ] }\n`);
  assert.equal(resolveProject(only, { cwd: '/home/joev/src/tintean', host: 'pyra', label: '' }), null);
});

test('resolve: host filtering', () => {
  assert.equal(who('/home/joev/src/tintean', 'pyra'), 'tintean');
  assert.equal(who('/home/joev/src/tintean', 'feng'), null, 'entry is for pyra only');
  assert.equal(who('/home/joev/src/tintean', 'PYRA'), 'tintean', 'host names are not case-sensitive');
  assert.equal(who('/home/joev/src/tin', 'anything'), 'tin', 'no host = any host');
  assert.equal(who('/Users/joe/Src/Mono', 'feng'), 'mono-ui');
  assert.equal(who('/Users/joe/Src/Mono', 'pyra'), null);
});

test('resolve: Windows paths, either separator, any case, trailing separators', () => {
  for (const cwd of [
    'E:\\src\\Tintean',
    'E:\\src\\Tintean\\',
    'e:\\SRC\\tintean\\sub\\dir',
    'E:/src/tintean/sub',
    'e:/Src\\tintean',
  ]) assert.equal(who(cwd, 'fyre'), 'tintean', cwd);
  assert.equal(who('E:\\src\\TinteanX', 'fyre'), null);
  assert.equal(who('D:\\src\\Tintean', 'fyre'), null);
  assert.equal(who('E:\\src\\Tintean', 'pyra'), null, 'the Windows entry is for fyre only');
});

test('resolve: POSIX paths are case-sensitive', () => {
  assert.equal(who('/home/joev/src/Tintean'), null);
  assert.equal(who('/HOME/joev/src/tintean'), null);
  assert.equal(who('/Users/joe/src/mono', 'feng'), null, 'the entry is /Users/joe/Src/Mono');
});

test('resolve: unregistered, no registry, no cwd', () => {
  assert.equal(who('/tmp/whatever'), null);
  assert.equal(who(''), null);
  assert.equal(resolveProject(null, { cwd: '/home/joev/src/tintean', host: 'pyra', label: 'tintean/x' }), null);
  assert.equal(resolveProject(ok('version: 1\nworkspaces: []\nprojects: []\n'), { cwd: '/x', host: 'pyra', label: 'x' }), null);
});

test('resolve: equal-length matches go to the project earlier in the registry', () => {
  const reg = ok(`${HEAD}projects:
  - { id: first, name: F, workspace: w1, colour: "#B197FC", paths: [ { path: /same/dir } ] }
  - { id: second, name: S, workspace: w1, colour: "#B197FC", paths: [ { path: /same/dir } ] }
`);
  assert.equal(resolveProject(reg, { cwd: '/same/dir/x', host: 'h', label: '' })?.id, 'first');
});

test('projectFields: registered and unregistered', () => {
  assert.deepEqual(projectFields(REG, { cwd: '/home/joev/src/tin', host: 'x', label: '', project: 'tin' }), {
    project_id: 'tin', project_name: 'Tin', workspace_id: 'w2', workspace_name: 'Two', colour: '#34D399', slot: 1,
  });
  const none = { project_id: null, workspace_id: null, workspace_name: null, colour: null, slot: null };
  assert.deepEqual(projectFields(REG, { cwd: '/x', host: 'x', label: 'a/b', project: 'a' }), { ...none, project_name: 'a' });
  assert.deepEqual(projectFields(null, { cwd: '/x', host: 'x', label: '', project: 'x' }), { ...none, project_name: 'x' });
});

test('helpers: pathSegments, pathCovers, labelProject', () => {
  assert.deepEqual(pathSegments('//a\\b//c/'), ['a', 'b', 'c']);
  assert.deepEqual(pathSegments('/'), []);
  assert.equal(pathCovers('/a/b', '/a/b/c'), true);
  assert.equal(pathCovers('/a/b/c', '/a/b'), false);
  assert.equal(pathCovers('/', '/a'), false);
  assert.equal(labelProject('p/r'), 'p');
  assert.equal(labelProject('p'), 'p');
  assert.equal(labelProject(''), '');
  assert.equal(labelProject('/r'), '');
});
