// A stand-in for the Bridge MCP server's hub calls (docs/PHASE2.md sections 8
// and 9) for the tests and scripts/fake-bridge-mcp.mjs: it posts reports and
// questions with a host token and long-polls for answers. No MCP, no stdio.
import * as crypto from 'node:crypto';
import { decideCall, CallResult } from './fake-decide';

export interface IdentityIn {
  session_id: string | null;
  label?: string;
  cwd?: string;
  tool_use_id?: string | null;
}

export interface Conn {
  base: string;
  token: string;
  host: string;
}

function ident(i: IdentityIn) {
  return { v: 1, session_id: i.session_id, label: i.label ?? '', cwd: i.cwd ?? '/home/dev/demo', tool_use_id: i.tool_use_id ?? null };
}

export function reportBody(i: IdentityIn, r: Partial<{ kind: string; title: string; summary: string; artifacts: unknown; next: string | null }> = {}) {
  return {
    ...ident(i),
    kind: r.kind ?? 'done',
    title: r.title ?? 'Finished the importer',
    summary: r.summary ?? 'The CSV importer now handles quoted fields; 42 tests pass.',
    artifacts: r.artifacts ?? [{ path: '/home/dev/demo/src/importer.ts', what: 'the importer' }],
    next: r.next === undefined ? 'Nothing needed from you.' : r.next,
  };
}

export function askBody(i: IdentityIn, a: Partial<{ id: string; question: string; context: string; options: unknown }> = {}) {
  return {
    ...ident(i),
    id: a.id ?? crypto.randomUUID(),
    question: a.question ?? 'Which database should the importer write to?',
    context: a.context ?? 'The importer works against both. Staging has last week\'s data; production is live.',
    options:
      a.options === undefined
        ? [
            { label: 'Staging', description: 'Safe; last week\'s data' },
            { label: 'Production', description: 'Live data' },
          ]
        : a.options,
  };
}

export function postReport(c: Conn, body: unknown): Promise<CallResult> {
  return decideCall(c.base, '/hooks/report', { method: 'POST', token: c.token, host: c.host, body });
}

export function postAsk(c: Conn, body: unknown): Promise<CallResult> {
  return decideCall(c.base, '/hooks/ask', { method: 'POST', token: c.token, host: c.host, body });
}

export function pollAsk(c: Conn, id: string, signal?: AbortSignal): Promise<CallResult> {
  return decideCall(c.base, `/hooks/ask/${id}`, { token: c.token, host: c.host, signal });
}

export function goneAsk(c: Conn, id: string): Promise<CallResult> {
  return decideCall(c.base, `/hooks/ask/${id}/gone`, { method: 'POST', token: c.token, host: c.host });
}

/** Section 8.3: the result text the model gets. */
export function resultText(options: Array<{ label: string }> | null, answer: { text: string | null; option: number | null }): string {
  const parts: string[] = [];
  if (answer.option !== null && options && options[answer.option]) parts.push(options[answer.option].label);
  if (answer.text) parts.push(answer.text.replace(/[\p{Cc}]+/gu, ' ').slice(0, 4000));
  return `Joe's answer (from the Bridge): ${parts.join(' — ')}`;
}

export interface AskRun {
  states: any[];
  final: 'answered' | 'gone' | 'off' | 'error';
  answer: { text: string | null; option: number | null } | null;
}

/** Posts the question and polls until answered, gone, off or an error (3 failed polls in a row). */
export async function runAsk(c: Conn, body: { id: string }, o: { signal?: AbortSignal; onState?: (s: any) => void } = {}): Promise<AskRun> {
  const states: any[] = [];
  let r: CallResult;
  try {
    r = await postAsk(c, body);
  } catch {
    return { states, final: 'error', answer: null };
  }
  let fails = 0;
  for (;;) {
    if (r.status === 200 && r.body && typeof r.body.state === 'string') {
      fails = 0;
      states.push(r.body);
      o.onState?.(r.body);
      if (r.body.state === 'answered') return { states, final: 'answered', answer: r.body.answer };
      if (r.body.state === 'gone' || r.body.state === 'off') return { states, final: r.body.state, answer: null };
    } else if (++fails > 3 || states.length === 0) {
      return { states, final: 'error', answer: null };
    } else {
      await new Promise((x) => setTimeout(x, 500));
    }
    try {
      r = await pollAsk(c, body.id, o.signal);
    } catch {
      if (o.signal?.aborted) return { states, final: 'error', answer: null };
      r = { status: 0, body: null };
    }
  }
}
