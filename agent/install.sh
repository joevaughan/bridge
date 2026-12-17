#!/usr/bin/env bash
# Install the Bridge host agent as a per-user service.
#
#   agent/install.sh install   [--dry-run]   write and start the service
#   agent/install.sh status    [--dry-run]   service state and the log since it last started
#   agent/install.sh uninstall [--dry-run]   stop and remove the service
#
# Linux: systemd user unit ~/.config/systemd/user/bridge-agent.service
# macOS: LaunchAgent ~/Library/LaunchAgents/net.8ty20.bridge-agent.plist
#
# The service runs `<node> <this folder>/dist/main.js run` with the absolute
# path of the Node found now (or $NODE), and a PATH holding the folders where
# node, tmux and claude were found now. Build first: npm ci && npm run build.
# Config and token files are never touched by this script.
#
# Works with macOS's bash 3.2 (no associative arrays, mapfile or ${v,,}).

set -eu

LABEL="net.8ty20.bridge-agent"
UNIT="bridge-agent.service"
MIN_NODE="26.15.0"

usage() {
  echo "usage: $0 install|status|uninstall [--dry-run]" >&2
}

ACTION=""
DRY=0
for arg in "$@"; do
  case "$arg" in
    install | status | uninstall) ACTION="$arg" ;;
    --dry-run) DRY=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done
if [ -z "$ACTION" ]; then
  usage
  exit 2
fi

AGENT_DIR=$(cd "$(dirname "$0")" && pwd -P)
MAIN="$AGENT_DIR/dist/main.js"
# BRIDGE_AGENT_OS exists so tests can check the other platform's output.
OS="${BRIDGE_AGENT_OS:-$(uname -s)}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/$UNIT"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
MAC_LOG="$HOME/Library/Logs/bridge-agent.log"

say() { printf '%s\n' "$*"; }
die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

# Run a command, or print it under --dry-run.
run() {
  if [ "$DRY" = 1 ]; then
    say "would run: $*"
  else
    "$@"
  fi
}

# Write stdin to a file, or print it under --dry-run.
write_file() {
  if [ "$DRY" = 1 ]; then
    say "would write $1:"
    say "----"
    cat
    say "----"
  else
    mkdir -p "$(dirname "$1")"
    cat >"$1.tmp.$$"
    chmod 644 "$1.tmp.$$"
    mv "$1.tmp.$$" "$1"
    say "wrote $1"
  fi
}

abs_path() {
  # $1 is a command found on PATH; print its absolute, symlink-free path.
  _d=$(cd "$(dirname "$1")" && pwd -P)
  printf '%s/%s\n' "$_d" "$(basename "$1")"
}

version_ge() {
  # version_ge A B: true when A >= B (numeric x.y.z)
  _a1=$(printf '%s' "$1" | cut -d. -f1)
  _a2=$(printf '%s' "$1" | cut -d. -f2)
  _a3=$(printf '%s' "$1" | cut -d. -f3)
  _b1=$(printf '%s' "$2" | cut -d. -f1)
  _b2=$(printf '%s' "$2" | cut -d. -f2)
  _b3=$(printf '%s' "$2" | cut -d. -f3)
  [ "${_a1:-0}" -gt "${_b1:-0}" ] && return 0
  [ "${_a1:-0}" -lt "${_b1:-0}" ] && return 1
  [ "${_a2:-0}" -gt "${_b2:-0}" ] && return 0
  [ "${_a2:-0}" -lt "${_b2:-0}" ] && return 1
  [ "${_a3:-0}" -ge "${_b3:-0}" ]
}

SVC_PATH=""
add_path() {
  case ":$SVC_PATH:" in
    *":$1:"*) ;;
    *) SVC_PATH="${SVC_PATH:+$SVC_PATH:}$1" ;;
  esac
}

# Paths go into a unit file / plist: refuse characters we cannot quote safely.
check_safe() {
  case "$1" in
    *'"'* | *'\'* | *"'"* | *'
'*) die "path not supported (quote, backslash or newline): $1" ;;
  esac
}

find_tools() {
  NODE_BIN="${NODE:-$(command -v node || true)}"
  [ -n "$NODE_BIN" ] || die "node not found on PATH (or set NODE=/path/to/node)"
  NODE_BIN=$(abs_path "$NODE_BIN")
  NODE_VER=$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null) || die "cannot run $NODE_BIN"
  version_ge "$NODE_VER" "$MIN_NODE" || die "node $NODE_VER at $NODE_BIN is too old (needs >= $MIN_NODE)"
  TMUX_BIN=$(command -v tmux || true)
  CLAUDE_BIN=$(command -v claude || true)
  [ -n "$TMUX_BIN" ] || say "warning: tmux not found on PATH; terminals will not work until it is installed"
  [ -n "$CLAUDE_BIN" ] || say "warning: claude not found on PATH"
  add_path "$(dirname "$NODE_BIN")"
  if [ -n "$TMUX_BIN" ]; then add_path "$(cd "$(dirname "$TMUX_BIN")" && pwd -P)"; fi
  if [ -n "$CLAUDE_BIN" ]; then add_path "$(cd "$(dirname "$CLAUDE_BIN")" && pwd -P)"; fi
  for d in /usr/local/bin /usr/bin /bin /usr/sbin /sbin; do add_path "$d"; done
  check_safe "$NODE_BIN"
  check_safe "$MAIN"
  check_safe "$SVC_PATH"
  if [ ! -f "$MAIN" ]; then
    if [ "$DRY" = 1 ]; then
      say "warning: $MAIN does not exist yet (run: cd $AGENT_DIR && npm ci && npm run build)"
    else
      die "$MAIN not found; build first: cd $AGENT_DIR && npm ci && npm run build"
    fi
  fi
  [ -f "$HOME/.config/bridge-agent/config.json" ] || say "note: no config yet at $HOME/.config/bridge-agent/config.json (see README.md); the service will retry until it exists"
}

# systemd: % must be doubled in unit files.
sd_escape() { printf '%s' "$1" | sed 's/%/%%/g'; }

linux_unit() {
  cat <<EOF
[Unit]
Description=Bridge host agent

[Service]
Type=simple
ExecStart="$(sd_escape "$NODE_BIN")" "$(sd_escape "$MAIN")" run
Environment="PATH=$(sd_escape "$SVC_PATH")"
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
}

xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

mac_plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$NODE_BIN")</string>
    <string>$(xml_escape "$MAIN")</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$SVC_PATH")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$MAC_LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$MAC_LOG")</string>
</dict>
</plist>
EOF
}

# Never start the service on a config the agent would refuse: it would only
# fail in the background where nobody sees it.
check_config() {
  if [ "$DRY" = 1 ]; then
    say "would run: $NODE_BIN $MAIN check-config"
    return 0
  fi
  [ -f "$MAIN" ] || die "$MAIN is missing: run 'npm ci && npm run build' in $AGENT_DIR first"
  "$NODE_BIN" "$MAIN" check-config || die "the config is not usable (see the PROBLEM line above); nothing was installed. Fix it, check with: $NODE_BIN $MAIN doctor"
}

# Read log lines on stdin; print only those of the service's current run (from
# its last "starting" line, at most 20), so failures from before the last
# restart cannot be taken for the present state. If the agent has not managed
# to start at all, say so and show the last few lines.
this_run() {
  awk '
    { line[NR] = $0 }
    /bridge-agent: starting / { start = NR }
    END {
      if (NR == 0) { print "  (no log lines yet)"; exit }
      if (!start) {
        print "  the agent has not started successfully; its last lines:"
        from = NR - 4
      } else {
        print "  since the agent last started:"
        from = start
        if (NR - from > 19) from = NR - 19
      }
      if (from < 1) from = 1
      for (i = from; i <= NR; i++) print "  " line[i]
    }'
}

linger_hint() {
  _user="${USER:-$(id -un)}"
  _linger=$(loginctl show-user "$_user" --property=Linger 2>/dev/null || true)
  if [ "$_linger" != "Linger=yes" ]; then
    say "lingering is off for $_user: the agent stops when you log out. To keep it running, run once:"
    say "  sudo loginctl enable-linger $_user"
  fi
}

case "$OS" in
  Linux)
    case "$ACTION" in
      install)
        find_tools
        check_config
        linux_unit | write_file "$UNIT_FILE"
        run systemctl --user daemon-reload
        run systemctl --user enable "$UNIT"
        run systemctl --user restart "$UNIT"
        linger_hint
        say "check it with: $AGENT_DIR/install.sh status"
        ;;
      status)
        # -n 0: systemctl would otherwise append its own tail of old log lines.
        run systemctl --user --no-pager -n 0 status "$UNIT" || true
        if [ "$DRY" = 1 ]; then
          say "would run: journalctl --user -u $UNIT -n 20 --no-pager"
        else
          journalctl --user -u "$UNIT" -n 300 --no-pager -o cat 2>/dev/null | this_run || true
        fi
        ;;
      uninstall)
        run systemctl --user disable --now "$UNIT" || true
        if [ -f "$UNIT_FILE" ] || [ "$DRY" = 1 ]; then run rm -f "$UNIT_FILE"; fi
        run systemctl --user daemon-reload
        say "config and token files were left in place"
        ;;
    esac
    ;;
  Darwin)
    DOMAIN="gui/$(id -u)"
    case "$ACTION" in
      install)
        find_tools
        check_config
        if [ "$DRY" = 0 ]; then mkdir -p "$(dirname "$MAC_LOG")"; fi
        mac_plist | write_file "$PLIST"
        run launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
        if [ "$DRY" = 1 ]; then
          run launchctl bootstrap "$DOMAIN" "$PLIST"
        else
          # bootout returns before the old service has gone; a bootstrap that arrives too early
          # fails with "Bootstrap failed: 5: Input/output error" and leaves NO agent running
          # (seen on feng, 17 December 2026). Wait for it to go, then try a few times.
          # BRIDGE_INSTALL_SLEEP (tests only) shortens the waits; unset, they are 0.2 s and 1 s.
          _short="${BRIDGE_INSTALL_SLEEP:-0.2}"
          _long="${BRIDGE_INSTALL_SLEEP:-1}"
          _n=0
          while launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 && [ "$_n" -lt 50 ]; do sleep "$_short"; _n=$((_n + 1)); done
          _n=0
          until _err=$(launchctl bootstrap "$DOMAIN" "$PLIST" 2>&1); do
            _n=$((_n + 1))
            if [ "$_n" -ge 5 ]; then
              echo "install.sh: launchctl could not start $LABEL after 5 tries (last: ${_err:-no message}). The agent is NOT running." >&2
              echo "install.sh: run this again in a few seconds: $AGENT_DIR/install.sh install" >&2
              exit 1
            fi
            sleep "$_long"
          done
          say "started $LABEL"
        fi
        say "check it with: $AGENT_DIR/install.sh status"
        ;;
      status)
        if [ "$DRY" = 1 ]; then
          say "would run: launchctl print $DOMAIN/$LABEL"
        elif _st=$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null); then
          # launchctl prints pages; the few lines that say whether it is alive are enough.
          say "$LABEL is loaded:"
          printf '%s\n' "$_st" | grep -E '^[[:space:]]*(state|pid|runs|last exit code|program) =' | sed 's/^[[:space:]]*/  /' || true
        else
          say "$LABEL is not loaded"
        fi
        say "log ($MAC_LOG):"
        if [ "$DRY" = 1 ]; then say "would run: tail -n 20 $MAC_LOG"; elif [ -f "$MAC_LOG" ]; then tail -n 300 "$MAC_LOG" | this_run; else say "  no log yet"; fi
        ;;
      uninstall)
        run launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
        if [ -f "$PLIST" ] || [ "$DRY" = 1 ]; then run rm -f "$PLIST"; fi
        say "config and token files were left in place"
        ;;
    esac
    ;;
  *)
    die "unsupported system: $OS (Linux and macOS only)"
    ;;
esac
