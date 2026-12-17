#!/usr/bin/env python3
"""The Bridge's MCP server: the `report` and `ask` tools (docs/PHASE2.md, increment 2.2).

Claude Code runs one copy per session over stdio (newline-delimited JSON-RPC
2.0). bridge_hooks.py copies this file beside bridge_post.py and registers it
at user scope with `claude mcp add-json` when this host turned tools on.

    bridge_mcp.py --host NAME (--token-file PATH | --token T) [--config PATH]

  report   tell Joe something; returns at once; never fails the agent's work
  ask      post a question and wait for Joe's answer (long polls, progress
           notifications every 25 s so the call is never idle-aborted)

Host rules (8.5): the hub address, HTTPS, certificate checks, no redirects,
no proxies and the token are handled exactly as by the decide hook, whose
code this imports from bridge_decide.py beside this file. With tools off, an
invalid config or no token the server still runs but lists no tools.

stdout carries only protocol messages; stderr stays empty. One line per call
goes to mcp.log beside this file (time, tool, outcome), never the text of a
report, a question or an answer, nor the token.

Stdlib only; Python 3.9+; Linux, macOS and Windows.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_NAME = "mcp.log"
SERVER_NAME = "bridge"
SERVER_VERSION = "2.2.0"
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
LINE_MAX = 4 * 1024 * 1024
FLAGS = ("--host", "--token", "--token-file", "--config", "--progress-interval", "--give-up", "--http-timeout",
         "--backoff-max")

PROGRESS_INTERVAL = 25.0
GIVE_UP = 300.0           # 5 minutes without any successful contact
HTTP_TIMEOUT = 65.0       # the hub holds a poll up to 50 s
REPORT_TIMEOUT = 10.0
GONE_TIMEOUT = 1.0
BACKOFF_MIN, BACKOFF_MAX = 2.0, 30.0
ANSWER_BYTES_MAX = 256 * 1024

KINDS = ("done", "review", "blocked", "progress")
TITLE_MAX, SUMMARY_MAX, NEXT_MAX = 120, 2000, 500
ARTIFACTS_MAX, PATH_MAX, WHAT_MAX = 20, 1000, 200
QUESTION_MAX, CONTEXT_MAX, OPTIONS_MIN, OPTIONS_MAX = 500, 4000, 2, 6
LABEL_MAX, DESCRIPTION_MAX = 80, 200
ANSWER_MAX = 4000
IDENT_LABEL_MAX, CWD_MAX, ID_MAX = 120, 4096, 200
BODY_MAX = 64 * 1024     # the hub refuses a larger report or question

REPORTED = "Reported to the Bridge."
REPORT_FAILED = "The Bridge could not be reached; the report was not recorded. Carry on."
REPORT_LIMITED = ("The Bridge is not taking more reports from this session for now; the report was not recorded. "
                  "Carry on.")
ANSWERED = "Joe's answer (from the Bridge): %s"
ASK_UNREACHABLE = ("The Bridge could not be reached, so the question was not delivered. "
                   "Ask in the conversation instead.")
ASK_GONE = "The question is no longer open on the Bridge. Ask in the conversation instead."
TOOLS_OFF = "The Bridge tools are turned off on this host."

INSTRUCTIONS = (
    "The Bridge is Joe's screen for all his Claude Code sessions on all his machines. He may not be "
    "at this terminal. Use report to tell him things without waiting: when a piece of work is done, "
    "when something is ready for him to review, and when you are blocked or something failed. On "
    "long jobs, report only at real milestones, at most about once every fifteen minutes. Write "
    "titles and summaries for someone who has not read this session. Use ask when you need his "
    "decision to continue, and put what he needs to answer into context. After ask, stop and wait: "
    "do not carry on with work that depends on the answer; it arrives by itself, possibly much "
    "later. A quick either-or question while he is plainly at the terminal can still use the normal "
    "question dialog."
)

REPORT_DESCRIPTION = (
    "Tell Joe something through the Bridge, without waiting; returns at once. kind: done (a piece of "
    "work is finished), review (something is ready for him to look at), blocked (you cannot "
    "continue, or something failed), progress (a real milestone on a long job, at most about once "
    "every fifteen minutes). Write the title and summary for someone who has not read this session. "
    "A report that cannot be delivered never fails your work: carry on."
)

ASK_DESCRIPTION = (
    "Ask Joe a question through the Bridge and wait for his answer. Use it when you need his "
    "decision to continue. He may not have this session open, so put everything he needs into "
    "context: what you are doing, what you found, the options as you see them. After calling ask, "
    "stop and wait. Do not continue with work that depends on the answer. The answer arrives by "
    "itself, possibly much later (minutes or hours); if the call moves to the background, end your "
    "turn and you will be woken when he answers. Offer options when there are clear choices; he can "
    "always type his own answer."
)

TOOLS = [
    {
        "name": "report",
        "description": REPORT_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": list(KINDS),
                         "description": "done, review, blocked or progress"},
                "title": {"type": "string", "maxLength": TITLE_MAX, "description": "One line"},
                "summary": {"type": "string", "maxLength": SUMMARY_MAX, "description": "What happened, in plain words"},
                "artifacts": {
                    "type": "array", "maxItems": ARTIFACTS_MAX,
                    "description": "Files worth looking at",
                    "items": {"type": "object",
                              "properties": {"path": {"type": "string", "description": "Absolute path on this host"},
                                             "what": {"type": "string", "description": "A few words"}},
                              "required": ["path", "what"], "additionalProperties": False},
                },
                "next": {"type": "string", "maxLength": NEXT_MAX,
                         "description": "What happens next, or what is needed from Joe"},
            },
            "required": ["kind", "title", "summary"],
            "additionalProperties": False,
        },
    },
    {
        "name": "ask",
        "description": ASK_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "properties": {
                "question": {"type": "string", "maxLength": QUESTION_MAX, "description": "The question"},
                "context": {"type": "string", "maxLength": CONTEXT_MAX,
                            "description": "What Joe needs to know to answer without opening the session"},
                "options": {
                    "type": "array", "minItems": OPTIONS_MIN, "maxItems": OPTIONS_MAX,
                    "description": "Optional choices; he can always type his own answer instead",
                    "items": {"type": "object",
                              "properties": {"label": {"type": "string", "description": "Short"},
                                             "description": {"type": "string", "description": "One line"}},
                              "required": ["label", "description"], "additionalProperties": False},
                },
            },
            "required": ["question", "context"],
            "additionalProperties": False,
        },
    },
]


class BadArguments(Exception):
    pass


def _load_decider():
    """bridge_decide.py beside this file: one copy of the host's network and config rules."""
    spec = importlib.util.spec_from_file_location("bridge_decide_for_mcp", os.path.join(HERE, "bridge_decide.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# --------------------------------------------------------------------------- text

_BIDI = set(range(0x202A, 0x202F)) | set(range(0x2066, 0x206A)) | {0x2028, 0x2029, 0x200E, 0x200F}


def cut(text: str, max_units: int) -> str:
    """At most max_units UTF-16 code units, as the hub (JavaScript) counts length; never half a pair."""
    if len(text) <= max_units // 2:
        return text
    units = 0
    for i, ch in enumerate(text):
        units += 2 if ord(ch) > 0xFFFF else 1
        if units > max_units:
            return text[:i]
    return text


def clean(text: str, max_len: int, one_line: bool = False) -> str:
    """Remove control characters (newlines and tabs become spaces when one_line, else kept), trim, cut.

    Lengths are UTF-16 code units, which is how the hub checks them (it refuses, never cuts)."""
    out = []
    for ch in text:
        o = ord(ch)
        if ch in "\n\t" and not one_line:
            out.append(ch)
        elif ch in "\r\n\t":
            out.append(" ")
        elif o < 0x20 or 0x7F <= o <= 0x9F or o in _BIDI:
            continue
        else:
            out.append(ch)
    return cut("".join(out).strip(), max_len).strip()


def _str(args, key, max_len, required=True, one_line=False):
    v = args.get(key)
    if v is None and not required:
        return None
    if not isinstance(v, str):
        raise BadArguments("%s must be a string" % key)
    v = clean(v, max_len, one_line)
    if required and not v:
        raise BadArguments("%s must not be empty" % key)
    return v or None


def check_report(args) -> dict:
    if not isinstance(args, dict):
        raise BadArguments("the arguments must be an object")
    kind = args.get("kind")
    if kind not in KINDS:
        raise BadArguments("kind must be one of done, review, blocked, progress")
    artifacts = args.get("artifacts")
    out_art = []
    if artifacts is not None:
        if not isinstance(artifacts, list):
            raise BadArguments("artifacts must be a list")
        for a in artifacts[:ARTIFACTS_MAX]:
            if not isinstance(a, dict) or not isinstance(a.get("path"), str):
                raise BadArguments("each artifact needs a path")
            path = clean(a["path"], PATH_MAX, one_line=True)
            what = a.get("what")
            what = clean(what, WHAT_MAX, one_line=True) if isinstance(what, str) else ""
            if path:
                out_art.append({"path": path, "what": what})
    return {"kind": kind, "title": _str(args, "title", TITLE_MAX, one_line=True),
            "summary": _str(args, "summary", SUMMARY_MAX), "artifacts": out_art,
            "next": _str(args, "next", NEXT_MAX, required=False)}


def check_ask(args) -> dict:
    if not isinstance(args, dict):
        raise BadArguments("the arguments must be an object")
    question = _str(args, "question", QUESTION_MAX)
    context = args.get("context")
    if context is None:
        context = ""
    if not isinstance(context, str):
        raise BadArguments("context must be a string")
    options = args.get("options")
    out = None
    if options is not None:
        if not isinstance(options, list) or not OPTIONS_MIN <= len(options) <= OPTIONS_MAX:
            raise BadArguments("options must be a list of 2 to 6 choices")
        out = []
        for o in options:
            if not isinstance(o, dict) or not isinstance(o.get("label"), str):
                raise BadArguments("each option needs a label")
            label = clean(o["label"], LABEL_MAX, one_line=True)
            if not label:
                raise BadArguments("an option's label must not be empty")
            d = o.get("description")
            out.append({"label": label, "description": clean(d, DESCRIPTION_MAX, one_line=True) if isinstance(d, str) else ""})
    return {"question": question, "context": clean(context, CONTEXT_MAX), "options": out}


# --------------------------------------------------------------------------- the server

class Server:
    def __init__(self, argv, env, out_stream, log_path):
        self.out = out_stream
        self.env = env
        self.log_path = log_path
        self.out_lock = threading.Lock()
        self.state_lock = threading.Lock()
        self.asks = {}          # request id (JSON) -> Ask
        self.cancelled = set()  # request ids whose result must not be sent
        self.reports = []       # report threads, given a moment to finish when the input closes
        self.closed = False
        opts = {}
        it = iter(argv)
        for a in it:
            if a in FLAGS:
                opts[a] = next(it, "")
        self.opts = opts
        self.progress_interval = self._num("--progress-interval", PROGRESS_INTERVAL, 0.05, 25.0)
        self.give_up = self._num("--give-up", GIVE_UP, 0.1, GIVE_UP)
        self.http_timeout = self._num("--http-timeout", HTTP_TIMEOUT, 0.1, HTTP_TIMEOUT)
        self.backoff_max = self._num("--backoff-max", BACKOFF_MAX, 0.01, BACKOFF_MAX)
        self.bd = None
        self.hub = None
        self.why_off = None
        self._setup()

    def _num(self, flag, default, lo, hi):
        try:
            v = float(self.opts.get(flag, ""))
        except ValueError:
            return default
        return v if lo <= v <= hi else default

    def _setup(self):
        try:
            self.bd = _load_decider()
        except Exception:
            self.why_off = "bridge_decide.py missing or broken"
            return
        bd = self.bd
        try:
            cfg = bd.load_config(self.opts.get("--config") or bd.default_config_path())
        except FileNotFoundError:
            self.why_off = "no config"
            return
        except Exception:
            self.why_off = "config invalid"
            return
        if not cfg.get("tools"):
            self.why_off = "tools off"
            return
        host = self.opts.get("--host") or ""
        if not re.fullmatch(r"[a-z0-9-]{1,32}", host):
            self.why_off = "no valid --host"
            return
        try:
            if self.opts.get("--token-file"):
                with open(os.path.expanduser(self.opts["--token-file"]), encoding="utf-8") as fh:
                    token = fh.read(4096).strip()
            else:
                token = (self.opts.get("--token") or "").strip()
        except Exception:
            token = ""
        if not token or re.search(r"[\s\x00-\x1f\x7f]", token) or len(token) > 1000:
            self.why_off = "no usable token"
            return
        label = clean(self.env.get("BRIDGE_LABEL", ""), IDENT_LABEL_MAX, one_line=True)
        self.hub = bd.Hub(cfg["decide_url"], host, token, label, self.http_timeout)

    @property
    def tools_on(self):
        return self.hub is not None

    def log(self, tool, outcome):
        if self.bd is not None:
            self.bd.log_line(self.log_path, tool, outcome)

    # ---- output

    def send(self, obj):
        data = (json.dumps(obj, ensure_ascii=True, separators=(",", ":")) + "\n").encode("ascii")
        with self.out_lock:
            if self.closed:
                return
            try:
                self.out.write(data)
                self.out.flush()
            except Exception:
                self.closed = True

    def result(self, rid, text, is_error=False):
        with self.state_lock:
            if rid in self.cancelled:
                self.cancelled.discard(rid)
                return
        self.send({"jsonrpc": "2.0", "id": rid,
                   "result": {"content": [{"type": "text", "text": text}], "isError": bool(is_error)}})

    def error(self, rid, code, message):
        self.send({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})

    # ---- identity

    def identity(self, meta) -> dict:
        sid = self.env.get("CLAUDE_CODE_SESSION_ID")
        sid = clean(sid, ID_MAX, one_line=True) if isinstance(sid, str) else ""
        cwd = self.env.get("CLAUDE_PROJECT_DIR") or ""
        if not cwd:
            try:
                cwd = os.getcwd()
            except OSError:
                cwd = ""
        tid = meta.get("claudecode/toolUseId") if isinstance(meta, dict) else None
        tid = clean(tid, ID_MAX, one_line=True) if isinstance(tid, str) else ""
        return {"session_id": sid or None,
                "label": clean(self.env.get("BRIDGE_LABEL", ""), IDENT_LABEL_MAX, one_line=True),
                "cwd": clean(cwd, CWD_MAX, one_line=True), "tool_use_id": tid or None}

    # ---- dispatch

    def handle_line(self, raw: bytes):
        try:
            msg = self.bd.strict_json(raw) if self.bd else json.loads(raw.decode("utf-8"))
        except Exception:
            return  # not JSON: ignored (there is no id to answer)
        if not isinstance(msg, dict):
            return  # batches are not used by MCP since 2025-06-18; ignored
        method = msg.get("method")
        has_id = "id" in msg
        rid = msg.get("id")
        if has_id and not (isinstance(rid, (str, int)) and not isinstance(rid, bool)):
            return  # an id must be a string or an integer
        if not isinstance(method, str):
            return  # a response, or junk
        params = msg.get("params")
        if params is None:
            params = {}
        if not has_id:
            if method == "notifications/cancelled" and isinstance(params, dict):
                self.cancel(params.get("requestId"))
            return  # notifications/initialized and any other notification
        if not isinstance(params, dict):
            return self.error(rid, -32602, "params must be an object")
        if method == "initialize":
            want = params.get("protocolVersion")
            version = want if want in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[1]
            return self.send({"jsonrpc": "2.0", "id": rid, "result": {
                "protocolVersion": version, "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION}, "instructions": INSTRUCTIONS}})
        if method == "ping":
            return self.send({"jsonrpc": "2.0", "id": rid, "result": {}})
        if method == "tools/list":
            return self.send({"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS if self.tools_on else []}})
        if method == "tools/call":
            return self.call(rid, params)
        return self.error(rid, -32601, "method not found")

    def call(self, rid, params):
        name = params.get("name")
        args = params.get("arguments")
        if args is None:
            args = {}
        meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
        if name not in ("report", "ask"):
            return self.error(rid, -32602, "unknown tool")
        if not self.tools_on:
            self.log(name, "refused: %s" % self.why_off)
            return self.result(rid, TOOLS_OFF, is_error=True)
        try:
            checked = check_report(args) if name == "report" else check_ask(args)
        except BadArguments as exc:
            self.log(name, "invalid arguments")
            return self.result(rid, "Invalid arguments: %s." % exc, is_error=True)
        body = dict({"v": 1}, **self.identity(meta))
        if name == "report":
            body.update(checked)
            t = threading.Thread(target=self.run_report, args=(rid, body), daemon=True)
            with self.state_lock:
                self.reports = [x for x in self.reports if x.is_alive()] + [t]
            t.start()
        else:
            ask = Ask(self, rid, body, checked, meta.get("progressToken"))
            with self.state_lock:
                self.asks[rid] = ask
            ask.thread.start()

    def cancel(self, rid):
        if not (isinstance(rid, (str, int)) and not isinstance(rid, bool)):
            return
        with self.state_lock:
            ask = self.asks.get(rid)
            self.cancelled.add(rid)
        if ask is not None:
            ask.cancel()

    # ---- report

    def run_report(self, rid, body):
        kind = body.get("kind")
        try:
            raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            while len(raw) > BODY_MAX and body["artifacts"]:  # drop artifacts from the end until it fits
                body["artifacts"].pop()
                raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if len(raw) > BODY_MAX:
                raise ValueError("report too large")
            answer = self.hub_call("POST", "/hooks/report", raw, REPORT_TIMEOUT)
            if answer.get("ok") is True:
                text, outcome = REPORTED, "reported %s" % kind
            else:
                text, outcome = REPORT_FAILED, "not recorded (hub said %s)" % (
                    "off" if answer.get("state") == "off" else "something else")
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                text, outcome = REPORT_LIMITED, "not recorded: HTTP 429"
            else:
                text, outcome = REPORT_FAILED, "not recorded: HTTP %d" % exc.code
        except Exception as exc:  # noqa: BLE001
            text, outcome = REPORT_FAILED, "not recorded: %s" % type(exc).__name__
        self.log("report", outcome)
        self.result(rid, text)

    # ---- HTTP (the decide hook's opener: certificates checked, no redirects, no proxies)

    def hub_call(self, method, path, body, timeout):
        """Return the JSON object the hub answered with HTTP 200. Raises on anything else."""
        hub = self.hub
        headers = dict(hub.headers)
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(hub.base + path, data=body, method=method, headers=headers)
        with hub.opener.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise urllib.error.HTTPError(req.full_url, resp.status, "unexpected status", resp.headers, None)
            raw = resp.read(ANSWER_BYTES_MAX + 1)
        if len(raw) > ANSWER_BYTES_MAX:
            raise ValueError("answer too large")
        answer = self.bd.strict_json(raw)
        if not isinstance(answer, dict):
            raise ValueError("answer is not an object")
        return answer

    def gone_ask(self, ask_id):
        """Tell the hub a question is no longer waiting. Returns the hub's state for it, or None."""
        try:
            state = self.hub_call("POST", "/hooks/ask/%s/gone" % ask_id, b"", GONE_TIMEOUT).get("state")
            return state if state in ("gone", "answered") else None
        except BaseException:
            return None

    # ---- progress ticker (one thread for all waiting asks)

    def ticker(self):
        while not self.closed:
            time.sleep(min(0.5, self.progress_interval / 4))
            now = time.monotonic()
            with self.state_lock:
                asks = list(self.asks.values())
            for a in asks:
                if a.token is not None and not a.done.is_set() and not a.stop.is_set() and now - a.last_progress >= self.progress_interval:
                    a.last_progress = now
                    a.progress += 1
                    mins = int((now - a.started) // 60)
                    self.send({"jsonrpc": "2.0", "method": "notifications/progress", "params": {
                        "progressToken": a.token, "progress": a.progress,
                        "message": "Waiting for Joe's answer on the Bridge (%d min)" % mins}})

    # ---- end of input

    def shutdown(self, why="gone: input closed"):
        with self.state_lock:
            asks = [a for a in self.asks.values() if not a.done.is_set()]
        threads = []
        for a in asks:
            a.closing = True
            a.stop.set()
            t = threading.Thread(target=a.say_gone, args=(why,), daemon=True)
            t.start()
            threads.append(t)
        with self.state_lock:
            threads += [t for t in self.reports if t.is_alive()]
        deadline = time.monotonic() + GONE_TIMEOUT + 0.5
        for t in threads:
            t.join(max(0.0, deadline - time.monotonic()))
        self.closed = True


class Ask:
    def __init__(self, server: Server, rid, identity, checked, token):
        self.s = server
        self.rid = rid
        self.id = str(uuid.uuid4())
        self.body = dict(identity, id=self.id, **checked)
        self.options = checked["options"]
        self.token = token if isinstance(token, (str, int)) and not isinstance(token, bool) else None
        self.started = self.last_progress = time.monotonic()
        self.progress = 0
        self.done = threading.Event()
        self.stop = threading.Event()
        self.registered = False
        self.closing = False
        self._logged = False
        self._log_lock = threading.Lock()
        self.thread = threading.Thread(target=self.run, daemon=True)

    def log_once(self, outcome):
        with self._log_lock:
            if self._logged:
                return
            self._logged = True
        self.s.log("ask", outcome)

    def cancel(self):
        self.stop.set()
        threading.Thread(target=self.say_gone, args=("cancelled",), daemon=True).start()

    def say_gone(self, outcome):
        """Tell the hub (when it knows the question) and log; an answer that got there first is only logged."""
        state = self.s.gone_ask(self.id) if self.registered else None
        self.log_once(outcome + (" (an answer arrived first; not delivered)" if state == "answered" else ""))

    def finish(self, text, outcome):
        self.done.set()
        with self.s.state_lock:
            self.s.asks.pop(self.rid, None)
        if self.stop.is_set():
            return  # cancelled or the input closed: no result
        self.log_once(outcome)
        self.s.result(self.rid, text)

    def post(self):
        raw = json.dumps(self.body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return self.s.hub_call("POST", "/hooks/ask", raw, min(REPORT_TIMEOUT, self.s.http_timeout))

    def run(self):
        try:
            self._run()
        except BaseException as exc:  # never a traceback; give the agent the fixed sentence
            if self.registered:
                self.s.gone_ask(self.id)
            self.finish(ASK_UNREACHABLE, "error %s" % type(exc).__name__)
        finally:
            self.done.set()
            with self.s.state_lock:
                self.s.asks.pop(self.rid, None)

    def _run(self):
        last_contact = time.monotonic()
        backoff = BACKOFF_MIN
        need_post = True
        while not self.stop.is_set():
            if time.monotonic() - last_contact > self.s.give_up:
                if self.registered:
                    self.s.gone_ask(self.id)
                return self.finish(ASK_UNREACHABLE, "gave up: no contact")
            try:
                if need_post:
                    answer = self.post()
                    if answer.get("state") == "off":
                        return self.finish(ASK_UNREACHABLE, "hub off")
                    # The hub answers the question's current state: pending, or on a re-post answered or gone.
                    if answer.get("id") != self.id or answer.get("state") not in ("pending", "answered", "gone"):
                        raise ValueError("unexpected answer to the question")
                    self.registered = True
                    need_post = False
                    if self.stop.is_set():  # cancelled while the post was in flight
                        self.s.gone_ask(self.id)
                        return
                    if answer.get("state") == "pending":
                        last_contact = time.monotonic()
                        backoff = BACKOFF_MIN
                        continue
                else:
                    answer = self.s.hub_call("GET", "/hooks/ask/%s" % self.id, None, self.s.http_timeout)
            except urllib.error.HTTPError as exc:
                if exc.code == 404 and not need_post:
                    need_post = True  # the hub restarted: register the same id again
                    last_contact = time.monotonic()
                    continue
                if 400 <= exc.code < 500 and exc.code not in (404, 408, 429):
                    if self.registered:
                        self.s.gone_ask(self.id)
                    return self.finish(ASK_UNREACHABLE, "refused: HTTP %d" % exc.code)
                self._sleep(backoff)
                backoff = min(backoff * 2, self.s.backoff_max)
                continue
            except Exception:  # network, time-out, malformed
                self._sleep(backoff)
                backoff = min(backoff * 2, self.s.backoff_max)
                continue
            outcome = self.read_poll(answer)
            if outcome == "bad":
                # A malformed answer is not contact: back off, and give up after the same 5 minutes.
                self._sleep(backoff)
                backoff = min(backoff * 2, self.s.backoff_max)
                continue
            last_contact = time.monotonic()
            backoff = BACKOFF_MIN
            if outcome is None:
                continue
            return self.finish(*outcome)

    def _sleep(self, secs):
        self.stop.wait(min(secs, self.s.backoff_max))

    def read_poll(self, answer):
        """None to keep polling, "bad" for a malformed answer, else (text, outcome)."""
        state = answer.get("state")
        if "id" in answer and answer.get("id") != self.id:
            return "bad"
        if state == "pending":
            return None
        if state == "gone":
            reason = answer.get("reason")
            reason = reason if isinstance(reason, str) and re.fullmatch(r"[a-z0-9_]{1,40}", reason) else "?"
            return ASK_GONE, "gone: %s" % reason
        if state == "off":
            return ASK_UNREACHABLE, "hub off"
        if state != "answered":
            return "bad"
        a = answer.get("answer")
        if not isinstance(a, dict):
            return "bad"
        text, option = a.get("text"), a.get("option")
        if text is not None and not isinstance(text, str):
            return "bad"
        if option is not None and (type(option) is not int or not self.options or not 0 <= option < len(self.options)):
            return "bad"
        text = clean(text, ANSWER_MAX, one_line=True) if text else ""
        parts = []
        if option is not None:
            parts.append(self.options[option]["label"])
        if text:
            parts.append(text)
        if not parts:
            return "bad"
        reply = " - ".join(parts)[:ANSWER_MAX + LABEL_MAX + 3]
        return ANSWERED % reply, "answered" + (" (option)" if option is not None else "")


class _Signalled(Exception):
    pass


def _on_signals(stop):
    """Claude Code may end this process with a signal instead of closing its input (measured:
    "Exit and stop tasks" with a question waiting). Treat a signal like the end of input, so
    the hub is told the questions are gone. Only possible from the main thread; a no-op elsewhere
    and where a signal does not exist (Windows has no SIGHUP, and its terminate is not catchable)."""
    def handler(signum, frame):
        for sig in wanted:
            try:
                signal.signal(sig, signal.SIG_IGN)
            except Exception:
                pass
        stop.set()
        raise _Signalled()
    wanted = [getattr(signal, n) for n in ("SIGTERM", "SIGHUP", "SIGINT") if hasattr(signal, n)]
    for sig in wanted:
        try:
            signal.signal(sig, handler)
        except Exception:
            pass


def serve(argv=None, stdin=None, stdout=None, env=None, log_path=None, stop=None):
    argv = sys.argv[1:] if argv is None else argv
    stop = stop or threading.Event()
    env = os.environ if env is None else env
    stdin = stdin or sys.stdin.buffer
    stdout = stdout or sys.stdout.buffer
    server = Server(argv, env, stdout, log_path or os.path.join(HERE, LOG_NAME))
    if server.hub is None and server.why_off and server.why_off != "tools off":
        server.log("-", "tools not offered: %s" % server.why_off)
    threading.Thread(target=server.ticker, daemon=True).start()
    while not stop.is_set():
        try:
            line = stdin.readline(LINE_MAX + 1)
        except Exception:
            break
        if not line:
            break
        if stop.is_set():
            break
        if len(line) > LINE_MAX and not line.endswith(b"\n"):
            # Too long: drop it and the rest of that line.
            while True:
                more = stdin.readline(LINE_MAX)
                if not more or more.endswith(b"\n"):
                    break
            continue
        line = line.strip()
        if not line:
            continue
        try:
            server.handle_line(line)
        except _Signalled:
            break
        except Exception as exc:  # never exit because of a message
            server.log("-", "error %s" % type(exc).__name__)
    if server.hub is not None:
        server.shutdown("gone: signal" if stop.is_set() else "gone: input closed")
    server.closed = True
    return 0


def main():
    sys.stderr = open(os.devnull, "w")  # stderr stays empty whatever happens
    threading.excepthook = lambda args: None
    stop = threading.Event()
    _on_signals(stop)
    try:
        serve(stop=stop)
    except BaseException:
        pass
    os._exit(0)


if __name__ == "__main__":
    main()
