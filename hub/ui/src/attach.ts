// Phase 4.1b: attachments from the Bridge to a session (docs/PHASE4.md sections 15 and 17). Pure:
// the chips and their reducer, the size and count rules, names for pasted images, the text budget,
// the words, and the hub's shapes.

export const MAX_FILES = 5;
export const MAX_BYTES = 100 * 1024 * 1024;
/** When /api/controller does not say how long the hub's "[Joe attached …]" line can be. */
export const ATTACH_LINE_DEFAULT = 400;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

// ---- the hub's shapes ---------------------------------------------------------------------------

/** `201 {"attachment":{"id","name","size","type","sha256","image"}}`. */
export interface Uploaded {
  id: string;
  name: string;
  size: number;
  type: string;
  image: boolean;
}

export function parseUploaded(json: unknown): Uploaded | null {
  const a = isObj(json) ? json.attachment : null;
  if (!isObj(a) || typeof a.id !== 'string' || !a.id) return null;
  return { id: a.id, name: str(a.name), size: typeof a.size === 'number' ? a.size : 0, type: str(a.type), image: a.image === true };
}

/** As listed on a message, prompt, answer or launch: `{"id","name","size","type","image","fetched_at"}`. */
export interface SentAttachment extends Uploaded {
  fetched_at: string | null;
}

export function parseSent(v: unknown): SentAttachment[] {
  if (!Array.isArray(v)) return [];
  const out: SentAttachment[] = [];
  for (const a of v) {
    if (!isObj(a) || typeof a.id !== 'string' || !a.id) continue;
    out.push({ id: a.id, name: str(a.name), size: typeof a.size === 'number' ? a.size : 0, type: str(a.type), image: a.image === true, fetched_at: typeof a.fetched_at === 'string' && a.fetched_at ? a.fetched_at : null });
  }
  return out;
}

export const contentUrl = (id: string) => '/api/attachments/' + encodeURIComponent(id) + '/content';

// ---- chips --------------------------------------------------------------------------------------

export type ChipStatus = 'uploading' | 'done' | 'failed';

export interface Chip {
  /** The page's own key; the hub's id once uploaded. */
  key: string;
  name: string;
  size: number;
  type: string;
  status: ChipStatus;
  loaded: number;
  id: string;
  why: string;
}

export interface AttachState {
  chips: Chip[];
  /** One sentence for files refused in place ('' when none). */
  refused: string;
}

export const ATTACH_EMPTY: AttachState = { chips: [], refused: '' };

export interface NewFile {
  key: string;
  name: string;
  size: number;
  type: string;
}

export type AttachAction =
  | { t: 'add'; files: NewFile[] }
  | { t: 'progress'; key: string; loaded: number }
  | { t: 'done'; key: string; up: Uploaded }
  | { t: 'fail'; key: string; why: string }
  | { t: 'retry'; key: string }
  | { t: 'remove'; key: string }
  | { t: 'clear' };

/**
 * Files over 100 MB and any past the fifth are refused in place with one sentence; the rest
 * become chips that start uploading.
 */
export function attachStep(s: AttachState, a: AttachAction): AttachState {
  switch (a.t) {
    case 'add': {
      const chips = [...s.chips];
      const big: string[] = [];
      let over = 0;
      for (const f of a.files) {
        if (f.size > MAX_BYTES) big.push(f.name);
        else if (chips.length >= MAX_FILES) over++;
        else chips.push({ key: f.key, name: f.name, size: f.size, type: f.type, status: 'uploading', loaded: 0, id: '', why: '' });
      }
      return { chips, refused: refusedWords(big, over) };
    }
    case 'progress':
      return { ...s, chips: s.chips.map((c) => (c.key === a.key && c.status === 'uploading' ? { ...c, loaded: Math.min(a.loaded, c.size) } : c)) };
    case 'done':
      return { ...s, chips: s.chips.map((c) => (c.key === a.key ? { ...c, status: 'done', loaded: c.size, id: a.up.id, why: '' } : c)) };
    case 'fail':
      return { ...s, chips: s.chips.map((c) => (c.key === a.key ? { ...c, status: 'failed', why: a.why } : c)) };
    case 'retry':
      return { ...s, chips: s.chips.map((c) => (c.key === a.key && c.status === 'failed' ? { ...c, status: 'uploading', loaded: 0, why: '' } : c)) };
    case 'remove':
      return { chips: s.chips.filter((c) => c.key !== a.key), refused: '' };
    case 'clear':
      return ATTACH_EMPTY;
  }
}

/** One sentence. A file's name is never at its start and never changes case. */
function refusedWords(big: string[], over: number): string {
  const parts: string[] = [];
  if (big.length === 1) parts.push(`Not attached, over 100 MB (the most for one file): ${middle(big[0], 40)}`);
  else if (big.length > 1) parts.push(`Not attached: ${big.length} files are over 100 MB, the most for one file`);
  if (over) parts.push(`${parts.length ? 'and ' : ''}${over === 1 ? 'one file was' : `${over} files were`} left out: at most ${MAX_FILES} a message`);
  if (!parts.length) return '';
  const s = parts.join('; ');
  return (parts.length === 1 && over ? s.charAt(0).toUpperCase() + s.slice(1) : s) + '.';
}

/** Send waits while anything is uploading or has failed (remove it, or retry). */
export function attachReady(chips: Chip[]): boolean {
  return chips.every((c) => c.status === 'done');
}

export function attachIds(chips: Chip[]): string[] {
  return chips.filter((c) => c.status === 'done').map((c) => c.id);
}

/** What stops a send, in words, or ''. */
export function attachWait(chips: Chip[]): string {
  if (chips.some((c) => c.status === 'uploading')) return 'Waiting for the attachments to upload.';
  if (chips.some((c) => c.status === 'failed')) return 'An attachment did not upload: retry it or remove it.';
  return '';
}

/** Why an upload failed, in words. */
export function uploadFailure(status: number, body: unknown): string {
  const err = isObj(body) ? str(body.error) : '';
  if (status === 0) return 'The network failed during the upload.';
  if (status === 413 || err === 'too_large') return 'Too large: the hub takes at most 100 MB a file.';
  if (status === 507 || err === 'store_full') return "The hub's store is full.";
  if (status === 401) return 'Signed out. Sign in, then retry.';
  return `The hub refused it (${err || status}).`;
}

// ---- names and sizes ---------------------------------------------------------------------------

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** A pasted image has no name: "pasted-<hhmmss>.png" (its own type's extension). */
export function pastedName(type: string, d: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `pasted-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.${EXT[type] ?? 'png'}`;
}

/** A name worth keeping, else the pasted name. Clipboard images come as "image.png". */
export function fileName(name: string, type: string, d: Date, pasted: boolean): string {
  if (!name || (pasted && type.startsWith('image/') && /^image\.\w+$/i.test(name))) return pastedName(type, d);
  return name;
}

export function sizeWords(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  const mb = n / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** "a-very-long…-name.pdf": the middle goes, the end (with the extension) stays. */
export function middle(s: string, max = 28): string {
  if (s.length <= max) return s;
  const tail = Math.min(12, Math.floor(max / 2));
  return s.slice(0, max - tail - 1) + '…' + s.slice(s.length - tail);
}

export const isImageType = (type: string) => /^image\/(png|jpe?g|gif|webp)$/i.test(type);

/** How a sent attachment is shown: as a picture only when the hub says it is one and the browser could draw it. */
export function viewOf(a: { id: string; image: boolean }, broken: ReadonlySet<string>): 'image' | 'file' {
  return a.image && !broken.has(a.id) ? 'image' : 'file';
}

// ---- the text budget -------------------------------------------------------------------------------

let lineMax = ATTACH_LINE_DEFAULT;
/** Set from GET /api/controller's `attach_line_max` (the hub's appended line, at its longest). */
export function setAttachLineMax(v: unknown): void {
  lineMax = typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : ATTACH_LINE_DEFAULT;
}
export const attachLineMax = () => lineMax;

/** The characters left for the text: the route's limit, less the hub's line when anything is attached. */
export function textBudget(max: number, attached: number, line = lineMax): number {
  return attached > 0 ? Math.max(0, max - line) : max;
}

// ---- after sending -----------------------------------------------------------------------------------

/** "Sent with 2 attachments", with "· received" once the session has fetched them all. */
export function sentWords(n: number, received: number): string {
  const head = `Sent with ${n} attachment${n === 1 ? '' : 's'}`;
  if (!n || !received) return head;
  return received >= n ? `${head} · received` : `${head} · ${received} of ${n} received`;
}

/** Under a sent file: "received by the session · 14:02" once fetched, else ''. */
export function receivedWords(fetchedAt: string | null, clock: (iso: string) => string): string {
  return fetchedAt ? `received by the session · ${clock(fetchedAt)}` : '';
}
