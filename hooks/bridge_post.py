#!/usr/bin/env python3
"""Claude Code command hook: forward the hook input to the Bridge collector.

bridge_hooks.py copies this file to ~/.claude/bridge/ and registers it as a
`type: "command"` hook (Claude Code refuses `type: "http"` hooks to LAN
addresses). It reads the hook's JSON from stdin and POSTs it unchanged to
<url> with the same headers the HTTP hooks used:

    Authorization: Bearer <token>
    X-Bridge-Host: <host>
    X-Bridge-Label: $BRIDGE_LABEL (empty when unset)

As a hook it never prints anything and always exits 0, so it cannot block,
change or add to what Claude Code does. A failure is appended instead to
post.log next to this file (time, event, reason; never the token), kept
under 64 KB. `bridge_hooks.py status` shows the latest lines.

    bridge_post.py --host NAME --url URL (--token-file PATH | --token T) [--timeout S] [--check]

--check sends a BridgePing instead of reading stdin, prints the outcome and
exits 1 on failure: this is what `bridge_hooks.py status` runs.

Stdlib only; Python 3.9+.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

LABEL_VAR = "BRIDGE_LABEL"
PING_EVENT = "BridgePing"
LOG_NAME = "post.log"
LOG_MAX = 64 * 1024
FLAGS = ("--host", "--url", "--token", "--token-file", "--timeout")


def parse(argv):
    opts = {"--timeout": "2"}
    it = iter(argv)
    for arg in it:
        if arg in FLAGS:
            opts[arg] = next(it, "")
        elif arg == "--check":
            opts["--check"] = True
    return opts


def token_of(opts) -> str:
    if opts.get("--token-file"):
        with open(os.path.expanduser(opts["--token-file"]), encoding="utf-8") as fh:
            return fh.read().strip()
    return (opts.get("--token") or "").strip()


def post(opts, body: bytes, env) -> int:
    """POST body; return the HTTP status. Raises on any failure."""
    url, host = opts.get("--url"), opts.get("--host")
    if not url or not host:
        raise ValueError("missing --url or --host")
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token_of(opts),
        "X-Bridge-Host": host,
        "X-Bridge-Label": env.get(LABEL_VAR, ""),
    })
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=float(opts["--timeout"])) as resp:
        resp.read()
        return resp.status


_PANE_RE = re.compile(r"%[0-9]{1,6}")


def tmux_pair(env):
    """(pane, socket) from TMUX_PANE and TMUX, or None unless both are present and valid.

    TMUX is "<socket path>,<server pid>,<session>": the socket is the part before the first comma,
    kept only as an absolute path of at most 255 characters with no control characters."""
    pane, tmux = env.get("TMUX_PANE"), env.get("TMUX")
    if not isinstance(pane, str) or not _PANE_RE.fullmatch(pane) or not isinstance(tmux, str) or "," not in tmux:
        return None
    sock = tmux.split(",", 1)[0]
    if not sock.startswith("/") or len(sock) > 255 or any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F for c in sock):
        return None
    return pane, sock


_SESSION_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_/+-]{0,127}")


def tmux_session(env):
    """The session's name from PSMUX_SESSION, or None.

    psmux (the tmux work-alike on Windows) gives every session its own server, so pane ids repeat:
    three sessions all have a pane %1 (measured on fyre, 17 December 2026). The session's name is
    what tells them apart. Real tmux does not set this variable and does not need it."""
    name = env.get("PSMUX_SESSION")
    return name if isinstance(name, str) and _SESSION_RE.fullmatch(name) else None


def declared_pane(env):
    """(pane, socket, session) declared by the program that hosts the session, or None.

    For a session that runs in a terminal its host can type into but that is not tmux or psmux
    (agent-shell's own Chat session, 4.1). Setting TMUX there would change how Claude Code itself
    behaves, so the host says where the session is with three variables of its own:
    BRIDGE_PANE, BRIDGE_PANE_SOCKET and BRIDGE_PANE_SESSION. All three must be present and pass
    the same rules as the tmux values; real tmux or psmux, when present, always wins."""
    pane, sock, name = env.get("BRIDGE_PANE"), env.get("BRIDGE_PANE_SOCKET"), env.get("BRIDGE_PANE_SESSION")
    if not isinstance(pane, str) or not _PANE_RE.fullmatch(pane):
        return None
    if not isinstance(sock, str) or not sock.startswith("/") or len(sock) > 255 \
            or any(ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F for c in sock):
        return None
    if not isinstance(name, str) or not _SESSION_RE.fullmatch(name):
        return None
    return pane, sock, name


def with_tmux(body: bytes, env) -> bytes:
    """The event with "tmux_pane" and "tmux_socket" (and "tmux_session" under psmux) added at the
    end of the top-level object.

    Spliced into the original bytes, so everything Claude Code sent is unchanged; the body is
    returned as it was when there is no valid pair, it is not a JSON object, or it has the keys."""
    pair = tmux_pair(env)
    declared = None if pair else declared_pane(env)
    if declared:
        pair = declared[:2]
    if not pair:
        return body
    try:
        obj = json.loads(body.decode("utf-8"))
    except Exception:
        return body
    if not isinstance(obj, dict) or "tmux_pane" in obj or "tmux_socket" in obj or "tmux_session" in obj:
        return body
    head = body.rstrip()
    if not head.endswith(b"}"):
        return body
    head = head[:-1]
    sep = b"," if obj else b""
    name = declared[2] if declared else tmux_session(env)
    session = ',"tmux_session":%s' % json.dumps(name) if name else ""
    extra = '"tmux_pane":%s,"tmux_socket":%s%s}' % (json.dumps(pair[0]), json.dumps(pair[1]), session)
    return head + sep + extra.encode("utf-8")


def reason_of(exc: BaseException) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        hint = {401: " (token does not match what the hub has for this host)",
                403: " (this token belongs to a different host name than --host)",
                400: " (hub rejected the event; for a BridgePing: hub older than this script?)"}
        return "HTTP %d%s" % (exc.code, hint.get(exc.code, ""))
    reason = getattr(exc, "reason", None) or exc
    return ("%s: %s" % (type(exc).__name__, reason)).replace("\n", " ")[:300]


def log_failure(event: str, reason: str, log_path: str) -> None:
    try:
        line = "%s %s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), event or "?", reason)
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


def event_name(body: bytes) -> str:
    try:
        name = json.loads(body.decode("utf-8")).get("hook_event_name")
        return name if isinstance(name, str) else ""
    except Exception:
        return ""


def main(argv=None, stdin=None, env=None, log_path=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env
    log_path = log_path or os.path.join(os.path.dirname(os.path.abspath(__file__)), LOG_NAME)
    opts = parse(argv)
    if opts.get("--check"):
        try:
            status = post(opts, json.dumps({"hook_event_name": PING_EVENT}).encode("utf-8"), env)
            print("ok: hub accepted a test event (HTTP %d)" % status)
            return 0
        except Exception as exc:
            print("failed: " + reason_of(exc))
            return 1
    body = b""
    try:
        body = (stdin or sys.stdin.buffer).read()
        post(opts, with_tmux(body, env), env)
    except Exception as exc:  # unreachable hub, bad token, timeout ...: log, stay silent
        log_failure(event_name(body), reason_of(exc), log_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
