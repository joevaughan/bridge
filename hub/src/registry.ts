// Pure registry model: parsing, validation and session resolution
// (PHASE1.md section 1). No I/O here.
import { parse as parseYaml } from 'yaml';

export interface Workspace {
  id: string;
  name: string;
}

export interface PathEntry {
  /** Absent = any host. */
  host?: string;
  path: string;
}

export interface Project {
  id: string;
  name: string;
  workspace: string;
  colour: string;
  /** Zero-based index in the registry's `projects` list. */
  slot: number;
  paths: PathEntry[];
}

export interface Registry {
  workspaces: Workspace[];
  projects: Project[];
}

export type ParseResult = { ok: true; registry: Registry } | { ok: false; error: string };

/** Fields every Session gains when it leaves the hub. */
export interface ProjectFields {
  project_id: string | null;
  project_name: string;
  workspace_id: string | null;
  workspace_name: string | null;
  colour: string | null;
  slot: number | null;
}

export const REGISTRY_MAX_BYTES = 256 * 1024;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COLOUR_RE = /^#[0-9A-Fa-f]{6}$/;
const NAME_MAX = 100;
const PATH_MAX = 500;
const HOST_MAX = 64;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

class Invalid extends Error {}

function fail(where: string, what: string): never {
  throw new Invalid(`${where}: ${what}`);
}

function describe(v: unknown): string {
  if (v === null || v === undefined) return 'nothing';
  if (Array.isArray(v)) return 'a list';
  if (typeof v === 'object') return 'a mapping';
  return typeof v;
}

function reqString(o: Obj, key: string, where: string, max: number): string {
  const v = o[key];
  const at = `${where}.${key}`;
  if (typeof v !== 'string' || v.trim() === '') {
    fail(at, `expected a non-empty string, got ${describe(v)}`);
  }
  if (v.length > max) fail(at, `longer than ${max} characters`);
  return v.trim();
}

function reqId(o: Obj, where: string): string {
  const v = o.id;
  if (typeof v !== 'string' || !ID_RE.test(v)) {
    fail(`${where}.id`, 'expected [a-z0-9][a-z0-9-]{0,39}');
  }
  return v;
}

function reqList(v: unknown, at: string): unknown[] {
  if (!Array.isArray(v)) fail(at, `expected a list, got ${describe(v)}`);
  return v;
}

/** Path segments. Both `/` and `\` separate; empty segments (and so trailing separators) vanish. */
export function pathSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter((s) => s.length > 0);
}

/** A path with a drive letter or a backslash is a Windows path: compared without case. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:/.test(p) || p.includes('\\');
}

/** Parse and validate registry YAML. Rejects the whole file on the first problem. */
export function parseRegistry(text: string): ParseResult {
  try {
    if (Buffer.byteLength(text) > REGISTRY_MAX_BYTES) fail('registry', `larger than ${REGISTRY_MAX_BYTES / 1024} KB`);
    let doc: unknown;
    try {
      doc = parseYaml(text);
    } catch (e) {
      const msg = ((e as Error).message || 'invalid YAML').split('\n')[0];
      fail('yaml', msg);
    }
    if (!isObj(doc)) fail('registry', `expected a mapping at the top level, got ${describe(doc)}`);
    if (doc.version !== 1) fail('version', 'expected 1');

    const workspaces: Workspace[] = [];
    const wsIds = new Set<string>();
    reqList(doc.workspaces, 'workspaces').forEach((w, i) => {
      const at = `workspaces[${i}]`;
      if (!isObj(w)) fail(at, `expected a mapping, got ${describe(w)}`);
      const id = reqId(w, at);
      if (wsIds.has(id)) fail(`${at}.id`, `duplicate id "${id}"`);
      wsIds.add(id);
      workspaces.push({ id, name: reqString(w, 'name', at, NAME_MAX) });
    });

    const projects: Project[] = [];
    const pIds = new Set<string>();
    reqList(doc.projects, 'projects').forEach((p, i) => {
      const at = `projects[${i}]`;
      if (!isObj(p)) fail(at, `expected a mapping, got ${describe(p)}`);
      const id = reqId(p, at);
      if (pIds.has(id)) fail(`${at}.id`, `duplicate id "${id}"`);
      pIds.add(id);
      const name = reqString(p, 'name', at, NAME_MAX);
      const workspace = p.workspace;
      if (typeof workspace !== 'string' || workspace === '') fail(`${at}.workspace`, `expected a workspace id, got ${describe(workspace)}`);
      if (!wsIds.has(workspace)) fail(`${at}.workspace`, `unknown workspace "${workspace.slice(0, 60)}"`);
      const colour = p.colour;
      if (typeof colour !== 'string' || !COLOUR_RE.test(colour)) fail(`${at}.colour`, 'expected #RRGGBB');
      const paths: PathEntry[] = [];
      const rawPaths = p.paths;
      if (rawPaths !== undefined && rawPaths !== null) {
        reqList(rawPaths, `${at}.paths`).forEach((e, j) => {
          const pa = `${at}.paths[${j}]`;
          if (!isObj(e)) fail(pa, `expected a mapping, got ${describe(e)}`);
          const path = reqString(e, 'path', pa, PATH_MAX);
          if (pathSegments(path).length === 0) fail(`${pa}.path`, 'expected a path with at least one folder name');
          const entry: PathEntry = { path };
          if (e.host !== undefined && e.host !== null) {
            const host = reqString(e, 'host', pa, HOST_MAX);
            entry.host = host;
          }
          paths.push(entry);
        });
      }
      projects.push({ id, name, workspace, colour, slot: i, paths });
    });

    return { ok: true, registry: { workspaces, projects } };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: e.message };
    throw e;
  }
}

/** Project part of a label (`project/role`, or the whole label), '' when there is no label. */
export function labelProject(label: string): string {
  const i = label.indexOf('/');
  if (i > 0) return label.slice(0, i);
  if (i < 0) return label;
  return '';
}

/**
 * Does `prefix` cover `cwd` by whole path segments? Windows-style paths (either
 * side) are compared without case; anything else is case-sensitive.
 */
export function pathCovers(prefix: string, cwd: string): boolean {
  const fold = isWindowsPath(prefix) || isWindowsPath(cwd);
  const a = pathSegments(prefix);
  const b = pathSegments(cwd);
  if (a.length === 0 || a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (fold ? a[i].toLowerCase() !== b[i].toLowerCase() : a[i] !== b[i]) return false;
  }
  return true;
}

export interface Resolvable {
  label: string;
  host: string;
  cwd: string;
}

/** Section 1.2: label match, else longest matching path, else null. */
export function resolveProject(reg: Registry | null, s: Resolvable): Project | null {
  if (!reg || reg.projects.length === 0) return null;
  const lp = labelProject(s.label);
  if (lp) {
    const hit = reg.projects.find((p) => p.id === lp);
    if (hit) return hit;
  }
  if (!s.cwd) return null;
  const host = s.host.toLowerCase();
  let best: Project | null = null;
  let bestLen = 0;
  for (const p of reg.projects) {
    for (const e of p.paths) {
      if (e.host !== undefined && e.host.toLowerCase() !== host) continue;
      const len = pathSegments(e.path).length;
      // Strictly longer wins, so on a tie the project earlier in the registry keeps it.
      if (len > bestLen && pathCovers(e.path, s.cwd)) {
        best = p;
        bestLen = len;
      }
    }
  }
  return best;
}

/** The fields of section 1.2 for a session (`project` is its Phase 0 value). */
export function projectFields(reg: Registry | null, s: Resolvable & { project: string }): ProjectFields {
  const p = resolveProject(reg, s);
  if (!p || !reg) {
    return { project_id: null, project_name: s.project, workspace_id: null, workspace_name: null, colour: null, slot: null };
  }
  const ws = reg.workspaces.find((w) => w.id === p.workspace);
  return {
    project_id: p.id,
    project_name: p.name,
    workspace_id: p.workspace,
    workspace_name: ws ? ws.name : null,
    colour: p.colour,
    slot: p.slot,
  };
}
