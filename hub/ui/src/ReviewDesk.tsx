// Phase 3.1: the review desk (docs/PHASE3.md sections 4.2 to 4.4). It takes the screen over.
// Read | Changes | Source over one draft per file; comments anchored in the submitted text;
// the verdict with five seconds to undo. Everything in a review is untrusted text: rendered as
// text, through the small renderer (mdrender.ts), with hidden characters as visible tokens.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Project, Session } from './types';
import { projectColour } from './colour';
import { Exact } from './RequestCard';
import { unauthorized } from './auth';
import { decorate, isMarkdown, pointToSource, render, selectionRange, tidyRange, type Block, type Insert, type Mark, type Piece } from './mdrender';
import { addedRanges, deletions, mapAtoB, mapBtoA, normalize, wordDiff, withEol, type Op } from './textdiff';
import { AudioDesk, type EditOps } from './AudioDesk';
import { parseEdit, type AudioEdit } from './audio';
import { mix } from './colour';
import {
  askerWords,
  DRAFT_SAVED,
  draftStep,
  draftWords,
  fileLabel,
  goneWords,
  parseComment,
  parseReview,
  saveFailure,
  secondsLeft,
  verdictBody,
  VERDICT_IDLE,
  verdictStep,
  verdictWord,
  marksCountingWords,
  type DraftEvent,
  type DraftState,
  type Review,
  type ReviewComment,
  type ReviewFile,
  type Verdict,
  type VerdictEvent,
  type VerdictState,
} from './review';

type View = 'read' | 'changes' | 'source';
type ChangesMode = 'since' | 'against' | 'mine';

const SAVE_DEBOUNCE_MS = 1000;

async function send(method: string, path: string, action: string, body?: unknown, keepalive = false): Promise<{ status: number; json: unknown }> {
  try {
    const r = await fetch(path, {
      method,
      cache: 'no-store',
      keepalive,
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Action': action },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    if (r.status === 401) unauthorized();
    return { status: r.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

const base = (id: string) => '/api/reviews/' + encodeURIComponent(id);

/** Project name, role and colour: from the session if it is known, else the registry by label. */
function whoOf(r: Review, sessions: Session[], projects: Project[]) {
  const s = r.session_id ? sessions.find((x) => x.id === r.session_id) : undefined;
  const pid = r.project_id ?? s?.project_id ?? (r.label.includes('/') ? r.label.slice(0, r.label.indexOf('/')) : r.label);
  const p = projects.find((x) => x.id === pid);
  return {
    project: r.project_name || s?.project_name || p?.name || pid || 'no project',
    colour: projectColour(r.colour ?? s?.colour ?? p?.colour ?? null),
  };
}

export function ReviewDesk({ id, sessions, projects, refresh, onClose, onOpen }: { id: string; sessions: Session[]; projects: Project[]; refresh: number; onClose: () => void; onOpen: (id: string) => void }) {
  const [review, setReview] = useState<Review | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [earlier, setEarlier] = useState<Record<string, Review>>({});
  const [fileIdx, setFileIdx] = useState(0);
  const [view, setView] = useState<View>('read');
  const [mode, setMode] = useState<ChangesMode>('since');
  const [drafts, setDrafts] = useState<Record<number, string | null>>({});
  const [saves, setSaves] = useState<Record<number, DraftState>>({});
  const [comments, setComments] = useState<ReviewComment[]>([]);
  // 3.2: the audio files' edit lists, and how their saving goes (one state for all of them).
  const [edits, setEdits] = useState<AudioEdit[]>([]);
  const [editSave, setEditSave] = useState<{ busy: number; why: string; touched: boolean }>({ busy: 0, why: '', touched: false });
  const [verdict, setVerdict] = useState<VerdictState>(VERDICT_IDLE);
  const [note, setNote] = useState('');
  const [now, setNow] = useState(Date.now());
  const first = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);

  // ---- load ------------------------------------------------------------------------------
  const load = async (initial: boolean) => {
    const r = await fetch(base(id), { cache: 'no-store' }).then(
      async (x) => ({ status: x.status, json: x.ok ? await x.json().catch(() => null) : null }),
      () => ({ status: 0, json: null }),
    );
    if (r.status === 401) unauthorized();
    const rv = r.status === 200 ? parseReview(r.json) : null;
    if (!rv) {
      if (initial) setLoadErr(r.status === 404 ? 'This review is no longer on the hub.' : r.status === 0 ? 'Could not reach the hub.' : `The hub answered ${r.status}.`);
      return;
    }
    setReview(rv);
    if (initial) {
      const d: Record<number, string | null> = {};
      for (const f of rv.files) d[f.position] = f.edited_text === null ? null : normalize(f.edited_text).text;
      setDrafts(d);
      setComments(rv.comments);
      setEdits(rv.files.flatMap((x) => x.edits));
      setNote(rv.state === 'answered' ? rv.note : '');
      setView(rv.version > 1 && rv.state === 'pending' ? 'changes' : 'read');
    } else if (rv.state !== 'pending') {
      // Answered or gone elsewhere: what is stored now is what counts.
      setComments(rv.comments);
      setEdits(rv.files.flatMap((x) => x.edits));
    }
  };
  useEffect(() => {
    void load(true);
  }, [id]);
  useEffect(() => {
    if (!first.current) void load(false);
    first.current = false;
  }, [refresh]);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [review?.id]);

  // Earlier versions of the thread: for "Since v(n-1)" and their comments.
  useEffect(() => {
    if (!review) return;
    for (const v of review.versions) {
      if (v.version >= review.version || earlier[v.id]) continue;
      void fetch(base(v.id), { cache: 'no-store' })
        .then((x) => (x.ok ? x.json() : null))
        .then((j) => {
          const e = parseReview(j);
          if (e) setEarlier((m) => ({ ...m, [e.id]: e }));
        })
        .catch(() => {});
    }
  }, [review?.id]);

  // ---- drafts ----------------------------------------------------------------------------
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const latest = useRef<Record<number, string | null>>({});
  latest.current = drafts;
  const reviewRef = useRef(review);
  reviewRef.current = review;
  const dirty = useRef(new Set<number>());
  const step = (pos: number, e: DraftEvent) => setSaves((m) => ({ ...m, [pos]: draftStep(m[pos] ?? DRAFT_SAVED, e) }));

  const save = async (pos: number, keepalive = false) => {
    const r = reviewRef.current;
    const f = r?.files.find((x) => x.position === pos);
    if (!r || !f) return;
    clearTimeout(timers.current.get(pos));
    timers.current.delete(pos);
    dirty.current.delete(pos);
    const d = latest.current[pos] ?? null;
    step(pos, { t: 'send' });
    const res = await send('PUT', `${base(r.id)}/files/${pos}`, 'review', { edited_text: d === null ? null : withEol(d, f.eol) }, keepalive);
    if (res.status >= 200 && res.status < 300) step(pos, { t: 'ok' });
    else {
      dirty.current.add(pos);
      step(pos, { t: 'fail', why: saveFailure(res.status, res.json) });
    }
  };
  const flushAll = async (keepalive = false) => {
    await Promise.all([...dirty.current].map((p) => save(p, keepalive)));
  };
  // A pending save that comes back "ok" after a newer edit saves again.
  useEffect(() => {
    for (const [p, s] of Object.entries(saves)) {
      const pos = Number(p);
      if (s.status === 'pending' && !timers.current.has(pos)) timers.current.set(pos, setTimeout(() => void save(pos), SAVE_DEBOUNCE_MS));
    }
  }, [saves]);

  const setDraft = (f: ReviewFile, text: string) => {
    const sub = normalize(f.text).text;
    const d = text === sub ? null : text;
    setDrafts((m) => ({ ...m, [f.position]: d }));
    latest.current = { ...latest.current, [f.position]: d };
    dirty.current.add(f.position);
    clearTimeout(timers.current.get(f.position));
    timers.current.delete(f.position);
    step(f.position, { t: 'edit' });
  };
  // Leaving the desk (or closing the tab) flushes what is not yet saved.
  useEffect(() => {
    const out = () => void flushAll(true);
    window.addEventListener('pagehide', out);
    return () => {
      window.removeEventListener('pagehide', out);
      out();
    };
  }, []);

  // ---- audio edits: each saved as it is made (section 10.2) ------------------------------------
  const editOps: EditOps = useMemo(() => {
    const run = async (method: string, path: string, body?: unknown) => {
      setEditSave((s) => ({ busy: s.busy + 1, why: s.why, touched: true }));
      const r = await send(method, `${base(id)}${path}`, 'review', body);
      const ok = r.status >= 200 && r.status < 300;
      const why = ok ? '' : saveFailure(r.status, r.json);
      setEditSave((s) => ({ busy: Math.max(0, s.busy - 1), why: ok ? '' : why, touched: true }));
      return { ok, why, json: r.json, status: r.status };
    };
    const said = (why: string, status: number) => (status === 409 ? 'The review is no longer open: nothing more can be added.' : `Not saved: ${why}.`);
    return {
      add: async (body) => {
        const r = await run('POST', '/edits', body);
        const e = r.ok ? parseEdit(r.json, body.position) : null;
        if (!e) return r.ok ? 'The hub answered, but not with the edit. Reload to see what was stored.' : said(r.why, r.status);
        setEdits((l) => [...l.filter((x) => x.id !== e.id), e]);
        return '';
      },
      update: async (e, patch) => {
        const r = await run('PUT', `/edits/${encodeURIComponent(e.id)}`, patch);
        if (!r.ok) return said(r.why, r.status);
        const n = parseEdit(r.json, e.position) ?? { ...e, ...patch };
        setEdits((l) => l.map((x) => (x.id === e.id ? n : x)));
        return '';
      },
      remove: async (e) => {
        const r = await run('DELETE', `/edits/${encodeURIComponent(e.id)}`);
        if (!r.ok && r.status !== 404) return said(r.why, r.status);
        setEdits((l) => l.filter((x) => x.id !== e.id));
        return '';
      },
    };
  }, [id]);

  // ---- the verdict -------------------------------------------------------------------------
  const vRef = useRef(verdict);
  vRef.current = verdict;
  const dispatch = (e: VerdictEvent, keepalive = false) => {
    const r = verdictStep(vRef.current, e);
    vRef.current = r.state;
    setVerdict(r.state);
    if (r.post && reviewRef.current && r.state.phase === 'sending') {
      const rv = reviewRef.current;
      const st = r.state;
      void (async () => {
        await flushAll(keepalive); // his edits are stored before the verdict fixes them
        const res = await send('POST', `${base(rv.id)}/verdict`, 'verdict', verdictBody(st.verdict, st.note), keepalive);
        dispatch({ t: 'result', status: res.status, body: res.json, host: rv.host, waiting: rv.waiting });
        if (res.status >= 200 && res.status < 300) void load(false);
      })();
    }
  };
  useEffect(() => {
    if (verdict.phase !== 'counting') return;
    const t = setInterval(() => {
      setNow(Date.now());
      dispatch({ t: 'tick', now: Date.now() });
    }, 200);
    return () => clearInterval(t);
  }, [verdict.phase]);
  useEffect(() => () => dispatch({ t: 'leave' }, true), []);

  // ---- Esc: leaves a text box first, then the desk ------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey) return;
      const a = document.activeElement as HTMLElement | null;
      if (a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT' || a.isContentEditable)) {
        e.preventDefault();
        a.blur();
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!review) {
    return (
      <div class="desk">
        <DeskHead onClose={onClose}>
          <h1 ref={heading} tabIndex={-1} class="desk-title">
            {loadErr ? 'Review' : 'Opening the review…'}
          </h1>
        </DeskHead>
        {loadErr && (
          <p class="desk-msg" role="alert">
            {loadErr}
          </p>
        )}
      </div>
    );
  }

  const f = review.files[Math.min(fileIdx, review.files.length - 1)];
  const prev = review.versions.filter((v) => v.version < review.version).sort((a, b) => b.version - a.version)[0];
  const prevReview = prev ? earlier[prev.id] : undefined;
  const prevFile = prevReview?.files.find((x) => x.path === f.path);
  const sent = verdict.phase === 'sending' || verdict.phase === 'sent' || verdict.phase === 'final';
  const editable = review.state === 'pending' && verdict.phase !== 'sending' && verdict.phase !== 'sent' && verdict.phase !== 'final';
  const anyEdits = review.files.some((x) => x.kind === 'text' && drafts[x.position] != null);
  const who = whoOf(review, sessions, projects);
  const editState: DraftState = editSave.why ? { status: 'failed', again: false, why: editSave.why } : editSave.busy ? { status: 'saving', again: false, why: '' } : DRAFT_SAVED;
  const status = draftWords([...review.files.map((x) => saves[x.position] ?? DRAFT_SAVED), editState]);
  const showStatus = review.state === 'pending' && (anyEdits || Object.keys(saves).length > 0 || editSave.touched);
  const isAudio = f.kind === 'audio';
  const hasAudio = review.files.some((x) => x.kind === 'audio');
  const audioEdits = edits.length;
  const prevAudio = prevReview && isAudio ? prevReview.files.find((x) => x.path === f.path && x.kind === 'audio') ?? null : null;

  const verdictPanel = (
    <VerdictPanel
      review={review}
      verdict={verdict}
      note={note}
      setNote={setNote}
      anyEdits={anyEdits}
      audio={hasAudio ? { edits: audioEdits } : null}
      editable={editable}
      sent={sent}
      now={now}
      choose={(v) => dispatch({ t: 'choose', verdict: v, note, now: Date.now() })}
      undo={() => dispatch({ t: 'undo' })}
    />
  );

  return (
    <div class={'desk' + (isAudio ? ' is-audio' : '')} data-review-id={review.id} style={{ '--pc': who.colour, '--pcbg': mix(who.colour, '#0B1020', 0.78), '--pctext': mix(who.colour, '#FFFFFF', 0.3) }}>
      <DeskHead onClose={onClose}>
        <div class="desk-id">
          <p class="desk-who">
            <i class="pdot" aria-hidden="true" style={{ '--pc': who.colour }} />
            <Exact text={who.project} />
            {' · from '}
            {askerWords(review)}
            {' · '}
            {review.host}
          </p>
          <h1 ref={heading} tabIndex={-1} class="desk-title">
            <Exact text={review.title} />
          </h1>
        </div>
        <div class="desk-versions" role="group" aria-label="Version">
          {review.versions.map((v) => (
            <button
              key={v.id}
              type="button"
              class={'desk-ver' + (v.id === review.id ? ' on' : '')}
              aria-pressed={v.id === review.id}
              data-version={v.version}
              title={v.state === 'pending' ? 'Waiting for you' : v.state === 'gone' ? 'No longer open' : v.verdict ? verdictWord(v.verdict) : ''}
              onClick={() => v.id !== review.id && onOpen(v.id)}
            >
              v{v.version}
            </button>
          ))}
        </div>
        {!isAudio && <div class="desk-views" role="group" aria-label="View">
          {(['read', 'changes', 'source'] as View[]).map((v) => (
            <button key={v} type="button" class={'desk-view' + (view === v ? ' on' : '')} aria-pressed={view === v} data-view={v} onClick={() => setView(v)}>
              {v === 'read' ? 'Read' : v === 'changes' ? 'Changes' : 'Source'}
            </button>
          ))}
        </div>}
        {showStatus && (
          <span class={'desk-save ' + status.cls} role="status" aria-live="polite" data-save={status.cls}>
            {status.text}
          </span>
        )}
      </DeskHead>
      {review.files.length > 1 && (
        <div class="desk-files" role="tablist" aria-label="Files">
          {review.files.map((x, k) => {
            const marked = drafts[x.position] != null || comments.some((c) => c.path === x.path) || edits.some((e) => e.position === x.position);
            return (
              <button key={x.position} type="button" role="tab" aria-selected={k === fileIdx} class={'desk-file' + (k === fileIdx ? ' on' : '')} onClick={() => setFileIdx(k)} title={x.path}>
                {x.kind === 'audio' && <AudioIcon />}
                <Exact text={fileLabel(x)} />
                {marked && <i class="desk-filemark" aria-label=" (has comments or edits)" />}
              </button>
            );
          })}
        </div>
      )}
      {isAudio ? (
        <AudioDesk
          key={review.id + ':' + f.position}
          review={review}
          f={f}
          colour={who.colour}
          editable={editable}
          edits={edits.filter((e) => e.position === f.position)}
          prevVersion={prev?.version ?? 0}
          prevId={prevReview?.id ?? null}
          prevFile={prevAudio}
          prevLoading={!!prev && !prevReview}
          ops={editOps}
        >
          {verdictPanel}
        </AudioDesk>
      ) : (
        <FileDesk
          key={review.id + ':' + f.position}
          review={review}
          f={f}
          draft={drafts[f.position] ?? null}
          setDraft={(t) => setDraft(f, t)}
          comments={comments}
          setComments={setComments}
          editable={editable}
          view={view}
          mode={mode}
          setMode={setMode}
          prevVersion={prev?.version ?? 0}
          prevFile={prevFile ?? null}
          prevLoading={!!prev && !prevReview}
          earlier={review.versions.filter((v) => v.version < review.version).map((v) => earlier[v.id]).filter((x): x is Review => !!x)}
        >
          {verdictPanel}
        </FileDesk>
      )}
    </div>
  );
}

function AudioIcon() {
  return (
    <svg class="desk-fileic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />
    </svg>
  );
}

function DeskHead({ onClose, children }: { onClose: () => void; children: preact.ComponentChildren }) {
  return (
    <header class="desk-head">
      <button type="button" class="desk-back" data-desk-back="" onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M15 6l-6 6 6 6" />
        </svg>
        Bridge
      </button>
      {children}
    </header>
  );
}

// ---- one file: the page and the side panel ------------------------------------------------

function FileDesk(p: {
  review: Review;
  f: ReviewFile;
  draft: string | null;
  setDraft: (t: string) => void;
  comments: ReviewComment[];
  setComments: (fn: (c: ReviewComment[]) => ReviewComment[]) => void;
  editable: boolean;
  view: View;
  mode: ChangesMode;
  setMode: (m: ChangesMode) => void;
  prevVersion: number;
  prevFile: ReviewFile | null;
  prevLoading: boolean;
  earlier: Review[];
  children: preact.ComponentChildren;
}) {
  const { review, f, draft, editable, view } = p;
  const sub = useMemo(() => normalize(f.text), [f.text]);
  const cur = draft ?? sub.text;
  const md = isMarkdown(f.path);
  const ops = useMemo(() => (draft === null ? null : wordDiff(sub.text, draft)), [sub.text, draft]);
  const blocks = useMemo(() => render(cur, md), [cur, md]);

  // This file's comments, in order of place, numbered; each placed on the page when its submitted
  // passage is still there unchanged.
  const mine = useMemo(() => p.comments.filter((c) => c.path === f.path).sort((a, b) => a.start - b.start || a.end - b.end), [p.comments, f.path]);
  const placed = useMemo(() => {
    const m = new Map<string, { start: number; end: number } | null>();
    for (const c of mine) {
      const s = sub.toNorm[Math.min(c.start, sub.toNorm.length - 1)];
      const e = sub.toNorm[Math.min(c.end, sub.toNorm.length - 1)];
      m.set(c.id, ops ? mapAtoB(ops, s, e) : { start: s, end: e });
    }
    return m;
  }, [mine, ops, sub]);

  const [active, setActive] = useState<string | null>(null);
  const [sel, setSel] = useState<{ start: number; end: number; quote: string } | null>(null);
  const [selNote, setSelNote] = useState('');
  const pageRef = useRef<HTMLElement>(null);

  const readMarks: Mark[] = [
    ...(ops ? addedRanges(ops).map((r) => ({ ...r, cls: 'mine' })) : []),
    ...mine.flatMap((c, k) => {
      const r = placed.get(c.id);
      return r ? [{ ...r, cls: 'cmt' + (active === c.id ? ' on' : ''), id: c.id, n: k + 1 }] : [];
    }),
  ];

  // Selection on the page → a range of the submitted text.
  const onSelect = () => {
    if (view !== 'read' || !editable) return;
    const root = pageRef.current;
    const s = window.getSelection();
    if (!root || !s || s.rangeCount === 0 || s.isCollapsed) return;
    const r = s.getRangeAt(0);
    if (!root.contains(r.startContainer) || !root.contains(r.endContainer)) return;
    const a = domPoint(r.startContainer, r.startOffset, root);
    const b = domPoint(r.endContainer, r.endOffset, root);
    if (a === null || b === null) return;
    const raw = selectionRange(a, b);
    const t = raw && tidyRange(cur, raw.start, raw.end);
    if (!t) return;
    const inSub = ops ? mapBtoA(ops, t.start, t.end) : t;
    if (!inSub) {
      setSel(null);
      setSelNote('That passage includes your own edits. Comments stay on the text as submitted: select text you have not changed.');
      return;
    }
    setSelNote('');
    const start = sub.toRaw[inSub.start];
    const end = sub.toRaw[inSub.end];
    setSel({ start, end, quote: f.text.slice(start, end) });
  };

  // Changes: which pair of texts.
  const cmp: { a: string; b: string; addCls: string; title: string } | null = (() => {
    if (view !== 'changes') return null;
    if (p.mode === 'mine' || !p.prevVersion) return draft === null ? null : { a: sub.text, b: draft, addCls: 'mine', title: 'My edits' };
    if (!p.prevFile) return null;
    if (p.mode === 'against' && p.prevFile.edited_text !== null) return { a: normalize(p.prevFile.edited_text).text, b: sub.text, addCls: 'add', title: `Against my v${p.prevVersion} edits` };
    return { a: normalize(p.prevFile.text).text, b: sub.text, addCls: 'add', title: `Since v${p.prevVersion}` };
  })();
  const cmpOps: Op[] | null = useMemo(() => (cmp ? wordDiff(cmp.a, cmp.b) : null), [cmp?.a, cmp?.b]);
  const cmpBlocks = useMemo(() => (cmp ? render(cmp.b, md) : []), [cmp?.b, md]);
  const mode = !p.prevVersion ? 'mine' : p.mode;

  return (
    <div class="desk-body">
      <main class="desk-main">
        <div class="desk-col">
          <div class="desk-ask">
            <p class="desk-asklabel">
              {askerWords(review)} asks you to check
            </p>
            <p class="desk-asktext">
              <Exact text={review.ask || '(nothing said)'} />
            </p>
          </div>
          {review.state === 'gone' && (
            <p class="desk-gone" role="note">
              {goneWords(review.reason)}
            </p>
          )}
          {view === 'changes' && (
            <div class="desk-modes" role="group" aria-label="Compare">
              {p.prevVersion > 0 && (
                <button type="button" class={'desk-mode' + (mode === 'since' ? ' on' : '')} aria-pressed={mode === 'since'} data-mode="since" onClick={() => p.setMode('since')}>
                  Since v{p.prevVersion}
                </button>
              )}
              {p.prevVersion > 0 && p.prevFile?.edited_text != null && (
                <button type="button" class={'desk-mode' + (mode === 'against' ? ' on' : '')} aria-pressed={mode === 'against'} data-mode="against" onClick={() => p.setMode('against')}>
                  Against my v{p.prevVersion} edits
                </button>
              )}
              <button type="button" class={'desk-mode' + (mode === 'mine' ? ' on' : '')} aria-pressed={mode === 'mine'} data-mode="mine" onClick={() => p.setMode('mine')}>
                My edits
              </button>
            </div>
          )}
          <Legend view={view} />
          {editable && view !== 'source' && (
            // Said where it is read before the page, not under it: on fyre (18 December 2026) Joe
            // took Source for the only place to edit.
            <p class="desk-how" data-how={view}>
              {view === 'read' ? (
                <>
                  <b>To edit:</b> double-click a paragraph, or click the pencil that appears beside it. <b>To comment:</b> select some text. Source edits the whole file.
                </>
              ) : (
                <>
                  Changes is for reading. <b>To edit or comment,</b> switch to Read (or Source for the whole file).
                </>
              )}
            </p>
          )}
          {view === 'source' ? (
            <SourceEditor value={cur} readOnly={!editable} onInput={p.setDraft} label={`Source of ${fileLabel(f)}`} />
          ) : view === 'changes' ? (
            cmp && cmpOps ? (
              <Page refEl={pageRef} blocks={cmpBlocks} src={cmp.b} md={md} marks={addedRanges(cmpOps).map((r) => ({ ...r, cls: cmp.addCls }))} inserts={deletions(cmpOps).map((d) => ({ ...d, cls: 'del' }))} label={cmp.title} />
            ) : (
              <p class="desk-msg">
                {mode === 'mine'
                  ? 'You have not edited this file.'
                  : p.prevLoading
                    ? `Reading v${p.prevVersion}…`
                    : `This file was not in v${p.prevVersion}: there is nothing to compare it with.`}
              </p>
            )
          ) : (
            <Page
              refEl={pageRef}
              blocks={blocks}
              src={cur}
              md={md}
              marks={readMarks}
              editable={editable}
              onEdit={(start, end, text) => p.setDraft(cur.slice(0, start) + text + cur.slice(end))}
              onSelect={onSelect}
              onMark={(id) => setActive(id)}
              label={fileLabel(f)}
            />
          )}
          <p class="desk-limits">
            {md
              ? 'Read shows paragraphs, headings, emphasis, quotes and scene breaks. No images, tables or links: they show as their characters.'
              : 'A plain text file: shown as paragraphs.'}
            {editable && view === 'read' ? ' With the keyboard: Tab to a paragraph and press Enter to edit it; Esc keeps the change.' : ''}
          </p>
        </div>
      </main>
      <aside class="desk-side" aria-label="Comments and verdict">
        <h2 class="desk-h">Comments</h2>
        {mine.length === 0 && <p class="desk-quiet">{editable ? 'None yet. Select a passage on the page to comment on it.' : 'No comments on this file.'}</p>}
        <ol class="desk-comments">
          {mine.map((c, k) => (
            <CommentCard
              key={c.id}
              c={c}
              n={k + 1}
              review={review}
              placedOnPage={!!placed.get(c.id)}
              active={active === c.id}
              editable={editable}
              onShow={() => {
                setActive(c.id);
                const el = pageRef.current?.querySelector<HTMLElement>(`[data-cid~="${CSS.escape(c.id)}"]`);
                el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
              }}
              onChanged={(nc) => p.setComments((l) => (nc ? l.map((x) => (x.id === c.id ? nc : x)) : l.filter((x) => x.id !== c.id)))}
            />
          ))}
        </ol>
        {editable && <NewComment review={review} f={f} sel={sel} selNote={selNote} onAdded={(c) => (p.setComments((l) => [...l, c]), setSel(null), setActive(c.id))} />}
        {p.earlier.map((e) => {
          const cs = e.comments.filter((c) => c.path === f.path).sort((a, b) => a.start - b.start);
          if (!cs.length) return null;
          return (
            <section key={e.id} class="desk-earlier" aria-label={`Comments on v${e.version}`}>
              <h3 class="desk-h3">On v{e.version}</h3>
              <ol class="desk-comments">
                {cs.map((c, k) => (
                  <li key={c.id} class="desk-cmt old">
                    <p class="desk-cmtq">
                      {k + 1} · on “<Exact text={cut(c.quote, 80)} />”
                    </p>
                    <p class="desk-cmtt">
                      <Exact text={c.text} />
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          );
        })}
        {p.children}
      </aside>
    </div>
  );
}

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

function Legend({ view }: { view: View }) {
  if (view === 'source') return <p class="desk-legend">The whole file as plain text. Edits here and in Read are the same draft.</p>;
  return (
    <p class="desk-legend" aria-hidden="true">
      <span>
        <s class="lg-del">struck</s> removed
      </span>
      <span>
        <u class="lg-add">underlined</u> added
      </span>
      <span>
        <span class="lg-mine">amber</span> your own edits
      </span>
      <span>
        <span class="lg-cmt">dotted</span> has a comment
      </span>
    </p>
  );
}

// ---- the page --------------------------------------------------------------------------------

/** A point of a browser selection to an offset in the rendered source. */
function domPoint(node: Node, offset: number, root: HTMLElement): number | null {
  const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
  const leaf = el?.closest<HTMLElement>('[data-k]');
  if (leaf && root.contains(leaf) && leaf.dataset.k !== 'ins') {
    const s = Number(leaf.dataset.s);
    const e = Number(leaf.dataset.e);
    const k = leaf.dataset.k as 'text' | 'esc' | 'br';
    if (node.nodeType === Node.TEXT_NODE) return pointToSource({ k, start: s, end: e }, offset);
    return offset === 0 ? s : e;
  }
  // Between leaves (a block edge, a comment number, deleted text): the next leaf's start, else
  // the last one's end.
  const r = document.createRange();
  r.setStart(node, offset);
  const leaves = [...root.querySelectorAll<HTMLElement>('[data-k="text"],[data-k="esc"],[data-k="br"]')];
  for (const l of leaves) if (r.comparePoint(l, 0) >= 0) return Number(l.dataset.s);
  const last = leaves[leaves.length - 1];
  return last ? Number(last.dataset.e) : null;
}

function Page(p: {
  refEl: { current: HTMLElement | null };
  blocks: Block[];
  src: string;
  md: boolean;
  marks: Mark[];
  inserts?: Insert[];
  editable?: boolean;
  onEdit?: (start: number, end: number, text: string) => void;
  onSelect?: () => void;
  onMark?: (id: string) => void;
  label: string;
}) {
  const [editing, setEditing] = useState<{ start: number; end: number } | null>(null);
  const editor = (k: number | string, kind: string) =>
    editing && (
      <BlockEditor
        key={'e' + k}
        value={p.src.slice(editing.start, editing.end)}
        kind={kind}
        onInput={(v) => {
          p.onEdit?.(editing.start, editing.end, v);
          setEditing({ start: editing.start, end: editing.start + v.length });
        }}
        onDone={() => setEditing(null)}
      />
    );
  const begin = (b: Block) => {
    if (!p.editable || b.k === 'break') return;
    window.getSelection()?.removeAllRanges();
    setEditing({ start: b.start, end: b.end });
  };
  return (
    <article ref={p.refEl as { current: HTMLElement }} class={'page' + (p.md ? ' md' : ' plain')} aria-label={p.label} onMouseUp={p.onSelect} onKeyUp={(e) => e.shiftKey && p.onSelect?.()}>
      {p.blocks.map((b, k) => {
        if (editing && b.start >= editing.start && b.start <= editing.end) {
          // The editor stands where the edited block was; blocks inside its range (a blank line
          // typed into it) are not drawn twice.
          if (shownEditor(p.blocks, k, editing.start)) return null;
          return editor(k, b.k);
        }
        if (b.k === 'break') return <hr key={k} class="pg-break" />;
        const Tag = (b.k === 'h' ? (b.level <= 1 ? 'h2' : b.level === 2 ? 'h3' : 'h4') : b.k === 'quote' ? 'blockquote' : 'p') as 'p';
        return (
          <Tag
            key={k}
            class={'pg-' + b.k + (b.k === 'h' ? ' lv' + b.level : '') + (p.editable ? ' editable' : '')}
            data-block={k}
            tabIndex={p.editable ? 0 : undefined}
            title={p.editable ? 'Double-click or press Enter to edit' : undefined}
            onDblClick={() => begin(b)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && e.target === e.currentTarget) {
                e.preventDefault();
                begin(b);
              }
            }}
          >
            {decorate(b, p.marks, p.inserts).map((pc, j) => (
              <PieceEl key={j} pc={pc} src={p.src} onMark={p.onMark} />
            ))}
            {p.editable && (
              // The visible way in for the mouse (the keyboard has Enter on the paragraph). It holds
              // no text and no offsets, so selections and comments on the paragraph are unaffected.
              <button
                type="button"
                class="pg-editbtn"
                tabIndex={-1}
                data-edit-block={k}
                aria-label="Edit this paragraph"
                title="Edit this paragraph"
                onMouseUp={(e) => e.stopPropagation()}
                onDblClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  begin(b);
                }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                </svg>
              </button>
            )}
          </Tag>
        );
      })}
      {editing && !p.blocks.some((b) => b.start >= editing.start && b.start <= editing.end) && editor('end', 'p')}
    </article>
  );
}

/** Is there an earlier block that already holds the editor? */
function shownEditor(blocks: Block[], k: number, start: number): boolean {
  for (let j = 0; j < k; j++) if (blocks[j].start >= start) return true;
  return false;
}

function PieceEl({ pc, src, onMark }: { pc: Piece; src: string; onMark?: (id: string) => void }) {
  const cls = pc.cls.join(' ');
  const sup = pc.sup.map((n) => (
    <sup key={'n' + n} class="cnum" aria-label={` comment ${n}`}>
      {n}
    </sup>
  ));
  const cid = pc.ids.length ? pc.ids.join(' ') : undefined;
  const click = cid && onMark ? () => onMark(pc.ids[0]) : undefined;
  if (pc.k === 'ins')
    return (
      <del class={cls} data-k="ins">
        {pc.text}
      </del>
    );
  if (pc.k === 'br')
    return (
      <>
        <span class={cls} data-k="br" data-s={pc.start} data-e={pc.end} data-cid={cid}>
          {pc.hard ? <br /> : ' '}
        </span>
        {sup}
      </>
    );
  const style = (pc.em ? ' em' : '') + (pc.strong ? ' strong' : '');
  if (pc.k === 'esc')
    return (
      <>
        <span class={'esc ' + cls + style} data-k="esc" data-s={pc.start} data-e={pc.end} data-cid={cid} onClick={click}>
          {pc.token}
        </span>
        {sup}
      </>
    );
  return (
    <>
      <span class={(cls + style).trim() || undefined} data-k="text" data-s={pc.start} data-e={pc.end} data-cid={cid} onClick={click}>
        {src.slice(pc.start, pc.end)}
      </span>
      {sup}
    </>
  );
}

/** A block's source, edited in place: a textarea sized to it. Esc or leaving it keeps the change. */
function BlockEditor({ value, kind, onInput, onDone }: { value: string; kind: string; onInput: (v: string) => void; onDone: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const t = ref.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = t.scrollHeight + 2 + 'px';
  };
  useLayoutEffect(() => {
    fit();
    ref.current?.focus();
  }, []);
  useLayoutEffect(fit, [value]);
  return (
    <textarea
      ref={ref}
      class={'pg-edit k-' + kind}
      value={value}
      aria-label="Edit this passage (Esc or click away to keep the change)"
      spellcheck={true}
      onInput={(e) => onInput((e.currentTarget as HTMLTextAreaElement).value)}
      onBlur={onDone}
    />
  );
}

function SourceEditor({ value, readOnly, onInput, label }: { value: string; readOnly: boolean; onInput: (v: string) => void; label: string }) {
  return (
    <textarea
      class="src-edit"
      value={value}
      readOnly={readOnly}
      aria-label={label}
      spellcheck={false}
      onInput={(e) => onInput((e.currentTarget as HTMLTextAreaElement).value.replace(/\r\n?/g, '\n'))}
    />
  );
}

// ---- comments ----------------------------------------------------------------------------------

function CommentCard(p: { c: ReviewComment; n: number; review: Review; placedOnPage: boolean; active: boolean; editable: boolean; onShow: () => void; onChanged: (c: ReviewComment | null) => void }) {
  const { c } = p;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.text);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [armed, setArmed] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (p.active) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [p.active]);
  const path = `${base(p.review.id)}/comments/${encodeURIComponent(c.id)}`;
  const saveText = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const r = await send('PUT', path, 'review', { text });
    setBusy(false);
    if (r.status === 200) {
      p.onChanged(parseComment(r.json) ?? { ...c, text });
      setEditing(false);
      setErr('');
    } else setErr(r.status === 409 ? 'The review is no longer open.' : `Not saved (the hub answered ${r.status || 'nothing'}).`);
  };
  const del = async () => {
    if (!armed) return setArmed(true);
    setBusy(true);
    const r = await send('DELETE', path, 'review');
    setBusy(false);
    if (r.status >= 200 && r.status < 300) p.onChanged(null);
    else setErr(`Not deleted (the hub answered ${r.status || 'nothing'}).`);
  };
  return (
    <li ref={ref} class={'desk-cmt' + (p.active ? ' on' : '')} data-comment={c.id}>
      <button type="button" class="desk-cmtq" onClick={p.onShow} title={p.placedOnPage ? 'Show it on the page' : ''}>
        {p.n} · on “<Exact text={cut(c.quote, 80)} />”
      </button>
      {!p.placedOnPage && <p class="desk-unplaced">Not marked on the page: your edits changed this passage. It stays on the text as submitted.</p>}
      {editing ? (
        <>
          <textarea class="desk-input" rows={3} value={text} maxLength={2000} aria-label={`Edit comment ${p.n}`} onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)} />
          <div class="desk-row">
            <button type="button" class="desk-btn sm" disabled={busy || !text.trim()} onClick={() => void saveText()}>
              Save
            </button>
            <button type="button" class="desk-btn sm ghost" onClick={() => (setEditing(false), setText(c.text))}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <p class="desk-cmtt">
          <Exact text={c.text} />
        </p>
      )}
      {err && (
        <p class="desk-err" role="alert">
          {err}
        </p>
      )}
      {p.editable && !editing && (
        <div class="desk-row">
          <button type="button" class="linkish" onClick={() => setEditing(true)}>
            Edit
          </button>
          <button type="button" class="linkish danger" onClick={() => void del()} onBlur={() => setArmed(false)} disabled={busy}>
            {armed ? 'Delete it?' : 'Delete'}
          </button>
        </div>
      )}
    </li>
  );
}

function NewComment({ review, f, sel, selNote, onAdded }: { review: Review; f: ReviewFile; sel: { start: number; end: number; quote: string } | null; selNote: string; onAdded: (c: ReviewComment) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const once = useRef(false);
  const add = async () => {
    if (!sel || !text.trim() || once.current) return;
    once.current = true;
    setBusy(true);
    const r = await send('POST', `${base(review.id)}/comments`, 'review', { path: f.path, start: sel.start, end: sel.end, text: text.trim() });
    once.current = false;
    setBusy(false);
    const c = r.status >= 200 && r.status < 300 ? parseComment(r.json) : null;
    if (c) {
      onAdded(c);
      setText('');
      setErr('');
    } else setErr(r.status === 409 ? 'The review is no longer open.' : r.status === 400 ? 'The hub did not accept that passage. Select it again.' : `Not added (the hub answered ${r.status || 'nothing'}). Your comment is still here.`);
  };
  return (
    <div class="desk-new">
      <label class="desk-label" for="desk-comment">
        Comment on the selected passage
      </label>
      {sel ? (
        <p class="desk-sel" data-selection={`${sel.start}:${sel.end}`}>
          On “<Exact text={cut(sel.quote, 120)} />”
        </p>
      ) : (
        <p class="desk-quiet">{selNote || 'Select text on the page, then type here.'}</p>
      )}
      <textarea
        id="desk-comment"
        class="desk-input"
        rows={3}
        maxLength={2000}
        value={text}
        placeholder="Select text on the page, then type here"
        onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void add();
          }
        }}
      />
      {err && (
        <p class="desk-err" role="alert">
          {err}
        </p>
      )}
      <button type="button" class="desk-btn" data-add-comment="" disabled={!sel || !text.trim() || busy} onClick={() => void add()}>
        {busy ? 'Adding…' : 'Add comment'}
      </button>
    </div>
  );
}

// ---- the verdict ----------------------------------------------------------------------------------

function VerdictPanel(p: {
  review: Review;
  verdict: VerdictState;
  note: string;
  setNote: (s: string) => void;
  anyEdits: boolean;
  /** 3.2: the review holds audio; how many audio edits there are. */
  audio: { edits: number } | null;
  editable: boolean;
  sent: boolean;
  now: number;
  choose: (v: Verdict) => void;
  undo: () => void;
}) {
  const { review, verdict } = p;
  const tick = (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#34D399" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5 12l5 5L20 7" />
    </svg>
  );
  let body: preact.ComponentChildren;
  if (verdict.phase === 'counting') {
    body = (
      <div class="desk-sent" role="status" aria-live="polite" data-verdict-phase="counting">
        {tick}
        <span data-counting="">
          {verdictWord(verdict.verdict)}
          {marksCountingWords(verdict.verdict, p.audio?.edits ?? 0)}. Sending to {review.host} in {secondsLeft(verdict, p.now)} s
        </span>
        <button type="button" class="linkish desk-undo" data-undo="" onClick={p.undo}>
          Undo
        </button>
      </div>
    );
  } else if (verdict.phase === 'sending') {
    body = (
      <p class="desk-sent" role="status" data-verdict-phase="sending">
        Sending to {review.host}…
      </p>
    );
  } else if (verdict.phase === 'sent') {
    body = (
      <p class="desk-sent" role="status" data-verdict-phase="sent">
        {tick}
        <span>{verdict.text}</span>
      </p>
    );
  } else if (verdict.phase === 'final') {
    body = (
      <p class="desk-sent bad" role="status" data-verdict-phase="final">
        {verdict.text}
      </p>
    );
  } else if (review.state === 'answered') {
    body = (
      <div class="desk-sent done" data-verdict-phase="answered">
        {tick}
        <span>
          {review.verdict ? verdictWord(review.verdict) : 'Answered'}
          {review.answered_at ? ` · ${new Date(review.answered_at).toLocaleString()}` : ''}
        </span>
      </div>
    );
  } else if (review.state === 'gone') {
    body = <p class="desk-quiet">{goneWords(review.reason)}</p>;
  } else {
    body = (
      <>
        <label class="desk-label" for="desk-note">
          Note <span class="desk-opt">optional</span>
        </label>
        <textarea id="desk-note" class="desk-input" rows={3} maxLength={4000} value={p.note} onInput={(e) => p.setNote((e.currentTarget as HTMLTextAreaElement).value)} />
        {verdict.phase === 'idle' && verdict.error && (
          <p class="desk-err" role="alert">
            {verdict.error}
          </p>
        )}
        {p.audio && p.audio.edits > 0 ? (
          // 11.1: with an edit list, sending it is the main thing (it is "request changes").
          // What each button does with the marks is said first: on fyre (18 December 2026) the list
          // was sent by a click meant to approve.
          <div class="desk-verdicts">
            <p class="desk-choice" data-marks={p.audio.edits}>
              You have marked {p.audio.edits === 1 ? '1 thing' : `${p.audio.edits} things`} on the audio. <b>Send the edit list</b> asks for a new mix with {p.audio.edits === 1 ? 'it' : 'them'}.{' '}
              <b>{p.anyEdits ? 'Approve with my text edits' : 'Approve as it is'}</b> accepts this mix: no new mix is made for {p.audio.edits === 1 ? 'the mark' : 'the marks'}.
            </p>
            <button type="button" class="desk-approve" data-verdict="changes" onClick={() => p.choose('changes')}>
              Send the edit list
            </button>
            <div class="desk-row2">
              <button type="button" class="desk-btn" data-verdict="approved" onClick={() => p.choose('approved')}>
                {p.anyEdits ? 'Approve with my text edits' : 'Approve as it is'}
              </button>
              <button type="button" class="desk-btn ghost" data-verdict="rejected" onClick={() => p.choose('rejected')}>
                Reject
              </button>
            </div>
          </div>
        ) : (
          <div class="desk-verdicts">
            <button type="button" class="desk-approve" data-verdict="approved" onClick={() => p.choose('approved')}>
              {p.anyEdits ? 'Approve with my edits' : p.audio ? 'Approve as it is' : 'Approve'}
            </button>
            <div class="desk-row2">
              <button type="button" class="desk-btn" data-verdict="changes" onClick={() => p.choose('changes')}>
                Request changes
              </button>
              <button type="button" class="desk-btn ghost" data-verdict="rejected" onClick={() => p.choose('rejected')}>
                Reject
              </button>
            </div>
          </div>
        )}
        {p.audio ? (
          <p class="desk-quiet" data-audio-foot="">
            Edits are a list of requests. Nothing is rendered until the agent makes the next version.
            {p.anyEdits ? ' Your text edits go with them; the session applies those to its own files.' : ''}
          </p>
        ) : (
          <p class="desk-quiet">The session gets your verdict, note, comments and edits. It applies your edits to its own files.</p>
        )}
      </>
    );
  }
  const shownNote = review.state === 'answered' ? review.note : p.sent ? p.note.trim() : '';
  return (
    <section class="desk-verdict" aria-labelledby="desk-h-verdict">
      <h2 class="desk-h" id="desk-h-verdict">
        Verdict
      </h2>
      {body}
      {shownNote && (review.state === 'answered' || p.sent) && (
        <p class="desk-sentnote">
          Note: <Exact text={shownNote} />
        </p>
      )}
    </section>
  );
}
