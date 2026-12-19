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

import array
import difflib
import hashlib
import http.client
import importlib.util
import json
import math
import ntpath
import os
import re
import shutil
import signal
import ssl
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from urllib.parse import quote, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_NAME = "mcp.log"
SERVER_NAME = "bridge"
SERVER_VERSION = "4.1.1"
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
LINE_MAX = 4 * 1024 * 1024
FLAGS = ("--host", "--token", "--token-file", "--config", "--progress-interval", "--give-up", "--http-timeout",
         "--attach-idle",
         "--backoff-max", "--media-timeout")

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
# PHASE4 3.3: an answer the controller (Joe's agent) gave. The hub also starts its text with this line.
CONTROLLER_LINE = "Answer from the Bridge's controller (Joe's agent), not typed by Joe:"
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
PIECE = 1024 * 1024                      # files are read and sent in pieces of this size
AUDIO_FORMATS = ("wav", "ogg", "oga", "opus", "mp3", "flac", "m4a")
AUDIO_FILES_MAX = 4
AUDIO_FILE_BYTES = 256 * 1024 * 1024
AUDIO_TOTAL_BYTES = 512 * 1024 * 1024
TIMELINE_BYTES = 512 * 1024
CUES_MAX, CUE_TEXT_MAX, CUE_WHO_MAX = 2000, 2000, 80
CUE_KINDS = ("line", "sfx", "music", "other")
CUE_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
PEAKS_N = 2000
FFMPEG_RATE = 8000
PEAK_BLOCK = 80                          # 10 ms at 8 kHz
MAX_PEAK_BLOCKS = 6 * 3600 * 100 + 100   # six hours of 10 ms blocks
MAX_DURATION = 6 * 3600
MEDIA_TIMEOUT = 120.0
UPLOAD_RETRIES = 2
EDIT_KINDS = {"note": "NOTE", "cut": "CUT", "fade_in": "FADE IN", "fade_out": "FADE OUT",
              "line_note": "NOTE ON THE LINE", "rerender": "RE-RENDER"}
LINE_EDITS = ("line_note", "rerender")
COVERS_NAMED, COVER_TEXT_MAX = 6, 120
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
    "not_audio": "is not audio of the kind its name says",
    "bad_timeline": "is not a timeline the Bridge can read",
}
AUDIO_TEXT = "%s is audio: there is no text to return. His edit list is in the review's result."
AUDIO_NOT_SENT = "The audio could not be sent to the Bridge (%s), so nothing was submitted for review."
AUDIO_STORE_FULL = ("The Bridge has no room for more audio just now (store_full), so nothing was submitted for "
                    "review. Tell Joe in the conversation.")

INSTRUCTIONS = (
    "The Bridge is Joe's screen for all his Claude Code sessions on all his machines. He may not be "
    "at this terminal. Use report to tell him things without waiting: when a piece of work is done, "
    "when something is ready for him to review, and when you are blocked or something failed. On "
    "long jobs, report only at real milestones, at most about once every fifteen minutes. Write "
    "titles and summaries for someone who has not read this session. Use ask when you need his "
    "decision to continue, and put what he needs to answer into context. "
    "Use submit_for_review when a piece of writing is ready for him to read and judge (a chapter, a "
    "script, a document), or audio to hear (a mix, a master, with an optional timeline); not for code "
    "and not for questions. Say in its ask what he should check. "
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
    "Hand Joe a piece of writing (a chapter, a script, a document) or audio (a mix, a master) to judge "
    "on the Bridge, and wait for his verdict. Not for code and not for questions (use ask). title: one "
    "line naming it. ask: what he should check. files: 1 to 10 files inside this session's folder, each "
    "{path, optional label}; at most 4 audio files (.wav .ogg .oga .opus .mp3 .flac .m4a), each with an "
    "optional timeline: the path of a JSON list of cues {id?, start, end, kind: line|sfx|music|other, "
    "who?, text} saying what is heard when. Files are read once, now, and nothing is written. revises: the id of his "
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
    "Read Joe's edited text of one text file of a review, when applying his diff is awkward. review: the "
    "review id. path: the file's path as the verdict shows it. from_line and max_lines page through "
    "long files (at most 2000 lines a call). Says so when he did not edit the file."
)

ATTACH_DESCRIPTION = (
    "Receive files Joe attached to you on the Bridge (screenshots, images, documents, any file). Call it "
    "when a prompt or an answer contains a line saying Joe attached files through the Bridge. The files "
    "are saved in .bridge-inbox in this project (git ignores it) and the result lists them; open an image "
    "with the Read tool to see it. again: true fetches ones already fetched (as new copies)."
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
                    "description": "The files to review, 1 to 10: text (at most 512 KB each) or audio "
                                   "(at most 4, 256 MiB each)",
                    "items": {"type": "object",
                              "properties": {"path": {"type": "string",
                                                      "description": "Absolute, or relative to this session's folder; "
                                                                     "must be inside that folder"},
                                             "label": {"type": "string", "maxLength": FILE_LABEL_MAX,
                                                       "description": "Optional: a few words naming the file"},
                                             "timeline": {"type": "string",
                                                          "description": "Audio only, optional: path of a JSON "
                                                                         "timeline of cues for this file"}},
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
    },
    {
        "name": "get_attachments",
        "description": ATTACH_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "properties": {"again": {"type": "boolean",
                                     "description": "Optional: true to fetch attachments already fetched again "
                                                    "(saved as new copies)"}},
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
        self.media_timeout = self._num("--media-timeout", MEDIA_TIMEOUT, 0.1, MEDIA_TIMEOUT)  # tests may only shorten
        self.attach_idle = self._num("--attach-idle", ATTACH_IDLE, 0.05, ATTACH_IDLE)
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
        if name not in ("report", "ask", "submit_for_review", "review_result", "review_file", "get_attachments"):
            return self.error(rid, -32602, "unknown tool")
        if not self.tools_on:
            self.log(name, "refused: %s" % self.why_off)
            return self.result(rid, TOOLS_OFF, is_error=True)
        if name in ("submit_for_review", "review_result", "review_file"):
            return self.call_review(rid, name, args, meta)
        if name == "get_attachments":
            again = args.get("again", False) if isinstance(args, dict) else None
            if not isinstance(again, bool):
                self.log(name, "invalid arguments")
                return self.result(rid, "Invalid arguments: again must be true or false.", is_error=True)
            job = AttachJob(self, rid, again, meta.get("progressToken"))
            with self.state_lock:
                self.asks[rid] = job
            job.thread.start()
            return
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
            # Reading (and hashing audio, which can take a while) happens in the review's own thread,
            # so this loop keeps reading the input (a cancel, a ping) meanwhile.
            body = dict({"v": 1}, **self.identity(meta))
            review = Review(self, rid, body, checked, meta.get("progressToken"))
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
        if audio_format(path):
            return AUDIO_TEXT % path, "audio file, review %s" % rid[:8]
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

    def put_audio(self, review, pos):
        """PUT one audio file's bytes, streamed from disk in 1 MiB pieces (PHASE3 9.2). Returns the
        positions the hub still needs (None when it did not say); raises UploadFailed.

        http.client, not urllib, so the body can be streamed: certificates are checked
        (create_default_context), no proxy is used and no redirect is followed, as for every other call."""
        target, rel, sha, size = review.sources[pos]
        folder = self.folder()
        try:  # the same rules again: the path must still lead to the same place, as a regular file
            again, _ = place(rel, folder, os.path, os.path.realpath)
            if again != target:
                raise PathRefused("outside_folder")
            fd, st = open_checked(target, AUDIO_FILE_BYTES)
        except PathRefused:
            raise UploadFailed("the file can no longer be read", final=True)
        if st.st_size != size:
            os.close(fd)
            raise UploadFailed("the file changed after it was read", final=True)
        hub = self.hub
        u = urlsplit(hub.base)
        path = (u.path.rstrip("/") or "") + "/hooks/review/%s/files/%d/content" % (review.id, pos)
        if u.scheme == "https":
            conn = http.client.HTTPSConnection(u.hostname, u.port, timeout=self.http_timeout,
                                               context=ssl.create_default_context())
        else:  # http only for localhost / 127.0.0.1 (the decide hook's URL rules)
            conn = http.client.HTTPConnection(u.hostname, u.port, timeout=self.http_timeout)
        start = review.sent
        h = hashlib.sha256()
        try:
            try:
                conn.putrequest("PUT", path, skip_accept_encoding=True)
                for k, v in hub.headers.items():
                    conn.putheader(k, v)
                conn.putheader("Content-Type", "application/octet-stream")
                conn.putheader("Content-Length", str(size))
                conn.putheader("X-Bridge-Sha256", sha)
                conn.endheaders()
                left = size
                while left > 0:
                    if review.stop.is_set():
                        raise UploadFailed("cancelled", final=True)
                    piece = os.read(fd, min(PIECE, left))
                    if not piece:
                        raise UploadFailed("the file changed while it was being sent", final=True)
                    h.update(piece)
                    conn.send(piece)
                    left -= len(piece)
                    review.sent += len(piece)
                resp = conn.getresponse()
                status = resp.status
                raw = resp.read(64 * 1024)
            except UploadFailed:
                raise
            except (OSError, http.client.HTTPException) as exc:
                review.sent = start
                raise UploadFailed("network: %s" % type(exc).__name__)
        finally:
            os.close(fd)
            conn.close()
        if h.hexdigest() != sha:
            raise UploadFailed("the file changed while it was being sent", final=True)
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            body = {}
        if not isinstance(body, dict):
            body = {}
        code = body.get("error") if isinstance(body.get("error"), str) else ""
        if status == 200 or status == 409:  # 409: the hub no longer needs it
            try:
                return review.need_of(body) if "need" in body else None
            except ValueError:
                raise UploadFailed("the Bridge asked for a file that is not audio of this review", final=True)
        review.sent = start
        if status == 507 or code == "store_full":
            raise UploadFailed("store_full", final=True, text=AUDIO_STORE_FULL)
        if status == 413 or code == "too_large":
            raise UploadFailed("too_large: the Bridge would not take a file this size", final=True)
        if status == 400 and code == "mismatch":
            raise UploadFailed("the bytes did not match what was read")
        if 400 <= status < 500 and status not in (408, 429):
            raise UploadFailed("HTTP %d%s" % (status, (" " + code) if re.fullmatch(r"[a-z_]{1,40}", code or "") else ""),
                               final=True)
        raise UploadFailed("HTTP %d" % status)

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
                        "message": a.progress_message(mins) if hasattr(a, "progress_message") else
                        "Waiting for Joe's answer on the Bridge (%d min)" % mins}})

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


ATTACHED_HEAD, ATTACHED_TAIL = "[Joe attached ", " to receive them.]"


def split_attached_line(text: str):
    """(text without it, the line) when the text ends with the hub's attachments line on a line of its
    own (PHASE4 15.2); else (text, ""). The line is cleaned on its own, as one line."""
    body = text.rstrip("\r\n")
    head, nl, last = body.rpartition("\n")
    if not nl:
        head, last = "", body
    last = last.strip("\r")
    if not (last.startswith(ATTACHED_HEAD) and last.endswith(ATTACHED_TAIL)):
        return text, ""
    return head, clean(last, 2000, one_line=True)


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
        text, option, by = a.get("text"), a.get("option"), a.get("by", "joe")
        if text is not None and not isinstance(text, str):
            return "bad"
        if by not in ("joe", "controller"):
            return "bad"  # never call an unknown author's answer Joe's
        if by == "controller" and text and text.startswith(CONTROLLER_LINE):
            text = text[len(CONTROLLER_LINE):]
            text = text[2:] if text.startswith("\r\n") else text[1:] if text[:1] in ("\n", " ") else text
        if option is not None and (type(option) is not int or not self.options or not 0 <= option < len(self.options)):
            return "bad"
        text, attached = split_attached_line(text or "")
        text = clean(text, ANSWER_MAX, one_line=True) if text else ""
        parts = []
        if option is not None:
            parts.append(self.options[option]["label"])
        if text:
            parts.append(text)
        if not parts and not attached:
            return "bad"
        reply = " - ".join(parts)[:ANSWER_MAX + LABEL_MAX + 3]
        tail = ("\n" + attached) if attached else ""
        how = (" (option)" if option is not None else "") + (" (attachments)" if attached else "")
        if by == "controller":
            return (CONTROLLER_LINE + "\n" + reply).rstrip("\n") + tail, "answered by the controller" + how
        return (ANSWERED % reply).rstrip() + tail, "answered" + how


# --------------------------------------------------------------------------- text review: reading files (PHASE3 2.4)

class PathRefused(Exception):
    def __init__(self, code, path="", why=None):
        super().__init__(code)
        self.code = code
        self.path = path
        self.why = why  # words for the model when REFUSALS[code] is not precise enough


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


def open_checked(path, cap):
    """An fd on a regular file of at most `cap` bytes, and its stat; or PathRefused. Links in the last
    component are not followed (the path is already resolved), and the file opened must be the one checked."""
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
    except OSError:
        os.close(fd)
        raise PathRefused("not_a_file")
    if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino):
        os.close(fd)
        raise PathRefused("not_a_file")  # swapped between the check and the open
    return fd, fst


def read_file(path, cap):
    """The bytes of a regular file of at most `cap` bytes, or PathRefused. Only for text (small) files."""
    fd, _ = open_checked(path, cap)
    try:
        chunks, n = [], 0
        while n <= cap:
            b = os.read(fd, min(PIECE, cap + 1 - n))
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


# --------------------------------------------------------------------------- audio (PHASE3 9.1)

def audio_format(name: str):
    """The format an audio file's name claims ("wav", "ogg", …), or None for text."""
    ext = name.rsplit(".", 1)[-1].lower() if "." in name.rsplit("/", 1)[-1] else ""
    return ext if ext in AUDIO_FORMATS else None


def magic_ok(fmt: str, head: bytes) -> bool:
    if fmt == "wav":
        return head[:4] == b"RIFF" and head[8:12] == b"WAVE"
    if fmt in ("ogg", "oga", "opus"):
        return head[:4] == b"OggS"
    if fmt == "flac":
        return head[:4] == b"fLaC"
    if fmt == "mp3":
        return head[:3] == b"ID3" or (len(head) >= 2 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0)
    if fmt == "m4a":
        return head[4:8] == b"ftyp"
    return False


def hash_audio(path, fmt, cap):
    """(sha256 hex, bytes) of an audio file, read in 1 MiB pieces (never whole); PathRefused for
    a file that is not what its name says."""
    fd, st = open_checked(path, cap)
    h, n, head = hashlib.sha256(), 0, b""
    try:
        while True:
            b = os.read(fd, PIECE)
            if not b:
                break
            if len(head) < 12:
                head += b[:12 - len(head)]
            h.update(b)
            n += len(b)
            if n > cap:
                raise PathRefused("too_large")
    except OSError:
        raise PathRefused("not_a_file")
    finally:
        os.close(fd)
    if not magic_ok(fmt, head):
        raise PathRefused("not_audio")
    return h.hexdigest(), n


def _scale(v: int) -> int:
    return max(-127, min(127, int(round(v * 127 / 32768.0))))


def _pcm16(raw: bytes) -> array.array:
    a = array.array("h")
    a.frombytes(raw[:len(raw) - len(raw) % 2])
    if sys.byteorder == "big":
        a.byteswap()
    return a


def wav_info(path):
    """(duration or None, peaks or None) from the standard library. Duration for any WAV `wave`
    reads; peaks only for 16-bit PCM. Never raises."""
    try:
        fd, _ = open_checked(path, AUDIO_FILE_BYTES)
    except PathRefused:
        return None, None
    try:
        with os.fdopen(fd, "rb") as fh, wave.open(fh, "rb") as w:
            frames, rate, ch, width = w.getnframes(), w.getframerate(), w.getnchannels(), w.getsampwidth()
            duration = round(frames / float(rate), 3) if frames and rate else None
            if not frames or width != 2 or w.getcomptype() != "NONE":
                return duration, None
            mins, maxs = [], []
            for i in range(PEAKS_N):
                a, b = i * frames // PEAKS_N, (i + 1) * frames // PEAKS_N
                if b <= a:  # fewer frames than buckets: the nearest frame
                    a, b = min(a, frames - 1), min(a, frames - 1) + 1
                if w.tell() != a:
                    w.setpos(a)
                s = _pcm16(w.readframes(b - a))
                if not s:
                    return duration, None
                mins.append(_scale(min(s)))
                maxs.append(_scale(max(s)))
            return duration, {"v": 1, "n": PEAKS_N, "min": mins, "max": maxs}
    except Exception:
        return None, None


# The only programs this server ever starts: ffprobe and ffmpeg, found on PATH, with fixed argument
# lists. Nothing the model sends reaches them except the file's path, already resolved and checked,
# passed as "file:<absolute path>" so it can be neither an option nor another protocol.
MEDIA_PROGRAMS = ("ffprobe", "ffmpeg")


def media_program(name):
    if name not in MEDIA_PROGRAMS:
        raise ValueError("not a media program")
    found = shutil.which(name)
    if not found:
        return None
    if os.name == "nt" and not found.lower().endswith(".exe"):
        return None  # a .bat/.cmd would run through cmd.exe
    return found


def media_argv(name, path):
    exe = media_program(name)
    if exe is None:
        return None
    src = "file:" + path
    if name == "ffprobe":
        return [exe, "-v", "error", "-show_entries", "format=duration", "-of",
                "default=noprint_wrappers=1:nokey=1", "-i", src]
    return [exe, "-nostdin", "-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", str(FFMPEG_RATE),
            "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1"]


def run_media(name, path, consume, timeout):
    """Run ffprobe or ffmpeg on `path`; feed its stdout to consume(chunk). Killed after `timeout`.
    Returns True when the program ended by itself with status 0. Never raises."""
    argv = media_argv(name, path)
    if argv is None:
        return False
    try:
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                shell=False, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception:
        return False
    timer = threading.Timer(timeout, proc.kill)
    timer.daemon = True
    timer.start()
    try:
        while True:
            b = proc.stdout.read(64 * 1024)
            if not b:
                break
            if consume(b) is False:
                proc.kill()
                break
        code = proc.wait()
        return timer.is_alive() and code == 0
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        return False
    finally:
        timer.cancel()
        try:
            proc.stdout.close()
        except Exception:
            pass


def ffprobe_duration(path, timeout):
    out = bytearray()

    def take(b):
        out.extend(b)
        return len(out) <= 4096
    if not run_media("ffprobe", path, take, timeout):
        return None
    try:
        d = float(out.decode("ascii").strip().splitlines()[0])
    except Exception:
        return None
    return round(d, 3) if math.isfinite(d) and d > 0 else None


def ffmpeg_peaks(path, timeout):
    """(duration, peaks) from ffmpeg's mono 16-bit 8 kHz PCM, read through a pipe in blocks of
    10 ms (only the blocks' lowest and highest samples are kept)."""
    mins, maxs = array.array("h"), array.array("h")
    state = {"left": b"", "samples": 0, "cur": array.array("h")}

    def take(b):
        raw = state["left"] + b
        cut_at = len(raw) - len(raw) % 2
        state["left"] = raw[cut_at:]
        cur = state["cur"]
        cur.extend(_pcm16(raw[:cut_at]))
        whole = len(cur) - len(cur) % PEAK_BLOCK
        for i in range(0, whole, PEAK_BLOCK):
            block = cur[i:i + PEAK_BLOCK]
            mins.append(min(block))
            maxs.append(max(block))
        state["samples"] += whole
        state["cur"] = cur[whole:]
        return len(mins) < MAX_PEAK_BLOCKS
    if not run_media("ffmpeg", path, take, timeout):
        return None, None
    cur = state["cur"]
    if cur:
        mins.append(min(cur))
        maxs.append(max(cur))
        state["samples"] += len(cur)
    nb = len(mins)
    if not nb:
        return None, None
    lo, hi = [], []
    for i in range(PEAKS_N):
        a, b = i * nb // PEAKS_N, (i + 1) * nb // PEAKS_N
        if b <= a:
            a, b = min(a, nb - 1), min(a, nb - 1) + 1
        lo.append(_scale(min(mins[a:b])))
        hi.append(_scale(max(maxs[a:b])))
    return round(state["samples"] / float(FFMPEG_RATE), 3), {"v": 1, "n": PEAKS_N, "min": lo, "max": hi}


def media_info(path, fmt, timeout):
    """(duration, peaks), each None when it cannot be worked out here (the browser then does it)."""
    duration = peaks = None
    if fmt == "wav":
        duration, peaks = wav_info(path)
    if duration is None:
        duration = ffprobe_duration(path, timeout)
    if peaks is None:
        d2, peaks = ffmpeg_peaks(path, timeout)
        if duration is None:
            duration = d2
    if duration is not None and not 0 < duration <= MAX_DURATION:
        duration = None
    return duration, peaks


def parse_timeline(text):
    """The cues of a timeline file, sorted by start; ValueError with the first reason, in words."""
    try:
        cues = json.loads(text, object_pairs_hook=_no_dup_keys, parse_constant=_no_constant)
    except ValueError as exc:
        raise ValueError("it is not valid JSON (%s)" % str(exc).split(":")[0])
    if not isinstance(cues, list):
        raise ValueError("it must be a JSON list of cues")
    if len(cues) > CUES_MAX:
        raise ValueError("it has %d cues; at most %d" % (len(cues), CUES_MAX))
    out, ids = [], set()
    for i, c in enumerate(cues, 1):
        where = "cue %d" % i
        if not isinstance(c, dict):
            raise ValueError("%s is not an object" % where)
        start, end = c.get("start"), c.get("end")
        for k, v in (("start", start), ("end", end)):
            if type(v) not in (int, float) or not math.isfinite(v):
                raise ValueError("%s: %s must be a number of seconds" % (where, k))
        if not 0 <= start < end:
            raise ValueError("%s: start must be at least 0 and less than end" % where)
        if c.get("kind") not in CUE_KINDS:
            raise ValueError("%s: kind must be line, sfx, music or other" % where)
        text_ = c.get("text")
        if not isinstance(text_, str):
            raise ValueError("%s: text must be a string" % where)
        if len(cut(text_, CUE_TEXT_MAX)) != len(text_):
            raise ValueError("%s: text is longer than %d characters" % (where, CUE_TEXT_MAX))
        cue = {"start": start, "end": end, "kind": c["kind"], "text": clean(text_, CUE_TEXT_MAX)}
        who = c.get("who")
        if who is not None:
            if not isinstance(who, str) or len(cut(who, CUE_WHO_MAX)) != len(who):
                raise ValueError("%s: who must be a string of at most %d characters" % (where, CUE_WHO_MAX))
            cue["who"] = clean(who, CUE_WHO_MAX, one_line=True)
        cid = c.get("id")
        if cid is not None:
            if not isinstance(cid, str) or not CUE_ID_RE.fullmatch(cid):
                raise ValueError("%s: id must be 1 to 64 characters of letters, digits, '.', '_' or '-'" % where)
            if cid in ids:
                raise ValueError("%s: id %s is used twice" % (where, cid))
            ids.add(cid)
            cue["id"] = cid
        out.append(cue)
    out.sort(key=lambda q: q["start"])
    return out


def _no_dup_keys(pairs):
    d = {}
    for k, v in pairs:
        if k in d:
            raise ValueError("a key appears twice")
        d[k] = v
    return d


def _no_constant(name):
    raise ValueError("NaN or Infinity")


def read_review_files(entries, folder, pm=os.path, realpath=os.path.realpath, timeout=MEDIA_TIMEOUT):
    """Read every file named, by the rules of PHASE3 2.4 and 9.1. Returns (files, total_bytes, sources)
    where sources maps an audio file's position to (resolved path, relative path, sha256, bytes);
    or PathRefused. Audio is hashed in pieces; duration and peaks are worked out after every file passed."""
    if len(entries) > REVIEW_FILES_MAX:
        raise PathRefused("too_many", entries[REVIEW_FILES_MAX]["path"])
    seen, out, total, text_total, audio_total, audio_n, sources = set(), [], 0, 0, 0, 0, {}
    for pos, e in enumerate(entries):
        try:
            target, rel = place(e["path"], folder, pm, realpath)
            key = _same_file_key(target, pm)
            if key in seen:
                raise PathRefused("duplicate")
            seen.add(key)
            fmt = audio_format(rel)
            if fmt is None:
                if e.get("timeline"):
                    raise PathRefused("bad_timeline", why="a timeline is only for an audio file")
                data = read_file(target, REVIEW_FILE_BYTES)
                text_total += len(data)
                if text_total > REVIEW_TOTAL_BYTES:
                    raise PathRefused("too_large", why="makes the text files together larger than 2 MB")
                text, eol = decode_text(data)
                total += len(data)
                out.append({"kind": "text", "path": rel, "label": e["label"],
                            "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "eol": eol, "text": text})
                continue
            audio_n += 1
            if audio_n > AUDIO_FILES_MAX:
                raise PathRefused("too_many", why="is a fifth audio file: at most 4 in a review")
            try:
                sha, n = hash_audio(target, fmt, AUDIO_FILE_BYTES)
            except PathRefused as exc:
                if exc.code == "too_large":
                    exc.why = "is larger than 256 MiB"
                elif exc.code == "not_audio":
                    exc.why = "does not begin as a .%s file does, so it is not that kind of audio" % fmt
                raise
            audio_total += n
            if audio_total > AUDIO_TOTAL_BYTES:
                raise PathRefused("too_large", why="makes the audio files together larger than 512 MiB")
            total += n
        except PathRefused as exc:
            exc.path = e["path"]
            raise
        cues = None
        if e.get("timeline"):
            try:
                ttarget, _ = place(e["timeline"], folder, pm, realpath)
                ttext, _ = decode_text(read_file(ttarget, TIMELINE_BYTES))
                try:
                    cues = parse_timeline(ttext)
                except ValueError as exc:
                    raise PathRefused("bad_timeline", why="is not a timeline the Bridge can read: %s" % exc)
            except PathRefused as exc:
                exc.path = e["timeline"]
                if exc.code == "too_large":
                    exc.why = "is larger than 512 KB, the limit for a timeline"
                raise
        out.append({"kind": "audio", "path": rel, "label": e["label"], "sha256": sha, "bytes": n, "format": fmt,
                    "duration": None, "peaks": None, "timeline": cues})
        sources[pos] = (target, rel, sha, n)
    for pos, (target, _, _, _) in sources.items():
        out[pos]["duration"], out[pos]["peaks"] = media_info(target, out[pos]["format"], timeout)
    return out, total, sources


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
        timeline = f.get("timeline")
        if timeline is not None and timeline != "" and not isinstance(timeline, str):
            raise BadArguments("a file's timeline must be a path")
        entries.append({"path": f["path"], "label": label or None, "timeline": timeline or None})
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

def _num(v):
    return type(v) in (int, float) and math.isfinite(v)


def _hub_cues(timeline):
    """The timeline the hub sends back, kept only as far as it is well formed (it only names cues)."""
    if not isinstance(timeline, list):
        return []
    out = []
    for c in timeline[:CUES_MAX]:
        if not (isinstance(c, dict) and _num(c.get("start")) and _num(c.get("end"))):
            return []
        who, cid, text = c.get("who"), c.get("id"), c.get("text")
        out.append({"start": c["start"], "end": c["end"],
                    "kind": c.get("kind") if c.get("kind") in CUE_KINDS else "other",
                    "who": clean(who, CUE_WHO_MAX, one_line=True) if isinstance(who, str) else "",
                    "id": cid if isinstance(cid, str) and CUE_ID_RE.fullmatch(cid) else "",
                    "text": clean(text, CUE_TEXT_MAX, one_line=True) if isinstance(text, str) else ""})
    return out


def _audio_edit(e, cues):
    """One edit of an audio file's edit list, or None when malformed.

    A line edit's cue may come as an object {"index"?, "id"?, "who"?, "text"?, "start"?, "end"?}
    or as an index into the file's timeline."""
    if not isinstance(e, dict) or e.get("kind") not in EDIT_KINDS:
        return None
    kind, text = e["kind"], e.get("text")
    if text is not None and not isinstance(text, str):
        return None
    start, end = e.get("start"), e.get("end")
    out = {"kind": kind, "text": clean(text, CUE_TEXT_MAX, one_line=True) if text else "",
           "cue_id": "", "who": "", "line": ""}
    if kind in LINE_EDITS:
        cue = e.get("cue")
        found = None
        if type(cue) is int and 0 <= cue < len(cues):
            found = cues[cue]
        elif isinstance(cue, dict):
            found = {"id": cue.get("id"), "who": cue.get("who"), "text": cue.get("text"),
                     "start": cue.get("start"), "end": cue.get("end")}
            if type(cue.get("index")) is int and 0 <= cue["index"] < len(cues):
                found = dict(cues[cue["index"]], **{k: v for k, v in found.items() if v is not None})
        elif cue is not None:
            return None
        if found:
            cid, who, line = found.get("id"), found.get("who"), found.get("text")
            out["cue_id"] = cid if isinstance(cid, str) and CUE_ID_RE.fullmatch(cid) else ""
            out["who"] = clean(who, CUE_WHO_MAX, one_line=True) if isinstance(who, str) else ""
            out["line"] = clean(line, CUE_TEXT_MAX, one_line=True) if isinstance(line, str) else ""
            if not _num(start) and _num(found.get("start")):
                start = found["start"]
            if not _num(end) and _num(found.get("end")):
                end = found["end"]
        if not _num(start) or start < 0:
            return None
        out["start"], out["end"] = start, end if _num(end) else None
    else:
        if not (_num(start) and _num(end) and 0 <= start < end):
            return None
        out["start"], out["end"] = start, end
    return out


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
        if not isinstance(f, dict) or not isinstance(f.get("path"), str):
            return None
        path = clean(f["path"], PATH_MAX, one_line=True)
        if f.get("kind") == "audio":
            edits = f.get("edits") or []
            if not isinstance(edits, list):
                return None
            cues = _hub_cues(f.get("timeline"))
            es = []
            for e in edits:
                x = _audio_edit(e, cues)
                if x is None:
                    return None
                es.append(x)
            es.sort(key=lambda x: x["start"])  # in order of time (a stable sort keeps his order on ties)
            fs.append({"path": path, "kind": "audio", "edited": False, "edits": es, "cues": cues})
            continue
        if type(f.get("edited")) is not bool:
            return None
        sha = f.get("sha256")
        if not (isinstance(sha, str) and SHA_RE.fullmatch(sha)):
            return None
        if f["edited"] and not (isinstance(f.get("text"), str) and isinstance(f.get("edited_text"), str)):
            return None
        fs.append({"path": path, "kind": "text", "sha256": sha, "edited": f["edited"],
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


def clock(t) -> str:
    """Seconds as m:ss.t, or h:mm:ss.t from an hour."""
    tenths = int(math.floor(t * 10 + 0.5 + 1e-9))  # half up, as people read clocks
    h, rest = divmod(tenths, 36000)
    m, rest = divmod(rest, 600)
    sec = "%02d.%d" % divmod(rest, 10)
    return "%d:%02d:%s" % (h, m, sec) if h else "%d:%s" % (m, sec)


def _short(text, n=COVER_TEXT_MAX):
    return text if len(text) <= n else text[:n - 1].rstrip() + "\u2026"


def _who_id(who, cid):
    bits = [b for b in (who, ("id " + cid) if cid else "") if b]
    return " (%s)" % ", ".join(bits) if bits else ""


def _cue_words(c):
    if c["kind"] == "line":
        return 'line "%s"%s' % (_short(c["text"]), _who_id(c["who"], c["id"]))
    return "[%s] %s" % (c["kind"], _short(c["text"]))


def audio_lines(f):
    """[(first line, [second lines], [covers lines])] for one audio file's edits."""
    out = []
    for i, e in enumerate(f["edits"], 1):
        label = EDIT_KINDS[e["kind"]]
        words = (": " + e["text"]) if e["text"] else ""
        if e["kind"] in LINE_EDITS:
            first = "%d. line at %s%s %s%s" % (i, clock(e["start"]), _who_id(e["who"], e["cue_id"]), label, words)
            second = ['   the line: "%s"' % e["line"]] if e["line"] else []
            out.append((first, second, []))
            continue
        first = "%d. %s to %s (%.1f s) %s%s" % (i, clock(e["start"]), clock(e["end"]), e["end"] - e["start"], label, words)
        covers = []
        hits = [c for c in f["cues"] if c["start"] < e["end"] and c["end"] > e["start"]]
        if hits:
            named = "; ".join(_cue_words(c) for c in hits[:COVERS_NAMED])
            more = "; %d more" % (len(hits) - COVERS_NAMED) if len(hits) > COVERS_NAMED else ""
            covers = ["   covers: " + named + more]
        out.append((first, [], covers))
    return out


def build_result(review_id, v, sha_now, limit=RESULT_MAX):
    """The text of PHASE3 2.5 and 9.3. sha_now(path) gives the file's SHA-256 on disk now ("" changed,
    None unreadable). Over the limit, in this order: the largest text diffs go, then the covers lines,
    then the lines quoting a re-rendered line, then the JSON line; every edit's first line stays."""
    out = ['Joe\'s verdict on review %s ("%s"), from the Bridge: %s' % (review_id, v["title"], VERDICTS[v["verdict"]]),
           "", "His note:", v["note"] or "(none)", "", "His comments (%d):" % len(v["comments"])]
    for i, c in enumerate(v["comments"], 1):
        out.append('%d. %s, line %d, on "%s":' % (i, c["path"], c["line"], c["quote"]))
        out.append(_indent(c["text"]))
    out += ["", "His edits:"]
    blocks = []  # text: [head, diff or None]; audio: ["audio", path, lines]
    edited = audio_edited = rerender = False
    as_json = {}
    for f in v["files"]:
        if f.get("kind") == "audio":
            if f["edits"]:
                audio_edited = True
                rerender = rerender or any(e["kind"] == "rerender" for e in f["edits"])
                as_json[f["path"]] = [{"kind": e["kind"], "start": e["start"], "end": e["end"],
                                       "cue": e["cue_id"] or None, "text": e["text"] or None} for e in f["edits"]]
            blocks.append(["audio", f["path"], audio_lines(f)])
            continue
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
    apply_text = "Apply his edits to your files exactly (review_file returns his full text of a file)"
    preview = ("He heard the cuts and fades as a preview in his browser only: nothing has been rendered or "
               "changed.")
    if v["verdict"] == "rejected":
        # A rejection is not a request for another version (fyre, 18 December 2026: the old text
        # told the model to resubmit, and it rightly did not).
        again = ('Joe rejected this. Tell him in the conversation what you will do next, and do not submit it '
                 'again unless he asks; if he does, pass revises="%s".' % rid)
        todo = " ".join(x for x in ((apply_text + ".") if edited else "", preview if audio_edited else "", again) if x)
    elif audio_edited and v["verdict"] == "approved":
        # The desk's button reads "Approve as it is": an approved mix is not re-rendered for the
        # marks he left on it. Text edits in the same review are still his to have applied.
        asis = ("He approved the audio as it is. His marks on it are listed for the record: do not render a "
                "new version for them unless he asks.")
        todo = " ".join(x for x in ((apply_text + ".") if edited else "", asis, "Carry on.") if x)
    elif audio_edited:
        then = 'Then address his note and comments, and submit the new version with revises="%s".' % rid
        todo = " ".join(x for x in ((apply_text + ".") if edited else "",
                                    "Apply his edit list in your own pipeline and render a new version.", preview,
                                    "He asked for the re-renders himself, on the Bridge." if rerender else "", then) if x)
    elif v["verdict"] == "approved":
        todo = (apply_text + ", then carry on.") if edited else "Nothing to apply. Carry on."
    elif edited:
        todo = (apply_text + ', then address his note and comments, and submit the new version with revises="%s".'
                % rid)
    else:
        todo = 'Address his note and comments, then submit the new version with revises="%s".' % rid
    tail = ["", "What to do: " + todo]
    drop = {"covers": False, "line": False, "json": False}

    def render():
        body = []
        for b in blocks:
            if b[0] == "audio":
                _, path, lines = b
                if not lines:
                    body.append("%s: no edits." % path)
                    continue
                body.append("His edit list for %s (%d), in order of time:" % (path, len(lines)))
                for first, second, covers in lines:
                    body.append(first)
                    if not drop["line"]:
                        body.extend(second)
                    if not drop["covers"]:
                        body.extend(covers)
            elif b[1] is None:
                body.append(b[0])
            elif b[1] == "":
                body.append(b[0] + " The diff is too long to show; call review_file to read his text.")
            else:
                body.append(b[0] + " Unified diff from your submitted text to his text:\n" + b[1])
        if as_json and not drop["json"]:
            body.append("Edit list as JSON: " + json.dumps(as_json, ensure_ascii=False, separators=(",", ":")))
        left_out = [w for w, k in (("the cues each edit covers", "covers"), ("the words of re-rendered lines", "line"),
                                   ("the edit list as JSON", "json")) if drop[k]]
        if left_out:
            body.append("(To fit, these were left out: %s.)" % ", ".join(left_out))
        return "\n".join(out + body + tail)
    text = render()
    while len(text) > limit:
        big = [b for b in blocks if b[0] != "audio" and b[1]]
        if big:
            max(big, key=lambda b: len(b[1]))[1] = ""
        elif not drop["covers"]:
            drop["covers"] = True
        elif not drop["line"]:
            drop["line"] = True
        elif not drop["json"]:
            drop["json"] = True
        else:
            break
        text = render()
    if len(text) > limit:  # comments and edit lines alone are too long: cut, keep the instruction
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

class UploadFailed(Exception):
    def __init__(self, why, final=False, text=None):
        super().__init__(why)
        self.why = why
        self.final = final   # not worth retrying
        self.text = text     # the whole result sentence, when not AUDIO_NOT_SENT


class Review(Ask):
    """submit_for_review's wait. As Ask, except: a closed input or a signal only stops polling
    (the review stays open on the hub); a hub silent after acceptance is not told anything.
    Audio is sent after the POST, one streamed PUT per file the hub still needs (PHASE3 9.2)."""

    def __init__(self, server, rid, identity, checked, token):
        self.s = server
        self.rid = rid
        self.id = str(uuid.uuid4())
        self.title = checked["title"]
        self.checked = checked
        self.identity = identity
        self.entries = checked["entries"]
        self.files, self.total, self.sources, self.body = [], 0, {}, None
        self.phase, self.sent, self.to_send = "reading", 0, 0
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

    def progress_message(self, mins):
        if self.phase == "reading":
            return "Reading the files for review"
        if self.phase == "uploading":
            return "Sending audio to the Bridge (%d of %d MiB)" % (self.sent >> 20, max(1, self.to_send >> 20))
        return "Waiting for Joe's verdict on the Bridge (%d min)" % mins

    def summary(self):
        audio = ["%s %ss" % (f["format"], f["duration"] if f["duration"] is not None else "?")
                 for f in self.files if f.get("kind") == "audio"]
        return "%d files, %d bytes%s" % (len(self.files), self.total, (", audio " + " ".join(audio)) if audio else "")

    def log_once(self, outcome):
        with self._log_lock:
            if self._logged:
                return
            self._logged = True
        self.s.log("submit_for_review", "%s, review %s, %s" % (outcome, self.id[:8], self.summary()))

    def cancel(self):
        self.stop.set()
        threading.Thread(target=self._cancelled, daemon=True).start()

    def _cancelled(self):
        state = self.s.gone_review(self.id) if self.registered else None
        self.log_once("cancelled" + (" (a verdict arrived first; not delivered)" if state == "answered" else ""))

    def say_gone(self, outcome):
        """Input closed or a signal: stop polling, tell the hub nothing (PHASE3 3.1)."""
        self.log_once(outcome.replace("gone:", "stopped:"))

    def finish(self, text, outcome, is_error=False):
        self.done.set()
        with self.s.state_lock:
            self.s.asks.pop(self.rid, None)
        if self.stop.is_set():
            return
        self.log_once(outcome)
        self.s.result(self.rid, text, is_error=is_error)

    def run(self):
        try:
            if self.read():
                self._run()
        except BaseException as exc:
            self.finish(REVIEW_STOPPED % self.id if self.registered else REVIEW_UNREACHABLE,
                        "error %s" % type(exc).__name__)
        finally:
            self.done.set()
            with self.s.state_lock:
                self.s.asks.pop(self.rid, None)

    def read(self) -> bool:
        """Read and check every file. False (and the refusal answered) when one is refused."""
        s = self.s
        try:
            self.files, self.total, self.sources = read_review_files(self.entries, s.folder(),
                                                                     timeout=s.media_timeout)
        except PathRefused as exc:
            self.done.set()
            with s.state_lock:
                s.asks.pop(self.rid, None)
            if self.stop.is_set():
                return False
            s.log("submit_for_review", "refused: %s, %d files" % (exc.code, len(self.entries)))
            s.result(self.rid, 'Nothing was submitted for review: "%s" %s (%s). Fix that and call '
                               'submit_for_review again.'
                     % (clean(exc.path, PATH_MAX, one_line=True), exc.why or REFUSALS[exc.code], exc.code),
                     is_error=True)
            return False
        c = self.checked
        self.body = dict(self.identity, id=self.id, title=c["title"], ask=c["ask"], revises=c["revises"],
                         files=self.files)
        if len(json.dumps(self.body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > REVIEW_BODY_MAX:
            self.finish("Nothing was submitted for review: the text files and timelines together are too large to "
                        "send (too_large). Submit fewer or smaller files.", "refused: too_large (body)", is_error=True)
            return False
        self.phase = "posting"
        return True

    def need_of(self, answer):
        """The positions the hub asks for, checked: only audio files of this review."""
        need = answer.get("need")
        if need is None:
            return []
        if not isinstance(need, list) or any(type(p) is not int or p not in self.sources for p in need):
            raise ValueError("need names a file that is not audio of this review")
        return list(dict.fromkeys(need))

    def upload_all(self, need):
        """Send every needed file (each tried 3 times). Raises UploadFailed."""
        self.phase = "uploading"
        self.to_send = sum(self.sources[p][3] for p in need)
        self.sent = 0
        done = set()
        while need and not self.stop.is_set():
            pos = need[0]
            if pos in done:
                raise UploadFailed("the Bridge asked for the same file again")
            last = None
            for attempt in range(UPLOAD_RETRIES + 1):
                if self.stop.is_set():
                    return
                try:
                    need = self.s.put_audio(self, pos)
                    break
                except UploadFailed as exc:
                    last = exc
                    if exc.final:
                        raise
                    self._sleep(min(BACKOFF_MIN * (attempt + 1), self.s.backoff_max))
            else:
                raise last
            done.add(pos)
            if need is None:
                need = [p for p in self.need_left if p not in done]
            self.need_left = need
        self.phase = "waiting"

    def _run(self):
        s = self.s
        raw = json.dumps(self.body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        last_contact = time.monotonic()
        backoff = BACKOFF_MIN
        need_post = True
        while not self.stop.is_set():
            if time.monotonic() - last_contact > s.give_up:
                if self.registered and self.phase == "waiting":
                    return self.finish(REVIEW_STOPPED % self.id, "stopped: hub silent")
                if self.registered:
                    s.gone_review(self.id)
                return self.finish(REVIEW_UNREACHABLE, "gave up: no contact")
            try:
                if need_post:
                    answer = s.hub_call("POST", "/hooks/review", raw, min(REVIEW_POST_TIMEOUT, s.http_timeout))
                    if answer.get("state") == "off":
                        return self.finish(REVIEW_STOPPED % self.id if self.phase == "waiting" else REVIEW_UNREACHABLE,
                                           "hub off")
                    if answer.get("id") != self.id or answer.get("state") not in ("uploading", "pending", "answered",
                                                                                   "gone"):
                        raise ValueError("unexpected answer to the review")
                    need = self.need_of(answer) if answer.get("state") in ("uploading", "pending") else []
                    if answer.get("state") == "uploading" and not need:
                        raise ValueError("uploading, but nothing needed")
                    if not self.registered and self.sources:
                        # Sizes only, so a run can show whether held bytes were used again.
                        s.log("submit_for_review", "review %s, audio: %d to upload (%d bytes), %d already held" % (
                            self.id[:8], len(need), sum(self.sources[p][3] for p in need),
                            len(self.sources) - len(need)))
                    self.registered = True
                    need_post = False
                    if self.stop.is_set():  # cancelled while the post was in flight
                        s.gone_review(self.id)
                        return
                    if need:
                        self.need_left = need
                        try:
                            self.upload_all(need)
                        except UploadFailed as exc:
                            s.gone_review(self.id)
                            return self.finish(exc.text or AUDIO_NOT_SENT % exc.why, "not sent: %s" % exc.why)
                        if self.stop.is_set():
                            return
                    self.phase = "waiting"
                    if answer.get("state") in ("uploading", "pending"):
                        last_contact = time.monotonic()  # the wait begins now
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
                if not self.registered and code == 507:
                    return self.finish(AUDIO_STORE_FULL, "refused: store_full")
                if not self.registered and code in (400, 413):
                    return self.finish(REVIEW_REFUSED % _hub_error(exc), "refused: HTTP %d" % code)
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
        own = {f["path"]: f["sha256"] for f in self.files if f.get("kind") != "audio"}
        folder = self.s.folder()

        def sha_now(path):
            return current_sha(path, folder)
        for f in v["files"]:  # what we submitted is the reference, whatever the hub says
            if f["path"] in own:
                f["sha256"] = own[f["path"]]
        text = build_result(self.id, v, sha_now)
        audio = sum(len(f["edits"]) for f in v["files"] if f.get("kind") == "audio")
        return text, "verdict %s, %d edited, %d audio edits" % (
            v["verdict"], sum(1 for f in v["files"] if f["edited"]), audio)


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


# --------------------------------------------------------------------------- attachments (PHASE4 16)

ATTACH_FILES_MAX = 5
ATTACH_CALL_BYTES = 500 * 1024 * 1024
ATTACH_FILE_BYTES = 100 * 1024 * 1024       # the hub's limit for one file
ATTACH_IDLE = 30.0                          # no byte for this long: the download has stalled
ATTACH_RESUMES = 2                          # a cut download is resumed with Range, at most twice
INBOX = ".bridge-inbox"
PART_PREFIX = ".part-"
PART_STALE = 3600
SAFE_NAME_MAX = 120
SAFE_NAME_BYTES = 200                       # UTF-8 bytes, with room for the time prefix under 255
ATTACH_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
TYPE_RE = re.compile(r"[A-Za-z0-9!#$&^_.+-]{1,60}/[A-Za-z0-9!#$&^_.+-]{1,60}")
_DEVICES = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"} | {"COM%d" % i for i in range(1, 10)} | \
    {"LPT%d" % i for i in range(1, 10)} | {"COM\u00b9", "COM\u00b2", "COM\u00b3", "LPT\u00b9", "LPT\u00b2", "LPT\u00b3"}
_RESERVED = set('<>:"|?*/\\')

NO_SESSION = ("This session has no Bridge session id or project folder (CLAUDE_CODE_SESSION_ID, "
              "CLAUDE_PROJECT_DIR), so nothing could be fetched or saved.")
NOTHING_ATTACHED = "Nothing has been attached for this session."
ATTACHED_BY = "These files were attached by Joe on the Bridge."


def safe_name(name) -> str:
    """The attachment's name made safe for any file system: last path component only; control,
    bidi and reserved characters replaced by _; no leading dot or space, no trailing dot or space;
    a Windows device name prefixed with _; at most 120 characters (and 200 UTF-8 bytes) keeping the
    extension; empty becomes "file"."""
    if not isinstance(name, str):
        name = ""
    name = re.split(r"[/\\]", name)[-1]
    out = []
    for ch in name:
        o = ord(ch)
        if ch in "[]":  # no bracketed text that could pass for one of the Bridge's own lines
            out.append("(" if ch == "[" else ")")
            continue
        out.append("_" if ch in _RESERVED or o < 0x20 or 0x7F <= o <= 0x9F or o in _BIDI else ch)
    name = "".join(out).lstrip(". ").rstrip(". ")
    if not name:
        name = "file"
    stem, dot, ext = name.rpartition(".")
    if not dot or not stem or len(ext) > 16 or " " in ext:
        stem, ext = name, ""
    else:
        ext = "." + ext
    base = stem.split(".")[0].rstrip(" ").upper()
    if base in _DEVICES:
        stem = "_" + stem
    stem = stem[:max(1, SAFE_NAME_MAX - len(ext))]
    while len((stem + ext).encode("utf-8")) > SAFE_NAME_BYTES and len(stem) > 1:
        stem = stem[:-1]
    return (stem.rstrip(". ") or "file") + ext


IMAGE_EXTS = {"image/png": (".png",), "image/jpeg": (".jpg", ".jpeg"), "image/gif": (".gif",),
              "image/webp": (".webp",)}


def image_name(safe: str, type_) -> str:
    """For an image (the hub sniffed its type): make sure the extension fits the type, so Read opens it
    as an image; `photo.txt` with image/jpeg becomes `photo.txt.jpg`. Other types: unchanged."""
    exts = IMAGE_EXTS.get(type_.lower() if isinstance(type_, str) else "")
    if not exts or safe.lower().endswith(exts):
        return safe
    return safe + exts[0]


def size_words(n: int) -> str:
    if n < 1000:
        return "%d byte%s" % (n, "" if n == 1 else "s")
    for unit, k in (("GB", 10 ** 9), ("MB", 10 ** 6), ("KB", 10 ** 3)):
        if n >= k:
            v = n / float(k)
            return ("%.1f %s" % (v, unit)) if v < 10 else ("%d %s" % (round(v), unit))
    return "%d bytes" % n


def inside(child: str, parent: str) -> bool:
    c, p = os.path.normcase(child), os.path.normcase(parent).rstrip(os.sep)
    return c.startswith(p + os.sep)


class InboxRefused(Exception):
    pass


def open_inbox(project: str) -> str:
    """The real path of <project>/.bridge-inbox, made if missing with a .gitignore of `*`.

    Refused when the project is not a folder, or .bridge-inbox is a link, is not a folder, or does not
    resolve inside the project."""
    if not project or not os.path.isabs(project):
        raise InboxRefused("the project folder is not known")
    root = os.path.realpath(project)
    if not os.path.isdir(root):
        raise InboxRefused("the project folder does not exist")
    inbox = os.path.join(root, INBOX)
    if os.path.lexists(inbox):
        if os.path.islink(inbox) or not os.path.isdir(inbox):
            raise InboxRefused("%s in the project is a link or not a folder; it was left alone" % INBOX)
    else:
        os.mkdir(inbox)
    real = os.path.realpath(inbox)
    if not inside(real, root) or os.path.normcase(real) != os.path.normcase(os.path.join(root, INBOX)):
        raise InboxRefused("%s does not resolve inside the project; it was left alone" % INBOX)
    gi = os.path.join(real, ".gitignore")
    if not os.path.lexists(gi):
        try:
            fd = os.open(gi, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o644)
            with os.fdopen(fd, "wb") as fh:
                fh.write(b"*\n")
        except FileExistsError:
            pass
    return real


def sweep_parts(inbox: str, now=None) -> int:
    """Remove .part-* files older than an hour (left by a download that was killed). Returns how many."""
    now = now or time.time()
    n = 0
    try:
        names = os.listdir(inbox)
    except OSError:
        return 0
    for nm in names:
        if not nm.startswith(PART_PREFIX):
            continue
        p = os.path.join(inbox, nm)
        try:
            st = os.lstat(p)
            if stat.S_ISREG(st.st_mode) and now - st.st_mtime > PART_STALE:
                os.unlink(p)
                n += 1
        except OSError:
            pass
    return n


def place_name(inbox: str, safe: str, stamp: str) -> str:
    """`<stamp>-<safe>`, or with -2, -3 … before the extension when that name is taken."""
    stem, dot, ext = safe.rpartition(".")
    if not dot or not stem:
        stem, ext = safe, ""
    else:
        ext = "." + ext
    for k in range(1, 1000):
        name = "%s-%s%s%s" % (stamp, stem, "" if k == 1 else "-%d" % k, ext)
        if not os.path.lexists(os.path.join(inbox, name)):
            return name
    raise OSError("no free name")


def move_into_place(tmp: str, inbox: str, safe: str, stamp: str) -> str:
    """Rename tmp to a free name without ever replacing a file. Returns the name."""
    for _ in range(20):
        name = place_name(inbox, safe, stamp)
        dest = os.path.join(inbox, name)
        try:
            if os.name == "nt":
                os.rename(tmp, dest)  # fails if dest exists
            else:
                try:
                    os.link(tmp, dest)  # fails if dest exists
                    os.unlink(tmp)
                except (AttributeError, NotImplementedError, PermissionError):
                    if os.path.lexists(dest):
                        continue
                    os.rename(tmp, dest)
            return name
        except FileExistsError:
            continue
    raise OSError("no free name")


class AttachFailed(Exception):
    def __init__(self, why):
        super().__init__(why)
        self.why = why


class AttachJob:
    """One get_attachments call: lists, downloads, checks, saves. Cancellable (it sits in Server.asks)."""

    def __init__(self, server, rid, again, token):
        self.s = server
        self.rid = rid
        self.again = again
        self.token = token if isinstance(token, (str, int)) and not isinstance(token, bool) else None
        self.started = self.last_progress = time.monotonic()
        self.progress = 0
        self.done = threading.Event()
        self.stop = threading.Event()
        self.closing = False
        self.got = self.want = 0
        self.thread = threading.Thread(target=self.run, daemon=True)

    def progress_message(self, mins):
        return "Receiving attachments from the Bridge (%d of %d MB)" % (self.got // 10 ** 6, max(1, self.want // 10 ** 6))

    def cancel(self):
        self.stop.set()

    def say_gone(self, why):
        self.stop.set()
        self.s.log("get_attachments", "stopped: %s" % why.replace("gone: ", ""))

    def run(self):
        try:
            text, outcome, err = self.work()
        except BaseException as exc:  # noqa: BLE001
            text, outcome, err = ("Receiving the attachments failed (%s). Nothing more is known." % type(exc).__name__,
                                  "error %s" % type(exc).__name__, True)
        finally:
            self.done.set()
            with self.s.state_lock:
                self.s.asks.pop(self.rid, None)
        if self.stop.is_set():
            self.s.log("get_attachments", "cancelled")
            return
        self.s.log("get_attachments", outcome)
        self.s.result(self.rid, text, is_error=err)

    def work(self):
        s = self.s
        sid = s.env.get("CLAUDE_CODE_SESSION_ID") or ""
        project = s.env.get("CLAUDE_PROJECT_DIR") or ""
        if not sid or not project or _has_controls(sid) or len(sid) > ID_MAX:
            return NO_SESSION, "refused: no session id or project", True
        try:
            listing = s.hub_call("GET", "/hooks/attachments?session_id=%s" % quote(sid, safe=""), None,
                                 REPORT_TIMEOUT)
        except urllib.error.HTTPError as exc:
            return _attach_http_words(exc.code), "list HTTP %d" % exc.code, True
        except Exception as exc:  # noqa: BLE001
            return ("The Bridge could not be reached (%s), so nothing was fetched. Try again in a moment."
                    % type(exc).__name__, "unreachable", True)
        if listing.get("state") == "off":
            return "The Bridge is not taking attachments now (sign-in mode is off). Nothing was fetched.", \
                "hub off", True
        items = listing.get("attachments")
        if not isinstance(items, list):
            return "The Bridge's answer about attachments was malformed. Nothing was fetched.", "malformed list", True
        if not items:
            return NOTHING_ATTACHED, "nothing attached", False
        lines, picked, skipped, budget = [], [], [], 0
        for it in items:
            good = (isinstance(it, dict) and isinstance(it.get("id"), str) and ATTACH_ID_RE.fullmatch(it["id"])
                    and type(it.get("size")) is int and 0 <= it["size"] <= ATTACH_FILE_BYTES
                    and isinstance(it.get("sha256"), str) and SHA_RE.fullmatch(it["sha256"]))
            if not good:
                lines.append("Not saved: an attachment the Bridge described badly was skipped.")
                continue
            if it.get("fetched_at") and not self.again:
                continue
            if len(picked) >= ATTACH_FILES_MAX or budget + it["size"] > ATTACH_CALL_BYTES:
                skipped.append(it)
                continue
            picked.append(it)
            budget += it["size"]
        if not picked and not lines:
            n = sum(1 for it in items if isinstance(it, dict) and it.get("fetched_at"))
            return ("Nothing new has been attached for this session; %d attachment%s already fetched (call "
                    "get_attachments with again: true to fetch %s again)." % (n, "" if n == 1 else "s were",
                                                                            "it" if n == 1 else "them"),
                    "nothing new", False)
        try:
            inbox = open_inbox(project)
        except (InboxRefused, OSError) as exc:
            why = str(exc) if isinstance(exc, InboxRefused) else "it could not be made (%s)" % type(exc).__name__
            return "Nothing was saved: %s." % why, "refused: inbox", True
        sweep_parts(inbox)
        self.want = budget
        saved_ids, failed_ids, total = [], [], 0
        stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
        for it in picked:
            if self.stop.is_set():
                break
            try:
                name = self.fetch(it, inbox, sid, stamp)
            except AttachFailed as exc:
                failed_ids.append(it["id"][:8])
                lines.append("Not saved: attachment %s (%s)." % (it["id"][:8], exc.why))
                continue
            saved_ids.append(it["id"][:8])
            total += it["size"]
            kind = it.get("type") if isinstance(it.get("type"), str) and TYPE_RE.fullmatch(it.get("type")) \
                else "unknown type"
            line = "Saved %s/%s (%s, %s)" % (INBOX, name, kind, size_words(it["size"]))
            if it.get("image") is True:
                line += " Open it with Read to see it."
            lines.append(line)
        for it in skipped:
            lines.append("Not fetched now: attachment %s (over the limit of %d files or 500 MB a call; call "
                         "get_attachments again for it)." % (it["id"][:8], ATTACH_FILES_MAX))
        lines.append(ATTACHED_BY)
        outcome = "saved %d, failed %d, left %d, %d bytes, ids %s%s" % (
            len(saved_ids), len(failed_ids), len(skipped), total, " ".join(saved_ids) or "-",
            (" failed " + " ".join(failed_ids)) if failed_ids else "")
        return "\n".join(lines), outcome, not saved_ids

    def fetch(self, it, inbox, sid, stamp):
        """Download one attachment to .part-<id8> in the inbox, check it, rename it into place, tell the hub."""
        aid, size, sha = it["id"], it["size"], it["sha256"]
        tmp = os.path.join(inbox, PART_PREFIX + aid[:8])
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        try:
            try:
                fd = os.open(tmp, flags, 0o600)
            except FileExistsError:
                os.unlink(tmp)
                fd = os.open(tmp, flags, 0o600)
        except OSError as exc:
            raise AttachFailed("it could not be written: %s" % type(exc).__name__)
        h = hashlib.sha256()
        ok = False
        try:
            with os.fdopen(fd, "wb") as out:
                got = 0
                for attempt in range(ATTACH_RESUMES + 1):
                    try:
                        got = self.stream(aid, sid, got, size, out, h)
                        break
                    except _Cut:
                        got = out.tell()  # resume from what was written
                        if attempt == ATTACH_RESUMES:
                            raise AttachFailed("the download was cut off and could not be resumed")
                if got != size:
                    raise AttachFailed("its size did not match what the Bridge said")
            if h.hexdigest() != sha:
                raise AttachFailed("its contents did not match the Bridge's checksum")
            try:
                safe = safe_name(it.get("name"))
                if it.get("image") is True:
                    safe = image_name(safe, it.get("type"))
                name = move_into_place(tmp, inbox, safe, stamp)
            except OSError as exc:
                raise AttachFailed("it could not be saved: %s" % type(exc).__name__)
            ok = True
        finally:
            if not ok:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        try:
            self.s.hub_call("POST", "/hooks/attachments/%s/fetched" % aid,
                            json.dumps({"session_id": sid}).encode("utf-8"), REPORT_TIMEOUT)
        except Exception:  # noqa: BLE001
            pass  # saved; the hub's "received" mark is only for the screen
        return name

    def stream(self, aid, sid, start, size, out, h):
        """GET the bytes from `start` (Range when > 0) into out; returns the count so far. Raises _Cut for a
        connection that ended early, AttachFailed for anything final. The socket times out only when idle."""
        if self.stop.is_set():
            raise AttachFailed("cancelled")
        hub = self.s.hub
        u = urlsplit(hub.base)
        path = (u.path.rstrip("/") or "") + "/hooks/attachments/%s/content?session_id=%s" % (aid, quote(sid, safe=""))
        idle = self.s.attach_idle
        if u.scheme == "https":
            conn = http.client.HTTPSConnection(u.hostname, u.port, timeout=idle, context=ssl.create_default_context())
        else:  # http only for localhost / 127.0.0.1 (the decide hook's URL rules)
            conn = http.client.HTTPConnection(u.hostname, u.port, timeout=idle)
        got = start
        try:
            try:
                conn.putrequest("GET", path, skip_accept_encoding=True)
                for k, v in hub.headers.items():
                    conn.putheader(k, v)
                if start:
                    conn.putheader("Range", "bytes=%d-" % start)
                conn.endheaders()
                resp = conn.getresponse()
            except (OSError, http.client.HTTPException) as exc:
                if start:
                    raise _Cut()
                raise AttachFailed("the Bridge could not be reached (%s)" % type(exc).__name__)
            if resp.status == 404:
                raise AttachFailed("the Bridge no longer has it for this session")
            if resp.status in (401, 403):
                raise AttachFailed("the Bridge refused this host's token (HTTP %d)" % resp.status)
            if start and resp.status != 206:
                raise AttachFailed("the Bridge could not resume the download (HTTP %d)" % resp.status)
            if not start and resp.status != 200:
                raise AttachFailed("the Bridge answered HTTP %d" % resp.status)
            if start:
                m = re.match(r"bytes (\d+)-", resp.getheader("Content-Range") or "")
                if not m or int(m.group(1)) != start:
                    raise AttachFailed("the Bridge resumed at the wrong place")
            while True:
                if self.stop.is_set():
                    raise AttachFailed("cancelled")
                try:
                    want = min(PIECE, size + 1 - got)
                    b = resp.read1(want) if hasattr(resp, "read1") else resp.read(want)
                except socket_timeout():
                    raise AttachFailed("the download stalled (no data for %d s)" % int(idle))
                except (OSError, http.client.HTTPException):
                    raise _Cut()
                if not b:
                    break
                got += len(b)
                self.got += len(b)
                if got > size:
                    raise AttachFailed("its size did not match what the Bridge said")
                h.update(b)
                out.write(b)
            if got < size:
                raise _Cut()
            return got
        finally:
            conn.close()


class _Cut(Exception):
    pass


def socket_timeout():
    import socket
    return (socket.timeout, TimeoutError)


def _attach_http_words(code):
    if code == 404:
        return "The Bridge does not know attachments for this session (HTTP 404). Nothing was fetched."
    if code in (401, 403):
        return "The Bridge refused this host's token (HTTP %d). Nothing was fetched." % code
    return "The Bridge answered with an error (HTTP %d). Nothing was fetched." % code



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
