import copy
import shutil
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
        # Never read or write this machine's real ~/.config/bridge/hooks.json.
        orig = bh.default_config_path
        bh.default_config_path = lambda: self.dir / ".config" / "bridge" / "hooks.json"
        self.addCleanup(setattr, bh, "default_config_path", orig)

    def install(self, *extra, host="pyra", url=URL, token="tok-ABCD1234"):
        if "--python" not in extra:  # deterministic: never depends on which launchers this machine has
            extra = extra + ("--python", sys.executable)
        return run("install", "--host", host, "--url", url, "--token", token, "--settings", str(self.path), *extra)

    @property
    def poster(self):
        return self.path.parent / "bridge" / "bridge_post.py"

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
        self.assertIn("SessionStart", data["hooks"])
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
        self.assertEqual(len(hooks), 12)
        for event, groups in hooks.items():
            self.assertEqual(len(groups), 1)
            (h,) = groups[0]["hooks"]
            post = 1 if event in short else 2
            self.assertEqual(h, {
                "type": "command",
                "command": os.path.abspath(sys.executable),
                "args": [str(self.poster), "--host", "pyra", "--url", FULL, "--token", "tok-ABCD1234",
                         "--timeout", str(post)],
                "timeout": post + bh.STARTUP_HEADROOM,
            }, event)
            if event == "PreToolUse":
                self.assertEqual(groups[0]["matcher"], "AskUserQuestion|ExitPlanMode")
            else:
                self.assertNotIn("matcher", groups[0])

    def test_legacy_http_handlers_replaced_in_place_foreign_kept(self):
        old = bh.build_legacy_http_handler(FULL, "pyra", "oldtok1234", 2)
        mine = {"type": "command", "command": "echo start"}
        self.write({"hooks": {"SessionStart": [{"hooks": [old]}, {"matcher": "startup", "hooks": [mine]}],
                              "Stop": [{"hooks": [mine, old]}]}})
        self.assertEqual(self.install()[0], 0)
        hooks = self.load()["hooks"]
        self.assertEqual(hooks["SessionStart"][1], {"matcher": "startup", "hooks": [mine]})
        self.assertTrue(bh.is_command(hooks["SessionStart"][0]["hooks"][0]))
        self.assertEqual(hooks["Stop"][0]["hooks"][0], mine)
        self.assertTrue(bh.is_command(hooks["Stop"][0]["hooks"][1]))
        self.assertNotIn("oldtok1234", self.path.read_text())
        self.assertFalse(any(bh.is_legacy_http(h) for _, h in bh.find_ours(self.load())))

    def test_status_warns_about_legacy_http_handlers(self):
        old = bh.build_legacy_http_handler(FULL, "pyra", "oldtok1234", 2)
        self.write({"hooks": {"Stop": [{"hooks": [old]}]}})
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("installed (1 handlers on 1 events)", out)
        self.assertIn("old http handler", out)
        self.assertIn("****1234", out)
        self.assertNotIn("oldtok1234", out)

    def test_python_option(self):
        self.assertEqual(self.install("--python", sys.executable)[0], 0)
        self.assertEqual(self.load()["hooks"]["Stop"][0]["hooks"][0]["command"], os.path.abspath(sys.executable))
        code, out = self.install("--python", str(self.dir / "no-such-python"))
        self.assertEqual(code, 1)
        self.assertIn("--python", out)

    def test_python_choice_prefers_the_upgrade_proof_launcher(self):
        fake = [("/no/such/launcher", ["-3"]), (sys.executable, [])]
        orig = bh.python_candidates
        bh.python_candidates = lambda: fake
        try:
            self.assertEqual(bh.choose_python(), (sys.executable, []))  # first one does not run: skipped
            fake.insert(0, (sys.executable, ["-I"]))
            self.assertEqual(bh.choose_python(), (sys.executable, ["-I"]))
            fake[:] = [("/no/such/launcher", ["-3"])]
            with self.assertRaises(bh.UsageError):
                bh.choose_python()
        finally:
            bh.python_candidates = orig
        if os.name == "nt":
            self.assertTrue(any(p == ["-3"] for _, p in bh.python_candidates()) or not shutil.which("py"))

    def test_launcher_prefix_comes_before_the_script(self):
        h = bh.build_handler(FULL, "fyre", "t-123456", 2, python=("C:/Windows/py.exe", ["-3"]), poster="/x/bridge_post.py")
        self.assertEqual(h["command"], "C:/Windows/py.exe")
        self.assertEqual(h["args"][:2], ["-3", "/x/bridge_post.py"])
        self.assertTrue(bh.is_command(h))
        self.assertEqual(bh.handler_poster(h), "/x/bridge_post.py")
        self.assertEqual(bh.handler_host(h), "fyre")


class Copy(Base):
    def test_install_copies_the_script_and_hooks_run_the_copy(self):
        self.install()
        self.assertEqual(self.poster.read_bytes(), bh.POSTER_SRC.read_bytes())
        for _, h in bh.find_ours(self.load()):
            self.assertEqual(bh.handler_poster(h), str(self.poster))
            self.assertNotIn(str(bh.POSTER_SRC.parent), json.dumps(h))  # nothing points into the checkout

    def test_dry_run_copies_nothing_and_says_so(self):
        code, out = self.install("--dry-run")
        self.assertIn("Would copy bridge_post.py", out)
        self.assertFalse(self.poster.exists())

    def test_reinstall_refreshes_a_changed_copy(self):
        self.install()
        self.poster.write_text("# stale\n")
        self.install()
        self.assertEqual(self.poster.read_bytes(), bh.POSTER_SRC.read_bytes())

    def test_uninstall_removes_copy_and_log_but_not_other_files(self):
        self.install()
        log = self.poster.with_name("post.log")
        log.write_text("x\n")
        code, out = run("uninstall", "--settings", str(self.path), "--dry-run")
        self.assertIn("Would remove", out)
        self.assertTrue(self.poster.exists())
        run("uninstall", "--settings", str(self.path))
        self.assertFalse(self.poster.parent.exists())
        self.install()
        (self.poster.parent / "keep.txt").write_text("mine")
        run("uninstall", "--settings", str(self.path))
        self.assertEqual([p.name for p in self.poster.parent.iterdir()], ["keep.txt"])

    def test_install_over_a_repo_path_install_moves_to_the_copy(self):
        old = bh.build_handler(FULL, "pyra", "tok-ABCD1234", 2, poster=str(bh.POSTER_SRC))
        self.write({"hooks": {"Stop": [{"hooks": [old]}]}})
        self.install()
        (h,) = self.load()["hooks"]["Stop"][0]["hooks"]
        self.assertEqual(bh.handler_poster(h), str(self.poster))

    def test_url_already_with_path_is_not_doubled(self):
        self.install(url=FULL + "/")
        self.assertEqual(bh._arg(self.load()["hooks"]["Stop"][0]["hooks"][0], "--url"), FULL)

    def test_token_file(self):
        tf = self.dir / "tok"
        tf.write_text("filetoken99\n")
        code, _ = run("install", "--host", "feng", "--url", URL, "--token-file", str(tf), "--settings", str(self.path))
        self.assertEqual(code, 0)
        h = self.load()["hooks"]["Stop"][0]["hooks"][0]
        self.assertEqual(bh._arg(h, "--token-file"), str(tf.resolve()))
        self.assertIsNone(bh._arg(h, "--token"))
        self.assertNotIn("filetoken99", self.path.read_text())  # only the path is stored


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
            self.assertEqual(bh._arg(ours[0], "--url"), "https://hub.example.net:9000/hooks/claude")
            self.assertEqual(bh._arg(ours[0], "--host"), "feng")
            self.assertEqual(bh._arg(ours[0], "--token"), "new-token-9999")
            self.assertEqual([len(g["hooks"]) for g in groups], [len(g["hooks"]) for g in before["hooks"][event]])
        text = self.path.read_text()
        # The first install's values are gone. (Not a bare "old": macOS temp paths contain /var/folders/.)
        for gone in ("tok-ABCD1234", URL, '"pyra"'):
            self.assertNotIn(gone, text)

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
        self.assertEqual(bh._arg(grp["hooks"][1], "--token"), "zzzz-9999")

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
    def test_http_hook_allowlists_left_alone(self):
        # Command hooks are not subject to them: never created, never changed.
        self.write({})
        self.install()
        data = self.load()
        self.assertNotIn("allowedHttpHookUrls", data)
        self.assertNotIn("httpHookAllowedEnvVars", data)
        self.write({"allowedHttpHookUrls": ["https://hooks.example.com/*"], "httpHookAllowedEnvVars": ["FOO"]})
        self.install()
        data = self.load()
        self.assertEqual(data["allowedHttpHookUrls"], ["https://hooks.example.com/*"])
        self.assertEqual(data["httpHookAllowedEnvVars"], ["FOO"])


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
        self.assertEqual(bh._arg(last["hooks"]["Stop"][0]["hooks"][0], "--token"), "token-0006")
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
        self.assertIn('"****1234"', out)
        self.install()
        code, out = run("uninstall", "--dry-run", "--settings", str(self.path))
        self.assertNotIn("tok-ABCD1234", out)
        self.assertIn('"****1234"', out)
        # an old http handler's token is masked too
        self.write({"hooks": {"Stop": [{"hooks": [bh.build_legacy_http_handler(FULL, "pyra", "legacy-QRST", 2)]}]}})
        code, out = self.install("--dry-run")
        self.assertNotIn("legacy-QRST", out)
        self.assertIn("****QRST", out)
        # reinstall with a new token: neither the old nor the new one is printed
        code, out = self.install("--dry-run", token="new-WXYZ5678")
        self.assertNotIn("tok-ABCD1234", out)
        self.assertNotIn("new-WXYZ5678", out)
        self.assertIn("****5678", out)

    def test_mask_bearers_handles_json_escapes(self):
        self.assertEqual(bh.mask_bearers(r'"Bearer ab\"cdefgh9"'), '"Bearer ****fgh9"')

    def test_no_temp_files_left(self):
        self.install()
        self.assertEqual(sorted(p.name for p in self.path.parent.iterdir()), ["bridge", "settings.json"])
        self.assertEqual([p.name for p in self.poster.parent.iterdir()], ["bridge_post.py"])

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
    token = "SECRET-TOKEN-WXYZ"

    def do_GET(self):
        self.send_response(200 if self.path == "/healthz" else 404)
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        ok = (self.path == "/hooks/claude" and self.headers.get("Authorization") == "Bearer " + self.token
              and json.loads(body).get("hook_event_name") == "BridgePing")
        self.send_response(200 if ok else 401)
        self.send_header("Content-Length", "0")
        self.end_headers()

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
        self.assertIn("installed (12 handlers on 12 events)", out)
        self.assertIn("pyra", out)
        self.assertIn(base + "/hooks/claude", out)
        self.assertIn("WXYZ", out)
        self.assertNotIn("SECRET", out)
        self.assertNotIn("SECRET-TOKEN-WXYZ", out)
        self.assertIn("reachable", out)
        self.assertNotIn("unreachable", out)

    def hub(self):
        srv = HTTPServer(("127.0.0.1", 0), _Health)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return "http://127.0.0.1:%d" % srv.server_address[1]

    def test_end_to_end_check_runs_the_installed_hook(self):
        base = self.hub()
        self.install(url=base, token="SECRET-TOKEN-WXYZ")
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("end-to-end: ok: hub accepted a test event (HTTP 200)", out)
        self.assertIn(str(self.poster), out)
        self.assertTrue(out.rstrip().endswith("RESULT: OK. This host's events reach the hub."), out)
        self.assertNotIn("failures", out)
        # Old log lines are shown as history, above the verdict, never as "recent failures".
        self.poster.with_name("post.log").write_text("2026-12-16T15:23:44Z Stop HTTP 401\n")
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("earlier failures, from before the successful test below", out)
        self.assertNotIn("recent failures", out)
        self.assertLess(out.index("15:23:44Z"), out.index("end-to-end: ok"))
        self.assertTrue(out.rstrip().endswith("RESULT: OK. This host's events reach the hub."), out)
        self.poster.with_name("post.log").unlink()
        self.install(url=base, token="WRONG-TOKEN-1234")
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("end-to-end: failed: HTTP 401 (token does not match", out)
        self.assertTrue(out.rstrip().endswith("RESULT: PROBLEM. failed: HTTP 401 (token does not match what the hub has for this host)"), out)
        self.assertNotIn("WRONG-TOKEN-1234", out)

    def test_missing_script_and_logged_failures_are_reported(self):
        self.install(url="http://127.0.0.1:1")
        self.poster.with_name("post.log").write_text("".join("2026-12-16T10:0%dZ Stop HTTP 401\n" % i for i in range(5)))
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("end-to-end: failed:", out)
        self.assertIn("recent failures", out)
        self.assertIn("10:04Z Stop", out)
        self.assertNotIn("10:01Z", out)  # only the last three
        self.poster.unlink()
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("PROBLEM: script not found", out)
        self.assertNotIn("end-to-end", out)

    def test_unreachable(self):
        self.install(url="http://127.0.0.1:1")
        code, out = run("status", "--settings", str(self.path))
        self.assertEqual(code, 0)
        self.assertIn("unreachable", out)
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("unreachable", out)


if __name__ == "__main__":
    unittest.main()
