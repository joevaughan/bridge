#!/bin/sh
# Thin wrapper: finds Python 3 and runs bridge_hooks.py with the same arguments.
# Usage: ./install.sh install --host pyra --url http://fawkes.8ty20.net:8700 --token-file ~/.bridge-token
#   decisions: add --decisions on|off --session-rules on|off --decide-url URL --decide-timeout SECONDS
#   tools:     add --tools on|off
#   controller: ./install.sh controller install --dir ~/agent --host NAME --url https://HUB --token-file ~/.bridge-controller-token
#   (all arguments are passed through unchanged)
here=$(cd "$(dirname "$0")" && pwd) || exit 1
for py in python3 python; do
  if command -v "$py" >/dev/null 2>&1 && "$py" -c 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)' 2>/dev/null; then
    exec "$py" "$here/bridge_hooks.py" "$@"
  fi
done
echo "install.sh: Python 3 not found on PATH" >&2
exit 1
