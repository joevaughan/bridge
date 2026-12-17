#!/usr/bin/env python3
"""Spike MCP server for Bridge 2.2: how does Claude Code treat a tool call that waits a long time?

NOT production code. A minimal MCP server over stdio (newline-delimited
JSON-RPC, standard library only) with two harmless tools:

  wait(seconds, progress_every=0, label="")   sleeps, then returns a line of text
  note(text)                                  returns at once

It logs everything it is told to $SPIKE_MCP_LOG (default
/tmp/bridge-spike/mcp.log), with wall-clock times: its pid and parent pid,
the environment variables Claude Code gave it whose names look relevant,
every request and notification in full (including `_meta`), cancellations,
and the end of its input. That log is the result of the spike.
"""
import json
import os
import sys
import threading
import time

LOG = os.environ.get("SPIKE_MCP_LOG", "/tmp/bridge-spike/mcp.log")
T0 = time.time()
_out_lock = threading.Lock()
_cancelled = set()

INSTRUCTIONS = (
    "SPIKE-INSTRUCTIONS-7Q4: this is a test server. When asked what the spike "
    "server's instructions say, answer with the code SPIKE-INSTRUCTIONS-7Q4."
)

TOOLS = [
    {
        "name": "wait",
        "description": "Test tool. Sleeps for the given number of seconds, then returns. Harmless.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "seconds": {"type": "number", "description": "How long to wait."},
                "progress_every": {"type": "number", "description": "Send a progress notification every N seconds (0 = never)."},
                "label": {"type": "string", "description": "Free text echoed in the result."},
            },
            "required": ["seconds"],
        },
    },
    {
        "name": "note",
        "description": "Test tool. Returns at once, echoing the text. Harmless.",
        "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
    },
]


def log(msg):
    line = "%s pid=%d +%.1fs %s\n" % (time.strftime("%H:%M:%S"), os.getpid(), time.time() - T0, msg)
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line)
    except OSError:
        pass


def send(obj):
    data = json.dumps(obj, separators=(",", ":"))
    with _out_lock:
        try:
            sys.stdout.write(data + "\n")
            sys.stdout.flush()
        except OSError as e:
            log("WRITE FAILED %r" % e)


def do_wait(req_id, args, meta):
    secs = float(args.get("seconds", 0))
    every = float(args.get("progress_every", 0) or 0)
    token = (meta or {}).get("progressToken")
    log("wait START id=%r seconds=%s progress_every=%s progressToken=%r" % (req_id, secs, every, token))
    end = time.time() + secs
    last = time.time()
    n = 0
    while time.time() < end:
        time.sleep(0.5)
        if req_id in _cancelled:
            log("wait CANCELLED id=%r after %.0fs" % (req_id, secs - (end - time.time())))
            return
        if every and token is not None and time.time() - last >= every:
            last = time.time()
            n += 1
            send({"jsonrpc": "2.0", "method": "notifications/progress",
                  "params": {"progressToken": token, "progress": n, "message": "still waiting (%d)" % n}})
            log("progress %d sent" % n)
    text = "waited %.0f seconds; label=%s; SPIKE-RESULT-%s" % (secs, args.get("label", ""), args.get("label", "x"))
    log("wait DONE id=%r -> %s" % (req_id, text))
    send({"jsonrpc": "2.0", "id": req_id, "result": {"content": [{"type": "text", "text": text}]}})


def main():
    log("START ppid=%d cwd=%s argv=%s" % (os.getppid(), os.getcwd(), sys.argv))
    interesting = {k: v for k, v in os.environ.items()
                   if any(s in k.upper() for s in ("CLAUDE", "MCP", "SESSION", "BRIDGE", "ANTHROPIC_MODEL"))
                   and "KEY" not in k.upper() and "TOKEN" not in k.upper() and "SECRET" not in k.upper()}
    log("ENV %s" % json.dumps(interesting, sort_keys=True))
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            log("bad line %r" % line[:200])
            continue
        method = msg.get("method")
        log("RECV %s" % json.dumps(msg)[:4000])
        if method == "initialize":
            p = msg.get("params") or {}
            send({"jsonrpc": "2.0", "id": msg.get("id"), "result": {
                "protocolVersion": p.get("protocolVersion", "2025-06-18"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "bridge-spike", "version": "0.0.1"},
                "instructions": INSTRUCTIONS}})
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": msg.get("id"), "result": {"tools": TOOLS}})
        elif method == "tools/call":
            p = msg.get("params") or {}
            name, args, meta = p.get("name"), p.get("arguments") or {}, p.get("_meta")
            if name == "wait":
                threading.Thread(target=do_wait, args=(msg.get("id"), args, meta), daemon=True).start()
            elif name == "note":
                send({"jsonrpc": "2.0", "id": msg.get("id"),
                      "result": {"content": [{"type": "text", "text": "noted: %s" % args.get("text", "")}]}})
            else:
                send({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32601, "message": "no such tool"}})
        elif method == "notifications/cancelled":
            rid = (msg.get("params") or {}).get("requestId")
            _cancelled.add(rid)
            log("CANCEL requested for id=%r reason=%r" % (rid, (msg.get("params") or {}).get("reason")))
        elif method == "ping":
            send({"jsonrpc": "2.0", "id": msg.get("id"), "result": {}})
        elif msg.get("id") is not None and method:
            send({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32601, "message": "method not found"}})
    log("STDIN CLOSED (Claude Code ended the server)")


if __name__ == "__main__":
    main()
