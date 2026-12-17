// Phase 2.3 for the mock hub: host caps, launches (one that needs trust, one that fails, one
// that just runs), steering with a switch for every refusal code, folders and a small fake
// tree for `dirs`. Not part of the bundle. Used by mock-hub.mjs.

export const CAPS = {
  pyra: { can: { launch: true, steer: true }, launch: { modes: ['default', 'acceptEdits', 'plan', 'auto'], default_mode: 'acceptEdits', roots: ['/home/joe'] }, steer: { modes: ['default', 'acceptEdits', 'plan', 'auto'] } },
  feng: { can: { launch: false, steer: true }, launch: { modes: ['default', 'acceptEdits', 'plan'], default_mode: 'default', roots: ['/Users/joe'] } },
  fyre: { can: { launch: false, steer: false }, launch: null },
};

export const STEER_HOSTS = new Set(['pyra', 'feng']);

const DEFAULT = { refuse: '', op: '', once: false, answer: '', delayMs: 0, launchRefuse: '', noLaunch: false };
export const steerDev = { ...DEFAULT };
export let steerLog = [];
export let launchLog = [];
export function resetSteer() {
  Object.assign(steerDev, DEFAULT);
  steerLog = [];
  launchLog = [];
}

export function capsFor(host) {
  const c = CAPS[host];
  if (!c) return null;
  if (steerDev.noLaunch) return { ...c, can: { ...c.can, launch: false } };
  return c;
}

/** The fake tree `dirs` walks. */
const TREE = {
  '/home/joe': ['notes', 'scratch', 'src', '.cache'],
  '/home/joe/src': ['broken-proj', 'ifec', 'new-game-jam', 'quills-and-swoon', 'songs', 'taisce', 'tintean'],
  '/home/joe/src/songs': ['mixes', 'scores'],
  '/home/joe/src/quills-and-swoon': ['build', 'chapters', 'notes'],
  '/home/joe/src/tintean': ['api', 'web', 'addon'],
  '/home/joe/src/new-game-jam': [],
  '/home/joe/src/broken-proj': [],
  '/home/joe/src/ifec': ['src'],
  '/home/joe/src/taisce': ['data', 'strategies'],
  '/home/joe/scratch': [],
  '/home/joe/notes': [],
  '/home/joe/.cache': [],
};

export function dirs(host, path) {
  if (!capsFor(host)?.can.launch) return [403, { error: 'not_allowed' }];
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  if (p === '/' || p === '/home') return [200, { path: p, dirs: p === '/' ? ['home'] : ['joe'], truncated: false }];
  if (!p.startsWith('/home/joe')) return [400, { error: 'outside_roots' }];
  if (!(p in TREE)) return [400, { error: 'bad_cwd' }];
  return [200, { path: p, dirs: TREE[p], truncated: false }];
}

export function folders(host) {
  if (!capsFor(host)?.can.launch) return [403, { error: 'not_allowed' }];
  const now = Date.now();
  const ago = (m) => new Date(now - m * 60000).toISOString();
  // The hub's shape: registry project folders on this host, then recent session folders.
  return [200, {
    host,
    projects: [
      { id: 'quills-and-swoon', name: 'Quills & Swoon', cwd: '/home/joe/src/quills-and-swoon' },
      { id: 'songs', name: 'Songs', cwd: '/home/joe/src/songs' },
      { id: 'tintean', name: 'Tinteán', cwd: '/home/joe/src/tintean' },
      { id: 'ifec', name: 'IFEC', cwd: '/home/joe/src/ifec' },
    ],
    recent: [
      { cwd: '/home/joe/scratch', last_seen: ago(30) },
      { cwd: '/home/joe/src/taisce', last_seen: ago(600) },
    ],
  }];
}

let seq = 0;
const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39})?$/;

/**
 * POST /api/launches. `emit(event)` sends the SSE `launch` event; `addSession(launch)` puts the
 * started session into the world. Returns [status, body].
 */
export function launch(body, emit, addSession) {
  launchLog.push({ ts: new Date().toISOString(), body });
  const b = body && typeof body === 'object' ? body : {};
  if (steerDev.launchRefuse) {
    const code = steerDev.launchRefuse;
    return [code === 'host_offline' ? 409 : code === 'not_allowed' ? 403 : 400, { error: code }];
  }
  if (!capsFor(b.host)?.can.launch) return [403, { error: 'not_allowed' }];
  if (typeof b.cwd !== 'string' || !b.cwd.startsWith('/')) return [400, { error: 'bad_cwd' }];
  if (!b.cwd.startsWith('/home/joe')) return [400, { error: 'outside_roots' }];
  if (!(b.cwd in TREE)) return [400, { error: 'bad_cwd' }];
  if (!CAPS[b.host].launch.modes.includes(b.mode)) return [400, { error: 'bad_mode' }];
  const label = b.project ? (b.role ? `${b.project}/${b.role}` : b.project) : '';
  if (label && !LABEL_RE.test(label)) return [400, { error: 'bad_label' }];
  if (b.prompt !== null && b.prompt !== undefined && (typeof b.prompt !== 'string' || /^[!/]/.test(b.prompt.trim()) || b.prompt.trim().length < 2)) return [400, { error: 'bad_text' }];
  const id = `9a1c${String(++seq).padStart(4, '0')}-6b2d-4f00-8e11-${Date.now().toString(16).padStart(12, '0').slice(-12)}`;
  const sid = `5e55${String(seq).padStart(4, '0')}-0000-4000-8000-${Date.now().toString(16).padStart(12, '0').slice(-12)}`;
  const l = { id, host: b.host, cwd: b.cwd, mode: b.mode, label, state: 'starting', session_id: sid, code: '', at: new Date().toISOString(), prompt: b.prompt ?? null, project: b.project ?? null, role: b.role ?? '' };
  launches.unshift(l);
  const ev = () => emit({ id: l.id, host: l.host, state: l.state, cwd: l.cwd, ...(l.code ? { code: l.code } : {}) });
  setTimeout(() => {
    if (b.cwd.includes('broken')) Object.assign(l, { state: 'failed', code: 'claude_not_found' });
    else if (b.cwd.includes('/new-')) l.state = 'needs_trust';
    else {
      l.state = 'running';
      addSession(l);
    }
    ev();
  }, 1200);
  l.emit = ev;
  l.add = () => addSession(l);
  return [201, { launch: publicLaunch(l) }];
}

export const launches = [];

export function publicLaunch(l) {
  const { emit, add, prompt, project, role, ...pub } = l;
  return pub;
}

export function trust(id, body) {
  const l = launches.find((x) => x.id === id);
  launchLog.push({ ts: new Date().toISOString(), trust: id, body });
  if (!l) return [404, { error: 'not_found' }];
  if (l.state !== 'needs_trust') return [409, { error: 'not_waiting', state: l.state }];
  if (!body || typeof body.trust !== 'boolean') return [400, { error: 'bad_request' }];
  if (body.trust) {
    l.state = 'starting';
    l.emit();
    setTimeout(() => {
      l.state = 'running';
      l.add();
      l.emit();
    }, 900);
  } else {
    l.state = 'declined';
    setTimeout(() => l.emit(), 50);
  }
  return [200, { ok: true }];
}

/**
 * POST /api/sessions/<id>/<op>. `s` is the session (or undefined), `w` the world, `send()` re-sends
 * state. Answers like the hub: 200 {ok,…} or 409 {error,…}; 504 when switched to.
 */
export async function steerOp(s, op, body, action, send) {
  const entry = (status) => steerLog.push({ ts: new Date().toISOString(), sid: s?.id ?? null, op, action, body, status });
  if (action !== 'steer') return entry(403), [403, { error: 'missing X-Bridge-Action' }];
  if (!s) return entry(404), [404, { error: 'not_found' }];
  if (!s.steerable) return entry(409), [409, { error: 'not_steerable' }];
  if (steerDev.delayMs) await new Promise((r) => setTimeout(r, steerDev.delayMs));
  if (steerDev.answer === '504' && (!steerDev.op || steerDev.op === op)) return entry(504), [504, { error: 'timeout' }];
  if (steerDev.refuse && (!steerDev.op || steerDev.op === op)) {
    const code = steerDev.refuse;
    if (steerDev.once) steerDev.refuse = '';
    if (code === 'input_not_empty' && body && body.clear === true) {
      // Send anyway: cleared, then sent.
    } else {
      const extra = code === 'work_running' ? { stops: ['1 shell: npm run dev', 'Background agent: researcher'] } : code === 'dialog_open' ? { state: 'permission' } : code === 'mode_not_set' ? { mode: 'plan' } : {};
      if (code === 'work_running' && body && body.force === true) {
        // End and stop it: goes through below.
      } else {
        entry(409);
        const status = code === 'host_offline' ? 409 : code === 'not_allowed' ? 403 : 409;
        return [status, { error: code, ...extra }];
      }
    }
  }
  const now = new Date().toISOString();
  if (op === 'prompt') {
    const t = body && typeof body.text === 'string' ? body.text.trim() : '';
    if (t.length < 2 || t.length > 8000 || /^[!/]/.test(t)) return entry(409), [409, { error: t && /^[!/]/.test(t) ? 'refused_prefix' : 'bad_text' }];
    const queued = s.status === 'working';
    if (!queued) Object.assign(s, { status: 'working', status_since: now, last_prompt: t.slice(0, 200), last_event_at: now });
    entry(200);
    send();
    return [200, { ok: true, outcome: queued ? 'queued' : 'sent' }];
  }
  if (op === 'interrupt') {
    if (s.status !== 'working') return entry(409), [409, { error: 'not_working' }];
    Object.assign(s, { status: 'interrupted', status_since: now });
    entry(200);
    send();
    return [200, { ok: true, outcome: 'interrupted' }];
  }
  if (op === 'mode') {
    const m = body && body.mode;
    if (!['default', 'acceptEdits', 'plan', 'auto'].includes(m)) return entry(409), [409, { error: 'bad_mode' }];
    s.permission_mode = m;
    entry(200);
    send();
    return [200, { ok: true, mode: m }];
  }
  if (op === 'end') {
    Object.assign(s, { status: 'ended', ended_at: now, end_reason: 'prompt_input_exit', status_since: now });
    entry(200);
    send();
    return [200, { ok: true, outcome: 'ended' }];
  }
  return entry(404), [404, { error: 'not_found' }];
}
