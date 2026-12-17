#!/usr/bin/env bash
# Writes throwaway settings for the 2.3 spike: every hook event of the inner
# session is logged in full to /tmp/bridge-spike23/hook23.log. Touches nothing
# under ~/.claude and nothing in ~/.claude.json. Usage:
#
#   spikes/2.3/make_settings.sh
#
# Then start Claude Code with the file:
#
#   claude --settings /tmp/bridge-spike23/settings23.json ...
set -eu
here=$(cd "$(dirname "$0")" && pwd)
hook="python3 $here/../2.2/log_hook.py"
mkdir -p /tmp/bridge-spike23/trusted /tmp/bridge-spike23/logs
entry() { printf '[ { "hooks": [ { "type": "command", "command": "SPIKE_HOOK_LOG=/tmp/bridge-spike23/hook23.log %s", "timeout": 10 } ] } ]' "$hook"; }
{
  printf '{\n  "hooks": {\n'
  first=1
  for ev in SessionStart UserPromptSubmit PreToolUse PostToolUse PermissionRequest Notification Stop SubagentStop SessionEnd; do
    [ $first -eq 1 ] || printf ',\n'
    first=0
    printf '    "%s": %s' "$ev" "$(entry)"
  done
  printf '\n  }\n}\n'
} > /tmp/bridge-spike23/settings23.json
: > /tmp/bridge-spike23/hook23.log
python3 -c "import json;json.load(open('/tmp/bridge-spike23/settings23.json'))"
echo "wrote /tmp/bridge-spike23/settings23.json; log: /tmp/bridge-spike23/hook23.log"
