import copy
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import bridge_hooks as bh  # noqa: E402

URL = "http://fawkes.8ty20.net:8700"
FULL = URL + "/hooks/claude"


def run(*argv):
    """Run main(); return (code, stdout)."""
    buf = io.StringIO()
    err = io.StringIO()
    old = sys.stderr
    sys.stderr = err
    try:
        code = bh.main(list(argv), out=buf)
    finally:
        sys.stderr = old
    return code, buf.getvalue() + err.getvalue()


def dumps(d):
    return json.dumps(d, indent=2, ensure_ascii=False) + "\n"


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.path = self.dir / ".claude" / "settings.json"

    def install(self, *extra, host="pyra", url=URL, token="tok-ABCD1234"):
        return run("install", "--host", host, "--url", url, "--token", token, "--settings", str(self.path), *extra)

    def load(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def write(self, obj):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_bytes(dumps(obj).encode("utf-8"))  # LF on every OS, like the installer

    def backups(self):
        return sorted(self.path.parent.glob("settings.json.bridge-backup-*"))


class InstallShape(Base):
    def test_missing_file_and_directory_created(self):
        code, out = self.install()
        self.assertEqual(code, 0, out)
        data = self.load()
        self.assertEqual(list(data), ["hooks"])
        self.assertEqual(list(data["hooks"]), [e for e, _, _ in bh.EVENTS])
        self.assertNotIn("SessionStart", data["hooks"])
        self.assertTrue(self.path.read_bytes().endswith(b"}\n"))
        self.assertEqual(self.backups(), [])  # nothing to back up

    def test_empty_object(self):
        self.write({})
        self.assertEqual(self.install()[0], 0)
        self.assertIn("hooks", self.load())
        self.assertEqual(len(self.backups()), 1)

    def test_generated_block(self):
        self.install()
        hooks = self.load()["hooks"]
        short = {"PostToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop"}
        self.assertEqual(len(hooks), 11)
        for event, groups in hooks.items():
            self.assertEqual(len(groups), 1)
            (h,) = groups[0]["hooks"]
            self.assertEqual(h["type"], "http")
            self.assertEqual(h["url"], FULL)
            self.assertEqual(h["timeout"], 1 if event in short else 2, event)
            self.assertEqual(h["headers"], {
                "Authorization": "Bearer tok-ABCD1234",
                "X-Bridge-Host": "pyra",
                "X-Bridge-Label": "$BRIDGE_LABEL",
            })
            self.assertEqual(h["allowedEnvVars"], ["BRIDGE_LABEL"])
            self.assertNotIn("async", h)
            self.assertNotIn("onFailure", h)
            if event == "PreToolUse":
                self.assertEqual(groups[0]["matcher"], "AskUserQuestion|ExitPlanMode")
            else:
                self.assertNotIn("matcher", groups[0])

    def test_old_sessionstart_handler_removed_foreign_kept(self):
        old = bh.build_handler(FULL, "pyra", "oldtok1234", 2)
        mine = {"type": "command", "command": "echo start"}
        self.write({"hooks": {"SessionStart": [{"hooks": [old]}, {"matcher": "startup", "hooks": [mine]}]}})
        self.assertEqual(self.install()[0], 0)
        ss = self.load()["hooks"]["SessionStart"]
        self.assertEqual(ss, [{"matcher": "startup", "hooks": [mine]}])
        # only-ours SessionStart is pruned entirely
        self.write({"hooks": {"SessionStart": [{"hooks": [old]}]}})
        self.install()
        self.assertNotIn("SessionStart", self.load()["hooks"])

    def test_status_detects_install_on_other_events_only(self):
        old = bh.build_handler(FULL, "pyra", "oldtok1234", 2)
        self.write({"hooks": {"SessionStart": [{"hooks": [old]}]}})
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("installed (1 handlers on 1 events)", out)

    def test_url_already_with_path_is_not_doubled(self):
        self.install(url=FULL + "/")
        self.assertEqual(self.load()["hooks"]["Stop"][0]["hooks"][0]["url"], FULL)

    def test_token_file(self):
        tf = self.dir / "tok"
        tf.write_text("filetoken99\n")
        code, _ = run("install", "--host", "feng", "--url", URL, "--token-file", str(tf), "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertEqual(self.load()["hooks"]["Stop"][0]["hooks"][0]["headers"]["Authorization"], "Bearer filetoken99")


class Merge(Base):
    def original(self):
        return {
            "$schema": "https://json.schemastore.org/claude-code-settings.json",
            "model": "opus",
            "permissions": {"allow": ["Bash(ls)"], "deny": []},
            "hooks": {
                "Stop": [{"hooks": [{"type": "command", "command": "echo mine"}]}],
                "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}],
                "Empty": [],
            },
            "env": {"A": "ü"},
        }

    def test_preserves_unrelated_and_order(self):
        orig = self.original()
        self.write(orig)
        self.assertEqual(self.install()[0], 0)
        data = self.load()
        self.assertEqual(list(data)[:5], list(orig))
        self.assertEqual(data["model"], "opus")
        self.assertEqual(data["env"], {"A": "ü"})
        self.assertEqual(data["permissions"], orig["permissions"])
        self.assertEqual(data["hooks"]["Empty"], [])
        # existing event order first, new events after
        self.assertEqual(list(data["hooks"])[:3], ["Stop", "PreToolUse", "Empty"])
        # foreign hooks keep position 0, ours appended
        self.assertEqual(data["hooks"]["Stop"][0], orig["hooks"]["Stop"][0])
        self.assertEqual(data["hooks"]["PreToolUse"][0], orig["hooks"]["PreToolUse"][0])
        self.assertTrue(bh.is_ours(data["hooks"]["Stop"][1]["hooks"][0]))
        self.assertEqual(data["hooks"]["PreToolUse"][1]["matcher"], "AskUserQuestion|ExitPlanMode")

    def test_idempotent_byte_identical(self):
        self.write(self.original())
        self.install()
        first = self.path.read_bytes()
        code, out = self.install()
        self.assertEqual(code, 0)
        self.assertEqual(self.path.read_bytes(), first)
        self.assertEqual(len(self.backups()), 1)  # second run changed nothing, made no backup
        self.assertIn("No change", out)

    def test_changed_values_replace_in_place(self):
        orig = self.original()
        self.write(orig)
        self.install()
        before = self.load()
        code, _ = self.install(host="feng", url="https://hub.example.net:9000", token="new-token-9999")
        self.assertEqual(code, 0)
        after = self.load()
        self.assertEqual(list(after["hooks"]), list(before["hooks"]))
        for event, groups in after["hooks"].items():
            if event == "Empty":
                continue
            ours = [h for g in groups for h in g["hooks"] if bh.is_ours(h)]
            self.assertEqual(len(ours), 1, event)
            self.assertEqual(ours[0]["url"], "https://hub.example.net:9000/hooks/claude")
            self.assertEqual(ours[0]["headers"]["X-Bridge-Host"], "feng")
            self.assertEqual(ours[0]["headers"]["Authorization"], "Bearer new-token-9999")
            self.assertEqual([len(g["hooks"]) for g in groups], [len(g["hooks"]) for g in before["hooks"][event]])
        self.assertNotIn("old", self.path.read_text())

    def test_duplicates_collapse(self):
        self.install()
        data = self.load()
        data["hooks"]["Stop"].append(copy.deepcopy(data["hooks"]["Stop"][0]))
        self.write(data)
        self.install()
        self.assertEqual(len(self.load()["hooks"]["Stop"]), 1)

    def test_foreign_http_hook_not_touched(self):
        foreign = {"type": "http", "url": "http://other/hooks/claude", "headers": {"X-Other": "1"}}
        other2 = {"type": "http", "url": "http://x/different", "headers": {"X-Bridge-Host": "a"}}
        self.write({"hooks": {"Stop": [{"hooks": [foreign, other2]}]}})
        self.install()
        stop = self.load()["hooks"]["Stop"]
        self.assertEqual(stop[0]["hooks"], [foreign, other2])
        self.assertEqual(len(stop), 2)

    def test_ours_inside_mixed_group_replaced_in_place(self):
        self.install()
        data = self.load()
        grp = data["hooks"]["Stop"][0]
        grp["hooks"].insert(0, {"type": "command", "command": "first"})
        self.write(data)
        self.install(token="zzzz-9999")
        grp = self.load()["hooks"]["Stop"][0]
        self.assertEqual(grp["hooks"][0]["command"], "first")
        self.assertEqual(grp["hooks"][1]["headers"]["Authorization"], "Bearer zzzz-9999")

    def test_uninstall_roundtrip_byte_identical(self):
        self.write(self.original())
        orig_bytes = self.path.read_bytes()
        self.install()
        self.assertNotEqual(self.path.read_bytes(), orig_bytes)
        code, out = run("uninstall", "--settings", str(self.path))
        self.assertEqual(code, 0, out)
        self.assertEqual(self.path.read_bytes(), orig_bytes)

    def test_uninstall_from_empty_object_roundtrip(self):
        self.write({})
        orig = self.path.read_bytes()
        self.install()
        run("uninstall", "--settings", str(self.path))
        self.assertEqual(self.path.read_bytes(), orig)

    def test_uninstall_leaves_preexisting_empties_and_missing_file(self):
        self.write({"hooks": {"Stop": []}, "x": 1})
        before = self.path.read_bytes()
        code, out = run("uninstall", "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.backups(), [])
        code, _ = run("uninstall", "--settings", str(self.dir / "nope.json"))
        self.assertEqual(code, 0)
        self.assertFalse((self.dir / "nope.json").exists())

    def test_uninstall_keeps_foreign_siblings(self):
        self.write(self.original())
        self.install()
        data = self.load()
        data["hooks"]["Stop"][1]["hooks"].append({"type": "command", "command": "sibling"})
        self.write(data)
        run("uninstall", "--settings", str(self.path))
        data = self.load()
        self.assertEqual(data["hooks"]["Stop"][1]["hooks"], [{"type": "command", "command": "sibling"}])
        self.assertEqual(len(data["hooks"]["Stop"]), 2)
        self.assertNotIn("SessionStart", data["hooks"])


class Allowlists(Base):
    def test_not_created_when_absent(self):
        self.write({})
        self.install()
        data = self.load()
        self.assertNotIn("allowedHttpHookUrls", data)
        self.assertNotIn("httpHookAllowedEnvVars", data)

    def test_added_when_defined(self):
        self.write({"allowedHttpHookUrls": ["https://hooks.example.com/*"], "httpHookAllowedEnvVars": ["FOO"]})
        self.install()
        data = self.load()
        self.assertEqual(data["allowedHttpHookUrls"], ["https://hooks.example.com/*", FULL])
        self.assertEqual(data["httpHookAllowedEnvVars"], ["FOO", "BRIDGE_LABEL"])
        first = self.path.read_bytes()
        self.install()
        self.assertEqual(self.path.read_bytes(), first)  # not added twice

    def test_not_added_when_wildcard_already_covers(self):
        self.write({"allowedHttpHookUrls": ["http://fawkes.8ty20.net:*"], "httpHookAllowedEnvVars": ["BRIDGE_LABEL"]})
        self.install()
        data = self.load()
        self.assertEqual(data["allowedHttpHookUrls"], ["http://fawkes.8ty20.net:*"])
        self.assertEqual(data["httpHookAllowedEnvVars"], ["BRIDGE_LABEL"])

    def test_empty_list_still_gets_entries(self):
        self.write({"allowedHttpHookUrls": [], "httpHookAllowedEnvVars": []})
        self.install()
        data = self.load()
        self.assertEqual(data["allowedHttpHookUrls"], [FULL])
        self.assertEqual(data["httpHookAllowedEnvVars"], ["BRIDGE_LABEL"])

    def test_wrong_type_refused(self):
        self.write({"allowedHttpHookUrls": "x"})
        before = self.path.read_bytes()
        self.assertEqual(self.install()[0], 2)
        self.assertEqual(self.path.read_bytes(), before)


class Safety(Base):
    def test_invalid_json_refused_untouched(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text('{"a": 1,}\n')
        before = self.path.read_bytes()
        code, out = self.install()
        self.assertEqual(code, 2)
        self.assertIn("not valid JSON", out)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.backups(), [])
        self.assertEqual(run("uninstall", "--settings", str(self.path))[0], 2)
        self.assertEqual(run("status", "--settings", str(self.path))[0], 2)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["settings.json"])

    def test_non_object_and_bad_hooks_refused(self):
        for content in ("[]", '{"hooks": []}', '{"hooks": {"Stop": {}}}'):
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(content)
            self.assertEqual(self.install()[0], 2, content)
            self.assertEqual(self.path.read_text(), content)

    def test_backups_created_and_pruned_to_five(self):
        self.write({"n": 0})
        for i in range(8):
            code, _ = self.install(token="token-%04d" % i)
            self.assertEqual(code, 0)
        b = sorted(self.backups(), key=bh._backup_key)
        self.assertEqual(len(b), 5)
        # newest backup holds the state before the last install
        last = json.loads(b[-1].read_text())
        self.assertEqual(last["hooks"]["Stop"][0]["hooks"][0]["headers"]["Authorization"], "Bearer token-0006")
        self.assertTrue(all(p.name.startswith("settings.json.bridge-backup-") for p in b))

    def test_dry_run_writes_nothing(self):
        code, out = self.install("--dry-run")
        self.assertEqual(code, 0)
        self.assertFalse(self.path.parent.exists())
        self.assertIn("+++", out)
        self.assertIn("Dry run", out)
        self.write({"k": 1})
        before = self.path.read_bytes()
        code, out = self.install("--dry-run")
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.backups(), [])
        self.assertIn('+  "hooks"', out)
        self.install()
        installed = self.path.read_bytes()
        n = len(self.backups())
        code, out = run("uninstall", "--dry-run", "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertIn('-  "hooks"', out)
        self.assertEqual(self.path.read_bytes(), installed)
        self.assertEqual(len(self.backups()), n)

    def test_dry_run_never_prints_the_token(self):
        code, out = self.install("--dry-run")
        self.assertNotIn("tok-ABCD1234", out)
        self.assertIn('"Bearer ****1234"', out)
        self.install()
        code, out = run("uninstall", "--dry-run", "--settings", str(self.path))
        self.assertNotIn("tok-ABCD1234", out)
        self.assertIn('"Bearer ****1234"', out)
        # reinstall with a new token: neither the old nor the new one is printed
        code, out = self.install("--dry-run", token="new-WXYZ5678")
        self.assertNotIn("tok-ABCD1234", out)
        self.assertNotIn("new-WXYZ5678", out)
        self.assertIn("****5678", out)

    def test_mask_bearers_handles_json_escapes(self):
        self.assertEqual(bh.mask_bearers(r'"Bearer ab\"cdefgh9"'), '"Bearer ****fgh9"')

    def test_no_temp_files_left(self):
        self.install()
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["settings.json"])

    def test_symlink_target_is_written_through(self):
        if os.name == "nt":
            self.skipTest("symlinks need privileges on Windows")
        real = self.dir / "dotfiles" / "settings.json"
        real.parent.mkdir()
        real.write_text("{}\n")
        self.path.parent.mkdir()
        self.path.symlink_to(real)
        self.install()
        self.assertTrue(self.path.is_symlink())
        self.assertIn("hooks", json.loads(real.read_text()))

    def test_utf8_preserved(self):
        self.write({"note": "naïve – Lá Nua"})
        self.install()
        self.assertIn("Lá Nua", self.path.read_text(encoding="utf-8"))

    def test_bom_file_accepted(self):
        self.path.parent.mkdir()
        self.path.write_bytes(b"\xef\xbb\xbf{}")
        self.assertEqual(self.install()[0], 0)


class Validation(Base):
    def test_usage_errors_exit_1_and_write_nothing(self):
        cases = [
            ["--host", "Pyra", "--url", URL, "--token", "t"],
            ["--host", "a" * 33, "--url", URL, "--token", "t"],
            ["--host", "pyra", "--url", "ftp://x", "--token", "t"],
            ["--host", "pyra", "--url", "http://", "--token", "t"],
            ["--host", "pyra", "--url", "nonsense", "--token", "t"],
            ["--host", "pyra", "--url", URL, "--token", ""],
            ["--host", "pyra", "--url", URL, "--token", "a b"],
            ["--host", "pyra", "--url", URL],
            ["--host", "pyra", "--url", URL, "--token", "t", "--token-file", "f"],
            ["--url", URL, "--token", "t"],
        ]
        for c in cases:
            code, _ = run("install", *c, "--settings", str(self.path))
            self.assertEqual(code, 1, c)
        self.assertFalse(self.path.parent.exists())
        self.assertEqual(run("bogus")[0], 1)
        self.assertEqual(run()[0], 1)

    def test_token_file_with_whitespace_inside_or_missing(self):
        tf = self.dir / "t"
        tf.write_text("a b\n")
        self.assertEqual(run("install", "--host", "p", "--url", URL, "--token-file", str(tf), "--settings", str(self.path))[0], 1)
        self.assertEqual(run("install", "--host", "p", "--url", URL, "--token-file", str(self.dir / "none"), "--settings", str(self.path))[0], 1)


class Paths(Base):
    def test_windows_style_profile_path(self):
        # A profile directory like C:\Users\joev.8TY20 (dots, mixed case, space) with
        # the file given via --settings. On Windows the path is spelled with backslashes.
        base = self.dir / "Users" / "joev.8TY20" / ".claude dir"
        p = base / "settings.json"
        arg = str(p)
        if os.name == "nt":
            arg = arg.replace("/", "\\")
        code, out = run("install", "--host", "fyre", "--url", URL, "--token", "tttt1234", "--settings", arg)
        self.assertEqual(code, 0, out)
        self.assertTrue(p.exists())
        self.assertIn("fyre", p.read_text())

    def test_default_path_uses_home(self):
        saved = {k: os.environ.get(k) for k in ("HOME", "USERPROFILE")}
        os.environ["HOME"] = os.environ["USERPROFILE"] = str(self.dir)
        try:
            self.assertEqual(bh.default_settings_path(), self.dir / ".claude" / "settings.json")
            code, _ = run("install", "--host", "fyre", "--url", URL, "--token", "tttt1234")
            self.assertEqual(code, 0)
            self.assertTrue((self.dir / ".claude" / "settings.json").exists())
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_tilde_expansion(self):
        self.assertEqual(bh.resolve_settings_path("~/x.json"), Path(os.path.expanduser("~/x.json")))


class _Health(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/healthz" else 404)
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def log_message(self, *a):
        pass


class Status(Base):
    def test_not_installed(self):
        code, out = run("status", "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertIn("NOT installed", out)
        self.assertIn("not checked", out)

    def test_installed_masks_token_and_checks_health(self):
        srv = HTTPServer(("127.0.0.1", 0), _Health)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        base = "http://127.0.0.1:%d" % srv.server_address[1]
        self.install(url=base, token="SECRET-TOKEN-WXYZ")
        code, out = run("status", "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertIn("installed (11 handlers on 11 events)", out)
        self.assertIn("pyra", out)
        self.assertIn(base + "/hooks/claude", out)
        self.assertIn("WXYZ", out)
        self.assertNotIn("SECRET", out)
        self.assertNotIn("SECRET-TOKEN-WXYZ", out)
        self.assertIn("reachable", out)
        self.assertNotIn("unreachable", out)

    def test_unreachable(self):
        self.install(url="http://127.0.0.1:1")
        code, out = run("status", "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertIn("unreachable", out)
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("unreachable", out)


if __name__ == "__main__":
    unittest.main()
