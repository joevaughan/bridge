#!/usr/bin/env python3
"""Spike hook for Bridge 2.2: log the whole hook input for the spike server's tools. Decides nothing."""
import json
import os
import sys
import time

LOG = os.environ.get("SPIKE_HOOK_LOG", "/tmp/bridge-spike/hook22.log")
try:
    data = json.load(sys.stdin)
except Exception as e:  # noqa: BLE001
    data = {"bad_input": repr(e)}
try:
    with open(LOG, "a", encoding="utf-8") as f:
        f.write("%s pid=%d ppid=%d %s\n" % (time.strftime("%H:%M:%S"), os.getpid(), os.getppid(), json.dumps(data)[:6000]))
except OSError:
    pass
