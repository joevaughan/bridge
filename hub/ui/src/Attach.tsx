// Phase 4.1b: the one attachment piece used in all four places (controller chat, a card's prompt
// box, an answer to a question, the first prompt of a new session): paste, drop onto the box, or
// the paperclip; chips with a thumbnail, name, size, progress, remove and Retry. Uploads go one
// request each through XMLHttpRequest, for its upload progress. And the attachments of something
// already sent, with thumbnails that open full size. Names are untrusted text: shown as text.
import { useEffect, useReducer, useRef, useState } from 'preact/hooks';
import { Exact } from './RequestCard';
import { unauthorized } from './auth';
import { clock } from './model';
import {
  ATTACH_EMPTY,
  attachIds,
  attachReady,
  attachStep,
  attachWait,
  contentUrl,
  fileName,
  viewOf,
  isImageType,
  middle,
  parseUploaded,
  receivedWords,
  sizeWords,
  uploadFailure,
  type Chip,
  type SentAttachment,
} from './attach';

let seq = 0;

export interface Attachments {
  chips: Chip[];
  refused: string;
  /** All uploaded (or none at all): Send may go. */
  ready: boolean;
  /** Why Send waits, in words, or ''. */
  wait: string;
  ids: string[];
  thumb: (key: string) => string | null;
  add: (files: File[], pasted?: boolean) => void;
  remove: (key: string) => void;
  retry: (key: string) => void;
  /** After a successful send: the chips go (the hub has bound them to the session). */
  clear: () => void;
  dragging: boolean;
  zone: {
    onPaste: (e: ClipboardEvent) => void;
    onDragEnter: (e: DragEvent) => void;
    onDragOver: (e: DragEvent) => void;
    onDragLeave: (e: DragEvent) => void;
    onDrop: (e: DragEvent) => void;
  };
}

const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');

export function useAttachments(): Attachments {
  const [st, dispatch] = useReducer(attachStep, ATTACH_EMPTY);
  const files = useRef(new Map<string, File>());
  const xhrs = useRef(new Map<string, XMLHttpRequest>());
  const urls = useRef(new Map<string, string>());
  const chipsRef = useRef(st.chips);
  chipsRef.current = st.chips;
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);

  const upload = (key: string, f: File, name: string) => {
    const x = new XMLHttpRequest();
    xhrs.current.set(key, x);
    x.open('POST', '/api/attachments');
    x.setRequestHeader('X-Bridge-Action', 'attach');
    x.setRequestHeader('X-Attachment-Name', encodeURIComponent(name));
    x.setRequestHeader('Content-Type', f.type || 'application/octet-stream');
    x.upload.onprogress = (e) => dispatch({ t: 'progress', key, loaded: e.loaded });
    x.onload = () => {
      xhrs.current.delete(key);
      let body: unknown = null;
      try {
        body = JSON.parse(x.responseText);
      } catch {
        body = null;
      }
      if (x.status === 401) unauthorized();
      const up = x.status === 201 || x.status === 200 ? parseUploaded(body) : null;
      if (up) dispatch({ t: 'done', key, up });
      else dispatch({ t: 'fail', key, why: uploadFailure(x.status, body) });
    };
    x.onerror = () => {
      xhrs.current.delete(key);
      dispatch({ t: 'fail', key, why: uploadFailure(0, null) });
    };
    x.send(f);
  };

  const add = (list: File[], pasted = false) => {
    if (!list.length) return;
    const now = new Date();
    const room = 5 - chipsRef.current.length;
    const items = list.map((f, i) => ({ key: 'a' + ++seq, name: fileName(f.name, f.type, i ? new Date(now.getTime() + i * 1000) : now, pasted), size: f.size, type: f.type || 'application/octet-stream', f }));
    dispatch({ t: 'add', files: items.map(({ f: _f, ...n }) => n) });
    // The same rules as the reducer, to know which ones start.
    let taken = 0;
    for (const it of items) {
      if (it.size > 100 * 1024 * 1024 || taken >= room) continue;
      taken++;
      files.current.set(it.key, it.f);
      if (isImageType(it.type)) urls.current.set(it.key, URL.createObjectURL(it.f));
      upload(it.key, it.f, it.name);
    }
  };

  const drop = (key: string) => {
    xhrs.current.get(key)?.abort();
    xhrs.current.delete(key);
    files.current.delete(key);
    const u = urls.current.get(key);
    if (u) URL.revokeObjectURL(u);
    urls.current.delete(key);
  };

  const remove = (key: string) => {
    const c = chipsRef.current.find((x) => x.key === key);
    drop(key);
    dispatch({ t: 'remove', key });
    // An uploaded one is staged on the hub: take it back (it would go by itself within the hour).
    if (c?.status === 'done' && c.id)
      void fetch('/api/attachments/' + encodeURIComponent(c.id), { method: 'DELETE', headers: { 'X-Bridge-Action': 'attach' } }).catch(() => {});
  };

  const retry = (key: string) => {
    const f = files.current.get(key);
    const c = chipsRef.current.find((x) => x.key === key);
    if (!f || !c) return;
    dispatch({ t: 'retry', key });
    upload(key, f, c.name);
  };

  const clear = () => {
    for (const k of [...files.current.keys()]) drop(k);
    dispatch({ t: 'clear' });
  };

  useEffect(
    () => () => {
      for (const k of [...files.current.keys()]) drop(k);
    },
    [],
  );

  const zone = {
    onPaste: (e: ClipboardEvent) => {
      const dt = e.clipboardData;
      if (!dt) return;
      let list = [...dt.files];
      if (!list.length) list = [...dt.items].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter((f): f is File => !!f);
      if (!list.length) return; // text: the box's own paste
      e.preventDefault();
      add(list, true);
    },
    onDragEnter: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current++;
      setDragging(true);
    },
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      add([...(e.dataTransfer?.files ?? [])]);
    },
  };

  return {
    chips: st.chips,
    refused: st.refused,
    ready: attachReady(st.chips),
    wait: attachWait(st.chips),
    ids: attachIds(st.chips),
    thumb: (k) => urls.current.get(k) ?? null,
    add,
    remove,
    retry,
    clear,
    dragging,
    zone,
  };
}

/** The paperclip: opens the file picker (several files). */
export function AttachButton({ a, label = 'Attach files' }: { a: Attachments; label?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" class="att-clip" data-attach="" aria-label={label} title={`${label} (or paste, or drop them on the box)`} onClick={() => input.current?.click()}>
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false">
          <path d="M10.5 4.5 5.6 9.4a1.4 1.4 0 0 0 2 2l5-5a2.8 2.8 0 0 0-4-4l-5.1 5.1a4.2 4.2 0 0 0 6 6L13 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-attach-input=""
        onChange={(e) => {
          const el = e.currentTarget as HTMLInputElement;
          a.add([...(el.files ?? [])]);
          el.value = '';
        }}
      />
    </>
  );
}

/** Props for the box that takes drops and pastes; `class` adds the drop highlight. */
export function zoneProps(a: Attachments, base = '') {
  return { class: (base + ' att-zone' + (a.dragging ? ' att-drop' : '')).trim(), ...a.zone };
}

/** The chips under a box, the refusal sentence, and the drop announcement. */
export function AttachChips({ a }: { a: Attachments }) {
  return (
    <>
      <span class="sr" role="status" aria-live="polite">
        {a.dragging ? 'Drop the files to attach them.' : ''}
      </span>
      {a.refused && (
        <p class="att-refused" role="alert" data-att-refused="">
          {a.refused}
        </p>
      )}
      {a.chips.length > 0 && (
        <ul class="att-chips" aria-label="Attachments">
          {a.chips.map((c) => (
            <ChipEl key={c.key} c={c} thumb={a.thumb(c.key)} onRemove={() => a.remove(c.key)} onRetry={() => a.retry(c.key)} />
          ))}
        </ul>
      )}
    </>
  );
}

function FileGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M4 1.8h5.2L12.5 5v9.2H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
      <path d="M9 1.8V5.2h3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    </svg>
  );
}

function ChipEl({ c, thumb, onRemove, onRetry }: { c: Chip; thumb: string | null; onRemove: () => void; onRetry: () => void }) {
  const pct = c.size ? Math.round((c.loaded / c.size) * 100) : 0;
  // A picture the browser cannot draw is shown as a file: never a broken-image icon.
  const [bad, setBad] = useState(false);
  return (
    <li class={'att-chip s-' + c.status} data-chip={c.status} title={c.name}>
      {thumb && !bad ? <img class="att-thumb" src={thumb} alt="" onError={() => setBad(true)} /> : <span class="att-thumb file" data-thumb-fallback={thumb ? '' : undefined}><FileGlyph /></span>}
      <span class="att-meta">
        <span class="att-name">
          <Exact text={middle(c.name)} />
        </span>
        <span class="att-size">
          {c.status === 'uploading' ? `${sizeWords(c.loaded)} of ${sizeWords(c.size)}` : sizeWords(c.size)}
        </span>
        {c.status === 'failed' && (
          <span class="att-why" role="alert">
            {c.why}{' '}
            <button type="button" class="linkish" data-retry="" onClick={onRetry}>
              Retry
            </button>
          </span>
        )}
      </span>
      <button type="button" class="att-x" data-remove="" aria-label={`Remove ${c.name}`} title={c.status === 'uploading' ? 'Stop and remove' : 'Remove'} onClick={onRemove}>
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
      </button>
      {c.status === 'uploading' && (
        <span class="att-bar" role="progressbar" aria-label={`Uploading ${c.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <i style={{ width: pct + '%' }} />
        </span>
      )}
    </li>
  );
}

// ---- something already sent ------------------------------------------------------------------------

/** The attachments of a sent message, prompt or answer; images open full size. */
/**
 * The attachments of something sent, one under another on the message's side, each followed by
 * its own "received" line. An image the browser cannot draw falls back to the file chip.
 */
export function SentAttachments({ list, big = false, showReceived = true }: { list: SentAttachment[]; big?: boolean; showReceived?: boolean }) {
  const [view, setView] = useState<SentAttachment | null>(null);
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  if (!list.length) return null;
  return (
    <>
      <ul class={'att-sent' + (big ? ' big' : '')} aria-label="Attachments">
        {list.map((a) => {
          const got = showReceived ? receivedWords(a.fetched_at, clock) : '';
          return (
            <li key={a.id} class="att-sentitem" data-sent-att={a.id} data-view={viewOf(a, broken)}>
              {viewOf(a, broken) === 'image' ? (
                <button type="button" class="att-sentimg" aria-label={`Open ${a.name} full size`} title={a.name} onClick={() => setView(a)}>
                  <img src={contentUrl(a.id)} alt="" loading="lazy" onError={() => setBroken((b) => new Set(b).add(a.id))} />
                </button>
              ) : (
                <a class="att-sentfile" href={contentUrl(a.id)} download={a.name} title={a.name}>
                  <FileGlyph />
                  <span class="att-name">
                    <Exact text={middle(a.name, 40)} />
                  </span>
                  <span class="att-size">{sizeWords(a.size)}</span>
                </a>
              )}
              {got && (
                <span class="att-got" data-received="">
                  {got}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {view && viewOf(view, broken) === 'image' && <Viewer a={view} onClose={() => setView(null)} />}
    </>
  );
}

/** An image full size, over everything; Escape or a click closes it. */
function Viewer({ a, onClose }: { a: SentAttachment; onClose: () => void }) {
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    btn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      back?.focus?.();
    };
  }, []);
  return (
    <div class="att-view" role="dialog" aria-modal="true" aria-label={a.name} data-own-esc="" onClick={onClose}>
      <img src={contentUrl(a.id)} alt={a.name} />
      <p class="att-viewname">
        <Exact text={a.name} /> · {sizeWords(a.size)}
      </p>
      <button ref={btn} type="button" class="dclose att-viewx" aria-label="Close the image">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
      </button>
    </div>
  );
}
