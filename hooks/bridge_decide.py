#!/usr/bin/env python3
"""Claude Code PermissionRequest hook: let a person decide on the Bridge (docs/PHASE2.md, 2.1).

bridge_hooks.py copies this file next to bridge_post.py and registers it on
PermissionRequest only when this host opted in (~/.config/bridge/hooks.json,
"decisions": true). It sends the request to the hub, waits for a person to
decide on a card, checks that decision against this host's own rules and
prints the hook answer.

Fail to the terminal: in every other case (decisions off, config missing or
invalid, hub down, slow, refusing or wrong, a malformed or invalid answer, the
request answered at the terminal, a signal, anything unexpected) it prints
NOTHING and exits 0, which leaves Claude Code's own dialog in charge. Nothing
but one valid hook answer is ever written to stdout. The exit code is always 0.

What the hub can influence is deliberately small: allow or deny, a deny
message, an index into the list of session rules this hook itself offered, and
the answers to an AskUserQuestion. `updatedPermissions` and `updatedInput` are
built only from this hook's own input.

    bridge_decide.py --host NAME (--token-file PATH | --token T) [--config PATH]

One line per request goes to decide.log beside this file (time, tool, outcome);
never tool input, answers, messages or the token.

Stdlib only; Python 3.9+; Linux, macOS and Windows.
"""
from __future__ import annotations

import copy
import json
import os
import re
import signal
import ssl
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

LABEL_VAR = "BRIDGE_LABEL"
LOG_NAME = "decide.log"
LOG_MAX = 64 * 1024

CONFIG_KEYS = {"decisions": bool, "session_rules": bool, "decide_url": str, "decide_timeout_s": int,
               "tools": bool}  # "tools": the MCP server, bridge_mcp.py (PHASE2.md 8.1)
CONFIG_MAX_BYTES = 64 * 1024
TIMEOUT_MIN, TIMEOUT_MAX, TIMEOUT_DEFAULT = 60, 86400, 43200

INPUT_MAX_BYTES = 16 * 1024 * 1024     # stdin larger than this: no decision
BODY_MAX_BYTES = 256 * 1024            # request body cap (contract 3.2)
ANSWER_MAX_BYTES = 1024 * 1024         # hub answer larger than this: malformed
DISPLAY_MAX = 8000                     # strings in tool_input are cut to this for display
SUGGESTION_TEXT_MAX = 2000             # a longer rule is not offered (it could not be spelled out on its button)
SUGGESTIONS_MAX = 8                    # at most this many are offered, the first eligible ones
DENY_MAX = 1000
FREE_TEXT_MAX = 2000
DEFAULT_DENY = "Denied from the Bridge."

HTTP_TIMEOUT = 65.0     # the hub holds each call up to 50 s
RETRY_DELAY = 2.0
RETRIES = 3             # consecutive poll failures retried before giving up
GONE_TIMEOUT = 1.0
DEADLINE_MARGIN = 5.0   # stop this long before Claude Code's own time-out

ID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
REASON_RE = re.compile(r"[a-z0-9_]{1,40}")
FLAGS = ("--host", "--token", "--token-file", "--config", "--http-timeout", "--retry-delay")

# Keys a hub decision may carry. These three are never accepted from the hub:
# a decision that contains any of them is treated as invalid (no decision).
DECISION_KEYS = ("behavior", "always", "answers", "message")
FORBIDDEN_DECISION_KEYS = ("updatedInput", "updatedPermissions", "interrupt")


class NoDecision(Exception):
    """Leave the decision to the terminal. The message is the log reason (never data)."""

    def __init__(self, outcome: str):
        super().__init__(outcome)
        self.outcome = outcome


class Invalid(Exception):
    """The hub's decision breaks this host's rules (3.3)."""


class Signalled(BaseException):
    def __init__(self, name: str):
        super().__init__(name)
        self.name = name


# --------------------------------------------------------------------------- small helpers

def default_config_path() -> Path:
    return Path.home() / ".config" / "bridge" / "hooks.json"


def _no_dup_pairs(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError("duplicate key")
        out[k] = v
    return out


def strict_json(data: bytes):
    """Parse JSON; duplicate keys (which parsers resolve differently) are an error."""
    return json.loads(data.decode("utf-8-sig"), object_pairs_hook=_no_dup_pairs)


_BIDI = set(range(0x202A, 0x202F)) | set(range(0x2066, 0x206A)) | {0x2028, 0x2029, 0x200E, 0x200F}


def strip_controls(text: str) -> str:
    """Remove control characters (Cc), line/paragraph separators and bidi controls."""
    return "".join(ch for ch in text if unicodedata.category(ch) != "Cc" and ord(ch) not in _BIDI)


def safe_tool_name(name) -> str:
    if not isinstance(name, str):
        return "?"
    return re.sub(r"[^A-Za-z0-9_.:-]", "?", name)[:80] or "?"


def log_line(log_path: str, tool, outcome: str) -> None:
    """Append one line (time, tool name, outcome), keeping the log under LOG_MAX."""
    try:
        line = "%s %s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), safe_tool_name(tool),
                                re.sub(r"[\x00-\x1f\x7f]", " ", outcome)[:300])
        if os.path.exists(log_path) and os.path.getsize(log_path) > LOG_MAX:
            with open(log_path, "rb") as fh:
                fh.seek(-LOG_MAX // 2, os.SEEK_END)
                tail = fh.read()
            tail = tail[tail.find(b"\n") + 1:]
            with open(log_path, "wb") as fh:
                fh.write(tail)
        with open(log_path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(line)
    except Exception:
        pass


def parse_args(argv):
    opts = {}
    it = iter(argv)
    for arg in it:
        if arg in FLAGS:
            opts[arg] = next(it, "")
    return opts


# --------------------------------------------------------------------------- config

def validate_decide_url(url) -> str:
    """Return the URL without a trailing slash, or raise ValueError.

    https:// with a host name, or http:// for localhost / 127.0.0.1 only.
    No user:password@, query or fragment."""
    if not isinstance(url, str) or not url or len(url) > 2000 or re.search(r"[\s\x00-\x1f\x7f]", url):
        raise ValueError("decide_url is not a URL")
    parts = urlsplit(url)
    host = parts.hostname
    parts.port  # raises ValueError when malformed
    if not host or parts.username is not None or parts.password is not None or parts.query or parts.fragment:
        raise ValueError("decide_url must be a plain URL with a host")
    if parts.scheme == "https":
        pass
    elif parts.scheme == "http":
        if host not in ("localhost", "127.0.0.1"):
            raise ValueError("decide_url must be https:// (http:// only for localhost or 127.0.0.1)")
    else:
        raise ValueError("decide_url must be https://")
    return url.rstrip("/")


def parse_config(raw: bytes) -> dict:
    """Validate hooks.json. Raises ValueError (the file is invalid, which means off)."""
    if len(raw) > CONFIG_MAX_BYTES:
        raise ValueError("too large")
    data = strict_json(raw)
    if not isinstance(data, dict):
        raise ValueError("not an object")
    for key, value in data.items():
        if key not in CONFIG_KEYS:
            raise ValueError("unknown key")
        want = CONFIG_KEYS[key]
        if type(value) is not want:  # bool is not int here, and int is not bool
            raise ValueError("wrong type for %s" % key)
    cfg = {
        "decisions": data.get("decisions", False),
        "session_rules": data.get("session_rules", False),
        "decide_url": None,
        "decide_timeout_s": data.get("decide_timeout_s", TIMEOUT_DEFAULT),
        "tools": data.get("tools", False),
    }
    if not TIMEOUT_MIN <= cfg["decide_timeout_s"] <= TIMEOUT_MAX:
        raise ValueError("decide_timeout_s out of range")
    if "decide_url" in data:
        cfg["decide_url"] = validate_decide_url(data["decide_url"])
    if (cfg["decisions"] or cfg["tools"]) and not cfg["decide_url"]:
        raise ValueError("decisions or tools on without decide_url")
    return cfg


def load_config(path) -> dict:
    with open(path, "rb") as fh:
        raw = fh.read(CONFIG_MAX_BYTES + 1)
    return parse_config(raw)


# --------------------------------------------------------------------------- the request

def truncate_strings(value):
    """Cut every string value longer than DISPLAY_MAX, at any depth (display only)."""
    if isinstance(value, str):
        if len(value) > DISPLAY_MAX:
            return value[:DISPLAY_MAX] + "\u2026[+%d characters]" % (len(value) - DISPLAY_MAX)
        return value
    if isinstance(value, dict):
        return {k: truncate_strings(v) for k, v in value.items()}
    if isinstance(value, list):
        return [truncate_strings(v) for v in value]
    return value


def eligible_suggestion(entry):
    """(kind, text, session_entry) for an entry this hook would apply, else None.

    Only `addRules` with behaviour `allow`, and `addDirectories`, each with
    exactly the keys Claude Code uses. The entry applied is rebuilt from those
    keys with destination "session"."""
    if not isinstance(entry, dict):
        return None
    kind = entry.get("type")
    if kind == "addRules":
        if set(entry) - {"type", "rules", "behavior", "destination"} or entry.get("behavior") != "allow":
            return None
        rules = entry.get("rules")
        if not isinstance(rules, list) or not rules:
            return None
        clean, texts = [], []
        for rule in rules:
            if not isinstance(rule, dict) or set(rule) - {"toolName", "ruleContent"}:
                return None
            name, content = rule.get("toolName"), rule.get("ruleContent")
            if not isinstance(name, str) or not name or strip_controls(name) != name:
                return None
            if content is None:
                clean.append({"toolName": name})
                texts.append(name)
            elif isinstance(content, str) and content and strip_controls(content) == content:
                clean.append({"toolName": name, "ruleContent": content})
                texts.append("%s(%s)" % (name, content))
            else:
                return None
        session = {"type": "addRules", "rules": clean, "behavior": "allow", "destination": "session"}
        text, label = ", ".join(texts), "rule"
    elif kind == "addDirectories":
        if set(entry) - {"type", "directories", "destination"}:
            return None
        dirs = entry.get("directories")
        if not isinstance(dirs, list) or not dirs:
            return None
        if not all(isinstance(d, str) and d and strip_controls(d) == d for d in dirs):
            return None
        session = {"type": "addDirectories", "directories": list(dirs), "destination": "session"}
        text, label = ", ".join(dirs), "directory"
    else:  # setMode, replaceRules, removeRules, removeDirectories, anything else
        return None
    if len(text) > SUGGESTION_TEXT_MAX:  # a rule is spelled out in full on its button, or not offered
        return None
    return label, text, session


def offered_suggestions(permission_suggestions):
    """[(kind, text, session_entry)] in the order Claude Code gave them."""
    if not isinstance(permission_suggestions, list):
        return []
    out = []
    for entry in permission_suggestions:
        e = eligible_suggestion(entry)
        if e and len(out) < SUGGESTIONS_MAX:
            out.append(e)
    return out


def read_input(stream) -> dict:
    raw = stream.read(INPUT_MAX_BYTES + 1)
    if len(raw) > INPUT_MAX_BYTES:
        raise NoDecision("refused: input too large")
    try:
        data = strict_json(raw)
    except Exception:
        raise NoDecision("refused: input is not JSON")
    if not isinstance(data, dict):
        raise NoDecision("refused: input is not an object")
    return data


def check_input(data: dict) -> None:
    for key in ("session_id", "tool_name"):
        if not isinstance(data.get(key), str) or not data.get(key):
            raise NoDecision("refused: input has no %s" % key)
    if not isinstance(data.get("tool_input"), dict):
        raise NoDecision("refused: input has no tool_input object")
    for key in ("cwd", "permission_mode", "agent_id", "agent_type"):
        if data.get(key) is not None and not isinstance(data.get(key), str):
            raise NoDecision("refused: input %s is not a string" % key)


def build_body(data: dict, offered, cfg) -> bytes:
    body = {
        "v": 1,
        "session_id": data["session_id"],
        "cwd": data.get("cwd") or "",
        "permission_mode": data.get("permission_mode") or "",
        "agent_id": data.get("agent_id"),
        "agent_type": data.get("agent_type"),
        "tool_name": data["tool_name"],
        "tool_input": truncate_strings(data["tool_input"]),
        "suggestions": [{"kind": k, "text": t} for k, t, _ in offered],
        "can_always": bool(cfg["session_rules"] and offered),
    }
    raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > BODY_MAX_BYTES:
        raise NoDecision("refused: request larger than 256 KB")
    return raw


# --------------------------------------------------------------------------- the decision (3.3)

def _questions(tool_input):
    qs = tool_input.get("questions")
    if not isinstance(qs, list) or not qs:
        raise Invalid("tool_input has no questions")
    out = []
    for q in qs:
        if not isinstance(q, dict) or not isinstance(q.get("question"), str) or not q["question"]:
            raise Invalid("a question has no text")
        opts = q.get("options")
        if not isinstance(opts, list):
            raise Invalid("a question has no options")
        labels = [o.get("label") for o in opts if isinstance(o, dict) and isinstance(o.get("label"), str)]
        multi = q.get("multiSelect") is True
        out.append((q["question"], labels, multi))
    if len({t for t, _, _ in out}) != len(out):
        raise Invalid("two questions with the same text")
    return out


def check_answer(value, labels, multi) -> str:
    if not isinstance(value, str):
        raise Invalid("an answer is not a string")
    if value in labels:
        return value
    if multi:
        parts = value.split(", ")
        if len(parts) > 1 and all(p in labels for p in parts) and len(set(parts)) == len(parts):
            return value
    # Free text the person typed.
    if len(value) > FREE_TEXT_MAX:
        raise Invalid("a free-text answer is longer than %d characters" % FREE_TEXT_MAX)
    cleaned = strip_controls(value).strip()
    if not cleaned:
        raise Invalid("an answer is empty")
    return cleaned


def decide(decision, data: dict, offered, cfg) -> dict:
    """Turn the hub's decision into the hook's `decision` object, or raise Invalid."""
    if not isinstance(decision, dict):
        raise Invalid("decision is not an object")
    for key in FORBIDDEN_DECISION_KEYS:
        if key in decision:
            raise Invalid("decision carries %s" % key)
    # Any other unknown key is dropped.
    behavior = decision.get("behavior")
    always = decision.get("always")
    answers = decision.get("answers")
    message = decision.get("message")
    tool = data["tool_name"]
    is_question = tool == "AskUserQuestion"

    if behavior == "deny":
        if always is not None:
            raise Invalid("always with deny")
        if answers is not None:
            raise Invalid("answers with deny")
        if message is None:
            message = ""
        if not isinstance(message, str):
            raise Invalid("message is not a string")
        message = strip_controls(message).strip()[:DENY_MAX].strip()
        return {"behavior": "deny", "message": message or DEFAULT_DENY}

    if behavior != "allow":
        raise Invalid("behavior is not allow or deny")
    if message is not None and message != "":
        raise Invalid("message with allow")

    if is_question:
        if always is not None:
            raise Invalid("always for a question")
        if not isinstance(answers, dict):
            raise Invalid("question allowed without answers")
        qs = _questions(data["tool_input"])
        if set(answers) != {t for t, _, _ in qs}:
            raise Invalid("answers do not match the questions one to one")
        clean = {t: check_answer(answers[t], labels, multi) for t, labels, multi in qs}
        updated = copy.deepcopy(data["tool_input"])
        updated["answers"] = clean
        return {"behavior": "allow", "updatedInput": updated}

    if answers is not None:
        raise Invalid("answers for a tool that is not AskUserQuestion")
    if always is None:
        return {"behavior": "allow"}
    if type(always) is not int:
        raise Invalid("always is not an integer")
    if not cfg["session_rules"]:
        raise Invalid("always while session rules are off")
    if not 0 <= always < len(offered):
        raise Invalid("always is not an index this hook offered")
    return {"behavior": "allow", "updatedPermissions": [copy.deepcopy(offered[always][2])]}


def outcome_of(result: dict) -> str:
    if result["behavior"] == "deny":
        return "bridge-denied"
    if "updatedInput" in result:
        return "bridge-answered"
    if "updatedPermissions" in result:
        return "bridge-allowed-always"
    return "bridge-allowed"


# --------------------------------------------------------------------------- HTTP

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: a 3xx surfaces as an HTTPError."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def build_opener():
    ctx = ssl.create_default_context()  # certificate and host name verification stay on
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect(),
                                       urllib.request.HTTPSHandler(context=ctx))


class Hub:
    def __init__(self, base: str, host: str, token: str, label: str, http_timeout: float, opener=None):
        self.base, self.http_timeout = base, http_timeout
        self.headers = {"Authorization": "Bearer " + token, "X-Bridge-Host": host, "X-Bridge-Label": label}
        self.opener = opener or build_opener()

    def call(self, method: str, path: str, body=None, timeout=None):
        headers = dict(self.headers)
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)
        with self.opener.open(req, timeout=timeout or self.http_timeout) as resp:
            if resp.status != 200:
                raise urllib.error.HTTPError(req.full_url, resp.status, "unexpected status", resp.headers, None)
            raw = resp.read(ANSWER_MAX_BYTES + 1)
        if len(raw) > ANSWER_MAX_BYTES:
            raise ValueError("answer too large")
        answer = strict_json(raw)
        if not isinstance(answer, dict) or not isinstance(answer.get("state"), str):
            raise ValueError("answer has no state")
        return answer

    def gone(self, rid: str) -> None:
        try:
            req = urllib.request.Request(self.base + "/hooks/decide/%s/gone" % rid, data=b"", method="POST",
                                         headers=dict(self.headers))
            with self.opener.open(req, timeout=GONE_TIMEOUT) as resp:
                resp.read(1024)
        except BaseException:
            pass


def _fatal_http(exc) -> bool:
    """A 4xx (other than 408/429) or a redirect will not get better by retrying."""
    return isinstance(exc, urllib.error.HTTPError) and (300 <= exc.code < 500) and exc.code not in (408, 429)


def reason_of(exc) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        return "HTTP %d" % exc.code
    return type(exc).__name__


# --------------------------------------------------------------------------- main flow

class Run:
    def __init__(self):
        self.hub = None
        self.rid = None
        self.tool = None
        self.done = False


def _install_signals(state: Run):
    def handler(signum, _frame):
        if state.done:
            return
        for name in ("SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"):
            if hasattr(signal, name):
                try:
                    signal.signal(getattr(signal, name), signal.SIG_IGN)
                except Exception:
                    pass
        try:
            name = signal.Signals(signum).name
        except Exception:
            name = "signal %s" % signum
        raise Signalled(name)

    for name in ("SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"):
        if hasattr(signal, name):
            try:
                signal.signal(getattr(signal, name), handler)
            except Exception:
                pass


def _mask_signals(how):
    """Block (for the final write) or unblock (at start) the signals we handle, on POSIX."""
    if hasattr(signal, "pthread_sigmask"):
        sigs = {getattr(signal, n) for n in ("SIGTERM", "SIGINT", "SIGHUP") if hasattr(signal, n)}
        try:
            signal.pthread_sigmask(how, sigs)
        except Exception:
            pass


def _write_stdout(text: str) -> None:
    raw = text.encode("ascii")
    fd = sys.stdout.fileno() if hasattr(sys.stdout, "fileno") else 1
    while raw:
        n = os.write(fd, raw)
        raw = raw[n:]


def poll_loop(state: Run, first_answer, cfg, sleep, deadline):
    """Follow the hub's answers until decided; return the decision object or raise NoDecision."""
    answer = first_answer
    failures = 0
    while True:
        if answer is not None:
            st = answer.get("state")
            if st == "off":
                raise NoDecision("no-decision: hub says decisions are off")
            rid = answer.get("id")
            if not isinstance(rid, str) or not ID_RE.fullmatch(rid):
                if state.rid is None:
                    raise NoDecision("no-decision: hub answer has no valid id")
                answer, failures = None, failures + 1
                if failures > RETRIES:
                    raise NoDecision("no-decision: malformed answers from the hub")
                sleep(cfg["_retry_delay"])
                continue
            if state.rid is None:
                state.rid = rid
            elif rid != state.rid:
                raise NoDecision("no-decision: hub answered for another request id")
            if st == "decided":
                return answer.get("decision")
            if st == "gone":
                reason = answer.get("reason")
                raise NoDecision("gone: %s" % (reason if isinstance(reason, str) and REASON_RE.fullmatch(reason) else "?"))
            if st == "pending":
                failures = 0
            else:
                answer, failures = None, failures + 1
                if failures > RETRIES:
                    raise NoDecision("no-decision: malformed answers from the hub")
                sleep(cfg["_retry_delay"])
                continue
        if time.monotonic() >= deadline:
            state.hub.gone(state.rid)
            raise NoDecision("no-decision: time-out")
        try:
            answer = state.hub.call("GET", "/hooks/decide/%s" % state.rid)
        except Exception as exc:  # noqa: BLE001
            if _fatal_http(exc):
                raise NoDecision("no-decision: poll %s" % reason_of(exc))
            failures += 1
            if failures > RETRIES:
                raise NoDecision("no-decision: poll failed %d times (%s)" % (failures, reason_of(exc)))
            answer = None
            sleep(cfg["_retry_delay"])


def run(argv, stdin, env, config_path, state: Run, sleep=time.sleep):
    """Return the text to print (one JSON object). Raise NoDecision for anything else."""
    opts = parse_args(argv)
    data = read_input(stdin)
    state.tool = data.get("tool_name")
    if data.get("hook_event_name") != "PermissionRequest":
        raise NoDecision("")  # not ours: no log line
    check_input(data)
    try:
        cfg = load_config(opts.get("--config") or config_path)
    except FileNotFoundError:
        raise NoDecision("refused: no config (decisions off)")
    except Exception:
        raise NoDecision("refused: config invalid (decisions off)")
    if not cfg["decisions"]:
        raise NoDecision("refused: decisions off")
    cfg["_retry_delay"] = RETRY_DELAY
    http_timeout = HTTP_TIMEOUT
    for flag, key in (("--http-timeout", "http"), ("--retry-delay", "retry")):  # for tests; may only shorten
        if opts.get(flag):
            try:
                v = float(opts[flag])
            except ValueError:
                continue
            if key == "http" and 0 < v <= HTTP_TIMEOUT:
                http_timeout = v
            if key == "retry" and 0 <= v <= RETRY_DELAY:
                cfg["_retry_delay"] = v
    host = opts.get("--host") or ""
    if not re.fullmatch(r"[a-z0-9-]{1,32}", host):
        raise NoDecision("refused: no valid --host")
    try:
        if opts.get("--token-file"):
            with open(os.path.expanduser(opts["--token-file"]), encoding="utf-8") as fh:
                token = fh.read(4096).strip()
        else:
            token = (opts.get("--token") or "").strip()
    except Exception:
        raise NoDecision("refused: cannot read the token file")
    if not token or re.search(r"[\s\x00-\x1f\x7f]", token) or len(token) > 1000:
        raise NoDecision("refused: no usable token")
    label = re.sub(r"[\x00-\x1f\x7f]", "", env.get(LABEL_VAR, ""))[:200]

    offered = offered_suggestions(data.get("permission_suggestions"))
    body = build_body(data, offered, cfg)
    deadline = time.monotonic() + max(cfg["decide_timeout_s"] - DEADLINE_MARGIN, 1)
    state.hub = Hub(cfg["decide_url"], host, token, label, http_timeout)
    try:
        first = state.hub.call("POST", "/hooks/decide", body)
    except Exception as exc:  # noqa: BLE001
        raise NoDecision("no-decision: hub refused or unreachable (%s)" % reason_of(exc))
    decision = poll_loop(state, first, cfg, sleep, deadline)
    try:
        result = decide(decision, data, offered, cfg)
    except Invalid as exc:
        raise NoDecision("no-decision: invalid decision (%s)" % exc)
    out = {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": result}}
    return json.dumps(out, ensure_ascii=True, separators=(",", ":")), outcome_of(result)


def main(argv=None, stdin=None, env=None, config_path=None, log_path=None, sleep=time.sleep, write=None) -> int:
    """Always returns 0. Writes at most one JSON object through `write`."""
    state = Run()
    log_path = log_path or os.path.join(os.path.dirname(os.path.abspath(__file__)), LOG_NAME)
    try:
        _install_signals(state)
        if write is None and hasattr(signal, "SIG_UNBLOCK"):
            _mask_signals(signal.SIG_UNBLOCK)  # a blocked SIGTERM inherited from the parent would never reach us
        argv = sys.argv[1:] if argv is None else argv
        env = os.environ if env is None else env
        stdin = stdin if stdin is not None else sys.stdin.buffer
        text, outcome = run(argv, stdin, env, config_path or default_config_path(), state, sleep=sleep)
        if write is None and hasattr(signal, "SIG_BLOCK"):
            _mask_signals(signal.SIG_BLOCK)  # the answer is written whole or not at all; we exit right after
        state.done = True
        (write or _write_stdout)(text)
        log_line(log_path, state.tool, outcome)
    except NoDecision as exc:
        state.done = True
        if exc.outcome:
            log_line(log_path, state.tool, exc.outcome)
    except Signalled as sig:
        state.done = True
        if state.hub is not None and state.rid is not None:
            state.hub.gone(state.rid)
        log_line(log_path, state.tool, "gone: %s" % sig.name)
    except BaseException as exc:  # anything unexpected: class name only, never data
        state.done = True
        log_line(log_path, state.tool, "no-decision: error %s" % type(exc).__name__)
    return 0


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        pass
    try:
        sys.stdout.flush()
    except BaseException:
        pass
    os._exit(0)
