#!/usr/bin/env python3
"""Install, remove and inspect the Bridge hooks in a Claude Code user settings file.

Stdlib only; Python 3.9+; Linux, macOS and Windows.

    bridge_hooks.py install --host NAME --url URL (--token T | --token-file P) [--settings P] [--dry-run]
    bridge_hooks.py uninstall [--settings P] [--dry-run]
    bridge_hooks.py status [--settings P] [--url URL]

Exit codes: 0 ok, 1 usage error, 2 refused (e.g. settings file is not valid JSON).
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import shutil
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

# (event, timeout seconds, matcher or None) in registration order.
EVENTS = [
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


def build_handler(url: str, host: str, token: str, timeout: int) -> dict:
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


def is_ours(handler) -> bool:
    if not isinstance(handler, dict) or handler.get("type") != "http":
        return False
    url = handler.get("url")
    if not isinstance(url, str):
        return False
    if not urlsplit(url).path.endswith(HOOK_PATH):
        return False
    return _header(handler, "X-Bridge-Host") is not None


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


def url_allowed(url: str, patterns) -> bool:
    for pat in patterns:
        if not isinstance(pat, str):
            continue
        rx = ".*".join(re.escape(part) for part in pat.split("*"))
        if re.fullmatch(rx, url, re.IGNORECASE):
            return True
    return False


def apply_install(data: dict, host: str, base: str, token: str) -> dict:
    """Mutate and return data."""
    _check_shapes(data)
    url = hook_url(base)
    if "hooks" not in data:
        data["hooks"] = {}
    hooks = data["hooks"]
    for event, timeout, matcher in EVENTS:
        handler = build_handler(url, host, token, timeout)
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
    allowed = data.get("allowedHttpHookUrls")
    if "allowedHttpHookUrls" in data:
        if not isinstance(allowed, list):
            raise Refused("allowedHttpHookUrls is not an array. Nothing was changed.")
        if not url_allowed(url, allowed):
            allowed.append(url)
    envs = data.get("httpHookAllowedEnvVars")
    if "httpHookAllowedEnvVars" in data:
        if not isinstance(envs, list):
            raise Refused("httpHookAllowedEnvVars is not an array. Nothing was changed.")
        if LABEL_VAR not in envs:
            envs.append(LABEL_VAR)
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
            kept = [h for h in handlers if not is_ours(h)]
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

def _commit(path: Path, old_text, new_text: str, dry_run: bool, out) -> int:
    """Write (or diff) and return 0 if changed, 1 if already identical."""
    if old_text is not None and old_text == new_text:
        out.write("No change: %s already up to date.\n" % path)
        return 1
    if dry_run:
        diff = difflib.unified_diff(
            (old_text or "").splitlines(keepends=True), new_text.splitlines(keepends=True),
            fromfile=str(path) + (" (missing)" if old_text is None else ""), tofile=str(path) + " (after)")
        text = mask_bearers("".join(diff))
        out.write(text if text else "(no textual change)\n")
        out.write("\nDry run: nothing was written.\n")
        return 1
    return 0


def cmd_install(args, out) -> int:
    validate_host(args.host)
    validate_url(args.url)
    token = args.token
    if args.token_file:
        try:
            token = Path(os.path.expanduser(args.token_file)).read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise UsageError("cannot read --token-file: %s" % exc)
    validate_token(token)
    path = resolve_settings_path(args.settings)
    data, old_text = read_settings(path)
    apply_install(data, args.host, args.url, token)
    new_text = dump(data)
    if _commit(path, old_text, new_text, args.dry_run, out):
        return EXIT_OK
    real, backup = atomic_write(path, new_text)
    out.write("Bridge hooks installed for host '%s'.\n" % args.host)
    out.write("  file:    %s\n" % real)
    out.write("  url:     %s\n" % hook_url(args.url))
    out.write("  events:  %s\n" % ", ".join(e for e, _, _ in EVENTS))
    out.write("  token:   %s\n" % mask(token))
    if backup:
        out.write("  backup:  %s\n" % backup)
    out.write("Running sessions: Claude Code watches settings files and applies hook edits without a restart\n"
              "(docs: https://code.claude.com/docs/en/settings#when-edits-take-effect). If a session shows nothing on the\n"
              "Bridge page, restart it. Labels (%s) are read when a session starts: start labelled sessions with bridge-session.\n" % LABEL_VAR)
    return EXIT_OK


def cmd_uninstall(args, out) -> int:
    path = resolve_settings_path(args.settings)
    if not path.exists():
        out.write("Nothing to do: %s does not exist.\n" % path)
        return EXIT_OK
    data, old_text = read_settings(path)
    removed = apply_uninstall(data)
    if not removed:
        out.write("Nothing to do: no Bridge hooks found in %s.\n" % path)
        return EXIT_OK
    new_text = dump(data)
    if _commit(path, old_text, new_text, args.dry_run, out):
        return EXIT_OK
    real, backup = atomic_write(path, new_text)
    out.write("Removed %d Bridge hook handler(s) from %s.\n" % (removed, real))
    if backup:
        out.write("  backup: %s\n" % backup)
    out.write("allowedHttpHookUrls / httpHookAllowedEnvVars entries (if you have those keys) were left in place.\n")
    return EXIT_OK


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


def cmd_status(args, out) -> int:
    path = resolve_settings_path(args.settings)
    data, _ = read_settings(path)
    ours = list(find_ours(data))
    out.write("settings file: %s%s\n" % (path, "" if path.exists() else " (missing)"))
    base = args.url
    if not ours:
        out.write("Bridge hooks: NOT installed\n")
    else:
        events = sorted({e for e, _ in ours})
        missing = [e for e, _, _ in EVENTS if e not in events]
        hosts = sorted({str(_header(h, "X-Bridge-Host")) for _, h in ours})
        urls = sorted({h["url"] for _, h in ours})
        tokens = sorted({mask((_header(h, "Authorization") or "").replace("Bearer ", "", 1)) for _, h in ours})
        out.write("Bridge hooks: installed (%d handlers on %d events)\n" % (len(ours), len(events)))
        out.write("  host:    %s\n" % ", ".join(hosts))
        out.write("  url:     %s\n" % ", ".join(urls))
        out.write("  token:   %s (last 4 characters only)\n" % ", ".join(tokens))
        if missing:
            out.write("  missing events: %s\n" % ", ".join(missing))
        if len(hosts) > 1 or len(urls) > 1:
            out.write("  WARNING: handlers disagree about host/url; run install again.\n")
        if not base:
            base = base_url_of(urls[0])
    if base:
        ok, why = check_health(base)
        out.write("hub %s: %s (%s)\n" % (base.rstrip("/") + "/healthz", "reachable" if ok else "unreachable", why))
    else:
        out.write("hub: not checked (no --url and nothing installed)\n")
    return EXIT_OK


def build_parser():
    p = _Parser(prog="bridge_hooks.py", description="Install the Bridge hooks into the Claude Code user settings file.")
    sub = p.add_subparsers(dest="command", parser_class=_Parser)
    sub.required = True
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--settings", help="settings file (default: ~/.claude/settings.json)")
    i = sub.add_parser("install", parents=[common], help="add or update the Bridge hooks")
    i.add_argument("--host", required=True, help="host name, [a-z0-9-]{1,32}, e.g. pyra")
    i.add_argument("--url", required=True, help="hub base URL, e.g. http://fawkes.8ty20.net:8700")
    g = i.add_mutually_exclusive_group(required=True)
    g.add_argument("--token", help="intake bearer token")
    g.add_argument("--token-file", help="file holding the token")
    i.add_argument("--dry-run", action="store_true", help="show a diff, write nothing")
    u = sub.add_parser("uninstall", parents=[common], help="remove the Bridge hooks")
    u.add_argument("--dry-run", action="store_true", help="show a diff, write nothing")
    s = sub.add_parser("status", parents=[common], help="show what is installed and whether the hub answers")
    s.add_argument("--url", help="hub base URL to check (default: the installed one)")
    return p


def main(argv=None, out=None) -> int:
    out = out or sys.stdout
    try:
        args = build_parser().parse_args(argv)
        if args.command == "install":
            return cmd_install(args, out)
        if args.command == "uninstall":
            return cmd_uninstall(args, out)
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
