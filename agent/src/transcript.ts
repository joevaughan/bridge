import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SESSION_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
export const MAX_ITEMS = 200;
export const MAX_BYTES = 256 * 1024;
export const TEXT_MAX = 4000;
export const TOOL_RESULT_MAX = 1500;
const MAX_LINE = 32 * 1024 * 1024;

export interface Item {
  i: number;
  ts: string | null;
  role: "user" | "assistant" | "tool" | "system";
  kind: "text" | "tool_use" | "tool_result" | "other";
  tool: string | null;
  text: string;
  truncated: boolean;
}

/**
 * True when `p` is strictly inside `root` (both already resolved). Uses the
 * platform's path rules: on Windows that is case-insensitive and a path on
 * another drive is never inside. `impl` lets tests use path.win32 anywhere.
 */
export function isInside(root: string, p: string, impl: typeof path = path): boolean {
  const rel = impl.relative(root, p);
  if (rel === "" || impl.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + impl.sep);
}

/** ~/.claude/projects; on Windows %USERPROFILE%\.claude\projects (os.homedir()). */
export function defaultProjectsRoot(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

/**
 * Find `<root>/*\/<id>.jsonl`. The path is built only from a validated id and
 * the names of root's own subdirectories; the result must resolve (after
 * symlinks) to a regular file strictly inside the resolved root.
 */
export function findTranscript(root: string, sessionId: unknown): string | null {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return null;
  }
  let dirs: string[];
  try {
    dirs = fs.readdirSync(realRoot);
  } catch {
    return null;
  }
  let best: { file: string; mtime: number } | null = null;
  for (const d of dirs) {
    if (d === "." || d === ".." || d.includes("/") || (path.sep === "\\" && d.includes("\\"))) continue;
    const candidate = path.join(realRoot, d, `${sessionId}.jsonl`);
    let real: string;
    let st: fs.Stats;
    try {
      real = fs.realpathSync(candidate);
      st = fs.statSync(real);
    } catch {
      continue;
    }
    if (!isInside(realRoot, real) || !st.isFile()) continue;
    if (!best || st.mtimeMs > best.mtime) best = { file: real, mtime: st.mtimeMs };
  }
  return best?.file ?? null;
}

function cut(s: string, max: number): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false };
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // don't split a surrogate pair
  return { text: s.slice(0, end), truncated: true };
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
      .filter((s) => s !== "")
      .join("\n");
  }
  return "";
}

function toolInputText(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input);
  } catch {
    return "";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Simplify one JSONL line into zero or more items. Thinking blocks and
 * images are dropped; anything not understood becomes kind "other" with
 * empty text. Never throws.
 * `tools` maps tool_use ids to tool names, filled as lines are read.
 */
export function simplifyLine(raw: string, i: number, tools: Map<string, string>): Item[] {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return [{ i, ts: null, role: "system", kind: "other", tool: null, text: "", truncated: false }];
  }
  const other = (ts: string | null, role: Item["role"] = "system"): Item[] => [{ i, ts, role, kind: "other", tool: null, text: "", truncated: false }];
  if (!isObj(o)) return other(null);
  const ts = typeof o.timestamp === "string" ? o.timestamp : null;
  const type = o.type;
  if ((type === "user" || type === "assistant") && isObj(o.message)) {
    const msg = o.message;
    const role: "user" | "assistant" = msg.role === "assistant" || (msg.role === undefined && type === "assistant") ? "assistant" : "user";
    const content = msg.content;
    if (typeof content === "string") {
      return [{ i, ts, role, kind: "text", tool: null, ...cut(content, TEXT_MAX) }];
    }
    if (!Array.isArray(content)) return other(ts, role);
    const items: Item[] = [];
    for (const b of content) {
      if (!isObj(b)) {
        items.push({ i, ts, role, kind: "other", tool: null, text: "", truncated: false });
        continue;
      }
      switch (b.type) {
        case "text":
          if (typeof b.text === "string") items.push({ i, ts, role, kind: "text", tool: null, ...cut(b.text, TEXT_MAX) });
          break;
        case "thinking":
        case "redacted_thinking":
        case "image":
          break;
        case "tool_use": {
          const name = typeof b.name === "string" ? b.name : null;
          if (typeof b.id === "string" && name) tools.set(b.id, name);
          items.push({ i, ts, role: "assistant", kind: "tool_use", tool: name, ...cut(toolInputText(b.input), TEXT_MAX) });
          break;
        }
        case "tool_result": {
          const name = typeof b.tool_use_id === "string" ? (tools.get(b.tool_use_id) ?? null) : null;
          items.push({ i, ts, role: "tool", kind: "tool_result", tool: name, ...cut(blockText(b.content), TOOL_RESULT_MAX) });
          break;
        }
        default:
          items.push({ i, ts, role, kind: "other", tool: null, text: "", truncated: false });
      }
    }
    return items;
  }
  if (type === "system" && typeof o.content === "string") {
    return [{ i, ts, role: "system", kind: "text", tool: null, ...cut(o.content, TEXT_MAX) }];
  }
  return other(ts);
}

// ---------- line index (append-only files) ----------

interface Index {
  ino: number;
  dev: number;
  scanned: number; // bytes scanned
  head: Buffer; // first bytes of the file, to notice a rewrite that grew
  starts: number[]; // start offset of each complete line (line i+1 starts at starts[i])
  ends: number[]; // offset of its "\n"
}

const indexes = new Map<string, Index>();

function indexFile(file: string): Index {
  const st = fs.statSync(file);
  let idx = indexes.get(file);
  if (idx && !stillAppendOnly(file, idx, st)) idx = undefined;
  if (!idx) {
    idx = { ino: st.ino, dev: st.dev, scanned: 0, head: Buffer.alloc(0), starts: [], ends: [] };
    indexes.set(file, idx);
    if (indexes.size > 32) indexes.delete(indexes.keys().next().value as string);
  }
  if (st.size > idx.scanned) {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let lineStart = idx.scanned;
      let pos = idx.scanned;
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (n <= 0) break;
        let k = 0;
        for (;;) {
          const nl = buf.indexOf(0x0a, k);
          if (nl < 0 || nl >= n) break;
          idx.starts.push(lineStart);
          idx.ends.push(pos + nl);
          lineStart = pos + nl + 1;
          k = nl + 1;
        }
        pos += n;
      }
      // A last line without "\n" is still being written: leave it for later.
      idx.scanned = lineStart;
      if (idx.head.length < 256) {
        const h = Buffer.alloc(Math.min(256, st.size));
        fs.readSync(fd, h, 0, h.length, 0);
        idx.head = h;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return idx;
}

/** Same file, only appended to since it was indexed? */
function stillAppendOnly(file: string, idx: Index, st: fs.Stats): boolean {
  if (idx.ino !== st.ino || idx.dev !== st.dev || st.size < idx.scanned) return false;
  if (idx.scanned === 0) return true;
  const fd = fs.openSync(file, "r");
  try {
    const h = Buffer.alloc(idx.head.length);
    fs.readSync(fd, h, 0, h.length, 0);
    if (!h.equals(idx.head)) return false;
    const nl = Buffer.alloc(1);
    fs.readSync(fd, nl, 0, 1, idx.scanned - 1);
    return nl[0] === 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

function readLine(fd: number, idx: Index, n: number): string {
  const start = idx.starts[n - 1];
  const len = idx.ends[n - 1] - start;
  if (len > MAX_LINE) return "";
  const buf = Buffer.allocUnsafe(len);
  fs.readSync(fd, buf, 0, len, start);
  return buf.toString("utf8");
}

export interface ReadRequest {
  after: number | null;
  before?: number | null;
  limit: number;
}

export interface ReadResult {
  found: boolean;
  items: Item[];
  /** Pass as `after` to get what follows; the last line number covered (null: empty file). */
  next: number | null;
  /** More complete lines exist after `next` right now. */
  more: boolean;
  /** First line number covered; pass as `before` to load earlier items. */
  first: number | null;
}

/**
 * after = n: lines after n, oldest first. before = n: the newest lines
 * before n. Neither: the newest lines (tail). All items of one line are
 * returned together, within 200 items and 256 KB.
 */
export function readTranscript(root: string, sessionId: unknown, req: ReadRequest): ReadResult {
  const file = findTranscript(root, sessionId);
  if (!file) return { found: false, items: [], next: null, more: false, first: null };
  const limit = Math.max(1, Math.min(MAX_ITEMS, Number.isInteger(req.limit) ? req.limit : MAX_ITEMS));
  const idx = indexFile(file);
  const total = idx.starts.length;
  if (total === 0) return { found: true, items: [], next: req.after ?? null, more: false, first: null };
  const fd = fs.openSync(file, "r");
  try {
    const tools = new Map<string, string>();
    const size = (items: Item[]) => Buffer.byteLength(JSON.stringify(items));
    if (req.after !== null && req.after !== undefined) {
      const from = Math.max(1, req.after + 1);
      const items: Item[] = [];
      let bytes = 2;
      let last = Math.min(req.after, total);
      for (let n = from; n <= total; n++) {
        const its = simplifyLine(readLine(fd, idx, n), n, tools);
        const b = its.length ? size(its) : 0;
        if (items.length && (items.length + its.length > limit || bytes + b > MAX_BYTES)) break;
        items.push(...its);
        bytes += b;
        last = n;
        if (items.length >= limit || bytes >= MAX_BYTES) break;
      }
      return { found: true, items: fitBytes(items), next: Math.max(last, 0) || null, more: last < total, first: from <= last ? from : null };
    }
    // Backwards: from (before - 1) or the end, collect whole lines.
    const end = req.before !== null && req.before !== undefined ? Math.min(total, req.before - 1) : total;
    let count = 0;
    let bytes = 2;
    let first = end + 1;
    for (let n = end; n >= 1; n--) {
      const its = simplifyLine(readLine(fd, idx, n), n, tools);
      const b = its.length ? size(its) : 0;
      if (count && (count + its.length > limit || bytes + b > MAX_BYTES)) break;
      count += its.length;
      bytes += b;
      first = n;
      if (count >= limit || bytes >= MAX_BYTES) break;
    }
    if (first > end) return { found: true, items: [], next: total, more: false, first: null };
    // Re-read the window forwards so tool results get the names of tool_use
    // blocks that came before them.
    const fwd = new Map<string, string>();
    const items: Item[] = [];
    for (let n = first; n <= end; n++) items.push(...simplifyLine(readLine(fd, idx, n), n, fwd));
    return { found: true, items: fitBytes(items), next: total, more: false, first: first <= end ? first : null };
  } finally {
    fs.closeSync(fd);
  }
}

/** A single huge line could still exceed the cap: shrink texts until it fits. */
function fitBytes(items: Item[]): Item[] {
  let s = Buffer.byteLength(JSON.stringify(items));
  if (s <= MAX_BYTES) return items;
  for (const it of items) {
    if (it.text.length > 200) {
      it.text = it.text.slice(0, 200);
      it.truncated = true;
    }
  }
  s = Buffer.byteLength(JSON.stringify(items));
  while (s > MAX_BYTES && items.length > 1) {
    items.pop();
    s = Buffer.byteLength(JSON.stringify(items));
  }
  return items;
}
