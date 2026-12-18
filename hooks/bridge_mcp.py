#!/usr/bin/env python3
"""The Bridge's MCP server: the `report` and `ask` tools (docs/PHASE2.md, increment 2.2).

Claude Code runs one copy per session over stdio (newline-delimited JSON-RPC
2.0). bridge_hooks.py copies this file beside bridge_post.py and registers it
at user scope with `claude mcp add-json` when this host turned tools on.

    bridge_mcp.py --host NAME (--token-file PATH | --token T) [--config PATH]

  report   tell Joe something; returns at once; never fails the agent's work
  ask      post a question and wait for Joe's answer (long polls, progress
           notifications every 25 s so the call is never idle-aborted)
  submit_for_review, review_result, review_file
           text review (docs/PHASE3.md, increment 3.1). This is the only part
           that reads files: only those the agent names, only inside the
           session's folder (place() and read_file() below). It writes nothing.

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

import difflib
import hashlib
import importlib.util
import json
import ntpath
import os
import re
import signal
import stat
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from urllib.parse import quote

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_NAME = "mcp.log"
SERVER_NAME = "bridge"
SERVER_VERSION = "3.1.0"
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

# ---- text review (docs/PHASE3.md 2)
REVIEW_FILES_MAX = 10
REVIEW_FILE_BYTES = 512 * 1024
REVIEW_TOTAL_BYTES = 2 * 1024 * 1024
REVIEW_BODY_MAX = 3 * 1024 * 1024        # the hub's body limit for POST /hooks/review
REVIEW_ASK_MAX, FILE_LABEL_MAX = 2000, 80
REVIEW_ANSWER_BYTES = 32 * 1024 * 1024   # a verdict carries submitted and edited text
REVIEW_POST_TIMEOUT = 30.0
RESULT_MAX = 60000
NOTE_MAX, COMMENT_MAX, QUOTE_MAX = 4000, 2000, 200
FILE_LINES_MAX = 2000
VERDICTS = {"approved": "APPROVED", "changes": "CHANGES REQUESTED", "rejected": "REJECTED"}
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
SHA_RE = re.compile(r"[0-9a-f]{64}")
REVIEW_UNREACHABLE = ("The Bridge could not be reached, so nothing was submitted for review. "
                      "Tell Joe in the conversation instead.")
REVIEW_STOPPED = ("The Bridge stopped answering. Your review %s is still recorded. "
                  "Call review_result later to get the verdict.")
REVIEW_GONE = ("Review %s was closed on the Bridge without a verdict. "
               "Ask Joe in the conversation what to do with it.")
REVIEW_LIMITED = ("The Bridge is not taking more reviews from this session for now; nothing was submitted. "
                  "Tell Joe in the conversation instead.")
REVIEW_REFUSED = "The Bridge refused the review (%s); nothing was submitted. Correct it and submit again."
NO_VERDICT = "No verdict yet for review %s."
NOTHING_WAITING = "No review of this folder is waiting or has an uncollected verdict."
RESULT_UNREACHABLE = "The Bridge could not be reached. Call review_result again later."
REFUSALS = {
    "outside_folder": "is not inside this session's folder (or is inside a .git folder)",
    "not_a_file": "is not a regular file that can be read",
    "too_large": "is larger than 512 KB",
    "too_many": "is one file too many: at most 10 files",
    "not_text": "is not UTF-8 text, or contains a NUL byte",
    "duplicate": "names a file already named earlier in files",
}

INSTRUCTIONS = (
    "The Bridge is Joe's screen for all his Claude Code sessions on all his machines. He may not be "
    "at this terminal. Use report to tell him things without waiting: when a piece of work is done, "
    "when something is ready for him to review, and when you are blocked or something failed. On "
    "long jobs, report only at real milestones, at most about once every fifteen minutes. Write "
    "titles and summaries for someone who has not read this session. Use ask when you need his "
    "decision to continue, and put what he needs to answer into context. "
    "Use submit_for_review when a piece of writing is ready for him to read and judge (a chapter, a "
    "script, a document); not for code and not for questions. Say in its ask what he should check. "
    "After ask or submit_for_review, stop and wait: do not carry on with work that depends on the "
    "answer; it arrives by itself, possibly much later. When a verdict comes back with his edits, "
    "apply them before anything else. When you send a new version of something he has reviewed, "
    "pass revises with the earlier review's id. When you pick up work in a folder where something "
    "was submitted for review and you have not seen its verdict, call review_result first. A quick "
    "either-or question while he is plainly at the terminal can still use the normal question dialog."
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

SUBMIT_DESCRIPTION = (
    "Hand Joe a piece of writing (a chapter, a script, a document) to read and judge on the Bridge, "
    "and wait for his verdict. Not for code and not for questions (use ask). title: one line naming "
    "it. ask: what he should check. files: 1 to 10 text files inside this session's folder, each "
    "{path, optional label}; they are read once, now, and nothing is written. revises: the id of his "
    "earlier review when this is a new version of the same work. After calling it, stop and wait. Do "
    "not continue with work that depends on the verdict. The verdict arrives by itself, possibly much "
    "later; if the call moves to the background, end your turn and you will be woken. It brings his "
    "note, comments and edits: apply the edits to your files before anything else."
)

RESULT_DESCRIPTION = (
    "Collect Joe's verdict on a review without waiting. With review (an id): that review's verdict, or "
    "\"No verdict yet\". Without it: every review of this session's folder whose verdict was not yet "
    "delivered, and those still waiting. Use it when you pick up work in a folder where something was "
    "submitted for review and you have not seen the verdict (for example after a restart)."
)

FILE_DESCRIPTION = (
    "Read Joe's edited text of one file of a review, when applying his diff is awkward. review: the "
    "review id. path: the file's path as the verdict shows it. from_line and max_lines page through "
    "long files (at most 2000 lines a call). Says so when he did not edit the file."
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
    {
        "name": "submit_for_review",
        "description": SUBMIT_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "maxLength": TITLE_MAX,
                          "description": "One line: what this is, e.g. \"Chapter 4, second draft\""},
                "ask": {"type": "string", "maxLength": REVIEW_ASK_MAX,
                        "description": "What Joe should check, in plain words"},
                "files": {
                    "type": "array", "minItems": 1, "maxItems": REVIEW_FILES_MAX,
                    "description": "The text files to review, 1 to 10, each at most 512 KB of UTF-8 text",
                    "items": {"type": "object",
                              "properties": {"path": {"type": "string",
                                                      "description": "Absolute, or relative to this session's folder; "
                                                                     "must be inside that folder"},
                                             "label": {"type": "string", "maxLength": FILE_LABEL_MAX,
                                                       "description": "Optional: a few words naming the file"}},
                              "required": ["path"], "additionalProperties": False},
                },
                "revises": {"type": "string",
                            "description": "Optional: the id of an earlier review of the same work; this "
                                           "submission becomes its next version"},
            },
            "required": ["title", "ask", "files"],
            "additionalProperties": False,
        },
    },
    {
        "name": "review_result",
        "description": RESULT_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "properties": {"review": {"type": "string",
                                      "description": "Optional: a review id. Without it, every review of this "
                                                     "folder that is waiting or has an uncollected verdict"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "review_file",
        "description": FILE_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "properties": {
                "review": {"type": "string", "description": "The review id"},
                "path": {"type": "string", "description": "The file's path as shown in the verdict"},
                "from_line": {"type": "integer", "minimum": 1, "description": "First line to return (default 1)"},
                "max_lines": {"type": "integer", "minimum": 1, "maximum": FILE_LINES_MAX,
                              "description": "At most this many lines (default and maximum 2000)"},
            },
            "required": ["review", "path"],
            "additionalProperties": False,
        },
    }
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

    def folder(self) -> str:
        """The session's folder: CLAUDE_PROJECT_DIR, else this process's working folder (the `cwd` sent)."""
        folder = self.env.get("CLAUDE_PROJECT_DIR") or ""
        if not folder:
            try:
                folder = os.getcwd()
            except OSError:
                folder = ""
        return folder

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
        if name not in ("report", "ask", "submit_for_review", "review_result", "review_file"):
            return self.error(rid, -32602, "unknown tool")
        if not self.tools_on:
            self.log(name, "refused: %s" % self.why_off)
            return self.result(rid, TOOLS_OFF, is_error=True)
        if name in ("submit_for_review", "review_result", "review_file"):
            return self.call_review(rid, name, args, meta)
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

    # ---- text review (PHASE3 2)

    def call_review(self, rid, name, args, meta):
        try:
            if name == "submit_for_review":
                checked = check_submit(args)
            elif name == "review_result":
                checked = {"review": _review_id(args, required=False)}
            else:
                checked = {"review": _review_id(args), "path": _str(args, "path", PATH_MAX, one_line=True)}
                for key, default, hi in (("from_line", 1, None), ("max_lines", FILE_LINES_MAX, FILE_LINES_MAX)):
                    v = args.get(key, default)
                    if v is None:
                        v = default
                    if type(v) is not int or v < 1 or (hi and v > hi):
                        raise BadArguments("%s must be a whole number from 1%s" % (key, " to %d" % hi if hi else ""))
                    checked[key] = v
        except BadArguments as exc:
            self.log(name, "invalid arguments")
            return self.result(rid, "Invalid arguments: %s." % exc, is_error=True)
        if name == "submit_for_review":
            try:
                files, total = read_review_files(checked["entries"], self.folder())
            except PathRefused as exc:
                self.log(name, "refused: %s, %d files" % (exc.code, len(checked["entries"])))
                return self.result(rid, 'Nothing was submitted for review: "%s" %s (%s). Fix that and call '
                                        'submit_for_review again.'
                                   % (clean(exc.path, PATH_MAX, one_line=True), REFUSALS[exc.code], exc.code),
                                   is_error=True)
            body = dict({"v": 1}, **self.identity(meta))
            review = Review(self, rid, body, checked, files, total, meta.get("progressToken"))
            if len(json.dumps(review.body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > REVIEW_BODY_MAX:
                self.log(name, "refused: too_large (body), %d files, %d bytes" % (len(files), total))
                return self.result(rid, "Nothing was submitted for review: the files together are too large to send "
                                        "(too_large). Submit fewer or smaller files.", is_error=True)
            with self.state_lock:
                self.asks[rid] = review
            review.thread.start()
            return
        target = self.run_review_result if name == "review_result" else self.run_review_file
        t = threading.Thread(target=self._guard, args=(name, target, rid, checked), daemon=True)
        with self.state_lock:
            self.reports = [x for x in self.reports if x.is_alive()] + [t]
        t.start()

    def _guard(self, name, target, rid, checked):
        try:
            text, outcome = target(checked)
        except Exception as exc:  # noqa: BLE001
            text, outcome = RESULT_UNREACHABLE, "failed: %s" % type(exc).__name__
        self.log(name, outcome)
        self.result(rid, text)

    def _fetch_verdict(self, review_id, limit):
        """(text or None, state, outcome) for one review, at once (?wait=0)."""
        ans = self.hub_call("GET", "/hooks/review/%s?wait=0" % review_id, None, REVIEW_POST_TIMEOUT,
                            REVIEW_ANSWER_BYTES)
        state = ans.get("state")
        if "id" in ans and ans.get("id") != review_id:
            raise ValueError("answer for another review")
        if state == "pending":
            return None, "pending", "pending"
        if state == "gone":
            return REVIEW_GONE % review_id, "gone", "gone"
        if state == "off":
            return RESULT_UNREACHABLE, "off", "hub off"
        if state != "answered":
            raise ValueError("unexpected answer")
        v = parse_verdict(ans)
        if v is None:
            raise ValueError("malformed verdict")
        folder = self.folder()
        text = build_result(review_id, v, lambda p: current_sha(p, folder), limit)
        return text, "answered", "verdict %s" % v["verdict"]

    def run_review_result(self, checked):
        rid = checked["review"]
        try:
            if rid:
                text, state, outcome = self._fetch_verdict(rid, RESULT_MAX)
                return (NO_VERDICT % rid if state == "pending" else text), "%s, review %s" % (outcome, rid[:8])
            listing = self.hub_call("GET", "/hooks/reviews?cwd=%s&undelivered=1" % quote(self.folder(), safe=""),
                                    None, REPORT_TIMEOUT)
        except urllib.error.HTTPError as exc:
            if exc.code == 404 and rid:
                return "The Bridge knows no review %s for this host." % rid, "unknown review"
            return RESULT_UNREACHABLE, "unreachable: HTTP %d" % exc.code
        if listing.get("state") == "off":
            return RESULT_UNREACHABLE, "hub off"
        items = listing.get("items")
        if not isinstance(items, list):
            raise ValueError("no items")
        parts, waiting, more, budget = [], [], False, RESULT_MAX - 2000
        for it in items[:20]:
            if not isinstance(it, dict) or not isinstance(it.get("id"), str) or not UUID_RE.fullmatch(it["id"]):
                continue
            iid = it["id"].lower()
            title = clean(it.get("title"), TITLE_MAX, one_line=True) if isinstance(it.get("title"), str) else ""
            if it.get("state") == "answered":
                if budget < 4000:
                    more = True  # not fetched, so it stays undelivered for the next call
                    continue
                text, state, _ = self._fetch_verdict(iid, budget)
                if state == "pending":
                    waiting.append((iid, title))
                elif text:
                    parts.append(text)
                    budget -= len(text) + 2
            elif it.get("state") == "pending":
                waiting.append((iid, title))
        if waiting:
            parts.append("Still waiting for Joe: " + ", ".join('review %s ("%s")' % w for w in waiting) + ".")
        if more:
            parts.append("More verdicts are waiting; call review_result again to collect them.")
        if not parts:
            return NOTHING_WAITING, "nothing waiting"
        return "\n\n".join(parts), "%d verdicts, %d waiting" % (len(parts) - bool(waiting) - more, len(waiting))

    def run_review_file(self, checked):
        rid, path = checked["review"], checked["path"]
        try:
            ans = self.hub_call("GET", "/hooks/review/%s/file?path=%s" % (rid, quote(path, safe="")), None,
                                REVIEW_POST_TIMEOUT, REVIEW_ANSWER_BYTES)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return "The Bridge knows no file %s in review %s." % (path, rid), "unknown file"
            return RESULT_UNREACHABLE, "unreachable: HTTP %d" % exc.code
        if ans.get("state") == "off":
            return RESULT_UNREACHABLE, "hub off"
        if ans.get("edited") is False:
            return "Joe did not edit %s in review %s; your submitted text stands." % (path, rid), "not edited"
        if ans.get("edited") is not True or not isinstance(ans.get("edited_text"), str):
            raise ValueError("malformed")
        return (page_text(ans["edited_text"], checked["from_line"], checked["max_lines"], path),
                "edited text, review %s" % rid[:8])

    def gone_review(self, review_id):
        """Tell the hub a cancelled review is gone. Returns the hub's state for it, or None."""
        try:
            state = self.hub_call("POST", "/hooks/review/%s/gone" % review_id, b"", GONE_TIMEOUT).get("state")
            return state if state in ("gone", "answered") else None
        except BaseException:
            return None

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

    def hub_call(self, method, path, body, timeout, max_bytes=ANSWER_BYTES_MAX):
        """Return the JSON object the hub answered with HTTP 200. Raises on anything else."""
        hub = self.hub
        headers = dict(hub.headers)
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(hub.base + path, data=body, method=method, headers=headers)
        with hub.opener.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise urllib.error.HTTPError(req.full_url, resp.status, "unexpected status", resp.headers, None)
            raw = resp.read(max_bytes + 1)
        if len(raw) > max_bytes:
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
                        "message": getattr(a, "progress_text", "Waiting for Joe's answer on the Bridge (%d min)") % mins}})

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


# --------------------------------------------------------------------------- text review: reading files (PHASE3 2.4)

class PathRefused(Exception):
    def __init__(self, code, path=""):
        super().__init__(code)
        self.code = code
        self.path = path


def _has_controls(text: str) -> bool:
    return any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F for c in text)


def _unc_like(p: str) -> bool:
    """UNC (\\\\server\\share), device (\\\\.\\) and \\\\?\\ paths, in either slash."""
    return len(p) >= 2 and p[0] in "\\/" and p[1] in "\\/"


def place(arg, folder, pm, realpath):
    """Where `arg` names, and its path relative to the session's `folder`; or PathRefused.

    Pure: pm is posixpath or ntpath, realpath follows links (os.path.realpath for real use;
    tests pass a fake for ntpath). The resolved path must lie strictly inside the resolved
    folder, compared case-insensitively on Windows, and not inside a `.git` folder. Windows:
    another drive, UNC, \\\\?\\ and \\\\.\\ paths and ':' after the drive are refused."""
    nt = pm.sep == "\\"
    bad = PathRefused("outside_folder")
    if not isinstance(arg, str) or not arg or len(arg) > 4096 or _has_controls(arg):
        raise bad
    if not isinstance(folder, str) or not folder or len(folder) > CWD_MAX or _has_controls(folder):
        raise bad
    if nt:
        if _unc_like(arg) or _unc_like(folder):
            raise bad
        fdrive = pm.splitdrive(folder)[0]
        if len(fdrive) != 2 or fdrive[1] != ":" or not pm.isabs(folder):
            raise bad
        adrive = pm.splitdrive(arg)[0]
        if adrive and adrive.lower() != fdrive.lower():
            raise bad
        if ":" in arg[len(adrive):]:
            raise bad  # alternate data streams and the like
    elif not pm.isabs(folder):
        raise bad
    root = realpath(folder)
    target = realpath(pm.join(folder, arg))
    if nt and (_unc_like(root) or _unc_like(target)):
        raise bad
    nc = pm.normcase
    base = nc(root).rstrip(pm.sep)
    if not nc(target).startswith(base + pm.sep):
        raise bad
    rel = pm.relpath(target, root)
    parts = rel.split(pm.sep)
    if any(p in ("", ".", "..") for p in parts) or any(p.casefold() == ".git" for p in parts):
        raise bad
    rel = "/".join(parts)
    # What the hub accepts as a path: no control characters, no backslash, at most 1000 units.
    if _has_controls(rel) or "\\" in rel or len(cut(rel, PATH_MAX)) != len(rel):
        raise bad
    return target, rel


def _same_file_key(path, pm):
    return pm.normcase(path)


def read_file(path, cap):
    """The bytes of a regular file of at most `cap` bytes, or PathRefused."""
    try:
        st = os.stat(path)
    except OSError:
        raise PathRefused("not_a_file")
    if not stat.S_ISREG(st.st_mode):
        raise PathRefused("not_a_file")
    if st.st_size > cap:
        raise PathRefused("too_large")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        raise PathRefused("not_a_file")
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino):
            raise PathRefused("not_a_file")  # swapped between the check and the open
        chunks, n = [], 0
        while n <= cap:
            b = os.read(fd, min(1 << 20, cap + 1 - n))
            if not b:
                break
            chunks.append(b)
            n += len(b)
    except OSError:
        raise PathRefused("not_a_file")
    finally:
        os.close(fd)
    data = b"".join(chunks)
    if len(data) > cap:
        raise PathRefused("too_large")
    return data


def decode_text(data: bytes):
    """(text, eol) for UTF-8 without NUL, BOM dropped; or PathRefused("not_text")."""
    if b"\x00" in data:
        raise PathRefused("not_text")
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise PathRefused("not_text")
    crlf = text.count("\r\n")
    lf = text.count("\n") - crlf
    cr = text.count("\r") - crlf
    eol = "crlf" if crlf and not lf and not cr else "lf" if not crlf and not cr else "mixed"
    return text, eol


def read_review_files(entries, folder, pm=os.path, realpath=os.path.realpath):
    """Read every file named, by the rules of PHASE3 2.4. Returns (files, total_bytes) or PathRefused."""
    if len(entries) > REVIEW_FILES_MAX:
        raise PathRefused("too_many", entries[REVIEW_FILES_MAX]["path"])
    seen, out, total = set(), [], 0
    for e in entries:
        try:
            target, rel = place(e["path"], folder, pm, realpath)
            key = _same_file_key(target, pm)
            if key in seen:
                raise PathRefused("duplicate")
            seen.add(key)
            data = read_file(target, REVIEW_FILE_BYTES)
            total += len(data)
            if total > REVIEW_TOTAL_BYTES:
                raise PathRefused("too_large")
            text, eol = decode_text(data)
        except PathRefused as exc:
            exc.path = e["path"]
            raise
        out.append({"path": rel, "label": e["label"], "sha256": hashlib.sha256(data).hexdigest(),
                    "bytes": len(data), "eol": eol, "text": text})
    return out, total


def current_sha(rel, folder):
    """SHA-256 of the file on disk now, "" when it is larger than any submitted file could be, None if unreadable."""
    try:
        target, _ = place(rel, folder, os.path, os.path.realpath)
        return hashlib.sha256(read_file(target, REVIEW_FILE_BYTES)).hexdigest()
    except PathRefused as exc:
        return "" if exc.code == "too_large" else None
    except Exception:
        return None


def check_submit(args) -> dict:
    if not isinstance(args, dict):
        raise BadArguments("the arguments must be an object")
    title = _str(args, "title", TITLE_MAX, one_line=True)
    ask = _str(args, "ask", REVIEW_ASK_MAX)
    files = args.get("files")
    if not isinstance(files, list) or not files:
        raise BadArguments("files must be a list of 1 to 10 files")
    entries = []
    for f in files:
        if not isinstance(f, dict) or not isinstance(f.get("path"), str) or not f["path"]:
            raise BadArguments("each file needs a path")
        label = f.get("label")
        if label is not None and not isinstance(label, str):
            raise BadArguments("a file's label must be a string")
        label = clean(label, FILE_LABEL_MAX, one_line=True) if label else ""
        entries.append({"path": f["path"], "label": label or None})
    revises = args.get("revises")
    if revises is not None and revises != "":
        if not isinstance(revises, str) or not UUID_RE.fullmatch(revises):
            raise BadArguments("revises must be the id of an earlier review")
        revises = revises.lower()
    else:
        revises = None
    return {"title": title, "ask": ask, "entries": entries, "revises": revises}


def _review_id(args, required=True):
    rid = args.get("review") if isinstance(args, dict) else None
    if rid is None or rid == "":
        if required:
            raise BadArguments("review must be a review id")
        return None
    if not isinstance(rid, str) or not UUID_RE.fullmatch(rid):
        raise BadArguments("review must be a review id")
    return rid.lower()


# --------------------------------------------------------------------------- text review: the result (PHASE3 2.5)

def parse_verdict(ans):
    """The hub's `answered` object checked field by field; None when malformed."""
    if not isinstance(ans, dict) or ans.get("verdict") not in VERDICTS:
        return None
    title, note = ans.get("title"), ans.get("note")
    if not isinstance(title, str) or not (note is None or isinstance(note, str)):
        return None
    comments = ans.get("comments") or []
    files = ans.get("files")
    if not isinstance(comments, list) or not isinstance(files, list):
        return None
    cs = []
    for c in comments:
        if not isinstance(c, dict):
            return None
        line = c.get("line")
        if type(line) is not int or line < 1:
            return None
        if not all(isinstance(c.get(k), str) for k in ("path", "quote", "text")):
            return None
        cs.append({"path": clean(c["path"], PATH_MAX, one_line=True), "line": line,
                   "quote": clean(c["quote"], QUOTE_MAX, one_line=True), "text": clean(c["text"], COMMENT_MAX)})
    fs = []
    for f in files:
        if not isinstance(f, dict) or not isinstance(f.get("path"), str) or type(f.get("edited")) is not bool:
            return None
        sha = f.get("sha256")
        if not (isinstance(sha, str) and SHA_RE.fullmatch(sha)):
            return None
        if f["edited"] and not (isinstance(f.get("text"), str) and isinstance(f.get("edited_text"), str)):
            return None
        fs.append({"path": clean(f["path"], PATH_MAX, one_line=True), "sha256": sha, "edited": f["edited"],
                   "text": f.get("text") if f["edited"] else None,
                   "edited_text": f.get("edited_text") if f["edited"] else None})
    return {"title": clean(title, TITLE_MAX, one_line=True), "verdict": ans["verdict"],
            "note": clean(note, NOTE_MAX) if note else "", "comments": cs, "files": fs}


def _lines(text: str):
    return [ln[:-1] if ln.endswith("\r") else ln for ln in text.split("\n")]


def make_diff(path, before, after) -> str:
    return "\n".join(difflib.unified_diff(_lines(before), _lines(after), "a/" + path, "b/" + path, n=3, lineterm=""))


def _indent(text: str) -> str:
    return "\n".join("   " + ln for ln in text.split("\n"))


def build_result(review_id, v, sha_now, limit=RESULT_MAX):
    """The text of PHASE3 2.5. sha_now(path) gives the file's SHA-256 on disk now ("" changed, None unreadable)."""
    out = ['Joe\'s verdict on review %s ("%s"), from the Bridge: %s' % (review_id, v["title"], VERDICTS[v["verdict"]]),
           "", "His note:", v["note"] or "(none)", "", "His comments (%d):" % len(v["comments"])]
    for i, c in enumerate(v["comments"], 1):
        out.append('%d. %s, line %d, on "%s":' % (i, c["path"], c["line"], c["quote"]))
        out.append(_indent(c["text"]))
    out += ["", "His edits:"]
    blocks = []  # [head, diff or None]
    edited = False
    for f in v["files"]:
        if not f["edited"]:
            blocks.append(["%s: not edited." % f["path"], None])
            continue
        edited = True
        now = sha_now(f["path"])
        if now is None:
            head = "%s: he changed this file, and your copy could not be read now." % f["path"]
        elif now != f["sha256"]:
            head = ("%s: he changed this file, and YOUR COPY HAS CHANGED since you submitted it. Merge his edits "
                    "by hand; do not overwrite your newer work." % f["path"])
        else:
            head = "%s: he changed this file." % f["path"]
        blocks.append([head, make_diff(f["path"], f["text"], f["edited_text"])])
    rid = review_id
    if v["verdict"] == "approved":
        todo = ("Apply his edits to your files exactly (review_file returns his full text of a file), then carry on."
                if edited else "Nothing to apply. Carry on.")
    elif v["verdict"] == "rejected":
        # A rejection is not a request for another version (fyre, 18 December 2026: the old text
        # told the model to resubmit, and it rightly did not).
        again = ('Joe rejected this. Tell him in the conversation what you will do next, and do not submit it '
                 'again unless he asks; if he does, pass revises="%s".' % rid)
        todo = (("Apply his edits to your files exactly (review_file returns his full text of a file). " + again)
                if edited else again)
    elif edited:
        todo = ('Apply his edits to your files exactly (review_file returns his full text of a file), then address '
                'his note and comments, and submit the new version with revises="%s".' % rid)
    else:
        todo = 'Address his note and comments, then submit the new version with revises="%s".' % rid
    tail = ["", "What to do: " + todo]

    def render():
        body = []
        for head, diff in blocks:
            if diff is None:
                body.append(head)
            elif diff == "":
                body.append(head + " The diff is too long to show; call review_file to read his text.")
            else:
                body.append(head + " Unified diff from your submitted text to his text:\n" + diff)
        return "\n".join(out + body + tail)
    text = render()
    while len(text) > limit:
        big = [b for b in blocks if b[1]]
        if not big:
            break
        max(big, key=lambda b: len(b[1]))[1] = ""
        text = render()
    if len(text) > limit:  # comments alone are too long: cut them, keep the instruction
        end = "\n".join(tail)
        text = text[:max(0, limit - len(end) - 40)] + "\n…(cut: too long to show)" + end
    return text


def page_text(text, from_line, max_lines, path, limit=RESULT_MAX):
    pieces = text.split("\n")
    lines = [p + "\n" for p in pieces[:-1]] + ([pieces[-1]] if pieces[-1] else [])
    n = len(lines)
    if from_line > max(n, 1) or (n == 0 and from_line > 1):
        return "Joe's edited text of %s has %d lines; from_line %d is past the end." % (path, n, from_line)
    a = from_line
    chosen, size = [], 0
    for ln in lines[a - 1:a - 1 + max_lines]:
        if chosen and size + len(ln) > limit:
            break
        chosen.append(ln)
        size += len(ln)
    b = a + len(chosen) - 1
    return "Lines %d to %d of %d of Joe's edited text of %s:\n%s" % (a, max(b, 0), n, path, "".join(chosen))


# --------------------------------------------------------------------------- text review: waiting (as ask)

class Review(Ask):
    """submit_for_review's wait. As Ask, except: a closed input or a signal only stops polling
    (the review stays open on the hub); a hub silent after acceptance is not told anything."""

    progress_text = "Waiting for Joe's verdict on the Bridge (%d min)"

    def __init__(self, server, rid, identity, checked, files, total, token):
        self.s = server
        self.rid = rid
        self.id = str(uuid.uuid4())
        self.title = checked["title"]
        self.files = files
        self.total = total
        self.body = dict(identity, id=self.id, title=checked["title"], ask=checked["ask"],
                         revises=checked["revises"], files=files)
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
        self.s.log("submit_for_review", "%s, review %s, %d files, %d bytes"
                   % (outcome, self.id[:8], len(self.files), self.total))

    def cancel(self):
        self.stop.set()
        threading.Thread(target=self._cancelled, daemon=True).start()

    def _cancelled(self):
        state = self.s.gone_review(self.id) if self.registered else None
        self.log_once("cancelled" + (" (a verdict arrived first; not delivered)" if state == "answered" else ""))

    def say_gone(self, outcome):
        """Input closed or a signal: stop polling, tell the hub nothing (PHASE3 3.1)."""
        self.log_once(outcome.replace("gone:", "stopped:"))

    def run(self):
        try:
            self._run()
        except BaseException as exc:
            self.finish(REVIEW_STOPPED % self.id if self.registered else REVIEW_UNREACHABLE,
                        "error %s" % type(exc).__name__)
        finally:
            self.done.set()
            with self.s.state_lock:
                self.s.asks.pop(self.rid, None)

    def _run(self):
        s = self.s
        raw = json.dumps(self.body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        last_contact = time.monotonic()
        backoff = BACKOFF_MIN
        need_post = True
        while not self.stop.is_set():
            if time.monotonic() - last_contact > s.give_up:
                if self.registered:
                    return self.finish(REVIEW_STOPPED % self.id, "stopped: hub silent")
                return self.finish(REVIEW_UNREACHABLE, "gave up: no contact")
            try:
                if need_post:
                    answer = s.hub_call("POST", "/hooks/review", raw, min(REVIEW_POST_TIMEOUT, s.http_timeout))
                    if answer.get("state") == "off":
                        return self.finish(REVIEW_STOPPED % self.id if self.registered else REVIEW_UNREACHABLE,
                                           "hub off")
                    if answer.get("id") != self.id or answer.get("state") not in ("pending", "answered", "gone"):
                        raise ValueError("unexpected answer to the review")
                    self.registered = True
                    need_post = False
                    if self.stop.is_set():  # cancelled while the post was in flight
                        s.gone_review(self.id)
                        return
                    if answer.get("state") == "pending":
                        last_contact = time.monotonic()
                        backoff = BACKOFF_MIN
                        continue
                    if answer.get("state") == "answered":  # a re-post carries no verdict: fetch it
                        answer = s.hub_call("GET", "/hooks/review/%s?wait=0" % self.id, None, s.http_timeout,
                                            REVIEW_ANSWER_BYTES)
                else:
                    answer = s.hub_call("GET", "/hooks/review/%s" % self.id, None, s.http_timeout,
                                        REVIEW_ANSWER_BYTES)
            except urllib.error.HTTPError as exc:
                code = exc.code
                if code == 404 and self.registered and not need_post:
                    need_post = True  # unknown to the hub now: post the same id again
                    last_contact = time.monotonic()
                    continue
                if not self.registered and code == 429:
                    return self.finish(REVIEW_LIMITED, "refused: HTTP 429")
                if not self.registered and code == 400:
                    return self.finish(REVIEW_REFUSED % _hub_error(exc), "refused: HTTP 400")
                if 400 <= code < 500 and code not in (404, 408, 429):
                    if self.registered:
                        return self.finish(REVIEW_STOPPED % self.id, "stopped: HTTP %d" % code)
                    return self.finish(REVIEW_UNREACHABLE, "refused: HTTP %d" % code)
                self._sleep(backoff)
                backoff = min(backoff * 2, s.backoff_max)
                continue
            except Exception:
                self._sleep(backoff)
                backoff = min(backoff * 2, s.backoff_max)
                continue
            outcome = self.read_poll(answer)
            if outcome == "bad":
                self._sleep(backoff)
                backoff = min(backoff * 2, s.backoff_max)
                continue
            last_contact = time.monotonic()
            backoff = BACKOFF_MIN
            if outcome is None:
                continue
            return self.finish(*outcome)

    def read_poll(self, answer):
        state = answer.get("state")
        if "id" in answer and answer.get("id") != self.id:
            return "bad"
        if state == "pending":
            return None
        if state == "gone":
            reason = answer.get("reason")
            reason = reason if isinstance(reason, str) and re.fullmatch(r"[a-z0-9_]{1,40}", reason) else "?"
            return REVIEW_GONE % self.id, "gone: %s" % reason
        if state == "off":
            return REVIEW_STOPPED % self.id, "hub off"
        if state != "answered":
            return "bad"
        v = parse_verdict(answer)
        if v is None:
            return "bad"
        own = {f["path"]: f["sha256"] for f in self.files}
        folder = self.s.folder()

        def sha_now(path):
            return current_sha(path, folder)
        for f in v["files"]:  # what we submitted is the reference, whatever the hub says
            if f["path"] in own:
                f["sha256"] = own[f["path"]]
        text = build_result(self.id, v, sha_now)
        return text, "verdict %s, %d edited" % (v["verdict"], sum(1 for f in v["files"] if f["edited"]))


def _hub_error(exc) -> str:
    """`code` or `code, path` from a 400 {"error", "path"?}; never more than that."""
    try:
        body = json.loads(exc.read(16 * 1024).decode("utf-8"))
        code = body.get("error")
        code = code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,40}", code) else "bad_request"
        path = body.get("path")
        return code + (", " + clean(path, PATH_MAX, one_line=True) if isinstance(path, str) and path else "")
    except Exception:
        return "bad_request"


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
