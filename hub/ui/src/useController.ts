// Phase 4.1: the controller's state, its chat and its activity (docs/PHASE4.md section 4), kept
// current by the SSE `controller` and `chat` events. Lives with the page, not the panel, so the
// draft and the chat survive closing it and a reply that arrives while it is closed is noticed.
import { useEffect, useReducer, useRef, useState } from 'preact/hooks';
import { unauthorized } from './auth';
import { bridgePost } from './useLaunches';
import { useAttachments, type Attachments } from './Attach';
import { setAttachLineMax } from './attach';
import {
  CHAT_EMPTY,
  CONTROLLER_OFF,
  chatStep,
  mergeActivity,
  newestReply,
  oldestId,
  parseActivityPage,
  parseChatPage,
  parseController,
  parsePosted,
  refusalCode,
  failureWords,
  PAGE,
  type ActivityItem,
  type ChatState,
  type ControllerInfo,
} from './controller';

export interface ActivityState {
  items: ActivityItem[];
  more: boolean;
  loaded: boolean;
  error: string;
}

export interface ControllerState {
  info: ControllerInfo;
  chat: ChatState;
  activity: ActivityState;
  draft: string;
  setDraft: (s: string) => void;
  /** A reply came while the panel was closed; `pulse` changes each time one does. */
  unread: boolean;
  pulse: number;
  open: boolean;
  setOpen: (o: boolean) => void;
  /** Each resolves to '' or a sentence; none throws. */
  setPaused: (p: boolean) => Promise<string>;
  send: (text: string) => Promise<string>;
  stop: () => Promise<string>;
  older: () => Promise<void>;
  activityOn: (on: boolean) => void;
  olderActivity: () => Promise<void>;
  /** The page's own pause change, until the hub confirms it. */
  pausing: boolean;
  /** 4.1b: the chat's attachments; kept with the draft when the panel closes. */
  att: Attachments;
}

async function getJson(path: string): Promise<{ status: number; json: unknown }> {
  try {
    const r = await fetch(path, { cache: 'no-store' });
    if (r.status === 401) unauthorized();
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

let localSeq = 0;

export function useController(person: boolean, controllerSeq: number, chatSeq: number, attachmentSeq = 0): ControllerState {
  const att = useAttachments();
  const [info, setInfo] = useState<ControllerInfo>(CONTROLLER_OFF);
  const [chat, dispatch] = useReducer(chatStep, CHAT_EMPTY);
  const [activity, setActivity] = useState<ActivityState>({ items: [], more: false, loaded: false, error: '' });
  const [draft, setDraft] = useState('');
  const [open, setOpenState] = useState(false);
  const [unread, setUnread] = useState(false);
  const [pulse, setPulse] = useState(0);
  const [pausing, setPausing] = useState(false);
  const actOn = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const infoRef = useRef(info);
  infoRef.current = info;
  const lastReply = useRef<string | null | undefined>(undefined);

  const loadInfo = async () => {
    const r = await getJson('/api/controller');
    // 404 / 403: an older hub, or sign-in off: nothing of the controller is shown.
    if (r.status === 200) {
      setInfo(parseController(r.json));
      if (r.json && typeof r.json === 'object') setAttachLineMax((r.json as Record<string, unknown>).attach_line_max);
    }
    else if (r.status === 404 || r.status === 403) setInfo(CONTROLLER_OFF);
  };
  const loadChat = async () => {
    if (infoRef.current.state !== 'on') return;
    const r = await getJson('/api/controller/chat');
    if (r.status === 200) dispatch({ t: 'page', messages: parseChatPage(r.json), older: false });
  };
  const loadActivity = async (before: string | null = null) => {
    const r = await getJson('/api/controller/activity' + (before ? '?before=' + encodeURIComponent(before) : ''));
    if (r.status !== 200) {
      setActivity((a) => ({ ...a, error: r.status === 0 ? 'Could not reach the hub.' : `The hub answered ${r.status}.` }));
      return;
    }
    const page = parseActivityPage(r.json);
    setActivity((a) => ({ items: mergeActivity(a.items, page), more: before ? page.length >= PAGE : a.loaded ? a.more : page.length >= PAGE, loaded: true, error: '' }));
  };

  useEffect(() => {
    if (!person) return;
    void loadInfo();
  }, [person, controllerSeq]);
  useEffect(() => {
    if (!person || info.state !== 'on') return;
    void loadChat();
  }, [person, info.state, chatSeq, attachmentSeq]);
  useEffect(() => {
    if (person && info.state === 'on' && actOn.current) void loadActivity();
  }, [controllerSeq]);
  // While a reply is awaited the state line moves with the session (Working…): a slow poll as a
  // safety net in case an SSE event is missed.
  useEffect(() => {
    if (!person || info.state !== 'on') return;
    const t = setInterval(() => void loadInfo(), 30_000);
    return () => clearInterval(t);
  }, [person, info.state]);

  // A new reply while the panel is closed: the chip pulses once and keeps a dot until opened.
  useEffect(() => {
    if (!chat.loaded) return;
    const r = newestReply(chat.list);
    if (lastReply.current === undefined) {
      lastReply.current = r;
      return;
    }
    if (r && r !== lastReply.current && !openRef.current) {
      setUnread(true);
      setPulse((n) => n + 1);
    }
    lastReply.current = r;
  }, [chat]);

  const setOpen = (o: boolean) => {
    setOpenState(o);
    if (o) setUnread(false);
  };

  const setPaused = async (p: boolean) => {
    setPausing(true);
    // Shown at once on this page; the hub's answer (and its SSE event to every other page) settles it.
    setInfo((i) => (i.state === 'on' ? { ...i, paused: p } : i));
    const r = await bridgePost('/api/controller/pause', 'controller', { paused: p });
    setPausing(false);
    if (r.status >= 200 && r.status < 300) {
      const next = parseController(r.json);
      if (next.state === 'on') setInfo(next);
      else void loadInfo();
      return '';
    }
    void loadInfo();
    return `${p ? 'Not paused' : 'Still paused'}: ${failureWords(refusalCode(r.status, r.json))}`;
  };

  const send = async (text: string) => {
    const id = 'local:' + ++localSeq;
    const ids = att.ids;
    const going = att.chips.map((c) => ({ id: c.id, name: c.name, size: c.size, type: c.type, image: false, fetched_at: null }));
    dispatch({ t: 'local', id, text, at: new Date().toISOString(), attachments: going });
    const r = await bridgePost('/api/controller/chat', 'chat', ids.length ? { text, attachments: ids } : { text });
    const m = r.status >= 200 && r.status < 300 ? parsePosted(r.json) : null;
    if (m) {
      // Bound to the controller's session: the chips go. On a refusal they stay (the hub restages them).
      att.clear();
      dispatch({ t: 'acked', id, message: m });
      return '';
    }
    const code = refusalCode(r.status, r.json);
    dispatch({ t: 'refused', id, code });
    if (code === 'no_session' || code === 'not_steerable') void loadInfo();
    return code;
  };

  const stop = async () => {
    const s = infoRef.current.state === 'on' ? infoRef.current.session : null;
    if (!s) return "The controller's session isn't running.";
    const r = await bridgePost('/api/sessions/' + encodeURIComponent(s.id) + '/interrupt', 'steer', {});
    if (r.status === 200) {
      const o = r.json && typeof r.json === 'object' ? (r.json as Record<string, unknown>).outcome : undefined;
      return o === 'no_effect' ? 'Nothing to stop: it had already finished.' : 'Stopped. It may still send a short reply.';
    }
    const code = refusalCode(r.status, r.json);
    return code === 'too_soon' ? 'It was stopped a moment ago. Wait a few seconds.' : code === 'not_working' ? 'It is not working, so there is nothing to stop.' : 'Not stopped: ' + failureWords(code, s.host);
  };

  const older = async () => {
    const before = oldestId(chat);
    if (!before) return;
    const r = await getJson('/api/controller/chat?before=' + encodeURIComponent(before));
    if (r.status === 200) dispatch({ t: 'page', messages: parseChatPage(r.json), older: true });
  };

  const activityOn = (on: boolean) => {
    actOn.current = on;
    if (on) void loadActivity();
  };
  const olderActivity = async () => {
    const l = activity.items;
    if (l.length) await loadActivity(l[l.length - 1].id);
  };

  return { info, chat, activity, draft, setDraft, unread, pulse, open, setOpen, setPaused, send, stop, older, activityOn, olderActivity, pausing, att };
}
