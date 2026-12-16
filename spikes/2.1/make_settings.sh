#!/usr/bin/env bash
# Writes a throwaway Claude Code settings file that registers spike_hook.py.
# It touches nothing under ~/.claude. Usage:
#
#   spikes/2.1/make_settings.sh [timeout-seconds]     (default 120)
#
# Then start Claude Code with it:
#
#   cd /tmp/bridge-spike/work
#   SPIKE_MODE=allow:15 claude --settings /tmp/bridge-spike/settings.json
set -eu
here=$(cd "$(dirname "$0")" && pwd)
timeout=${1:-120}
mkdir -p /tmp/bridge-spike/work
cat > /tmp/bridge-spike/settings.json <<EOF
{
  "hooks": {
    "PermissionRequest": [
      { "matcher": "", "hooks": [ { "type": "command", "command": "python3 $here/spike_hook.py", "timeout": $timeout } ] }
    ],
    "PreToolUse": [
      { "matcher": "AskUserQuestion", "hooks": [ { "type": "command", "command": "python3 $here/spike_hook.py", "timeout": $timeout } ] }
    ]
  }
}
EOF
: > /tmp/bridge-spike/hook.log
echo "wrote /tmp/bridge-spike/settings.json (hook timeout ${timeout}s); log: /tmp/bridge-spike/hook.log"
