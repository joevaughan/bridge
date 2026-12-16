// Helpers shared by the phase 1 tests. Not part of the server.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { startApp, AppOptions } from './app';
import type { Timers } from './registry-loader';

export function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
}

export async function boot(extra: Partial<AppOptions> = {}, dataDir = tmp()) {
  const app = await startApp({ port: 0, dataDir, log: () => {}, uiDir: path.join(dataDir, 'no-ui'), ...extra });
  return { app, dataDir, base: `http://127.0.0.1:${app.port}` };
}

export function post(base: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(base + '/hooks/claude', {
    method: 'POST',
    headers: { 'X-Bridge-Host': 'pyra', 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export const E = (session_id: string, hook_event_name: string, extra: Record<string, unknown> = {}) => ({
  session_id, hook_event_name, cwd: '/home/joe/lattice', ...extra,
});

export async function getJson(base: string, p: string, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(base + p, { headers });
  assert.equal(r.status, 200, `${p} -> ${r.status}`);
  return r.json();
}

/** Reads SSE frames until `onEvent` returns true (or 5 s pass). */
export async function readSse(
  base: string,
  onEvent: (name: string, data: any) => boolean,
  headers: Record<string, string> = {},
  opened?: () => void,
): Promise<void> {
  const ac = new AbortController();
  const res = await fetch(base + '/api/events', { signal: ac.signal, headers });
  assert.equal(res.status, 200);
  opened?.();
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const timeout = setTimeout(() => ac.abort(), 5000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name && data && onEvent(name, JSON.parse(data))) {
          ac.abort();
          return;
        }
      }
    }
  } catch (e) {
    if ((e as Error).name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timeout);
  }
}

export const REGISTRY_YAML = `
version: 1
workspaces:
  - id: drveoj
    name: DrVeoj
  - id: studio
    name: Studio
projects:
  - id: lattice
    name: Lattice
    workspace: drveoj
    colour: "#A3E635"
    paths:
      - { host: pyra, path: /home/joe/src/lattice }
      - { host: fyre, path: 'E:\\src\\veoj\\lattice' }
  - id: sparks
    name: Sparks & Shrapnel
    workspace: studio
    colour: "#E879F9"
    paths:
      - { path: /home/joe/lattice }
`;

export class FakeTimers implements Timers {
  fns: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  setInterval(fn: () => void, ms: number) {
    const t = { fn, ms, live: true };
    this.fns.push(t);
    return t;
  }
  clearInterval(h: unknown) {
    (h as { live: boolean }).live = false;
  }
  tick() {
    for (const t of this.fns) if (t.live) t.fn();
  }
}
