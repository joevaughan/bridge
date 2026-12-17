#!/usr/bin/env bash
# Writes throwaway config for the 2.2 spike. Touches nothing under ~/.claude
# and nothing in ~/.claude.json. Usage:
#
#   spikes/2.2/make_config.sh [tool-timeout-ms]      (omit for no per-server timeout)
#
# Then start Claude Code with both files:
#
#   cd /tmp/bridge-spike/work
#   claude --mcp-config /tmp/bridge-spike/mcp.json --settings /tmp/bridge-spike/settings22.json
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p /tmp/bridge-spike/work
timeout_line=""
if [ "${1:-}" != "" ]; then timeout_line=", \"timeout\": $1"; fi
cat > /tmp/bridge-spike/mcp.json <<EOF
{
  "mcpServers": {
    "spike": { "type": "stdio", "command": "python3", "args": ["$here/spike_mcp.py"],
               "env": { "SPIKE_FROM_CONFIG": "yes" }$timeout_line }
  }
}
EOF
cat > /tmp/bridge-spike/settings22.json <<EOF
{
  "hooks": {
    "PreToolUse":  [ { "matcher": "mcp__spike__.*", "hooks": [ { "type": "command", "command": "python3 $here/log_hook.py", "timeout": 10 } ] } ],
    "PostToolUse": [ { "matcher": "mcp__spike__.*", "hooks": [ { "type": "command", "command": "python3 $here/log_hook.py", "timeout": 10 } ] } ]
  }
}
EOF
: > /tmp/bridge-spike/mcp.log
: > /tmp/bridge-spike/hook22.log
echo "wrote /tmp/bridge-spike/mcp.json and settings22.json; logs: /tmp/bridge-spike/mcp.log, hook22.log"
