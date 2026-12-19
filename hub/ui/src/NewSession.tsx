// Phase 2.3: start a session from the Bridge (docs/PHASE2.md section 17), in the drawer.
// The form, then the launch as it happens: starting, the trust question, running or failed.
// Closing the drawer never cancels a launch; one that needs trust also waits in Needs you.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { HostCaps, Project, Session } from './types';
import { CloseButton, DrawerShell } from './Drawer';
import { projectColour } from './colour';
import { Exact } from './RequestCard';
import type { LaunchesState } from './useLaunches';
import { AttachButton, AttachChips, useAttachments, zoneProps } from './Attach';
import { textBudget } from './attach';
import {
  completions,
  folderProblem,
  hostPlatform,
  joinPath,
  middle,
  pathKind,
  tidyPath,
  labelOf,
  launchBody,
  launchProblems,
  launchRefusal,
  launchWords,
  modeLine,
  modeName,
  offeredModes,
  parseFolders,
  splitPath,
  type Folder,
  type Launch,
  PROMPT_MAX,
} from './steer';

export interface Form {
  host: string;
  cwd: string;
  project: string | null;
  role: string;
  mode: string;
  prompt: string;
}

export function NewSession(p: {
  caps: Record<string, HostCaps>;
  projects: Project[];
  launches: LaunchesState;
  active: string | null;
  setActive: (id: string | null) => void;
  sessions: Session[];
  onOpenTerminal: (s: Session) => void;
  onShowCard: (sid: string) => void;
  onClose: () => void;
}) {
  const hosts = Object.keys(p.caps)
    .filter((h) => p.caps[h].can.launch)
    .sort();
  const launch = p.active ? (p.launches.list.find((x) => x.id === p.active) ?? null) : null;
  return (
    <DrawerShell kind="launch" label="Start a session" holdsKeys={false} onClose={p.onClose}>
      <header class="dh ns-head">
        <div class="dh-row">
          <div class="dh-title">
            <h2 class="dh-who">{launch ? 'Starting a session' : 'New session'}</h2>
          </div>
          <span class="grow" />
          <CloseButton onClose={p.onClose} what="new session" />
        </div>
        <p class="dh-hint">Ordinary Claude Code in tmux on the host (psmux on Windows), the same as one you start by hand.</p>
      </header>
      {hosts.length === 0 ? (
        <div class="ns-body">
          <div class="ns-none">
            <p>No host has launching turned on.</p>
            <p class="ns-how">
              To turn it on for a host, set <code>allow.launch</code> to <code>true</code> in that host's bridge-agent config (
              <code>~/.config/bridge-agent/config.json</code>), then restart its agent. Only the host can turn this on.
            </p>
          </div>
        </div>
      ) : launch ? (
        <Progress launch={launch} launches={p.launches} sessions={p.sessions} onOpenTerminal={p.onOpenTerminal} onShowCard={p.onShowCard} onAnother={() => p.setActive(null)} />
      ) : (
        <LaunchForm hosts={hosts} caps={p.caps} projects={p.projects} launches={p.launches} onStarted={(id) => p.setActive(id)} />
      )}
    </DrawerShell>
  );
}

/** The form is kept for the page's life, so "Back to the form" finds what was typed. */
let kept: Form | null = null;

function LaunchForm({ hosts, caps, projects, launches, onStarted }: { hosts: string[]; caps: Record<string, HostCaps>; projects: Project[]; launches: LaunchesState; onStarted: (id: string) => void }) {
  const first = hosts[0];
  const [f, setF] = useState<Form>(() =>
    kept && hosts.includes(kept.host) ? kept : { host: first, cwd: '', project: null, role: '', mode: caps[first]?.launch?.default_mode ?? 'default', prompt: '' },
  );
  kept = f;
  const set = (patch: Partial<Form>) => setF((x) => ({ ...x, ...patch }));
  const [shown, setShown] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  // 4.1b: files that go with the first prompt.
  const att = useAttachments();
  const promptMax = textBudget(PROMPT_MAX, att.chips.length);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [foldersErr, setFoldersErr] = useState('');

  const modes = offeredModes(caps[f.host]?.launch?.modes);
  // Windows or not: the hub's word, else the host's launch roots, else its folders.
  const plat = hostPlatform(caps[f.host]?.platform, caps[f.host]?.launch?.roots, folders.map((x) => x.path));
  const typedKind = pathKind(f.cwd.trim());
  const liveProblem = f.cwd.trim() && typedKind !== null ? folderProblem(f.cwd, plat.win) : null;
  useEffect(() => {
    let live = true;
    setFolders([]);
    setFoldersErr('');
    fetch('/api/hosts/' + encodeURIComponent(f.host) + '/folders', { cache: 'no-store' })
      .then(async (r) => {
        if (!live) return;
        if (r.ok) setFolders(parseFolders(await r.json()));
        else setFoldersErr(r.status === 409 ? `The agent on ${f.host} is not connected.` : 'Could not list folders for this host.');
      })
      .catch(() => live && setFoldersErr('Could not reach the hub for folders.'));
    return () => {
      live = false;
    };
  }, [f.host]);

  // Registry projects that have a folder on this host, in registry order.
  const projectFolders = useMemo(() => {
    const out: { p: Project; path: string }[] = [];
    for (const pr of projects) {
      const fo = folders.find((x) => x.project === pr.id);
      if (fo) out.push({ p: pr, path: fo.path });
    }
    return out;
  }, [projects, folders]);

  const pickHost = (h: string) => {
    if (h === f.host) return;
    set({ host: h, project: null, cwd: '', mode: caps[h]?.launch?.default_mode && offeredModes(caps[h]?.launch?.modes).includes(caps[h].launch!.default_mode) ? caps[h].launch!.default_mode : offeredModes(caps[h]?.launch?.modes)[0] ?? 'default' });
  };

  const submit = async () => {
    if (sending.current) return;
    const cwd = tidyPath(f.cwd);
    // What is sent is what is shown: the field takes the tidied path before sending.
    if (cwd !== f.cwd) set({ cwd });
    const probs = launchProblems({ ...f, cwd, modes, win: plat.win, attached: att.chips.length, max: promptMax });
    setShown(probs);
    setRefused('');
    if (Object.keys(probs).length || !att.ready) return;
    sending.current = true;
    setBusy(true);
    const r = await launches.start(launchBody({ ...f, cwd }, att.ids, promptMax));
    sending.current = false;
    setBusy(false);
    if ('launch' in r) {
      att.clear();
      kept = { ...f, prompt: '' };
      onStarted(r.launch.id);
    } else setRefused(launchRefusal(r.code, f.host));
  };

  const label = labelOf(f.project, f.role);
  return (
    <form
      class="ns-body ns-form"
      onSubmit={(e) => {
        e.preventDefault();
      }}
    >
      <fieldset class="ns-field">
        <legend class="ns-label">Host</legend>
        <div class="ns-hosts" role="radiogroup" aria-label="Host">
          {hosts.map((h) => (
            <button key={h} type="button" role="radio" aria-checked={f.host === h} class={'ns-host' + (f.host === h ? ' on' : '')} data-host={h} onClick={() => pickHost(h)}>
              <i class="hd" aria-hidden="true" />
              {h}
            </button>
          ))}
        </div>
        {shown.host && <p class="ns-err">{shown.host}</p>}
      </fieldset>

      <fieldset class="ns-field">
        <legend class="ns-label">Project</legend>
        {projectFolders.length ? (
          <div class="ns-projects">
            {projectFolders.map(({ p: pr, path }) => (
              <button
                key={pr.id}
                type="button"
                class={'ns-project' + (f.project === pr.id ? ' on' : '')}
                aria-pressed={f.project === pr.id}
                data-project={pr.id}
                title={path}
                style={{ '--pc': projectColour(pr.colour) }}
                onClick={() => (f.project === pr.id ? set({ project: null }) : set({ project: pr.id, cwd: path }))}
              >
                <i class="pdot" aria-hidden="true" />
                {pr.name}
              </button>
            ))}
          </div>
        ) : (
          <p class="ns-quiet">{foldersErr || `No registry project has a folder on ${f.host} yet. Type a folder below.`}</p>
        )}
      </fieldset>

      <div class="ns-field">
        <label class="ns-label" for="ns-cwd">
          Folder
        </label>
        <FolderField
          host={f.host}
          win={plat.win}
          value={f.cwd}
          folders={folders}
          onChange={(cwd) => {
            const pf = projectFolders.find((x) => x.p.id === f.project);
            set({ cwd, project: pf && tidyPath(cwd) === pf.path ? f.project : null });
          }}
        />
        {shown.cwd ? <p class="ns-err">{shown.cwd}</p> : liveProblem ? <p class="ns-err" data-path-problem="">{liveProblem}</p> : null}
      </div>

      <div class="ns-field ns-role">
        <label class="ns-label" for="ns-role">
          Role <span class="ns-opt">optional</span>
        </label>
        <div class="ns-rolerow">
          <input
            id="ns-role"
            class="dz-input"
            type="text"
            value={f.role}
            maxLength={40}
            placeholder={f.project ? 'lead-dev' : 'choose a project first'}
            disabled={!f.project}
            autocomplete="off"
            spellcheck={false}
            onInput={(e) => set({ role: (e.currentTarget as HTMLInputElement).value.toLowerCase() })}
          />
          <span class="ns-labelprev" aria-live="polite">
            {label ? (
              <>
                label <code>{label}</code>
              </>
            ) : (
              'no label'
            )}
          </span>
        </div>
        {shown.role && <p class="ns-err">{shown.role}</p>}
      </div>

      <fieldset class="ns-field">
        <legend class="ns-label">Permission mode</legend>
        <div class="ns-modes" role="radiogroup" aria-label="Permission mode">
          {modes.map((m) => (
            <button key={m} type="button" role="radio" aria-checked={f.mode === m} class={'ns-mode' + (f.mode === m ? ' on' : '')} data-mode={m} onClick={() => set({ mode: m })}>
              <span class="ns-modename">
                <i class="ns-radio" aria-hidden="true" />
                {modeName(m)}
                {m === caps[f.host]?.launch?.default_mode && <span class="ns-default">host default</span>}
              </span>
              <span class="ns-modeline">{modeLine(m)}</span>
            </button>
          ))}
        </div>
        {shown.mode && <p class="ns-err">{shown.mode}</p>}
      </fieldset>

      <div {...zoneProps(att, 'ns-field')}>
        <div class="ns-labelrow">
          <label class="ns-label" for="ns-prompt">
            First prompt <span class="ns-opt">optional</span>
          </label>
          <AttachButton a={att} label="Attach files to the first prompt" />
        </div>
        <textarea id="ns-prompt" class="ask-text ns-prompt" rows={3} value={f.prompt} maxLength={promptMax} onInput={(e) => set({ prompt: (e.currentTarget as HTMLTextAreaElement).value })} />
        <AttachChips a={att} />
        {shown.prompt ? (
          <p class="ns-err">{shown.prompt}</p>
        ) : (
          <p class="ns-quiet">{att.wait || (att.chips.length ? 'Sent once Claude Code is ready, with the files; the prompt may be empty.' : 'Sent once Claude Code is ready, as if typed. Paste, drop or attach files to send them too.')}</p>
        )}
      </div>

      <div class="ns-actions">
        {refused && (
          <p class="dz-error" role="alert">
            {refused}
          </p>
        )}
        <button type="button" class="dbtn ns-start" data-start="" aria-busy={busy ? 'true' : undefined} disabled={!att.ready} onClick={() => void submit()}>
          {busy ? 'Starting…' : `Start on ${f.host}`}
        </button>
      </div>
    </form>
  );
}

/** A folder box with suggestions: recent and registry folders, then sub-folders one level at a time. */
function FolderField({ host, win, value, folders, onChange }: { host: string; win: boolean; value: string; folders: Folder[]; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<{ value: string; label: string; hint: string }[]>([]);
  const [active, setActive] = useState(-1);
  const [note, setNote] = useState('');
  const cache = useRef(new Map<string, string[]>());
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    cache.current.clear();
  }, [host, win]);
  useEffect(() => () => {
    clearTimeout(timer.current);
    ctl.current?.abort();
  }, []);

  const suggest = (v: string) => {
    clearTimeout(timer.current);
    ctl.current?.abort();
    const sp = splitPath(v, win);
    if (!sp) {
      // Not a path yet: the known folders that contain what is typed (shortened in the middle,
      // so the last folder name stays readable).
      const q = v.toLowerCase();
      setItems(folders.filter((x) => x.path.toLowerCase().includes(q)).slice(0, 12).map((x) => ({ value: x.path, label: middle(x.path, 72), hint: x.kind === 'registry' ? 'project' : 'recent' })));
      setNote('');
      setActive(-1);
      return;
    }
    const show = (dirs: string[]) => {
      const c = completions(dirs, sp.partial);
      // Keep the separator he typed (on Windows `\` unless he uses `/`).
      setItems(c.map((d) => ({ value: joinPath(sp.parent, d, sp.sep) + sp.sep, label: d + sp.sep, hint: '' })));
      setNote(c.length ? '' : dirs.length ? 'No matching folder here.' : 'No sub-folders here.');
      setActive(c.length ? 0 : -1);
    };
    const have = cache.current.get(sp.parent);
    if (have) return show(have);
    // Debounced and cancellable: typing never waits for this.
    timer.current = setTimeout(() => {
      const c = new AbortController();
      ctl.current = c;
      setNote('…');
      fetch('/api/hosts/' + encodeURIComponent(host) + '/dirs?path=' + encodeURIComponent(sp.parent), { cache: 'no-store', signal: c.signal })
        .then(async (r) => {
          if (c.signal.aborted) return;
          if (!r.ok) {
            let code = '';
            try {
              code = String(((await r.json()) as { error?: unknown }).error ?? '');
            } catch {
              code = '';
            }
            setItems([]);
            setNote(code === 'outside_roots' ? 'Outside the folders this host allows.' : code === 'bad_cwd' || r.status === 404 ? 'No such folder.' : r.status === 409 ? `The agent on ${host} is not connected.` : 'Could not list this folder.');
            return;
          }
          const j = (await r.json()) as { dirs?: unknown };
          const dirs = Array.isArray(j.dirs) ? j.dirs.filter((x): x is string => typeof x === 'string') : [];
          cache.current.set(sp.parent, dirs);
          show(dirs);
        })
        .catch(() => {
          if (!c.signal.aborted) setNote('Could not reach the hub.');
        });
    }, 220);
  };

  const accept = (i: number) => {
    const it = items[i];
    if (!it) return;
    onChange(it.value);
    setOpen(true);
    suggest(it.value);
    input.current?.focus();
  };

  return (
    <div class="ff">
      <input
        ref={input}
        id="ns-cwd"
        class="dz-input ff-input"
        type="text"
        role="combobox"
        aria-expanded={open && (items.length > 0 || !!note)}
        aria-controls="ff-list"
        aria-activedescendant={active >= 0 ? 'ff-' + active : undefined}
        aria-autocomplete="list"
        autocomplete="off"
        spellcheck={false}
        placeholder={win ? 'E:\\src\\…' : '/home/joe/src/…'}
        value={value}
        onFocus={() => {
          setOpen(true);
          suggest(value);
        }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onInput={(e) => {
          const v = (e.currentTarget as HTMLInputElement).value;
          onChange(v);
          setOpen(true);
          suggest(v);
        }}
        onKeyDown={(e) => {
          if (!open || !items.length) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((a) => (a + 1) % items.length);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => (a <= 0 ? items.length - 1 : a - 1));
          } else if ((e.key === 'Enter' || e.key === 'Tab') && active >= 0) {
            e.preventDefault();
            accept(active);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
      />
      {open && (items.length > 0 || note) && (
        <ul id="ff-list" class="ff-list" role="listbox" aria-label="Folders">
          {items.map((it, i) => (
            <li
              key={it.value}
              title={it.value}
              id={'ff-' + i}
              role="option"
              aria-selected={i === active}
              class={'ff-item' + (i === active ? ' on' : '')}
              onMouseDown={(e) => {
                e.preventDefault();
                accept(i);
              }}
            >
              <span class="ff-name">
                <Exact text={it.label} />
              </span>
              {it.hint && <span class="ff-hint">{it.hint}</span>}
            </li>
          ))}
          {note && <li class="ff-note">{note}</li>}
        </ul>
      )}
    </div>
  );
}

/** The launch as it happens. */
function Progress({
  launch,
  launches,
  sessions,
  onOpenTerminal,
  onShowCard,
  onAnother,
}: {
  launch: Launch;
  launches: LaunchesState;
  sessions: Session[];
  onOpenTerminal: (s: Session) => void;
  onShowCard: (sid: string) => void;
  onAnother: () => void;
}) {
  const sawTrust = useRef(launch.state === 'needs_trust');
  if (launch.state === 'needs_trust') sawTrust.current = true;
  const s = launch.session_id ? (sessions.find((x) => x.id === launch.session_id) ?? null) : null;
  const done = launch.state === 'running';
  const bad = launch.state === 'failed' || launch.state === 'declined' || launch.state === 'unknown';
  // When it is running, light its card up on the map once.
  const lit = useRef(false);
  useEffect(() => {
    if (done && launch.session_id && !lit.current) {
      lit.current = true;
      onShowCard(launch.session_id);
    }
  }, [done, launch.session_id, !!s]);

  const step = (k: 'start' | 'trust' | 'run') => {
    if (k === 'start') return launch.state === 'starting' && !sawTrust.current ? 'now' : 'done';
    if (k === 'trust') return launch.state === 'needs_trust' ? 'now' : launch.state === 'declined' ? 'bad' : 'done';
    return done ? 'done' : bad ? 'bad' : launch.state === 'starting' && sawTrust.current ? 'now' : 'todo';
  };
  return (
    <div class="ns-body ns-progress" aria-live="polite">
      <p class="ns-what">
        <span class="ns-host-chip">{launch.host}</span>
        <code>
          <Exact text={launch.cwd} />
        </code>
        {launch.label && (
          <span class="ns-lab">
            as <code>{launch.label}</code>
          </span>
        )}
        <span class="ns-lab">· {modeName(launch.mode)}</span>
      </p>
      <ol class="ns-steps">
        <li class={'ns-step s-' + step('start')}>
          <i class="ns-dot" aria-hidden="true" />
          <span>Starting Claude Code</span>
        </li>
        {(sawTrust.current || launch.state === 'needs_trust') && (
          <li class={'ns-step s-' + step('trust')}>
            <i class="ns-dot" aria-hidden="true" />
            <div class="ns-stepbody">
              <span>Trust the folder</span>
              {launch.state === 'needs_trust' && <TrustAsk launch={launch} launches={launches} />}
            </div>
          </li>
        )}
        <li class={'ns-step s-' + step('run')}>
          <i class="ns-dot" aria-hidden="true" />
          <div class="ns-stepbody">
            <span>{done ? 'Running' : 'Ready for work'}</span>
            {done && (
              <div class="ns-done">
                {s && s.terminal && (
                  <button type="button" class="dbtn" data-open-terminal="" onClick={() => onOpenTerminal(s)}>
                    Open terminal
                  </button>
                )}
                {launch.session_id && (
                  <button type="button" class="linkish" onClick={() => onShowCard(launch.session_id as string)}>
                    Show its card
                  </button>
                )}
                {!s && <span class="ns-quiet">Its card appears when Claude Code sends its first event.</span>}
              </div>
            )}
          </div>
        </li>
      </ol>
      {bad && (
        <p class="dz-error ns-fail" role="alert">
          {launchWords(launch.state, launch.code, launch.cwd, launch.host)}
        </p>
      )}
      <div class="ns-actions">
        <button type="button" class="linkish" onClick={onAnother}>
          {bad ? 'Back to the form' : 'Start another session'}
        </button>
      </div>
    </div>
  );
}

/** "Claude Code asks whether to trust <folder>": Trust it / Do not. Used in the drawer and on its card. */
export function TrustAsk({ launch, launches }: { launch: Launch; launches: LaunchesState }) {
  const [busy, setBusy] = useState<'' | 'yes' | 'no'>('');
  const [err, setErr] = useState('');
  const once = useRef(false);
  const answer = async (yes: boolean) => {
    if (once.current) return;
    once.current = true;
    setBusy(yes ? 'yes' : 'no');
    setErr('');
    const code = await launches.trust(launch.id, yes);
    if (code) {
      once.current = false;
      setBusy('');
      setErr(launchRefusal(code, launch.host));
    }
  };
  return (
    <div class="trust" role="group" aria-label="Trust this folder?">
      <p class="trust-q">{launchWords('needs_trust', '', launch.cwd)}</p>
      {err && (
        <p class="dz-error" role="alert">
          {err}
        </p>
      )}
      <div class="dz-row">
        <button type="button" class="dz-btn trust-yes" data-trust="yes" disabled={!!busy} onClick={() => void answer(true)}>
          {busy === 'yes' ? 'Trusting…' : 'Trust it'}
        </button>
        <button type="button" class="dz-btn deny" data-trust="no" disabled={!!busy} onClick={() => void answer(false)}>
          {busy === 'no' ? 'Closing…' : 'Do not'}
        </button>
      </div>
    </div>
  );
}
