#!/usr/bin/env python3
"""Spike hook for Bridge 2.1: what does Claude Code do around a slow PermissionRequest hook?

NOT production code. It is registered by a throwaway settings file (see
make_settings.sh) and only ever acts on two harmless things:

  * a Bash command that starts with "echo spike-"
  * the AskUserQuestion tool

For anything else it logs the event and exits at once with no output, which
leaves Claude Code's own dialog in charge.

What it does is chosen by the SPIKE_MODE environment variable of the claude
process (hooks inherit it):

  none:<secs>      sleep, then print nothing (no decision)
  allow:<secs>     sleep, then allow
  deny:<secs>      sleep, then deny with a message
  always:<secs>    sleep, then allow and apply Claude Code's own
                   permission_suggestions, rewritten to destination "session"
  answer:<secs>    AskUserQuestion only: sleep, then answer every question
                   with its first option

Everything it sees and does is appended to $SPIKE_LOG (default
/tmp/bridge-spike/hook.log) with a wall-clock time and its pid, including any
signal it receives, so the log shows whether Claude Code kills a hook whose
request was answered at the terminal.
"""
import atexit
import json
import os
import signal
import sys
import time

LOG = os.environ.get("SPIKE_LOG", "/tmp/bridge-spike/hook.log")
T0 = time.time()


def log(msg):
    line = "%s pid=%d +%.1fs %s\n" % (time.strftime("%H:%M:%S"), os.getpid(), time.time() - T0, msg)
    try:
        with open(LOG, "a") as f:
            f.write(line)
    except OSError:
        pass


def on_signal(signum, _frame):
    log("SIGNAL %s received" % signal.Signals(signum).name)
    # Leave at once, as a killed production hook would; atexit still logs.
    sys.exit(0)


for _sig in ("SIGTERM", "SIGINT", "SIGHUP", "SIGPIPE"):
    if hasattr(signal, _sig):
        signal.signal(getattr(signal, _sig), on_signal)
atexit.register(lambda: log("exit"))


def emit(obj):
    text = json.dumps(obj)
    log("OUTPUT %s" % text)
    try:
        sys.stdout.write(text)
        sys.stdout.flush()
    except OSError as e:  # stdout closed: Claude Code stopped listening
        log("OUTPUT FAILED %r" % e)


def main():
    try:
        data = json.load(sys.stdin)
    except Exception as e:  # noqa: BLE001
        log("bad input %r" % e)
        return
    event = data.get("hook_event_name")
    tool = data.get("tool_name")
    tin = data.get("tool_input") or {}
    log("EVENT %s tool=%s permission_mode=%s keys=%s" % (event, tool, data.get("permission_mode"), sorted(data.keys())))

    is_echo = tool == "Bash" and str(tin.get("command", "")).lstrip().startswith("echo spike-")
    is_ask = tool == "AskUserQuestion"
    if not (is_echo or is_ask):
        log("not a spike request; no decision")
        return
    # Safe to log in full: only the two harmless shapes reach here.
    log("tool_input %s" % json.dumps(tin))
    log("permission_suggestions %s" % json.dumps(data.get("permission_suggestions")))

    mode, _, secs = os.environ.get("SPIKE_MODE", "none:0").partition(":")
    try:
        secs = float(secs or 0)
    except ValueError:
        secs = 0.0
    # PreToolUse is only used to answer AskUserQuestion, and only when asked to.
    if event == "PreToolUse" and not (is_ask and mode == "answer" and os.environ.get("SPIKE_PRETOOL") == "1"):
        log("PreToolUse: no decision")
        return
    if event == "PermissionRequest" and is_ask and os.environ.get("SPIKE_PRETOOL") == "1":
        log("PermissionRequest for AskUserQuestion seen, but SPIKE_PRETOOL=1: no decision here")
        return

    log("MODE %s, sleeping %.0fs" % (mode, secs))
    end = time.time() + secs
    while time.time() < end:
        time.sleep(0.5)
        # Is the parent (Claude Code) still there and still our parent?
        if os.getppid() == 1:
            log("parent gone (reparented to init)")
            return
    log("woke")

    if mode == "none":
        return

    if event == "PreToolUse":
        answers = {q.get("question"): (q.get("options") or [{}])[0].get("label") for q in tin.get("questions", [])}
        emit({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                     "updatedInput": dict(tin, answers=answers)}})
        return

    if mode == "deny":
        emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                     "decision": {"behavior": "deny", "message": "spike: denied from the hook on purpose"}}})
        return

    decision = {"behavior": "allow"}
    if mode == "always":
        sugg = data.get("permission_suggestions") or []
        decision["updatedPermissions"] = [dict(s, destination="session") for s in sugg if s.get("type") == "addRules"]
    if mode == "answer" and is_ask:
        answers = {q.get("question"): (q.get("options") or [{}])[0].get("label") for q in tin.get("questions", [])}
        decision["updatedInput"] = dict(tin, answers=answers)
    emit({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}})


if __name__ == "__main__":
    main()
