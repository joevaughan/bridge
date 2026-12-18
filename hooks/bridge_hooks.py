#!/usr/bin/env python3
"""Install, remove and inspect the Bridge hooks in a Claude Code user settings file.

Stdlib only; Python 3.9+; Linux, macOS and Windows.

    bridge_hooks.py install --host NAME --url URL (--token T | --token-file P) [--settings P] [--dry-run]
                            [--decisions on|off] [--session-rules on|off] [--decide-url URL]
                            [--decide-timeout SECONDS] [--tools on|off] [--claude P] [--config P]
    bridge_hooks.py uninstall [--settings P] [--config P] [--dry-run]
    bridge_hooks.py status [--settings P] [--config P] [--url URL]
    bridge_hooks.py controller install --dir AGENT_FOLDER --host NAME --url HUB --token-file P [--allow all|reads|none]
                                       [--claude P] [--dry-run]
    bridge_hooks.py controller status [--dir AGENT_FOLDER]
    bridge_hooks.py controller uninstall [--dir AGENT_FOLDER] [--dry-run]

Decisions (docs/PHASE2.md 3.1): the decide hook, bridge_decide.py, is registered on
PermissionRequest only while ~/.config/bridge/hooks.json says "decisions": true.

Exit codes: 0 ok, 1 usage error, 2 refused (e.g. settings file is not valid JSON).
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

HOOK_PATH = "/hooks/claude"
LABEL_VAR = "BRIDGE_LABEL"
BACKUP_KEEP = 5
BACKUP_INFIX = ".bridge-backup-"
PRETOOL_MATCHER = "AskUserQuestion|ExitPlanMode"
POSTER_NAME = "bridge_post.py"
# The script in this checkout. install copies it into <settings dir>/bridge/ and the
# hooks run that copy, so moving or switching this checkout does not affect them.
POSTER_SRC = Path(__file__).resolve().with_name(POSTER_NAME)
BRIDGE_DIR = "bridge"
LOG_NAME = "post.log"
PY_CHECK = "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"
DECIDER_NAME = "bridge_decide.py"
DECIDER_SRC = Path(__file__).resolve().with_name(DECIDER_NAME)
DECIDE_LOG_NAME = "decide.log"
MCP_NAME = "bridge_mcp.py"
MCP_SRC = Path(__file__).resolve().with_name(MCP_NAME)
MCP_LOG_NAME = "mcp.log"
MCP_SERVER = "bridge"            # tools are mcp__bridge__report and mcp__bridge__ask
MCP_PERMISSION = "mcp__bridge"
# Beside the hook scripts: present only when this installer added MCP_PERMISSION, so a
# user's own identical entry is never removed.
PERMISSION_MARKER = "permission-mcp__bridge.added"
CLAUDE_TIMEOUT = 60
DECIDE_EVENT = "PermissionRequest"
DECIDE_MATCHER = ""
# Seconds added to the POST timeout for the hook's own timeout: Python startup.
STARTUP_HEADROOM = 3

# (event, POST timeout seconds, matcher or None) in registration order.
# The hooks are `type: "command"` hooks running bridge_post.py: Claude Code
# refuses `type: "http"` hooks whose host resolves to a private (LAN) address.
# They are synchronous on purpose: the hub applies events in arrival order,
# and `async` hooks run as independent background processes.
EVENTS = [
    ("SessionStart", 2, None),
    ("UserPromptSubmit", 2, None),
    ("PreToolUse", 2, PRETOOL_MATCHER),
    ("PermissionRequest", 2, None),
    ("PostToolUse", 1, None),
    ("PostToolUseFailure", 1, None),
    ("PermissionDenied", 2, None),
    ("Notification", 2, None),
    ("Stop", 2, None),
    ("SubagentStart", 1, None),
    ("SubagentStop", 1, None),
    ("SessionEnd", 2, None),
]

EXIT_OK, EXIT_USAGE, EXIT_REFUSED = 0, 1, 2


class Refused(Exception):
    """The operation was refused; nothing has been written."""


class UsageError(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message):  # argparse exits 2 by default; the contract says 1
        self.print_usage(sys.stderr)
        sys.stderr.write("%s: error: %s\n" % (self.prog, message))
        raise SystemExit(EXIT_USAGE)


# --------------------------------------------------------------------------- paths / io

def default_settings_path() -> Path:
    return Path.home() / ".claude" / "settings.json"


def resolve_settings_path(arg):
    if arg:
        return Path(os.path.expanduser(arg))
    return default_settings_path()


def read_settings(path: Path):
    """Return (data, original_text_or_None). Raises Refused on bad content."""
    if not path.exists():
        return {}, None
    try:
        text = path.read_bytes().decode("utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        raise Refused("cannot read %s: %s" % (path, exc))
    if text.strip() == "":
        return {}, text
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise Refused("%s is not valid JSON (%s). Nothing was changed; fix or move the file first." % (path, exc))
    if not isinstance(data, dict):
        raise Refused("%s does not contain a JSON object at the top level. Nothing was changed." % path)
    return data, text


def dump(data) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


_BACKUP_RE = re.compile(r"-(\d{8}-\d{6})(?:-(\d+))?$")


def _backup_key(path: Path):
    m = _BACKUP_RE.search(path.name)
    if not m:
        return ("", 0)
    return (m.group(1), int(m.group(2) or 0))


def backup_and_prune(real: Path):
    """Copy existing file to a timestamped backup next to it; keep the newest 5."""
    stamp = time.strftime("%Y%m%d-%H%M%S")
    base = real.name + BACKUP_INFIX
    existing = [p for p in real.parent.glob(base + "*") if p.is_file()]
    same = [_backup_key(p)[1] for p in existing if _backup_key(p)[0] == stamp]
    dest = real.with_name(base + stamp if not same else "%s%s-%d" % (base, stamp, max(same) + 1))
    shutil.copy2(str(real), str(dest))
    backups = sorted((p for p in real.parent.glob(base + "*") if p.is_file()), key=_backup_key)
    for old in backups[:-BACKUP_KEEP]:
        try:
            old.unlink()
        except OSError:
            pass
    return dest


def atomic_write(path: Path, text: str):
    real = Path(os.path.realpath(str(path)))  # do not replace a symlink with a file
    real.parent.mkdir(parents=True, exist_ok=True)
    backup = None
    if real.exists():
        backup = backup_and_prune(real)
    fd, tmp = tempfile.mkstemp(prefix=real.name + ".", suffix=".tmp", dir=str(real.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(text.encode("utf-8"))
            fh.flush()
            os.fsync(fh.fileno())
        if real.exists():
            try:
                shutil.copymode(str(real), tmp)
            except OSError:
                pass
        os.replace(tmp, str(real))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return real, backup


# --------------------------------------------------------------------------- hook model

def hook_url(base: str) -> str:
    base = base.rstrip("/")
    if base.endswith(HOOK_PATH):
        return base
    return base + HOOK_PATH


def base_url_of(url: str) -> str:
    url = url.rstrip("/")
    return url[: -len(HOOK_PATH)] if url.endswith(HOOK_PATH) else url


def build_handler(url: str, host: str, token, timeout: int, token_file=None, python=None,
                  poster=None) -> dict:
    """A command hook in exec form (`command` + `args`): no shell, no quoting.

    python is (executable, [leading args]), e.g. ("C:/Windows/py.exe", ["-3"]).
    """
    exe, prefix = python or (sys.executable, [])
    args = list(prefix) + [str(poster or POSTER_SRC), "--host", host, "--url", url]
    args += ["--token-file", token_file] if token_file else ["--token", token]
    args += ["--timeout", str(timeout)]
    return {
        "type": "command",
        "command": exe,
        "args": args,
        "timeout": timeout + STARTUP_HEADROOM,
    }


def build_legacy_http_handler(url: str, host: str, token: str, timeout: int) -> dict:
    """The `type: "http"` handler older versions installed (recognised, never written)."""
    return {
        "type": "http",
        "url": url,
        "timeout": timeout,
        "headers": {
            "Authorization": "Bearer " + token,
            "X-Bridge-Host": host,
            "X-Bridge-Label": "$" + LABEL_VAR,
        },
        "allowedEnvVars": [LABEL_VAR],
    }


def build_group(handler: dict, matcher):
    group = {}
    if matcher:
        group["matcher"] = matcher
    group["hooks"] = [handler]
    return group


def _header(handler: dict, name: str):
    headers = handler.get("headers")
    if isinstance(headers, dict):
        for key, value in headers.items():
            if isinstance(key, str) and key.lower() == name.lower():
                return value
    return None


def _arg(handler: dict, name: str):
    """Value following `name` in a command handler's args, or None."""
    args = handler.get("args")
    if isinstance(args, list):
        for i, a in enumerate(args[:-1]):
            if a == name and isinstance(args[i + 1], str):
                return args[i + 1]
    return None


def is_legacy_http(handler) -> bool:
    if not isinstance(handler, dict) or handler.get("type") != "http":
        return False
    url = handler.get("url")
    if not isinstance(url, str):
        return False
    if not urlsplit(url).path.endswith(HOOK_PATH):
        return False
    return _header(handler, "X-Bridge-Host") is not None


def _poster_index(handler: dict):
    args = handler.get("args")
    if isinstance(args, list):
        for i, a in enumerate(args[:3]):
            if isinstance(a, str) and re.split(r"[\\/]", a)[-1] == POSTER_NAME:
                return i
    return None


def handler_poster(handler: dict):
    i = _poster_index(handler)
    return handler["args"][i] if i is not None else None


def is_command(handler) -> bool:
    if not isinstance(handler, dict) or handler.get("type") != "command":
        return False
    return _poster_index(handler) is not None and _arg(handler, "--host") is not None


def is_ours(handler) -> bool:
    """A Bridge handler: the current command hook, or the HTTP hook older versions wrote."""
    return is_command(handler) or is_legacy_http(handler)


def handler_host(h: dict):
    return _arg(h, "--host") if is_command(h) else _header(h, "X-Bridge-Host")


def handler_url(h: dict):
    return _arg(h, "--url") if is_command(h) else h.get("url")


def handler_token(h: dict):
    """The inline token, or None (token file, or no token)."""
    if is_command(h):
        return _arg(h, "--token")
    auth = _header(h, "Authorization") or ""
    return auth[len("Bearer "):] if auth.startswith("Bearer ") else None


def handler_token_desc(h: dict) -> str:
    tf = _arg(h, "--token-file") if is_command(h) else None
    if tf:
        return "file " + tf + ("" if os.path.isfile(os.path.expanduser(tf)) else " (MISSING)")
    return mask(handler_token(h))


def _check_shapes(data: dict):
    hooks = data.get("hooks")
    if hooks is None:
        return
    if not isinstance(hooks, dict):
        raise Refused("'hooks' in the settings file is not an object. Nothing was changed.")
    for event, groups in hooks.items():
        if not isinstance(groups, list):
            raise Refused("hooks.%s is not an array. Nothing was changed." % event)
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get("hooks", []), list):
                raise Refused("hooks.%s contains an entry that is not a {matcher, hooks} group. Nothing was changed." % event)


def apply_install(data: dict, host: str, base: str, token, token_file=None, python=None, poster=None) -> dict:
    """Mutate and return data. Older `type: "http"` Bridge handlers are replaced in place."""
    _check_shapes(data)
    url = hook_url(base)
    if "hooks" not in data:
        data["hooks"] = {}
    hooks = data["hooks"]
    for event, timeout, matcher in EVENTS:
        handler = build_handler(url, host, token, timeout, token_file=token_file, python=python, poster=poster)
        groups = hooks.setdefault(event, [])
        placed = False
        for group in list(groups):
            handlers = group.get("hooks", [])
            kept = []
            for h in handlers:
                if is_ours(h):
                    if not placed:
                        kept.append(handler)
                        placed = True
                        if all(is_ours(x) for x in handlers):
                            _set_matcher(group, matcher)
                    # further copies of ours are dropped
                else:
                    kept.append(h)
            if kept != handlers:
                group["hooks"] = kept
                if not kept:
                    groups.remove(group)
        if not placed:
            groups.append(build_group(handler, matcher))
    # Clean up Bridge handlers left on events we no longer register (older installs).
    current = {e for e, _, _ in EVENTS}
    for event in list(hooks.keys()):
        if event not in current:
            _strip_event(hooks, event)
    return data


def _set_matcher(group: dict, matcher):
    if group.get("matcher") == matcher or (matcher is None and "matcher" not in group):
        return
    items = [(k, v) for k, v in group.items() if k != "matcher"]
    group.clear()
    if matcher:
        group["matcher"] = matcher
    group.update(items)


def _strip_event(hooks: dict, event: str) -> int:
    """Remove our handlers from one event; prune groups/array emptied by that."""
    groups = hooks[event]
    removed = 0
    for group in list(groups):
        handlers = group.get("hooks", [])
        kept = [h for h in handlers if not is_ours(h)]
        if len(kept) != len(handlers):
            removed += len(handlers) - len(kept)
            group["hooks"] = kept
            if not kept:
                groups.remove(group)
    if removed and not groups:
        del hooks[event]
    return removed


def apply_uninstall(data: dict):
    """Mutate data; return number of handlers removed."""
    _check_shapes(data)
    hooks = data.get("hooks")
    if not isinstance(hooks, dict):
        return 0
    removed = 0
    for event in list(hooks.keys()):
        groups = hooks[event]
        event_removed = 0
        for group in list(groups):
            handlers = group.get("hooks", [])
            kept = [h for h in handlers if not (is_ours(h) or is_decide(h))]
            if len(kept) != len(handlers):
                event_removed += len(handlers) - len(kept)
                group["hooks"] = kept
                if not kept:
                    groups.remove(group)
        removed += event_removed
        if event_removed and not groups:
            del hooks[event]
    if removed and not hooks:
        del data["hooks"]
    return removed


def find_ours(data: dict):
    """Yield (event, handler) for every Bridge handler."""
    hooks = data.get("hooks")
    if not isinstance(hooks, dict):
        return
    for event, groups in hooks.items():
        if not isinstance(groups, list):
            continue
        for group in groups:
            if isinstance(group, dict) and isinstance(group.get("hooks"), list):
                for h in group["hooks"]:
                    if is_ours(h):
                        yield event, h


# --------------------------------------------------------------------------- decide hook (2.1)

def _load_decider():
    """bridge_decide.py from this checkout: its config rules are the installer's rules."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("bridge_decide", str(DECIDER_SRC))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def default_config_path() -> Path:
    return Path.home() / ".config" / "bridge" / "hooks.json"


def resolve_config_path(arg):
    return Path(os.path.expanduser(arg)) if arg else default_config_path()


def _decide_index(handler: dict):
    args = handler.get("args")
    if isinstance(args, list):
        for i, a in enumerate(args[:3]):
            if isinstance(a, str) and re.split(r"[\\/]", a)[-1] == DECIDER_NAME:
                return i
    return None


def is_decide(handler) -> bool:
    """The decide hook: a command handler running bridge_decide.py with --host."""
    if not isinstance(handler, dict) or handler.get("type") != "command":
        return False
    return _decide_index(handler) is not None and _arg(handler, "--host") is not None


def find_decide(data: dict):
    """Yield (event, group, handler) for every decide hook."""
    hooks = data.get("hooks")
    if not isinstance(hooks, dict):
        return
    for event, groups in hooks.items():
        if not isinstance(groups, list):
            continue
        for group in groups:
            if isinstance(group, dict) and isinstance(group.get("hooks"), list):
                for h in group["hooks"]:
                    if is_decide(h):
                        yield event, group, h


def build_decide_handler(host: str, token, timeout: int, config: Path, token_file=None, python=None,
                         decider=None) -> dict:
    exe, prefix = python or (sys.executable, [])
    args = list(prefix) + [str(decider or DECIDER_SRC), "--host", host]
    args += ["--token-file", token_file] if token_file else ["--token", token]
    args += ["--config", str(config)]
    return {"type": "command", "command": exe, "args": args, "timeout": timeout}


def apply_decide(data: dict, handler) -> int:
    """Put `handler` (or nothing, when None) as the only decide hook, on PermissionRequest.

    Replaced in place when one exists, so a second install is byte-identical.
    Returns the number of decide handlers removed (not counting one replaced)."""
    _check_shapes(data)
    hooks = data.get("hooks")
    if not isinstance(hooks, dict):
        if handler is None:
            return 0
        hooks = data["hooks"] = {}
    placed, removed = False, 0
    for event in list(hooks.keys()):
        groups = hooks[event]
        touched = False
        for group in list(groups):
            handlers = group.get("hooks", [])
            kept = []
            for h in handlers:
                if not is_decide(h):
                    kept.append(h)
                elif handler is not None and event == DECIDE_EVENT and not placed:
                    kept.append(handler)
                    placed = True
                    if len(handlers) == 1 and group.get("matcher") != DECIDE_MATCHER:
                        items = [(k, v) for k, v in group.items() if k != "matcher"]
                        group.clear()
                        group["matcher"] = DECIDE_MATCHER
                        group.update(items)
                else:
                    removed += 1
            if kept != handlers:
                touched = True
                group["hooks"] = kept
                if not kept:
                    groups.remove(group)
        if touched and not groups:
            del hooks[event]
    if handler is not None and not placed:
        hooks.setdefault(DECIDE_EVENT, []).append({"matcher": DECIDE_MATCHER, "hooks": [handler]})
    if not hooks and handler is None and removed:
        del data["hooks"]
    return removed


def read_decide_config(path: Path, decider):
    """(cfg or None, text or None, problem or None). A missing file is (None, None, None)."""
    if not path.exists():
        return None, None, None
    try:
        raw = path.read_bytes()
    except OSError as exc:
        return None, None, "cannot read %s: %s" % (path, exc)
    try:
        return decider.parse_config(raw), raw.decode("utf-8", "replace"), None
    except Exception as exc:  # noqa: BLE001
        return None, raw.decode("utf-8", "replace"), "%s is invalid (%s), so decisions are off" % (path, exc)


def dump_decide_config(cfg: dict) -> str:
    out = {"decisions": cfg["decisions"], "session_rules": cfg["session_rules"]}
    if cfg.get("decide_url"):
        out["decide_url"] = cfg["decide_url"]
    out["decide_timeout_s"] = cfg["decide_timeout_s"]
    if cfg.get("tools"):
        out["tools"] = True  # written only when on, so older decide hooks still read the file
    return json.dumps(out, indent=2) + "\n"


def write_private(path: Path, text: str) -> Path:
    """Atomic write with mode 600, in a directory created 700 (POSIX)."""
    real = Path(os.path.realpath(str(path)))
    if not real.parent.exists():
        real.parent.parent.mkdir(parents=True, exist_ok=True)
        real.parent.mkdir(mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=real.name + ".", suffix=".tmp", dir=str(real.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(text.encode("utf-8"))
            fh.flush()
            os.fsync(fh.fileno())
        if os.name != "nt":
            os.chmod(tmp, 0o600)
        os.replace(tmp, str(real))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return real


def plan_decide_config(args, decider):
    """Work out the decide config this install leaves behind.

    Returns (path, effective cfg or None, old_text, new_text or None, warning or None).
    new_text is None when the file is not to be written."""
    path = resolve_config_path(getattr(args, "config", None))
    given = any(getattr(args, k, None) is not None
                for k in ("decisions", "session_rules", "decide_url", "decide_timeout", "tools"))
    cfg, old_text, problem = read_decide_config(path, decider)
    if problem and given:
        raise Refused(problem + ". Nothing was changed; fix or remove that file first.")
    if problem:
        return path, None, old_text, None, problem
    if args.decide_url is not None:
        try:
            url = decider.validate_decide_url(args.decide_url)
        except ValueError as exc:
            raise UsageError("--decide-url: %s, got %r" % (exc, args.decide_url))
    if args.decide_timeout is not None and not decider.TIMEOUT_MIN <= args.decide_timeout <= decider.TIMEOUT_MAX:
        raise UsageError("--decide-timeout must be %d..%d seconds" % (decider.TIMEOUT_MIN, decider.TIMEOUT_MAX))
    if cfg is None and not given:
        return path, None, None, None, None  # first install, nothing asked: off, and no file
    new = dict(cfg or {"decisions": False, "session_rules": False, "decide_url": None,
                       "decide_timeout_s": decider.TIMEOUT_DEFAULT, "tools": False})
    if args.decisions is not None:
        new["decisions"] = args.decisions == "on"
    if args.session_rules is not None:
        new["session_rules"] = args.session_rules == "on"
    if args.decide_url is not None:
        new["decide_url"] = url
    if args.decide_timeout is not None:
        new["decide_timeout_s"] = args.decide_timeout
    if getattr(args, "tools", None) is not None:
        new["tools"] = args.tools == "on"
    if new["decisions"] and not new.get("decide_url"):
        raise UsageError("--decisions on needs a decide URL: pass --decide-url https://... "
                         "(http:// only for localhost or 127.0.0.1)")
    if new.get("tools") and not new.get("decide_url"):
        raise UsageError("--tools on needs the hub's HTTPS address: pass --decide-url https://... "
                         "(http:// only for localhost or 127.0.0.1)")
    text = dump_decide_config(new)
    return path, new, old_text, text, None

# --------------------------------------------------------------------------- tools: the MCP server (2.2)

def find_claude(explicit=None):
    """The `claude` executable: --claude, else the one on PATH, else None."""
    if explicit:
        p = os.path.abspath(os.path.expanduser(explicit))
        return p if os.path.isfile(p) else None
    found = shutil.which("claude")
    return os.path.abspath(found) if found else None


def build_mcp_entry(host: str, token, config: Path, token_file=None, python=None, server=None) -> dict:
    """The stdio server entry for `claude mcp add-json` (no timeout, no env)."""
    exe, prefix = python or (sys.executable, [])
    args = list(prefix) + [str(server or MCP_SRC), "--host", host]
    args += ["--token-file", token_file] if token_file else ["--token", token]
    args += ["--config", str(config)]
    return {"type": "stdio", "command": exe, "args": args}


def claude_commands(entry):
    """[(argv after `claude`, what it does)] for turning tools on (entry) or off (None)."""
    remove = (["mcp", "remove", "--scope", "user", MCP_SERVER], "remove any earlier registration")
    if entry is None:
        return [remove]
    return [remove, (["mcp", "add-json", "--scope", "user", MCP_SERVER,
                      json.dumps(entry, separators=(",", ":"))], "register the server")]


_CMD_UNSAFE = re.compile(r'[%^&|<>!]')


def _cmd_shim_problem(claude: str, argv) -> str:
    """A .cmd/.bat claude (npm on Windows) runs through cmd.exe, which changes some characters."""
    if claude.lower().endswith((".cmd", ".bat")) and any(_CMD_UNSAFE.search(a) for a in argv):
        return ("%s is a batch file, and the server entry contains a character cmd.exe would change "
                "(one of %% ^ & | < > !); use Claude Code's native build or paths without them" % claude)
    return ""


def run_claude(claude: str, argv, cwd=None):
    """(returncode, combined output). Arguments as a list: no shell, no quoting by us. `cwd` matters for
    `--scope local`, which Claude Code keys on the folder it is run in."""
    try:
        proc = subprocess.run([claude] + list(argv), stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=CLAUDE_TIMEOUT, cwd=cwd)
        return proc.returncode, ((proc.stdout or "") + (proc.stderr or "")).strip()
    except (OSError, subprocess.SubprocessError) as exc:
        return 1, "could not run %s: %s" % (claude, exc)


def _masked(text: str, secrets) -> str:
    for secret in sorted({x for x in secrets if x}, key=len, reverse=True):
        text = text.replace(secret, mask(secret))
    return text


def show_cmd(claude: str, argv, secrets=()) -> str:
    """The command line as it would be typed on this OS (POSIX shell quoting, or Windows rules)."""
    if os.name == "nt":
        text = subprocess.list2cmdline([claude] + list(argv))
    else:
        import shlex
        text = " ".join(shlex.quote(a) for a in [claude] + list(argv))
    return _masked(text, secrets)


def _first_line(text: str, secrets=()) -> str:
    line = text.splitlines()[0][:300] if text else "no output"
    return _masked(line, secrets)


def set_tools(claude, entry, dry_run: bool, out, secrets=()) -> bool:
    """Register (entry) or unregister (None) the server through `claude mcp`. True on success."""
    for argv, what in claude_commands(entry):
        problem = _cmd_shim_problem(claude, argv)
        if problem:
            out.write("  tools: NOT registered: %s\n" % problem)
            return False
    ok = True
    for argv, what in claude_commands(entry):
        if dry_run:
            out.write("Would run (%s): %s\n" % (what, show_cmd(claude, argv, secrets)))
            continue
        code, text = run_claude(claude, argv)
        if argv[1] == "remove":
            if code != 0 and "No MCP server" not in text:
                out.write("  tools: `claude mcp remove` said: %s\n" % _first_line(text, secrets))
            continue
        if code != 0:
            out.write("  tools: `claude mcp add-json` failed (exit %d): %s\n" % (code, _first_line(text, secrets)))
            ok = False
    return ok


def apply_permission(data: dict, want: bool, marker: Path, dry_run: bool) -> str:
    """Add or remove MCP_PERMISSION in permissions.allow; returns "added", "removed" or "".

    Added only when absent (the marker then records that this installer added it); removed
    only when the marker says so, so a user's own identical entry stays."""
    perms = data.get("permissions")
    if perms is not None and not isinstance(perms, dict):
        raise Refused("'permissions' in the settings file is not an object. Nothing was changed.")
    allow = (perms or {}).get("allow")
    if allow is not None and not isinstance(allow, list):
        raise Refused("'permissions.allow' in the settings file is not an array. Nothing was changed.")
    if want:
        if allow is not None and MCP_PERMISSION in allow:
            return ""
        data.setdefault("permissions", {}).setdefault("allow", []).append(MCP_PERMISSION)
        if not dry_run:
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text(MCP_PERMISSION + "\n", encoding="utf-8")
        return "added"
    if not marker.is_file():
        return ""
    if allow is not None and MCP_PERMISSION in allow:
        allow.remove(MCP_PERMISSION)
        if not allow:
            del data["permissions"]["allow"]
            if not data["permissions"]:
                del data["permissions"]
    if not dry_run:
        try:
            marker.unlink()
        except OSError:
            pass
    return "removed"


def claude_knows_server(claude):
    """(True/False/None, detail) from `claude mcp get bridge` (None: could not ask)."""
    if not claude:
        return None, "claude is not on PATH"
    code, text = run_claude(claude, ["mcp", "get", MCP_SERVER])
    if code != 0:
        return False, _first_line(text)
    status = [ln.strip() for ln in text.splitlines() if ln.strip().lower().startswith("status")]
    return True, (status[0] if status else "listed")

# --------------------------------------------------------------------------- validation

def validate_host(host: str):
    if not re.fullmatch(r"[a-z0-9-]{1,32}", host or ""):
        raise UsageError("--host must match [a-z0-9-]{1,32}, got %r" % host)


def validate_url(url: str):
    try:
        parts = urlsplit(url)
        ok = parts.scheme in ("http", "https") and bool(parts.hostname)
        parts.port  # raises ValueError if malformed
    except ValueError:
        ok = False
    if not ok or re.search(r"\s", url):
        raise UsageError("--url must be an http:// or https:// URL with a host, got %r" % url)


def validate_token(token: str):
    if not token or re.search(r"\s", token):
        raise UsageError("the token must be non-empty and contain no whitespace")


def mask(token) -> str:
    if not isinstance(token, str) or not token:
        return "(none)"
    if len(token) < 8:
        return "****"
    return "****" + token[-4:]


# A bearer token inside a JSON string, escapes included.
_BEARER_IN_JSON = re.compile(r'(Bearer )((?:\\.|[^"\\\s])+)')


def mask_bearers(text: str) -> str:
    """Mask every bearer token in a dry-run diff, so the token is never printed."""
    return _BEARER_IN_JSON.sub(lambda m: m.group(1) + mask(m.group(2)), text)


# --------------------------------------------------------------------------- commands

def _commit(path: Path, old_text, new_text: str, dry_run: bool, out, secrets=()) -> int:
    """Write (or diff) and return 0 if changed, 1 if already identical."""
    if old_text is not None and old_text == new_text:
        out.write("No change: %s already up to date.\n" % path)
        return 1
    if dry_run:
        diff = difflib.unified_diff(
            (old_text or "").splitlines(keepends=True), new_text.splitlines(keepends=True),
            fromfile=str(path) + (" (missing)" if old_text is None else ""), tofile=str(path) + " (after)")
        text = "".join(diff)
        for secret in sorted({x for x in secrets if x}, key=len, reverse=True):
            text = text.replace(secret, mask(secret))
        text = mask_bearers(text)
        out.write(text if text else "(no textual change)\n")
        out.write("\nDry run: nothing was written.\n")
        return 1
    return 0


def _old_tokens(data: dict):
    tokens = {handler_token(h) for _, h in find_ours(data)}
    tokens |= {_arg(h, "--token") for _, _, h in find_decide(data)}
    return tokens - {None}


def bridge_dir(settings_path: Path) -> Path:
    """<settings dir>/bridge: where the hooks' copy of bridge_post.py and its log live."""
    return settings_path.parent / BRIDGE_DIR


def _python_works(exe: str, prefix) -> bool:
    try:
        return subprocess.run([exe] + list(prefix) + ["-c", PY_CHECK], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def python_candidates():
    """Interpreters to try, most upgrade-proof first.

    Windows: the `py` launcher, whose path stays the same across Python upgrades.
    Linux and macOS: /usr/bin/python3 (the system interpreter). Then the Python
    running this installer, whose path can change when Python is upgraded.
    """
    out = []
    if os.name == "nt":
        launcher = shutil.which("py")
        windir = os.environ.get("SystemRoot") or os.environ.get("WINDIR")
        if not launcher and windir and os.path.isfile(os.path.join(windir, "py.exe")):
            launcher = os.path.join(windir, "py.exe")
        if launcher:
            out.append((os.path.abspath(launcher), ["-3"]))
    elif os.path.isfile("/usr/bin/python3"):
        out.append(("/usr/bin/python3", []))
    if sys.executable:
        out.append((sys.executable, []))
    return out


def choose_python(explicit=None):
    if explicit:
        exe = os.path.abspath(explicit)
        if not os.path.isfile(exe) or not _python_works(exe, []):
            raise UsageError("--python %r is not a working Python 3.9+" % explicit)
        return exe, []
    for exe, prefix in python_candidates():
        if _python_works(exe, prefix):
            return exe, prefix
    raise UsageError("no working Python 3.9+ found to run the hooks; pass --python")


def _install_poster(dest: Path, dry_run: bool, out, src_path: Path = POSTER_SRC) -> None:
    src = src_path.read_bytes()
    if dest.is_file() and dest.read_bytes() == src:
        return
    if dry_run:
        out.write("Would copy %s to %s\n" % (src_path.name, dest))
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".tmp")
    tmp.write_bytes(src)
    os.replace(tmp, dest)


def cmd_install(args, out) -> int:
    validate_host(args.host)
    validate_url(args.url)
    token, token_file = args.token, None
    if args.token_file:
        token_file = str(Path(os.path.expanduser(args.token_file)).resolve())
        try:
            token = Path(token_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise UsageError("cannot read --token-file: %s" % exc)
    validate_token(token)
    decider = _load_decider()
    old_cfg = read_decide_config(resolve_config_path(getattr(args, "config", None)), decider)[0]
    cfg_path, cfg, cfg_old, cfg_new, cfg_warning = plan_decide_config(args, decider)
    python = choose_python(args.python)
    path = resolve_settings_path(args.settings)
    poster = bridge_dir(path) / POSTER_NAME
    decide_script = bridge_dir(path) / DECIDER_NAME
    data, old_text = read_settings(path)
    secrets = _old_tokens(data) | {token}
    apply_install(data, args.host, args.url, None if token_file else token, token_file=token_file,
                  python=python, poster=poster)
    decisions_on = bool(cfg and cfg["decisions"])
    decide_handler = None
    if decisions_on:
        decide_handler = build_decide_handler(args.host, None if token_file else token, cfg["decide_timeout_s"],
                                              Path(os.path.abspath(str(cfg_path))), token_file=token_file,
                                              python=python, decider=decide_script)
    apply_decide(data, decide_handler)
    if cfg_warning:
        out.write("WARNING: %s. The decide hook is not registered.\n" % cfg_warning)
    # The scripts and the config go in place before the settings that point at them.
    _install_poster(poster, args.dry_run, out)
    if decisions_on:
        _install_poster(decide_script, args.dry_run, out, DECIDER_SRC)
    tools_note = _install_tools(args, out, cfg, old_cfg, cfg_path, data, path, python, token, token_file, secrets)
    if tools_note is not None and cfg is not None and cfg_new is not None:
        cfg_new = dump_decide_config(cfg)
    new_text = dump(data)
    cfg_changed = cfg_new is not None and cfg_new != cfg_old
    if cfg_changed:
        if args.dry_run:
            diff = difflib.unified_diff((cfg_old or "").splitlines(keepends=True), cfg_new.splitlines(keepends=True),
                                        fromfile=str(cfg_path) + (" (missing)" if cfg_old is None else ""),
                                        tofile=str(cfg_path) + " (after)")
            out.write("".join(diff))
        else:
            write_private(cfg_path, cfg_new)
    if _commit(path, old_text, new_text, args.dry_run, out, secrets):
        if cfg_changed and not args.dry_run:
            out.write("Decisions config written: %s\n" % cfg_path)
            _describe_decisions(cfg, cfg_path, out)
        return EXIT_OK
    real, backup = atomic_write(path, new_text)
    out.write("Bridge hooks installed for host '%s'.\n" % args.host)
    out.write("  file:    %s\n" % real)
    out.write("  url:     %s\n" % hook_url(args.url))
    out.write("  events:  %s\n" % ", ".join(e for e, _, _ in EVENTS))
    out.write("  runs:    %s\n" % " ".join([python[0]] + python[1] + [str(poster)]))
    out.write("  token:   %s\n" % ("file " + token_file if token_file else mask(token)))
    if backup:
        out.write("  backup:  %s\n" % backup)
    if cfg is not None or cfg_warning:
        _describe_decisions(cfg, cfg_path, out)
    out.write("Running sessions pick the hooks up without a restart (they appear at their next event). Labels (%s) are\n"
              "read when a session starts: start labelled sessions with bridge-session.\n"
              "Failures are logged to %s; check with: status\n" % (LABEL_VAR, poster.with_name(LOG_NAME)))
    return EXIT_OK


def _install_tools(args, out, cfg, old_cfg, cfg_path, data, path, python, token, token_file, secrets):
    """Tools (2.2): touched only when --tools is given or they are already on. Returns a note or None.

    Mutates cfg["tools"] to what really happened, and data's permissions.allow."""
    was_on = bool(old_cfg and old_cfg.get("tools"))
    want = bool(cfg and cfg.get("tools"))
    if not (want or args.tools == "off" or was_on):
        return None
    claude = find_claude(getattr(args, "claude", None))
    marker = bridge_dir(path) / PERMISSION_MARKER
    if want and not claude:
        cfg["tools"] = was_on
        note = "claude is not on PATH (or --claude), so tools were left %s" % ("on" if was_on else "off")
    elif want:
        decide_script = bridge_dir(path) / DECIDER_NAME
        mcp_script = bridge_dir(path) / MCP_NAME
        _install_poster(decide_script, args.dry_run, out, DECIDER_SRC)  # the server uses its rules
        _install_poster(mcp_script, args.dry_run, out, MCP_SRC)
        entry = build_mcp_entry(args.host, None if token_file else token, Path(os.path.abspath(str(cfg_path))),
                                token_file=token_file, python=python, server=mcp_script)
        if set_tools(claude, entry, args.dry_run, out, secrets):
            apply_permission(data, True, marker, args.dry_run)
            note = "on: server '%s' registered at user scope with %s; %s allowed" % (MCP_SERVER, claude, MCP_PERMISSION)
        else:
            cfg["tools"] = False
            apply_permission(data, False, marker, args.dry_run)
            note = "OFF: the server could not be registered (see above)"
    else:
        if claude:
            set_tools(claude, None, args.dry_run, out, secrets)
            note = "off: server '%s' removed from Claude Code" % MCP_SERVER
        else:
            note = ("off in %s, so new sessions get no tools; claude is not on PATH, so its registration "
                    "(if any) was not removed" % cfg_path)
        if cfg is not None:
            cfg["tools"] = False
        apply_permission(data, False, marker, args.dry_run)
    out.write("  tools: %s\n" % note)
    return note


def _describe_decisions(cfg, cfg_path: Path, out) -> None:
    if not cfg:
        out.write("  decisions: off (%s)\n" % cfg_path)
        return
    out.write("  decisions: %s (%s)\n" % ("on" if cfg["decisions"] else "off", cfg_path))
    if cfg["decisions"]:
        out.write("  session rules: %s\n" % ("on" if cfg["session_rules"] else "off"))
        out.write("  decide url: %s (hook time-out %d s)\n" % (cfg["decide_url"], cfg["decide_timeout_s"]))


def _remove_bridge_dir(d: Path, dry_run: bool, out) -> None:
    files = [d / POSTER_NAME, d / LOG_NAME, d / DECIDER_NAME, d / DECIDE_LOG_NAME, d / MCP_NAME, d / MCP_LOG_NAME,
             d / PERMISSION_MARKER]
    present = [f for f in files if f.is_file()]
    if not present:
        return
    if dry_run:
        out.write("Would remove %s\n" % ", ".join(str(f) for f in present))
        return
    for f in present:
        f.unlink()
    try:
        d.rmdir()  # only if nothing else is in it
    except OSError:
        pass


def cmd_uninstall(args, out) -> int:
    path = resolve_settings_path(args.settings)
    if not path.exists():
        out.write("Nothing to do: %s does not exist.\n" % path)
        return EXIT_OK
    data, old_text = read_settings(path)
    secrets = _old_tokens(data)
    removed = apply_uninstall(data)
    cfg_path = resolve_config_path(getattr(args, "config", None))
    perm = _uninstall_tools(args, data, path, cfg_path, out)
    if not removed and not perm:
        _remove_bridge_dir(bridge_dir(path), args.dry_run, out)
        out.write("Nothing to do: no Bridge hooks found in %s.\n" % path)
        _say_config_kept(cfg_path, out)
        return EXIT_OK
    new_text = dump(data)
    if _commit(path, old_text, new_text, args.dry_run, out, secrets):
        _remove_bridge_dir(bridge_dir(path), True, out)
        return EXIT_OK
    real, backup = atomic_write(path, new_text)
    _remove_bridge_dir(bridge_dir(path), False, out)
    out.write("Removed %d Bridge hook handler(s) from %s.\n" % (removed, real))
    if backup:
        out.write("  backup: %s\n" % backup)
    _say_config_kept(cfg_path, out)
    return EXIT_OK


def _uninstall_tools(args, data, path, cfg_path, out) -> str:
    """Unregister the MCP server (when this host had tools) and drop the permission we added."""
    d = bridge_dir(path)
    cfg = read_decide_config(cfg_path, _load_decider())[0]
    had = (d / PERMISSION_MARKER).is_file() or (d / MCP_NAME).is_file() or bool(cfg and cfg.get("tools"))
    if not had:
        return ""
    claude = find_claude(getattr(args, "claude", None))
    if claude:
        set_tools(claude, None, args.dry_run, out, _old_tokens(data))
        out.write("  tools: server '%s' removed from Claude Code\n" % MCP_SERVER)
    else:
        out.write("  tools: claude is not on PATH, so the server '%s' could not be unregistered; run "
                  "`claude mcp remove --scope user %s` yourself\n" % (MCP_SERVER, MCP_SERVER))
    return apply_permission(data, False, d / PERMISSION_MARKER, args.dry_run)


def _say_config_kept(cfg_path: Path, out) -> None:
    if cfg_path.exists():
        out.write("Left %s in place (the decisions settings); delete it yourself if you no longer want it.\n" % cfg_path)


def check_health(base: str, timeout: float = 2.0):
    url = base.rstrip("/") + "/healthz"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout) as resp:
            return 200 <= resp.status < 300, "HTTP %d" % resp.status
    except urllib.error.HTTPError as exc:
        return False, "HTTP %d" % exc.code
    except Exception as exc:  # URLError, timeout, refused ...
        reason = getattr(exc, "reason", exc)
        return False, str(reason)


def _tail(path: Path, n: int):
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    return lines[-n:]


def _status_command_hooks(handlers, out):
    """Check the files the hooks need, run one end to end, show recent failures.

    Returns True when the end-to-end test passed, False when it failed or could
    not run, None when there are no command hooks to test."""
    if not handlers:
        return None
    h = handlers[0]
    exe, poster = h.get("command"), handler_poster(h)
    out.write("  runs:    %s\n" % " ".join(str(x) for x in [exe] + h["args"][:_poster_index(h) + 1]))
    problems = []
    if not (isinstance(exe, str) and (os.path.isfile(exe) or shutil.which(exe))):
        problems.append("Python not found: %s" % exe)
    if not (poster and os.path.isfile(poster)):
        problems.append("script not found: %s" % poster)
    for p in problems:
        out.write("  PROBLEM: %s; run install again.\n" % p)
    result = ""
    if not problems:
        try:
            proc = subprocess.run([exe] + h["args"] + ["--check"], stdin=subprocess.DEVNULL, capture_output=True,
                                  text=True, timeout=int(h.get("timeout", 5)) + 10)
            result = (proc.stdout.strip() or proc.stderr.strip() or "no output (exit %d)" % proc.returncode)
            result = result.splitlines()[-1]
        except (OSError, subprocess.SubprocessError) as exc:
            result = "failed: could not run the hook (%s)" % exc
    verdict = None if problems else result.startswith("ok")
    # Kept for the RESULT line: a reader who skips to the end must find the reason there.
    _status_command_hooks.why = "; ".join(problems) if problems else ("" if verdict else result)
    # The log first, the verdict last: old failures must not read as the answer.
    if poster:
        log = Path(poster).with_name(LOG_NAME)
        recent = _tail(log, 3)
        if recent:
            if verdict:
                out.write("  earlier failures, from before the successful test below (%s):\n" % log)
            else:
                out.write("  recent failures (%s):\n" % log)
            for line in recent:
                out.write("    %s\n" % line)
    if not problems:
        out.write("  end-to-end: %s\n" % result)
    return verdict


def cmd_status(args, out) -> int:
    path = resolve_settings_path(args.settings)
    data, _ = read_settings(path)
    ours = list(find_ours(data))
    out.write("settings file: %s%s\n" % (path, "" if path.exists() else " (missing)"))
    base = args.url
    verdict = None
    if not ours:
        out.write("Bridge hooks: NOT installed\n")
    else:
        events = sorted({e for e, _ in ours})
        missing = [e for e, _, _ in EVENTS if e not in events]
        hosts = sorted({str(handler_host(h)) for _, h in ours})
        urls = sorted({str(handler_url(h)) for _, h in ours})
        tokens = sorted({handler_token_desc(h) for _, h in ours})
        legacy = sum(1 for _, h in ours if is_legacy_http(h))
        out.write("Bridge hooks: installed (%d handlers on %d events)\n" % (len(ours), len(events)))
        out.write("  host:    %s\n" % ", ".join(hosts))
        out.write("  url:     %s\n" % ", ".join(urls))
        out.write("  token:   %s\n" % ", ".join(tokens))
        if legacy:
            out.write("  WARNING: %d old http handler(s), which Claude Code blocks for LAN addresses; run install again.\n" % legacy)
        if missing:
            out.write("  missing events: %s\n" % ", ".join(missing))
        if len(hosts) > 1 or len(urls) > 1:
            out.write("  WARNING: handlers disagree about host/url; run install again.\n")
        verdict = _status_command_hooks([h for _, h in ours if is_command(h)], out)
        if not base:
            base = base_url_of(urls[0])
    if base:
        ok, why = check_health(base)
        out.write("hub %s: %s (%s)\n" % (base.rstrip("/") + "/healthz", "reachable" if ok else "unreachable", why))
    else:
        out.write("hub: not checked (no --url and nothing installed)\n")
    _status_decisions(args, data, out)
    _status_tools(args, data, path, out)
    if ours and verdict is True:
        out.write("RESULT: OK. This host's events reach the hub.\n")
    elif ours and verdict is False:
        why = getattr(_status_command_hooks, "why", "")
        # One line, last, with the reason in it: "see above" sent a reader hunting (fawkes, 17 December 2026).
        out.write("RESULT: PROBLEM. %s\n" % (why or "See the end-to-end and PROBLEM lines above."))
    return EXIT_OK


def _status_decisions(args, data: dict, out) -> None:
    """Lines about the decide hook. They never change the RESULT verdict."""
    cfg_path = resolve_config_path(getattr(args, "config", None))
    registered = [(e, g, h) for e, g, h in find_decide(data)]
    cfg, _, problem = read_decide_config(cfg_path, _load_decider())
    if problem:
        out.write("decisions: off (%s)\n" % problem)
    elif cfg is None:
        out.write("decisions: off (no %s)\n" % cfg_path)
    else:
        out.write("decisions: %s (%s)\n" % ("on" if cfg["decisions"] else "off", cfg_path))
        out.write("session rules: %s\n" % ("on" if cfg["session_rules"] else "off"))
        out.write("decide url: %s\n" % (cfg["decide_url"] or "(none)"))
    on = bool(cfg and cfg["decisions"])
    if registered:
        e, _, h = registered[0]
        script = h["args"][_decide_index(h)]
        out.write("decide hook: registered on %s (time-out %s s), runs %s\n" % (e, h.get("timeout"), script))
        if not os.path.isfile(script):
            out.write("  PROBLEM: script not found: %s; run install again.\n" % script)
        if not on:
            out.write("  NOTE: the decide hook is registered but decisions are off, so it does nothing; "
                      "run install again to remove it.\n")
    elif on:
        out.write("decide hook: NOT registered although decisions are on; run install again.\n")
    if on:
        ok, why = check_health(cfg["decide_url"])
        out.write("decide hub %s: %s (%s); the token is exercised on the first real request\n"
                  % (cfg["decide_url"] + "/healthz", "reachable" if ok else "unreachable", why))


def _status_tools(args, data: dict, path: Path, out) -> None:
    """Lines about the report and ask tools. They never change the RESULT verdict."""
    cfg = read_decide_config(resolve_config_path(getattr(args, "config", None)), _load_decider())[0]
    on = bool(cfg and cfg.get("tools"))
    out.write("tools: %s\n" % ("on" if on else "off"))
    script = bridge_dir(path) / MCP_NAME
    allow = (data.get("permissions") or {}).get("allow") if isinstance(data.get("permissions"), dict) else None
    allowed = isinstance(allow, list) and MCP_PERMISSION in allow
    if not on and not script.is_file() and not (bridge_dir(path) / PERMISSION_MARKER).is_file():
        return
    known, detail = claude_knows_server(find_claude(getattr(args, "claude", None)))
    if known is None:
        out.write("  Claude Code: not asked (%s)\n" % detail)
    elif known:
        out.write("  Claude Code knows the server '%s' (%s)\n" % (MCP_SERVER, detail))
    else:
        out.write("  Claude Code does NOT list the server '%s' (%s)%s\n"
                  % (MCP_SERVER, detail, "; run install again" if on else ""))
    if on:
        if not script.is_file():
            out.write("  PROBLEM: script not found: %s; run install again.\n" % script)
        out.write("  permission %s: %s\n" % (MCP_PERMISSION, "allowed" if allowed else
                                           "NOT in permissions.allow, so the tools will ask before each use"))
        if not cfg.get("decisions"):
            ok, why = check_health(cfg["decide_url"])
            out.write("  hub %s/healthz: %s (%s)\n" % (cfg["decide_url"], "reachable" if ok else "unreachable", why))
    elif known:
        out.write("  NOTE: tools are off, so the server lists no tools; run install --tools off to unregister it.\n")

# --------------------------------------------------------------------------- the controller's tools (PHASE4 5)

CONTROL_NAME = "bridge_control.py"
CONTROL_SRC = Path(__file__).resolve().with_name(CONTROL_NAME)
CONTROL_LOG_NAME = "control.log"
CONTROL_SERVER = "bridge-control"   # tools are mcp__bridge-control__*
CONTROL_STATE = "controller.json"   # beside the scripts: the folder, host, url and token file last installed
CONTROL_TIMEOUT = 10.0


def controller_entry(host: str, url: str, token_file: str, python=None, server=None) -> dict:
    """The stdio entry for `claude mcp add-json --scope local` (no token, only the file's path)."""
    exe, prefix = python or (sys.executable, [])
    args = list(prefix) + [str(server or CONTROL_SRC), "--url", url, "--host", host, "--token-file", token_file]
    return {"type": "stdio", "command": exe, "args": args}


def controller_commands(entry):
    """[(argv after `claude`, what it does)], each run with cwd = the agent's folder."""
    remove = (["mcp", "remove", "--scope", "local", CONTROL_SERVER], "remove any earlier registration")
    if entry is None:
        return [remove]
    return [remove, (["mcp", "add-json", "--scope", "local", CONTROL_SERVER,
                      json.dumps(entry, separators=(",", ":"))], "register the server for this folder only")]


def _read_token_file(path: str):
    """(ok, words). Never returns the token."""
    try:
        with open(path, encoding="utf-8") as fh:
            tok = fh.read(4096).strip()
    except OSError as exc:
        return False, "cannot be read (%s)" % type(exc).__name__
    if not tok or re.search(r"\s", tok):
        return False, "does not hold a single token"
    if len(tok) < 32:
        return False, "holds a token shorter than 32 characters"
    return True, "readable"


def controller_hub_check(url: str, host: str, token_file: str):
    """(ok, words) from GET /control/status with the controller's token. Not a hello: a hello would
    move the controller's mark away from the running session."""
    try:
        with open(token_file, encoding="utf-8") as fh:
            tok = fh.read(4096).strip()
    except OSError:
        return False, "not asked (no token)"
    opener = _load_decider().build_opener()
    req = urllib.request.Request(url.rstrip("/") + "/control/status", method="GET",
                                 headers={"Authorization": "Bearer " + tok, "X-Bridge-Host": host})
    try:
        with opener.open(req, timeout=CONTROL_TIMEOUT) as resp:
            body = json.loads(resp.read(4 * 1024 * 1024).decode("utf-8"))
    except urllib.error.HTTPError as exc:
        why = {401: "the hub does not accept this token", 403: "the hub refuses this token here",
               404: "the controller is switched off on the hub (BRIDGE_CONTROLLER_TOKEN unset)"}
        return False, "HTTP %d: %s" % (exc.code, why.get(exc.code, "error"))
    except Exception as exc:  # noqa: BLE001
        return False, "unreachable (%s)" % type(getattr(exc, "reason", exc)).__name__
    if not isinstance(body, dict):
        return False, "odd answer"
    needs = body.get("needs") if isinstance(body.get("needs"), list) else []
    sessions = body.get("sessions") if isinstance(body.get("sessions"), list) else []
    marked = any(isinstance(s, dict) and s.get("self") for s in sessions)
    return True, "answers%s; %d need Joe, %d sessions; %s" % (
        ", PAUSED by Joe" if body.get("paused") else ", not paused", len(needs), len(sessions),
        "a controller session is marked" if marked else "no controller session is marked yet")


def _claude_get(claude, cwd):
    """(listed, scope words) for `claude mcp get bridge-control` run in `cwd`."""
    code, text = run_claude(claude, ["mcp", "get", CONTROL_SERVER], cwd=cwd)
    if code != 0:
        return False, ""
    scope = [ln.strip() for ln in text.splitlines() if ln.strip().lower().startswith("scope")]
    return True, scope[0] if scope else "listed"


ALLOW_LEVELS = ("all", "reads", "none")
CONTROL_PREFIX = "mcp__%s" % CONTROL_SERVER


def control_tools():
    """(reads, acts): the tool names from bridge_control.py's own table, so the entries cannot drift."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("bridge_control_for_install", str(CONTROL_SRC))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return tuple(mod.READ_TOOLS), tuple(mod.ACT_TOOLS)


def control_allow_entries(level: str):
    reads, acts = control_tools()
    names = {"all": reads + acts, "reads": reads, "none": ()}[level]
    return ["%s__%s" % (CONTROL_PREFIX, n) for n in names]


def local_settings_path(folder: str) -> Path:
    """The agent folder's own local settings: entries there affect no other project."""
    return Path(folder) / ".claude" / "settings.local.json"


def _allow_list(data: dict, path: Path):
    perms = data.get("permissions")
    if perms is not None and not isinstance(perms, dict):
        raise Refused("'permissions' in %s is not an object. Nothing was changed." % path)
    allow = (perms or {}).get("allow")
    if allow is not None and not isinstance(allow, list):
        raise Refused("'permissions.allow' in %s is not an array. Nothing was changed." % path)
    return allow


def apply_control_allow(folder: str, want, added_before, dry_run: bool, out):
    """Make the entries this installer keeps in <folder>/.claude/settings.local.json exactly `want`.

    Adds what is missing (and remembers it as ours); removes only entries it added earlier and no longer
    wants. Entries it did not add, and every other key, are never touched. Returns the entries it now owns."""
    path = local_settings_path(folder)
    data, old_text = read_settings(path)  # Refused if not JSON or not an object
    allow = _allow_list(data, path)
    current = list(allow or [])
    owned = []
    for e in added_before:
        if e in current and e not in want:
            current.remove(e)
        elif e in current:
            owned.append(e)
    for e in want:
        if e not in current:
            current.append(e)
            owned.append(e)
    if current != list(allow or []):
        if current:
            data.setdefault("permissions", {})["allow"] = current
        else:
            del data["permissions"]["allow"]
            if not data["permissions"]:
                del data["permissions"]
        new_text = dump(data)
        if old_text is None or new_text != old_text:
            added = [e for e in current if e not in (allow or [])]
            gone = [e for e in (allow or []) if e not in current]
            if dry_run:
                out.write("Would change %s: allow %s; remove %s\n" % (path, ", ".join(added) or "nothing",
                                                                       ", ".join(gone) or "nothing"))
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                atomic_write(path, new_text)
                out.write("  permissions in %s: %d added, %d removed\n" % (path, len(added), len(gone)))
    return owned


def control_allowed(folder: str, user_settings: Path):
    """{tool name: True (allowed without asking) / False (will ask)}, and the broad entries seen."""
    broad = []
    entries = set()
    for where, path in (("local", local_settings_path(folder)), ("user", user_settings)):
        try:
            data, _ = read_settings(path)
            allow = _allow_list(data, path) or []
        except Refused:
            continue
        for e in allow:
            if not isinstance(e, str):
                continue
            entries.add(e)
            if e in (CONTROL_PREFIX, CONTROL_PREFIX + "__*"):
                broad.append("%s in %s settings" % (e, where))
    reads, acts = control_tools()
    return {n: bool(broad) or ("%s__%s" % (CONTROL_PREFIX, n)) in entries for n in reads + acts}, broad


def _controller_state(path: Path) -> dict:
    try:
        data = json.loads(path.read_bytes().decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _controller_args(args, out):
    """Fill --dir, --host, --url, --token-file from the last install where not given."""
    state = _controller_state(bridge_dir(resolve_settings_path(args.settings)) / CONTROL_STATE)
    for key in ("dir", "host", "url", "token_file"):
        if not getattr(args, key, None) and isinstance(state.get(key), str):
            setattr(args, key, state[key])
    return state


def cmd_controller(args, out) -> int:
    return {"install": controller_install, "status": controller_status,
            "uninstall": controller_uninstall}[args.action](args, out)


def _agent_dir(args) -> str:
    if not args.dir:
        raise UsageError("--dir is required: the agent's folder (the controller's sessions start there)")
    d = os.path.abspath(os.path.expanduser(args.dir))
    if not os.path.isdir(d):
        raise UsageError("--dir %r is not a folder" % args.dir)
    return d


def controller_install(args, out) -> int:
    validate_host(args.host or "")
    folder = _agent_dir(args)
    decider = _load_decider()
    try:
        url = decider.validate_decide_url(args.url or "")
    except ValueError:
        raise UsageError("--url must be the hub's https:// address (http:// only for localhost or 127.0.0.1): "
                         "the controller's token never crosses the network in the clear")
    if not args.token_file:
        raise UsageError("--token-file is required (the token itself is never put on a command line)")
    token_file = str(Path(os.path.expanduser(args.token_file)).resolve())
    ok, words = _read_token_file(token_file)
    if not ok:
        raise UsageError("--token-file %s %s" % (token_file, words))
    claude = find_claude(args.claude)
    if not claude:
        raise UsageError("claude is not on PATH (pass --claude PATH); the controller's tools are registered "
                         "through Claude Code's own command")
    local = local_settings_path(folder)
    _allow_list(read_settings(local)[0], local)  # refuse a broken local settings file before changing anything
    python = choose_python(args.python)
    d = bridge_dir(resolve_settings_path(args.settings))
    before = _controller_state(d / CONTROL_STATE)
    added_before = [e for e in before.get("allow_added", []) if isinstance(e, str)] \
        if before.get("dir") == folder else []
    server = d / CONTROL_NAME
    entry = controller_entry(args.host, url, token_file, python=python, server=server)
    for argv, _ in controller_commands(entry):
        problem = _cmd_shim_problem(claude, argv)
        if problem:
            raise Refused(problem)
    for src in (CONTROL_SRC, MCP_SRC, DECIDER_SRC):  # the server imports the other two from beside itself
        _install_poster(d / src.name, args.dry_run, out, src)
    for argv, what in controller_commands(entry):
        if args.dry_run:
            out.write("Would run in %s (%s): %s\n" % (folder, what, show_cmd(claude, argv)))
            continue
        code, text = run_claude(claude, argv, cwd=folder)
        if argv[1] == "remove":
            if code != 0 and "No MCP server" not in text:
                out.write("  `claude mcp remove` said: %s\n" % _first_line(text))
            continue
        if code != 0:
            out.write("`claude mcp add-json` failed (exit %d): %s\n" % (code, _first_line(text)))
            return EXIT_REFUSED
    owned = apply_control_allow(folder, control_allow_entries(args.allow), added_before, args.dry_run, out)
    state = json.dumps({"dir": folder, "host": args.host, "url": url, "token_file": token_file,
                        "allow": args.allow, "allow_added": owned}, indent=2) + "\n"
    if args.dry_run:
        out.write("Would write %s\nDry run: nothing was changed.\n" % (d / CONTROL_STATE))
        return EXIT_OK
    (d / CONTROL_STATE).write_bytes(state.encode("utf-8"))
    out.write("Controller tools registered for %s only (claude mcp, scope local, server '%s').\n"
              % (folder, CONTROL_SERVER))
    out.write("  runs:  %s\n" % " ".join([python[0]] + python[1] + [str(server)]))
    out.write("  hub:   %s as host %s, token from %s\n" % (url, args.host, token_file))
    out.write("Sessions started in that folder get the tools at their next start; other sessions never do.\n")
    return controller_status(args, out)


def controller_status(args, out) -> int:
    _controller_args(args, out)
    d = bridge_dir(resolve_settings_path(args.settings))
    problems = []
    out.write("controller tools (%s)\n" % CONTROL_SERVER)
    script = d / CONTROL_NAME
    missing = [p.name for p in (script, d / MCP_NAME, d / DECIDER_NAME) if not p.is_file()]
    out.write("  scripts: %s\n" % ("in %s" % d if not missing else "MISSING %s in %s" % (", ".join(missing), d)))
    if missing:
        problems.append("scripts missing; run controller install")
    if not args.dir:
        out.write("  folder:  not known (pass --dir, or run controller install)\n")
        out.write("RESULT: PROBLEM. Not installed.\n")
        return EXIT_OK
    folder = os.path.abspath(os.path.expanduser(args.dir))
    out.write("  folder:  %s\n" % folder)
    try:
        allowed, broad = control_allowed(folder, resolve_settings_path(args.settings))
        yes = [n for n, ok in allowed.items() if ok]
        no = [n for n, ok in allowed.items() if not ok]
        out.write("  allowed without asking: %s\n" % (", ".join(yes) or "none"))
        out.write("  will ask first (aloud, by voice, and as a card on the Bridge): %s\n" % (", ".join(no) or "none"))
        if broad:
            out.write("  (everything is allowed by %s)\n" % "; ".join(broad))
    except Exception as exc:  # noqa: BLE001
        out.write("  permissions: could not be read (%s)\n" % type(exc).__name__)
    if args.token_file:
        ok, words = _read_token_file(args.token_file)
        out.write("  token:   file %s %s\n" % (args.token_file, words))
        if not ok:
            problems.append("token file")
    else:
        out.write("  token:   no --token-file known\n")
        problems.append("token file")
    claude = find_claude(getattr(args, "claude", None))
    if not claude:
        out.write("  claude:  not on PATH; registration not checked\n")
        problems.append("claude not found")
    else:
        here, scope = _claude_get(claude, folder) if os.path.isdir(folder) else (False, "")
        if here:
            out.write("  registered for the folder: yes (%s)\n" % scope)
            if scope and "local" not in scope.lower():
                problems.append("registered at %s, not for the folder only" % scope)
        else:
            out.write("  registered for the folder: NO\n")
            problems.append("not registered for the folder")
        elsewhere = tempfile.mkdtemp(prefix="bridge-control-check-")
        try:
            seen, scope2 = _claude_get(claude, elsewhere)
        finally:
            shutil.rmtree(elsewhere, ignore_errors=True)
        out.write("  seen by other folders' sessions: %s\n" % ("YES (%s)" % scope2 if seen else "no"))
        if seen:
            problems.append("visible outside the agent's folder (user scope?); remove it there")
    if args.url and args.host and args.token_file:
        ok, words = controller_hub_check(args.url, args.host, args.token_file)
        out.write("  hub %s: %s\n" % (args.url, words))
        if not ok:
            problems.append("hub")
    out.write("RESULT: OK.\n" if not problems else "RESULT: PROBLEM: %s.\n" % "; ".join(problems))
    return EXIT_OK


def controller_uninstall(args, out) -> int:
    _controller_args(args, out)
    d = bridge_dir(resolve_settings_path(args.settings))
    claude = find_claude(getattr(args, "claude", None))
    if args.dir:
        folder = os.path.abspath(os.path.expanduser(args.dir))
        argv = controller_commands(None)[0][0]
        if not claude:
            out.write("claude is not on PATH: run `claude mcp remove --scope local %s` in %s yourself.\n"
                      % (CONTROL_SERVER, folder))
        elif args.dry_run:
            out.write("Would run in %s: %s\n" % (folder, show_cmd(claude, argv)))
        elif os.path.isdir(folder):
            code, text = run_claude(claude, argv, cwd=folder)
            out.write("Unregistered for %s.\n" % folder if code == 0 else
                      "Nothing registered for %s (%s).\n" % (folder, _first_line(text)))
    state = _controller_state(d / CONTROL_STATE)
    added = [e for e in state.get("allow_added", []) if isinstance(e, str)]
    if added and isinstance(state.get("dir"), str) and os.path.isdir(state["dir"]):
        try:
            apply_control_allow(state["dir"], [], added, args.dry_run, out)
        except Refused as exc:
            out.write("  permissions not removed: %s\n" % exc)
    files = [p for p in (d / CONTROL_NAME, d / CONTROL_LOG_NAME, d / CONTROL_STATE) if p.is_file()]
    if args.dry_run:
        if files:
            out.write("Would remove %s\n" % ", ".join(str(p) for p in files))
        return EXIT_OK
    for p in files:
        p.unlink()
    out.write("Removed %d controller file(s); the token file is left alone.\n" % len(files))
    return EXIT_OK


def build_parser():
    p = _Parser(prog="bridge_hooks.py", description="Install the Bridge hooks into the Claude Code user settings file.")
    sub = p.add_subparsers(dest="command", parser_class=_Parser)
    sub.required = True
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--settings", help="settings file (default: ~/.claude/settings.json)")
    common.add_argument("--config", help="decisions config (default: ~/.config/bridge/hooks.json)")
    i = sub.add_parser("install", parents=[common], help="add or update the Bridge hooks")
    i.add_argument("--host", required=True, help="host name, [a-z0-9-]{1,32}, e.g. pyra")
    i.add_argument("--url", required=True, help="hub base URL, e.g. http://fawkes.8ty20.net:8700")
    g = i.add_mutually_exclusive_group(required=True)
    g.add_argument("--token", help="intake bearer token")
    g.add_argument("--token-file", help="file holding the token")
    i.add_argument("--python", help="Python 3 executable the hooks run (default: py -3 on Windows, /usr/bin/python3 elsewhere, else the one running this installer)")
    i.add_argument("--decisions", choices=("on", "off"),
                   help="let a person decide permission requests on the Bridge (default: keep what is configured; off on a first install)")
    i.add_argument("--session-rules", choices=("on", "off"),
                   help="allow 'always for this session' from the Bridge (default: keep; off on a first install)")
    i.add_argument("--decide-url", help="hub URL for decisions: https://..., or http:// for localhost/127.0.0.1 only")
    i.add_argument("--decide-timeout", type=int, metavar="SECONDS",
                   help="how long the decide hook may wait, 60..86400 (default: keep; 43200 on a first install)")
    i.add_argument("--tools", choices=("on", "off"),
                   help="the Bridge's report and ask tools for every session (default: keep; off on a first install)")
    i.add_argument("--claude", help="the claude executable used to register the tools (default: the one on PATH)")
    i.add_argument("--dry-run", action="store_true", help="show a diff, write nothing")
    u = sub.add_parser("uninstall", parents=[common], help="remove the Bridge hooks")
    u.add_argument("--claude", help="the claude executable used to unregister the tools (default: the one on PATH)")
    u.add_argument("--dry-run", action="store_true", help="show a diff, write nothing")
    s = sub.add_parser("status", parents=[common], help="show what is installed and whether the hub answers")
    s.add_argument("--url", help="hub base URL to check (default: the installed one)")
    s.add_argument("--claude", help="the claude executable to ask about the tools (default: the one on PATH)")
    c = sub.add_parser("controller", help="the controller's tools (bridge-control), for one agent folder only")
    csub = c.add_subparsers(dest="action", parser_class=_Parser)
    csub.required = True
    for name, helptext in (("install", "register bridge-control for the agent's folder (claude mcp, scope local)"),
                           ("status", "check the token file, the registration and the hub"),
                           ("uninstall", "unregister it and remove its files")):
        x = csub.add_parser(name, help=helptext)
        x.add_argument("--settings", help="settings file whose bridge/ folder holds the scripts (default: "
                                          "~/.claude/settings.json)")
        x.add_argument("--dir", help="the agent's folder (default for status/uninstall: the last install's)")
        x.add_argument("--claude", help="the claude executable (default: the one on PATH)")
        if name != "uninstall":
            x.add_argument("--host", help="this host's name, e.g. fyre")
            x.add_argument("--url", help="the hub's https:// address")
            x.add_argument("--token-file", help="file holding the controller token")
        if name == "install":
            x.add_argument("--allow", choices=ALLOW_LEVELS, default="reads",
                           help="tools the agent may use without asking first, written to <dir>/.claude/"
                                "settings.local.json: all, reads (the three read-only tools; default) or none")
            x.add_argument("--python", help="Python 3 executable the server runs (default as for install)")
        if name != "status":
            x.add_argument("--dry-run", action="store_true", help="show what would be done, change nothing")
    return p


def main(argv=None, out=None) -> int:
    out = out or sys.stdout
    try:
        args = build_parser().parse_args(argv)
        if args.command == "install":
            return cmd_install(args, out)
        if args.command == "uninstall":
            return cmd_uninstall(args, out)
        if args.command == "controller":
            return cmd_controller(args, out)
        return cmd_status(args, out)
    except UsageError as exc:
        sys.stderr.write("error: %s\n" % exc)
        return EXIT_USAGE
    except Refused as exc:
        sys.stderr.write("refused: %s\n" % exc)
        return EXIT_REFUSED
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else EXIT_USAGE


if __name__ == "__main__":
    sys.exit(main())
