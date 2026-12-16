// runProviderConformance: checks a TerminalProvider against the rules of
// section 15.2 through its public interface only. No test framework: it
// returns the result. No tmux code.
import type { Mode, TerminalHandle, TerminalInfo, TerminalProvider } from "./provider";

export interface ConformanceCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ConformanceResult {
  ok: boolean;
  checks: ConformanceCheck[];
}

export interface ConformanceOptions {
  /** A terminal the caller started, running a plain echo of its input (`cat` on Unix, a tiny Node echo script elsewhere). It is ended by the last check. */
  name: string;
  /**
   * Ends the terminal for the exit check. Default: types ^D (byte 0x04) in
   * keys mode, which ends `cat`. An echo script should exit when it reads 0x04.
   */
  end?: () => void | Promise<void>;
  /** Longest wait for any one thing; default 5000 ms. */
  timeoutMs?: number;
}

export const CHECKS = [
  "listing",
  "open and snapshot",
  "output arrives",
  "input in keys mode comes back",
  "size reported",
  "watch does not change the size",
  "resize in keys mode is applied or declined through onSize",
  "close is idempotent",
  "exit is reported when the terminal ends",
] as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Failed extends Error {}

function within<T>(f: () => T | Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Failed(`${what} did not finish within ${ms} ms`)), ms);
    let p: Promise<T>;
    try {
      p = Promise.resolve(f());
    } catch (e) {
      clearTimeout(t);
      reject(e);
      return;
    }
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(25);
  }
  return cond();
}

const isSize = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 10_000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 300);
const enc = (s: string) => new TextEncoder().encode(s);

/** One open handle with everything it delivered recorded. */
class Probe {
  data: number[] = [];
  afterClose = 0;
  sizes: [number, number][] = [];
  exit: string | null = null;
  closed = false;
  constructor(readonly h: TerminalHandle) {
    h.onData((b) => {
      if (this.closed) {
        this.afterClose += b?.length ?? 0;
        return;
      }
      if (b instanceof Uint8Array) for (const x of b) this.data.push(x);
    });
    h.onSize((c, r) => this.sizes.push([c, r]));
    h.onExit((r) => (this.exit = r));
  }
  text(): string {
    return Buffer.from(this.data).toString("latin1");
  }
  close(): void {
    this.closed = true;
    try {
      this.h.close();
    } catch {
      /* reported by the close check */
    }
  }
}

async function activePane(p: TerminalProvider, name: string, ms: number): Promise<{ info: TerminalInfo; cols: number; rows: number } | null> {
  const list = await within(() => p.list(), ms, "list()");
  if (!Array.isArray(list)) return null;
  const info = list.find((t) => t && t.name === name);
  if (!info || !Array.isArray(info.panes)) return null;
  const pane = info.panes.find((x) => x && x.active) ?? info.panes[0];
  if (!pane) return null;
  return { info, cols: pane.cols, rows: pane.rows };
}

/**
 * Checks, in order: listing; open and snapshot; output arrives; input in keys
 * mode comes back; size reported; watch does not change the size; resize in
 * keys mode is applied or declined through onSize; close is idempotent; exit
 * is reported when the terminal ends (this ends the terminal).
 */
export async function runProviderConformance(provider: TerminalProvider, options: ConformanceOptions): Promise<ConformanceResult> {
  const ms = options.timeoutMs ?? 5000;
  const name = options.name;
  const results = new Map<string, ConformanceCheck>();
  const pass = (n: string, detail: string) => results.set(n, { name: n, ok: true, detail });
  const fail = (n: string, detail: string) => results.set(n, { name: n, ok: false, detail });
  const probes: Probe[] = [];
  const open = async (size: { cols: number; rows: number }) => {
    const h = await within(() => provider.open(name, size), ms * 2, "open()");
    if (!h || typeof h !== "object") throw new Failed("open() did not return a handle");
    const p = new Probe(h);
    probes.push(p);
    return p;
  };
  const setMode = async (p: Probe, m: Mode) => within(() => p.h.setMode(m), ms, `setMode("${m}")`);

  try {
    // 1. listing
    let base: { info: TerminalInfo; cols: number; rows: number } | null = null;
    try {
      if (!provider || typeof provider.list !== "function" || typeof provider.open !== "function") throw new Failed("not a TerminalProvider (list/open missing)");
      if (typeof provider.kind !== "string" || !provider.kind) throw new Failed("kind is not a non-empty string");
      base = await activePane(provider, name, ms);
      if (!base) throw new Failed(`list() has no terminal named "${name}" with a pane`);
      const i = base.info;
      if (typeof i.id !== "string") throw new Failed("id is not a string");
      if (typeof i.attached !== "number" || i.attached < 0) throw new Failed("attached is not a number >= 0");
      for (const p of i.panes) {
        if (typeof p.id !== "string" || !p.id) throw new Failed("a pane id is not a non-empty string");
        if (typeof p.active !== "boolean") throw new Failed("a pane's active is not a boolean");
        if (!isSize(p.cols) || !isSize(p.rows)) throw new Failed(`a pane size is not 1..10000 (${p.cols}x${p.rows})`);
      }
      pass("listing", `"${name}" listed, ${i.panes.length} pane(s), active ${base.cols}x${base.rows}`);
    } catch (e) {
      fail("listing", msg(e));
    }
    if (!base) return finish("listing failed");

    // 2. open and snapshot: asked for a size different from the real one (watching must ignore it).
    const asked = { cols: Math.max(2, Math.min(500, base.cols - 7)), rows: Math.max(2, Math.min(500, base.rows - 3)) };
    if (asked.cols === base.cols) asked.cols = Math.min(500, base.cols + 7);
    if (asked.rows === base.rows) asked.rows = Math.min(500, base.rows + 3);
    let a: Probe;
    try {
      a = await open(asked);
      if (typeof a.h.pane !== "string" || !a.h.pane) throw new Failed("pane is not a non-empty string");
      if (!isSize(a.h.cols) || !isSize(a.h.rows)) throw new Failed(`size is not 1..10000 (${a.h.cols}x${a.h.rows})`);
      const snap = await within(() => a.h.snapshot(), ms, "snapshot()");
      if (!(snap instanceof Uint8Array)) throw new Failed("snapshot() did not give a Uint8Array");
      a.data = []; // what came before the snapshot is part of it
      pass("open and snapshot", `pane ${a.h.pane}, ${a.h.cols}x${a.h.rows}, snapshot ${snap.length} bytes`);
    } catch (e) {
      fail("open and snapshot", msg(e));
      return finish("open failed");
    }

    // 5 (reported later in order). size reported: the handle's size is the pane's real size.
    if (a.h.cols === base.cols && a.h.rows === base.rows) pass("size reported", `${a.h.cols}x${a.h.rows}, as listed`);
    else fail("size reported", `handle says ${a.h.cols}x${a.h.rows}, list() says ${base.cols}x${base.rows} (asked ${asked.cols}x${asked.rows})`);

    // 6. watch does not change the size
    try {
      const m = await setMode(a, "watch");
      if (m !== "watch") throw new Failed(`setMode("watch") answered ${JSON.stringify(m)}`);
      await sleep(500);
      const now = await activePane(provider, name, ms);
      const bad: string[] = [];
      if (!now) bad.push("the terminal is no longer listed");
      else if (now.cols !== base.cols || now.rows !== base.rows) bad.push(`list() now says ${now.cols}x${now.rows}, was ${base.cols}x${base.rows}`);
      if (a.h.cols !== base.cols || a.h.rows !== base.rows) bad.push(`handle now says ${a.h.cols}x${a.h.rows}`);
      const moved = a.sizes.filter(([c, r]) => c !== base!.cols || r !== base!.rows);
      if (moved.length) bad.push(`onSize reported ${moved.map(([c, r]) => `${c}x${r}`).join(", ")}`);
      if (bad.length) throw new Failed(`watching changed the size: ${bad.join("; ")}`);
      pass("watch does not change the size", `still ${base.cols}x${base.rows} after opening with ${asked.cols}x${asked.rows} and watching`);
    } catch (e) {
      fail("watch does not change the size", msg(e));
    }

    // 3 + 4. output arrives; input in keys mode comes back
    const marker = `bridge-conformance-${Date.now().toString(36)}`;
    let keysOk = false;
    try {
      const m = await setMode(a, "keys");
      if (m !== "keys") throw new Failed(`setMode("keys") answered ${JSON.stringify(m)}`);
      keysOk = true;
      a.data = [];
      a.h.input(enc(`${marker}\r`));
      if (await waitFor(() => a.data.length > 0, ms)) pass("output arrives", `${a.data.length} bytes after typing in keys mode`);
      else fail("output arrives", `no output within ${ms} ms of typing in keys mode`);
      if (await waitFor(() => a.text().includes(marker), ms)) pass("input in keys mode comes back", `"${marker}" echoed`);
      else fail("input in keys mode comes back", `typed "${marker}" in keys mode; not seen in the output within ${ms} ms`);
    } catch (e) {
      if (!results.has("output arrives")) fail("output arrives", msg(e));
      if (!results.has("input in keys mode comes back")) fail("input in keys mode comes back", msg(e));
    }

    // 7. resize in keys mode: applied (size becomes the target) or declined (onSize reports another size).
    const R = "resize in keys mode is applied or declined through onSize";
    if (!keysOk) fail(R, "not run: keys mode could not be entered");
    else {
      try {
        const target = { cols: Math.min(500, base.cols + 5), rows: Math.min(500, base.rows + 2) };
        const seen = a.sizes.length;
        a.h.resize(target.cols, target.rows);
        let outcome = "";
        await waitFor(() => {
          if (a.h.cols === target.cols && a.h.rows === target.rows) outcome = "applied";
          else if (a.sizes.slice(seen).some(([c, r]) => c !== target.cols || r !== target.rows)) outcome = "declined";
          return outcome !== "";
        }, ms);
        if (outcome === "applied") {
          pass(R, `applied: ${target.cols}x${target.rows}`);
          // Put the terminal back as it was.
          a.h.resize(base.cols, base.rows);
          await waitFor(() => a.h.cols === base!.cols && a.h.rows === base!.rows, ms);
        } else if (outcome === "declined") {
          const [c, r] = a.sizes[a.sizes.length - 1];
          pass(R, `declined: onSize reported ${c}x${r}`);
        } else fail(R, `asked ${target.cols}x${target.rows}: neither applied nor declined through onSize within ${ms} ms`);
      } catch (e) {
        fail(R, msg(e));
      }
    }
    try {
      await setMode(a, "watch");
    } catch {
      /* reported elsewhere */
    }

    // 8. close is idempotent, and nothing flows to a closed handle.
    const C = "close is idempotent";
    try {
      a.closed = true;
      a.h.close();
      a.h.close();
      const b = await open(base);
      await within(() => b.h.snapshot(), ms, "snapshot()");
      const m = await setMode(b, "keys");
      if (m !== "keys") throw new Failed(`second handle: setMode("keys") answered ${JSON.stringify(m)}`);
      const marker2 = `${marker}-after-close`;
      b.data = [];
      b.h.input(enc(`${marker2}\r`));
      await waitFor(() => b.text().includes(marker2), ms);
      await sleep(200);
      b.close();
      b.h.close();
      if (a.afterClose > 0) throw new Failed(`a closed handle still received ${a.afterClose} bytes (typed through a second handle)`);
      if (!b.text().includes(marker2)) throw new Failed("could not check: the second handle did not echo its input");
      pass(C, "close() twice did not throw; a closed handle received nothing while another handle typed");
    } catch (e) {
      fail(C, msg(e));
    }

    // 9. exit is reported when the terminal ends.
    const X = "exit is reported when the terminal ends";
    try {
      const c = await open(base);
      await within(() => c.h.snapshot(), ms, "snapshot()");
      if (options.end) await within(() => options.end!(), ms, "end()");
      else {
        const m = await setMode(c, "keys");
        if (m !== "keys") throw new Failed(`setMode("keys") answered ${JSON.stringify(m)}`);
        c.h.input(new Uint8Array([4]));
      }
      if (!(await waitFor(() => c.exit !== null, ms))) throw new Failed(`no onExit within ${ms} ms of ending the terminal`);
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(c.exit!)) throw new Failed(`reason ${JSON.stringify(c.exit)} is not one lower-case word`);
      c.close();
      c.h.close();
      pass(X, `onExit("${c.exit}")`);
    } catch (e) {
      fail(X, msg(e));
    }
    return finish("");
  } catch (e) {
    return finish(msg(e));
  } finally {
    for (const p of probes) p.close();
  }

  function finish(why: string): ConformanceResult {
    const checks = CHECKS.map((n) => results.get(n) ?? { name: n, ok: false, detail: `not run${why ? `: ${why}` : ""}` });
    return { ok: checks.every((c) => c.ok), checks };
  }
}
