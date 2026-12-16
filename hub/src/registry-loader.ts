// Loads the registry from a local file or the GitHub contents API (PHASE1.md
// section 1.1). Keeps the last good registry when a later load fails.
import * as fs from 'node:fs';
import { Registry, parseRegistry, REGISTRY_MAX_BYTES } from './registry';

export const FILE_POLL_MS = 10_000;
export const GITHUB_POLL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface Timers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface LoaderOptions {
  /** REGISTRY_FILE. Wins over `repo`. */
  file?: string;
  /** REGISTRY_REPO, `owner/repo`. */
  repo?: string;
  /** REGISTRY_TOKEN. Never logged and never put in an error string. */
  token?: string;
  /** REGISTRY_REF, default `main`. */
  ref?: string;
  /** REGISTRY_PATH, default `registry.yaml`. */
  path?: string;
  /** Injectable for tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Injectable for tests. */
  timers?: Timers;
  now?: () => number;
  log?: (line: string) => void;
  /** Called after the state changed (a new registry, or a new error). */
  onChange?: () => void;
}

export interface RegistryState {
  source: 'file' | 'github' | null;
  loaded_at: string | null;
  error: string | null;
  registry: Registry | null;
}

export class RegistryLoader {
  private registry: Registry | null = null;
  private source: 'file' | 'github' | null = null;
  private loadedAt: string | null = null;
  /** Problem with the latest content (validation). */
  private contentError: string | null = null;
  /** Problem reaching the source (read/fetch). */
  private fetchError: string | null = null;
  private lastText: string | null = null;
  private fileSig = '';
  private etag = '';
  private busy = false;
  private handle: unknown;
  private timers: Timers;
  private readonly now: () => number;
  private readonly log: (l: string) => void;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: LoaderOptions) {
    this.timers = opts.timers ?? {
      setInterval: (fn, ms) => {
        const t = setInterval(fn, ms);
        t.unref();
        return t;
      },
      clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
    };
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((l) => console.log(l));
    this.fetchFn = opts.fetch ?? fetch;
    if (opts.file) this.source = 'file';
    else if (opts.repo) {
      if (REPO_RE.test(opts.repo)) this.source = 'github';
      else this.contentError = 'REGISTRY_REPO: expected owner/repo';
    }
  }

  get state(): RegistryState {
    return {
      source: this.source,
      loaded_at: this.loadedAt,
      error: this.fetchError ?? this.contentError,
      registry: this.registry,
    };
  }

  /** Loads once (a file synchronously; GitHub in the background) and starts polling. */
  start(): void {
    if (this.handle !== undefined || !this.source) return;
    if (this.source === 'file') {
      this.pollFile(true);
      this.handle = this.timers.setInterval(() => this.pollFile(false), FILE_POLL_MS);
    } else {
      void this.pollGithub();
      this.handle = this.timers.setInterval(() => void this.pollGithub(), GITHUB_POLL_MS);
    }
  }

  stop(): void {
    if (this.handle !== undefined) this.timers.clearInterval(this.handle);
    this.handle = undefined;
  }

  /** One check of the source now. Tests drive this directly. */
  async poll(): Promise<void> {
    if (this.source === 'file') this.pollFile(false);
    else if (this.source === 'github') await this.pollGithub();
  }

  private redact(s: string): string {
    const t = this.opts.token;
    return t ? s.split(t).join('***') : s;
  }

  /** Applies a changed state: records, logs and notifies once if anything visible moved. */
  private commit(before: string): void {
    const s = this.state;
    const after = JSON.stringify([s.loaded_at, s.error]);
    if (after !== before) {
      if (s.error) this.log(`registry: ${this.redact(s.error)}`);
      else this.log(`registry: loaded ${s.registry?.projects.length ?? 0} projects from ${s.source}`);
      this.opts.onChange?.();
    }
  }

  private signature(): string {
    const s = this.state;
    return JSON.stringify([s.loaded_at, s.error]);
  }

  /** Takes new text from the source and replaces the registry if it validates. */
  private accept(text: string): void {
    if (text === this.lastText && this.contentError === null && this.registry) return;
    this.lastText = text;
    const r = parseRegistry(text);
    if (r.ok) {
      this.registry = r.registry;
      this.contentError = null;
      this.loadedAt = new Date(this.now()).toISOString();
    } else {
      this.contentError = r.error;
    }
  }

  private pollFile(force: boolean): void {
    const file = this.opts.file as string;
    const before = this.signature();
    try {
      const st = fs.statSync(file);
      const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
      if (!force && sig === this.fileSig && this.fetchError === null) return;
      if (st.size > REGISTRY_MAX_BYTES) {
        this.fileSig = sig;
        this.fetchError = null;
        this.contentError = `registry: larger than ${REGISTRY_MAX_BYTES / 1024} KB`;
        return;
      }
      const text = fs.readFileSync(file, 'utf8');
      this.fileSig = sig;
      this.fetchError = null;
      this.accept(text);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      this.fetchError = `cannot read ${file}: ${code ?? (e as Error).message}`;
    } finally {
      this.commit(before);
    }
  }

  private async pollGithub(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const before = this.signature();
    try {
      const { repo, ref = 'main', path = 'registry.yaml', token } = this.opts;
      const filePath = path.split('/').map(encodeURIComponent).join('/');
      const url = `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`;
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github.raw+json',
        'User-Agent': 'bridge-hub',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (this.etag) headers['If-None-Match'] = this.etag;
      const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status === 304) {
        this.fetchError = null;
      } else if (res.status === 200) {
        const text = await res.text();
        this.etag = res.headers.get('etag') ?? '';
        this.fetchError = null;
        if (Buffer.byteLength(text) > REGISTRY_MAX_BYTES) {
          this.contentError = `registry: larger than ${REGISTRY_MAX_BYTES / 1024} KB`;
        } else {
          this.accept(text);
        }
      } else {
        this.fetchError = `github: HTTP ${res.status} for ${repo}/${path}@${ref}`;
      }
    } catch (e) {
      this.fetchError = this.redact(`github: ${(e as Error).message || 'fetch failed'}`);
    } finally {
      this.busy = false;
      this.commit(before);
    }
  }
}
