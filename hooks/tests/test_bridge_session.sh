#!/usr/bin/env bash
# Test bridge-session against a real tmux on a private socket, with a fake claude.
# Usage: bash tests/test_bridge_session.sh   (exit 0 = pass). Never starts a real claude.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
sock="bridge-test-$$"
cleanup() { tmux -L "$sock" kill-server 2>/dev/null; rm -rf "$work"; }
trap cleanup EXIT
fail=0
ok()  { echo "ok   - $1"; }
bad() { echo "FAIL - $1"; fail=1; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

mkdir -p "$work/bin" "$work/proj dir"
cat > "$work/bin/tmux" <<SH
#!/bin/sh
exec $(command -v tmux) -L $sock "\$@"
SH
cat > "$work/bin/claude" <<SH
#!/bin/sh
{ echo "label=\$BRIDGE_LABEL"; echo "pwd=\$(pwd -P)"; for a in "\$@"; do echo "arg=\$a"; done; } > "$work/claude.out"
sleep 60
SH
chmod +x "$work/bin/tmux" "$work/bin/claude"
export PATH="$work/bin:$PATH"
unset TMUX
BS="$here/bridge-session"

# validation
for bad_name in "Foo" "a.b" "a:b" "-x" "a/b" ""; do
  "$BS" "$bad_name" dev >/dev/null 2>"$work/err"; rc=$?
  check "rejects project '$bad_name'" "[ $rc -eq 1 ] && grep -q 'bad project\|usage' '$work/err'"
done
"$BS" proj "r.1" >/dev/null 2>&1; check "rejects role with dot" "[ $? -eq 1 ]"
"$BS" proj dev /nonexistent >/dev/null 2>&1; check "rejects missing directory" "[ $? -eq 1 ]"

# create (no tty here, so it must not try to attach)
"$BS" tintean dev "$work/proj dir" -- --model opus "two words" >"$work/o" 2>&1; rc=$?
check "create exits 0 without a tty" "[ $rc -eq 0 ]"
sleep 1
check "tmux session named tintean/dev exists" "tmux has-session -t '=tintean/dev'"
check "claude saw BRIDGE_LABEL" "grep -qx 'label=tintean/dev' '$work/claude.out'"
check "claude started in the directory" "grep -qx \"pwd=\$(cd '$work/proj dir' && pwd -P)\" '$work/claude.out'"
check "extra args passed intact" "grep -qx 'arg=--model' '$work/claude.out' && grep -qx 'arg=opus' '$work/claude.out' && grep -qx 'arg=two words' '$work/claude.out'"
check "session environment has BRIDGE_LABEL" "tmux show-environment -t '=tintean/dev' BRIDGE_LABEL | grep -qx 'BRIDGE_LABEL=tintean/dev'"

# second call must not create a second session
"$BS" tintean dev >/dev/null 2>"$work/err2"
check "second call reuses the session" "[ \$(tmux list-sessions | wc -l) -eq 1 ] && grep -q 'already exists' '$work/err2'"

# a non-matching session must not show in --list
tmux new-session -d -s plainsession 'sleep 60'
"$BS" other review "$work" >/dev/null 2>&1
list=$("$BS" --list 2>/dev/null)
check "--list shows project/role sessions" "echo \"\$list\" | grep -q '^tintean/dev	detached' && echo \"\$list\" | grep -q '^other/review'"
check "--list hides other sessions" "! echo \"\$list\" | grep -q plainsession"

# attach through a pty: script(1) gives us a terminal; detach with C-b d
if command -v script >/dev/null 2>&1; then
  if script --version 2>/dev/null | grep -q util-linux; then
    run_in_pty() { script -qec "$*" /dev/null; }   # util-linux (Linux)
  else
    run_in_pty() { script -q /dev/null "$@"; }     # BSD (macOS)
  fi
  ( sleep 2; printf '\002d' ) | run_in_pty "$BS" tintean dev >"$work/attach.out" 2>&1
  check "attach path ran against existing session" "grep -q 'already exists' '$work/attach.out'"
fi

# tmux missing
out=$(env PATH="/nonexistent" BRIDGE_TMUX=tmux /bin/bash "$BS" a b 2>&1); rc=$?
check "clear error when tmux is missing" "[ $rc -eq 1 ] && echo \"\$out\" | grep -q 'tmux is not installed'"

exit $fail
