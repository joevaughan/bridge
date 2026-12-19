import { describe, expect, it } from 'vitest';
import {
  activitySentence,
  atBottom,
  awaiting,
  CHAT_EMPTY,
  chatStep,
  chatMax,
  chipState,
  controllerStatus,
  ctlAnswerWords,
  optionLine,
  parseCtlAnswer,
  parsePosted,
  composerProblem,
  controllerPhrase,
  countWords,
  failureWords,
  isSend,
  lastFromJoe,
  limitLines,
  mergeActivity,
  newestReply,
  oldestId,
  outcomeWords,
  parseActivityItem,
  parseActivityPage,
  parseChatPage,
  parseController,
  parseMessage,
  refusalCode,
  scrollAfter,
  shownActivity,
  stateWords,
  unreachable,
  type ChatMessage,
  type ChatState,
} from './controller';
import { ribbonItems, ribbonPhrase } from './model';
import { undeliveredLine } from './reports';
import { drawerAction } from './drawerkeys';
import type { TimelineItem } from './types';

const on = (o: Record<string, unknown> = {}) =>
  parseController({ state: 'on', paused: false, session: { id: 's', host: 'fyre', status: 'ready', steer: true }, seen_s: 5, limits: { launches: 6, prompts: 30, answers: 30, open_sessions: 4 }, used: { launches: 2, prompts: 0, answers: 30, open_sessions: 1 }, ...o });

describe('GET /api/controller and the chip', () => {
  it('off, and anything unreadable, is off', () => {
    expect(parseController({ state: 'off' })).toEqual({ state: 'off' });
    expect(parseController(null)).toEqual({ state: 'off' });
    expect(chipState(parseController({ state: 'off' }))).toBe('hidden');
  });
  it('reads the state', () => {
    const c = parseController({ state: 'on', paused: true, session: null, seen_s: null, limits: { launches: 6, prompts: 30 }, used: { launches: 1 }, chat_max: 7974 });
    expect(c).toMatchObject({ state: 'on', paused: true, session: null, seen_s: null, limits: { launches: 6, prompts: 30, answers: null, open_sessions: null }, used: { launches: 1 }, chat_max: 7974 });
    // One name per field: the environment's names are not read.
    expect(parseController({ state: 'on', limits: { launches_per_hour: 6 } })).toMatchObject({ limits: { launches: null } });
  });
  it('chat_max, else 7,900', () => {
    expect(chatMax(on({ chat_max: 7974 }))).toBe(7974);
    expect(chatMax(on())).toBe(7900);
    expect(chatMax(on({ chat_max: 'x' }))).toBe(7900);
  });
  it("the controller session's status comes from the page's session list", () => {
    const c = on({ session: { id: 's', host: 'fyre', status: 'ready', steer: true } });
    expect(controllerStatus(c, [{ id: 's', status: 'working' }])).toBe('working');
    expect(controllerStatus(c, [{ id: 'x', status: 'working', controller: true }])).toBe('working');
    expect(controllerStatus(c, [])).toBe('ready');
    expect(controllerStatus({ state: 'off' }, [{ id: 's', status: 'working' }])).toBe('');
  });
  it('ready, away, paused', () => {
    expect(chipState(on())).toBe('ready');
    expect(chipState(on({ session: null }))).toBe('away');
    // Seen lately but cannot be typed into: still ready; not seen for a while and not steerable: away.
    expect(chipState(on({ session: { id: 's', host: 'fyre', status: 'ready', steer: false }, seen_s: 60 }))).toBe('ready');
    expect(chipState(on({ session: { id: 's', host: 'fyre', status: 'ready', steer: false }, seen_s: 600 }))).toBe('away');
    expect(chipState(on({ session: { id: 's', host: 'fyre', status: 'ready', steer: true }, seen_s: 600 }))).toBe('ready');
    expect(chipState(on({ paused: true }))).toBe('paused');
    expect(chipState(on({ paused: true, session: null }))).toBe('paused');
  });
  it('the sentence that stands in for the composer', () => {
    expect(unreachable(on())).toBeNull();
    expect(unreachable(on({ session: null }))).toBe("The controller's session isn't running. Start the agent in agent-shell on fyre.");
    expect(unreachable(on({ session: { id: 's', host: 'fyre', status: 'ready', steer: false } }))).toBe("The Bridge can't type into the controller's session yet.");
    expect(unreachable(on({ paused: true }))).toBeNull();
  });
});

const M = (o: Partial<ChatMessage>): ChatMessage => ({ id: '1', from: 'joe', text: 'hi', at: '2026-12-18T10:00:00Z', state: 'answered', code: '', local: false, attachments: [], ...o });

describe('chat state in words', () => {
  it('each state', () => {
    expect(stateWords(M({ state: 'sending' }), false)).toBe('Sending…');
    expect(stateWords(M({ state: 'sent' }), false)).toBe('Sent');
    expect(stateWords(M({ state: 'delivered' }), false)).toBe('Delivered');
    expect(stateWords(M({ state: 'delivered' }), true)).toBe('Working…');
    expect(stateWords(M({ state: 'answered' }), true)).toBe('');
    expect(stateWords(M({ state: 'unanswered' }), false)).toBe('No reply after 30 minutes');
  });
  it('not delivered, and why, for every code', () => {
    const w = (code: string) => stateWords(M({ state: 'failed', code }), false, 'fyre');
    expect(w('no_session')).toBe("Not delivered: the controller's session isn't running.");
    expect(w('not_steerable')).toBe("Not delivered: the Bridge can't type into the controller's session.");
    expect(w('busy')).toBe('Not delivered: an earlier message is still waiting for its reply.');
    expect(w('not_delivered')).toBe('Not delivered: the session did not take the message within 30 seconds.');
    expect(w('host_offline')).toBe('Not delivered: the agent on fyre is not connected.');
    expect(w('weird_code')).toBe('Not delivered: the hub answered "weird_code".');
    expect(w('')).toBe('Not delivered: the hub did not say why.');
    expect(failureWords('unreachable')).toBe('the hub could not be reached.');
    // the agent-shell Chat session's own refusals (fyre, 4.1)
    expect(failureWords('input_not_empty', 'fyre')).toBe("something is typed in the agent's Chat box on fyre. Send or clear it there, then send again.");
    expect(failureWords('dialog_open')).toBe("a dialog is open in the agent's Chat session. Answer it there first.");
    expect(failureWords('state_changed')).toBe("the agent's Chat screen was not as expected, so nothing was sent. Try again.");
    expect(failureWords('refused_prefix')).toBe('messages that start with ! or / are not sent from the Bridge.');
  });
  it('refusal codes from status and body', () => {
    expect(refusalCode(409, { error: 'busy' })).toBe('busy');
    expect(refusalCode(409, { error: { code: 'no_session' } })).toBe('http_409');
    expect(refusalCode(0, null)).toBe('unreachable');
    expect(refusalCode(401, null)).toBe('signed_out');
    expect(refusalCode(500, {})).toBe('http_500');
  });
  it('the composer: limit, count near it, keys', () => {
    expect(composerProblem('  ')).toBe('empty');
    expect(composerProblem('x'.repeat(7974), 7974)).toBe('');
    expect(composerProblem('x'.repeat(7977), 7974)).toBe('Too long by 3 characters (at most 7,974).');
    expect(composerProblem('x'.repeat(7901))).toBe('Too long by 1 characters (at most 7,900).');
    expect(countWords(6973, 7974)).toBe('');
    expect(countWords(7412, 7974)).toBe('7,412 of 7,974');
    expect(failureWords('bad_text', 'fyre', 7974)).toBe('a message must be 1 to 7,974 characters.');
    expect(isSend({ key: 'Enter' })).toBe(true);
    expect(isSend({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(isSend({ key: 'Enter', isComposing: true })).toBe(false);
    expect(isSend({ key: 'a' })).toBe(false);
  });
});

describe('chat messages and the list', () => {
  it('reads messages as the hub sends them', () => {
    expect(parsePosted({ message: { id: 7, from: 'joe', text: 'x', at: 'T', state: 'sent' } })).toMatchObject({ id: '7', from: 'joe', state: 'sent', local: false });
    expect(parsePosted({ id: 7, from: 'joe', text: 'x' })).toBeNull();
    // A reply carries no state.
    expect(parseMessage({ id: 'a', from: 'controller', text: 'y', at: 'T', reply_to: 'b' })).toMatchObject({ from: 'controller', state: 'answered' });
    expect(parseMessage({ id: 'a', from: 'joe', text: 'y', state: 'failed', code: 'not_delivered' })).toMatchObject({ state: 'failed', code: 'not_delivered' });
    expect(parseMessage({ id: 'a', from: 'joe', text: 'y', state: 'failed', error: 'host_offline' })?.code).toBe('');
    expect(parseMessage({ id: 'a', text: 'y' })).toBeNull();
    expect(parseMessage({ id: 'a' })).toBeNull();
    expect(parseChatPage({ messages: [{ id: '2', from: 'joe', text: 'b' }, { id: '1', from: 'controller', text: 'a' }, { nope: 1 }] }).map((m) => m.id)).toEqual(['2', '1']);
    expect(parseChatPage({ items: [{ id: '1', from: 'joe', text: 'a' }] })).toHaveLength(0);
  });

  const t = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s)).toISOString();
  const page = (n: number, from = 1): ChatMessage[] =>
    Array.from({ length: n }, (_, k) => M({ id: String(from + k), at: t(from + k), from: k % 2 ? 'controller' : 'joe', text: 'm' + (from + k) })).reverse();

  it('orders oldest first and knows when there may be more', () => {
    let s = chatStep(CHAT_EMPTY, { t: 'page', messages: page(50, 51), older: false });
    expect(s.list[0].id).toBe('51');
    expect(s.list[49].id).toBe('100');
    expect(s.more).toBe(true);
    expect(oldestId(s)).toBe('51');
    s = chatStep(s, { t: 'page', messages: page(10, 41), older: true });
    expect(s.list[0].id).toBe('41');
    expect(s.list).toHaveLength(60);
    expect(s.more).toBe(false);
    // A newest-page refetch does not bring "more" back.
    s = chatStep(s, { t: 'page', messages: page(50, 51), older: false });
    expect(s.more).toBe(false);
    expect(s.list).toHaveLength(60);
  });

  it('pairs an optimistic message with the hub copy from the POST', () => {
    let s: ChatState = chatStep(CHAT_EMPTY, { t: 'page', messages: page(2), older: false });
    s = chatStep(s, { t: 'local', id: 'local:1', text: 'hello', at: t(50) });
    expect(s.list[s.list.length - 1]).toMatchObject({ id: 'local:1', state: 'sending', local: true });
    expect(awaiting(s.list)).toBe(true);
    s = chatStep(s, { t: 'acked', id: 'local:1', message: M({ id: '9', text: 'hello', at: t(51), state: 'sent' }) });
    expect(s.list.map((m) => m.id)).toEqual(['1', '2', '9']);
    expect(s.list.some((m) => m.local)).toBe(false);
  });

  it('pairs it with a fetched page that arrives first, and the late ack adds nothing twice', () => {
    let s: ChatState = chatStep(CHAT_EMPTY, { t: 'page', messages: page(2), older: false });
    s = chatStep(s, { t: 'local', id: 'local:1', text: 'hello', at: t(50) });
    const server = M({ id: '9', text: 'hello', at: t(51), state: 'delivered' });
    s = chatStep(s, { t: 'page', messages: [server, ...page(2)], older: false });
    expect(s.list.map((m) => m.id)).toEqual(['1', '2', '9']);
    s = chatStep(s, { t: 'acked', id: 'local:1', message: { ...server, state: 'sent' } });
    expect(s.list.map((m) => m.id)).toEqual(['1', '2', '9']);
    // The fresher copy (delivered) is kept.
    expect(s.list[2].state).toBe('delivered');
  });

  it('a page claims one local per message, by text', () => {
    let s: ChatState = chatStep(CHAT_EMPTY, { t: 'local', id: 'local:1', text: 'same', at: t(1) });
    s = chatStep(s, { t: 'local', id: 'local:2', text: 'same', at: t(2) });
    s = chatStep(s, { t: 'page', messages: [M({ id: '5', text: 'same', state: 'sent' })], older: false });
    expect(s.list.filter((m) => m.local).map((m) => m.id)).toEqual(['local:2']);
    // A reply does not claim anything.
    s = chatStep(s, { t: 'page', messages: [M({ id: '6', from: 'controller', text: 'same' })], older: false });
    expect(s.list.filter((m) => m.local)).toHaveLength(1);
  });

  it('a refused message stays, failed with its code', () => {
    let s = chatStep(CHAT_EMPTY, { t: 'local', id: 'local:1', text: 'x', at: t(1) });
    s = chatStep(s, { t: 'refused', id: 'local:1', code: 'busy' });
    expect(s.list[0]).toMatchObject({ state: 'failed', code: 'busy', local: true });
    expect(awaiting(s.list)).toBe(false);
  });

  it('the last message from Joe, a reply awaited, the newest reply', () => {
    const l = [M({ id: '1', state: 'answered' }), M({ id: '2', from: 'controller' }), M({ id: '3', state: 'delivered' })];
    expect(lastFromJoe(l)?.id).toBe('3');
    expect(awaiting(l)).toBe(true);
    expect(newestReply(l)).toBe('2');
    expect(awaiting([...l.slice(0, 2), M({ id: '3', state: 'unanswered' })])).toBe(false);
    expect(lastFromJoe([])).toBeNull();
  });
});

describe('keeping the chat where he left it', () => {
  it('at the bottom within a small slack', () => {
    expect(atBottom(552, 1000, 400)).toBe(true);
    expect(atBottom(500, 1000, 400)).toBe(false);
  });
  it('stays at the bottom when he was there, or sent it himself', () => {
    expect(scrollAfter({ wasAtBottom: true, prepended: false, oldTop: 600, oldHeight: 1000, newHeight: 1100, clientHeight: 400 })).toBe(700);
    expect(scrollAfter({ wasAtBottom: false, prepended: false, oldTop: 100, oldHeight: 1000, newHeight: 1100, clientHeight: 400, mine: true })).toBe(700);
  });
  it('leaves it where he scrolled up to', () => {
    expect(scrollAfter({ wasAtBottom: false, prepended: false, oldTop: 100, oldHeight: 1000, newHeight: 1100, clientHeight: 400 })).toBeNull();
  });
  it('older messages above keep what he was reading in place', () => {
    expect(scrollAfter({ wasAtBottom: false, prepended: true, oldTop: 10, oldHeight: 1000, newHeight: 3000, clientHeight: 400 })).toBe(2010);
  });
});

describe('activity', () => {
  const A = (o: Record<string, unknown>) => parseActivityItem({ id: '1', at: '2026-12-18T10:00:00Z', outcome: 'ok', ...o })!;
  it('reads items as the hub sends them', () => {
    expect(A({ id: 7, action: 'answer', session_id: 's1', target: 'q1', option: 1, option_label: 'Keep both', by: 'controller' })).toMatchObject({ id: '7', session_id: 's1', target: 'q1', outcome: 'ok', option: 1, option_label: 'Keep both' });
    expect(A({ action: 'launch', outcome: 'limit', limit: 'launches' })).toMatchObject({ outcome: 'limit', limit: 'launches' });
    expect(A({ action: 'prompt', session: 's1' }).session_id).toBe('');
    expect(parseActivityItem({ id: '1' })).toBeNull();
    expect(parseActivityPage({ items: [{ id: '1', action: 'pause' }, { id: '' }] })).toHaveLength(1);
    expect(parseActivityPage({ activity: [{ id: '1', action: 'pause' }] })).toHaveLength(0);
  });
  it('the option an answer chose', () => {
    expect(optionLine({ option: 0, option_label: '11.0.7 only' })).toBe('Option 1: 11.0.7 only');
    expect(optionLine({ option: 2, option_label: '' })).toBe('Option 3');
    expect(optionLine({ option: null, option_label: '' })).toBe('');
  });
  it('sentences from action, host and session', () => {
    expect(activitySentence(A({ action: 'launch', project: 'tintean', host: 'pyra' }))).toBe('Started a session in tintean on pyra');
    expect(activitySentence(A({ action: 'launch', cwd: '/home/joe/src/tintean', host: 'pyra' }))).toBe('Started a session in tintean on pyra');
    expect(activitySentence(A({ action: 'launch', cwd: 'E:\\src\\veoj\\lattice', host: 'fyre' }))).toBe('Started a session in lattice on fyre');
    expect(activitySentence(A({ action: 'launch', host: 'pyra' }))).toBe('Started a session on pyra');
    expect(activitySentence(A({ action: 'prompt', label: 'tintean/dev', host: 'pyra' }))).toBe('Sent a prompt to tintean/dev on pyra');
    expect(activitySentence(A({ action: 'prompt', session_id: 's1' }), { label: 'tintean/dev', project: 'tintean', role: 'dev', host: 'pyra' })).toBe('Sent a prompt to tintean/dev on pyra');
    expect(activitySentence(A({ action: 'interrupt', project: 'tintean', role: 'dev', host: 'pyra' }))).toBe('Interrupted tintean/dev on pyra');
    expect(activitySentence(A({ action: 'answer', host: 'feng' }))).toBe('Answered a question from a session on feng');
    expect(activitySentence(A({ action: 'pause' }))).toBe('Paused by you');
    expect(activitySentence(A({ action: 'resume' }))).toBe('Resumed by you');
  });
  it('refusals in words', () => {
    expect(outcomeWords({ outcome: 'ok', limit: '' })).toBe('');
    expect(outcomeWords({ outcome: 'paused', limit: '' })).toBe('Refused: you had paused it.');
    const lims = { launches: 6, prompts: 30, answers: 30, open_sessions: 4 };
    expect(outcomeWords({ outcome: 'limit', limit: 'launches' }, lims)).toBe('Refused: over the limit of launches this hour (6).');
    expect(outcomeWords({ outcome: 'limit', limit: 'prompts' }, lims)).toBe('Refused: over the limit of prompts this hour (30).');
    expect(outcomeWords({ outcome: 'limit', limit: 'open_sessions' }, lims)).toBe('Refused: over the limit of open sessions it started (4).');
    expect(outcomeWords({ outcome: 'limit', limit: 'answers' })).toBe('Refused: over the limit of answers this hour.');
    expect(outcomeWords({ outcome: 'not_allowed', limit: '' })).toBe('Refused: not allowed.');
    expect(outcomeWords({ outcome: 'mode_not_allowed', limit: '' })).toMatch(/permission mode/);
    expect(outcomeWords({ outcome: 'self', limit: '' })).toBe('Refused: it cannot prompt or interrupt its own session.');
    expect(outcomeWords({ outcome: 'not_pending', limit: '' })).toBe('Refused: the question was no longer waiting.');
    expect(outcomeWords({ outcome: 'something_new', limit: '' })).toBe('Refused: something new.');
  });
  it('chat is not listed as activity', () => {
    expect(shownActivity([A({ id: '1', action: 'chat_in' }), A({ id: '2', action: 'chat_out' }), A({ id: '3', action: 'hello' }), A({ id: '4', action: 'resume' })]).map((x) => x.id)).toEqual(['3', '4']);
  });
  it('merges pages newest first', () => {
    const a = [A({ id: '3', action: 'pause', at: '2026-12-18T10:03:00Z' })];
    const b = [A({ id: '1', action: 'pause', at: '2026-12-18T10:01:00Z' }), A({ id: '3', action: 'resume', at: '2026-12-18T10:03:00Z' })];
    const m = mergeActivity(a, b);
    expect(m.map((x) => x.id)).toEqual(['3', '1']);
    expect(m[0].action).toBe('resume');
  });
  it('limit lines', () => {
    expect(limitLines(on()).map((l) => [l.text, l.full])).toEqual([
      ['Launches 2 of 6 this hour', false],
      ['Prompts 0 of 30 this hour', false],
      ['Answers 30 of 30 this hour', true],
      ['Open sessions 1 of 4', false],
    ]);
    expect(limitLines(parseController({ state: 'on', limits: { prompts: 30 }, used: {} })).map((l) => l.text)).toEqual(['Prompts 0 of 30 this hour']);
    expect(limitLines({ state: 'off' })).toEqual([]);
  });
});

describe('marks elsewhere', () => {
  const it0: TimelineItem = { id: 1, ts: new Date().toISOString(), kind: 'working', from_status: 'needs_input', to_status: 'working', summary: 'x', session_id: 's', host: 'pyra', project: 'tintean', role: 'dev', project_id: null, project_name: 'Tinteán', colour: null };
  it('the ribbon reads the controller', () => {
    expect(ribbonPhrase({ ...it0, by: 'controller' })).toBe('Controller: sent a prompt');
    expect(ribbonPhrase({ ...it0, by: 'controller', kind: 'finished', to_status: 'interrupted' })).toBe('Controller: interrupted');
    expect(ribbonPhrase({ ...it0, by: 'controller', action: 'interrupt' })).toBe('Controller: interrupted');
    expect(ribbonPhrase(it0)).toBe('Dev resumed: x');
    expect(controllerPhrase({ by: 'joe', kind: 'working', to_status: 'working' })).toBeNull();
  });
  it('its prompts show on the ribbon even with no question before them', () => {
    expect(ribbonItems([it0], Date.now())).toHaveLength(0);
    expect(ribbonItems([{ ...it0, by: 'controller' }], Date.now())).toHaveLength(1);
  });
  it('an interrupt arrives as an ordinary item with status interrupted', () => {
    expect(ribbonPhrase({ ...it0, by: 'controller', kind: 'working', to_status: 'interrupted' })).toBe('Controller: interrupted');
  });
  it('a question it answered, on the asking session', () => {
    const a = parseCtlAnswer({ id: 'q1', question: 'Which API?', answer: { text: 'Joe said not 10.x.', option: 0, option_label: '11.0.7 only' }, at: 'T' })!;
    expect(a).toEqual({ id: 'q1', question: 'Which API?', answer: { text: 'Joe said not 10.x.', option: 0, option_label: '11.0.7 only' }, at: 'T' });
    expect(ctlAnswerWords(a)).toBe('11.0.7 only · Joe said not 10.x.');
    expect(ctlAnswerWords({ ...a, answer: { text: 'free', option: null, option_label: '' } })).toBe('free');
    expect(ctlAnswerWords({ ...a, answer: { text: '', option: 1, option_label: '' } })).toBe('Option 2');
    expect(parseCtlAnswer(null)).toBeNull();
    expect(parseCtlAnswer({ id: 'q', question: 'x' })).toBeNull();
    expect(undeliveredLine({ question: 'Q', reason: 'session_ended', answered_by: 'controller' })).toBe('The controller\'s answer to “Q” was not delivered: the session ended.');
  });
  it('Escape closes the panel, but not while an IME is composing', () => {
    expect(drawerAction({ key: 'Escape' }, 'controller', false)).toBe('close');
    expect(drawerAction({ key: 'Escape', isComposing: true }, 'controller', false)).toBeNull();
  });
});
