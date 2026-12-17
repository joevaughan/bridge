// A fake decide hook (docs/PHASE2.md section 3.2) for the tests and for
// scripts/fake-decide.mjs: it posts a made-up request with a host token,
// long-polls, and works out what the real hook would print to Claude Code
// (section 3.3). Nothing here touches Claude Code or the machine it runs on.

export interface DecideBody {
  v: 1;
  session_id: string;
  cwd: string;
  permission_mode: string;
  agent_id: string | null;
  agent_type: string | null;
  tool_name: string;
  tool_input: Record<string, unknown>;
  suggestions: Array<{ kind: 'rule' | 'directory'; text: string }>;
  can_always: boolean;
}

/** What Claude Code gave the hook: the request plus its own `permission_suggestions`. */
export interface HookInput {
  body: DecideBody;
  permission_suggestions: Array<Record<string, unknown>>;
}

export function bashInput(sessionId: string, o: { command?: string; agentId?: string | null; agentType?: string | null; canAlways?: boolean; extra?: Record<string, unknown> } = {}): HookInput {
  const command = o.command ?? 'curl -s https://example.test/status';
  const rule = `Bash(${command.split(' ').slice(0, 2).join(' ')} …)`;
  const can = o.canAlways ?? true;
  return {
    permission_suggestions: [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: `${command.split(' ').slice(0, 2).join(' ')}:*` }], behavior: 'allow', destination: 'localSettings' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'localSettings' },
    ],
    body: {
      v: 1,
      session_id: sessionId,
      cwd: '/home/dev/demo',
      permission_mode: 'default',
      agent_id: o.agentId ?? null,
      agent_type: o.agentType ?? null,
      tool_name: 'Bash',
      tool_input: { command, description: 'Check the status endpoint', ...(o.extra ?? {}) },
      // Only the addRules entry is one the hook would apply (setMode never is).
      suggestions: can ? [{ kind: 'rule', text: rule }] : [],
      can_always: can,
    },
  };
}

export function questionInput(sessionId: string, o: { agentId?: string | null; questions?: unknown[] } = {}): HookInput {
  return {
    permission_suggestions: [],
    body: {
      v: 1,
      session_id: sessionId,
      cwd: '/home/dev/demo',
      permission_mode: 'default',
      agent_id: o.agentId ?? null,
      agent_type: null,
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: o.questions ?? [
          {
            question: 'Which colour should the button be?',
            header: 'Colour',
            multiSelect: false,
            options: [
              { label: 'Red', description: 'Warm' },
              { label: 'Blue', description: 'Calm' },
            ],
          },
        ],
      },
      suggestions: [],
      can_always: false,
    },
  };
}

export interface CallResult {
  status: number;
  body: any;
}

/** One call to the hub's decide endpoints with the hook's headers. */
export async function decideCall(
  base: string,
  path: string,
  o: { method?: string; token: string; host: string; body?: unknown; signal?: AbortSignal; label?: string },
): Promise<CallResult> {
  const r = await fetch(base.replace(/\/+$/, '') + path, {
    method: o.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${o.token}`,
      'X-Bridge-Host': o.host,
      ...(o.label ? { 'X-Bridge-Label': o.label } : {}),
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body),
    signal: o.signal,
  });
  const text = await r.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: r.status, body };
}

/**
 * Section 3.3: what the hook prints for a decision, from its OWN input. null = nothing
 * printed (no decision, or an invalid one: the terminal dialog stays in charge).
 */
export function hookOutput(input: HookInput, decision: any, sessionRules: boolean): Record<string, unknown> | null {
  if (!decision || (decision.behavior !== 'allow' && decision.behavior !== 'deny')) return null;
  const wrap = (d: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });
  const b = input.body;
  if (decision.behavior === 'deny') {
    const msg = typeof decision.message === 'string' ? decision.message.replace(/[\p{Cc}]+/gu, '').slice(0, 1000) : '';
    return wrap({ behavior: 'deny', message: msg || 'Denied from the Bridge.' });
  }
  if (b.tool_name === 'AskUserQuestion') {
    const qs = (b.tool_input.questions as Array<{ question: string }>) ?? [];
    const a = decision.answers;
    if (!a || typeof a !== 'object' || Object.keys(a).length !== qs.length || !qs.every((q) => typeof a[q.question] === 'string')) return null;
    return wrap({ behavior: 'allow', updatedInput: { ...b.tool_input, answers: a } });
  }
  if (decision.answers !== null && decision.answers !== undefined) return null;
  if (decision.always !== null && decision.always !== undefined) {
    if (!sessionRules || !Number.isInteger(decision.always) || decision.always < 0 || decision.always >= b.suggestions.length) return null;
    const own = input.permission_suggestions.filter((s) => (s.type === 'addRules' && s.behavior === 'allow') || s.type === 'addDirectories');
    const entry = own[decision.always];
    if (!entry) return null;
    return wrap({ behavior: 'allow', updatedPermissions: [{ ...entry, destination: 'session' }] });
  }
  return wrap({ behavior: 'allow' });
}

export interface RunResult {
  /** Every state answer the hub gave, in order. */
  states: any[];
  final: 'decided' | 'gone' | 'off' | 'error';
  decision: any;
  printed: Record<string, unknown> | null;
  id: string | null;
}

/** Runs the hook's loop (section 3.2): POST, then poll until decided, gone, off or an error. */
export async function runFakeDecide(
  base: string,
  input: HookInput,
  o: { token: string; host: string; label?: string; sessionRules?: boolean; signal?: AbortSignal; onState?: (s: any) => void },
): Promise<RunResult> {
  const states: any[] = [];
  let r: CallResult;
  try {
    r = await decideCall(base, '/hooks/decide', { method: 'POST', token: o.token, host: o.host, label: o.label, body: input.body, signal: o.signal });
  } catch {
    return { states, final: 'error', decision: null, printed: null, id: null };
  }
  let id: string | null = null;
  let failures = 0;
  for (;;) {
    if (r.status !== 200 || !r.body || typeof r.body.state !== 'string') {
      if (states.length === 0 || ++failures > 3) return { states, final: 'error', decision: null, printed: null, id };
      await new Promise((res) => setTimeout(res, 2000));
    } else {
      failures = 0;
      states.push(r.body);
      o.onState?.(r.body);
      const s = r.body.state;
      if (s === 'decided') return { states, final: 'decided', decision: r.body.decision, printed: hookOutput(input, r.body.decision, o.sessionRules ?? true), id: r.body.id };
      if (s === 'gone' || s === 'off') return { states, final: s, decision: null, printed: null, id };
      if (s !== 'pending') return { states, final: 'error', decision: null, printed: null, id };
      id = r.body.id;
    }
    try {
      r = await decideCall(base, `/hooks/decide/${id}`, { token: o.token, host: o.host, label: o.label, signal: o.signal });
    } catch {
      if (o.signal?.aborted) return { states, final: 'error', decision: null, printed: null, id };
      r = { status: 0, body: null };
    }
  }
}
