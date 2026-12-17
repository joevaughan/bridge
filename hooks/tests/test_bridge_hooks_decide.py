"""bridge_hooks.py: the decisions flags, hooks.json and the decide hook registration (PHASE2.md 3.1)."""
import json
import os
import stat
import subprocess
import sys
import threading
import unittest
from http.server import HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_hooks as bh  # noqa: E402
from fake_hub import FakeHub  # noqa: E402
from test_bridge_hooks import URL, Base, _Health, run  # noqa: E402

DECIDE = "https://bridge.example.net"


class Decide(Base):
    @property
    def cfg(self):
        return self.dir / ".config" / "bridge" / "hooks.json"

    @property
    def decider(self):
        return self.path.parent / "bridge" / "bridge_decide.py"

    def decide_groups(self):
        return [(e, g) for e, g, _ in bh.find_decide(self.load())]

    def test_first_install_without_flags_writes_no_config_and_no_decide_hook(self):
        self.assertEqual(self.install()[0], 0)
        self.assertFalse(self.cfg.exists())
        self.assertEqual(self.decide_groups(), [])
        self.assertFalse(self.decider.exists())

    def test_decisions_off_leaves_the_reporting_hooks_byte_for_byte(self):
        self.install()
        plain = self.path.read_bytes()
        code, out = self.install("--decisions", "off", "--session-rules", "on")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.path.read_bytes(), plain)
        self.assertEqual(json.loads(self.cfg.read_text())["decisions"], False)
        code, out = self.install("--decisions", "on", "--decide-url", DECIDE)
        self.assertNotEqual(self.path.read_bytes(), plain)
        code, out = self.install("--decisions", "off")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.path.read_bytes(), plain)  # the decide hook is removed again
        self.assertEqual(json.loads(self.cfg.read_text())["decide_url"], DECIDE)  # kept for next time

    def test_on_needs_a_valid_url(self):
        for extra in ((), ("--decide-url", "http://bridge.example.net"), ("--decide-url", "ftp://x"),
                      ("--decide-url", "https://u:p@x.net")):
            code, out = self.install("--decisions", "on", *extra)
            self.assertEqual(code, 1, extra)
            self.assertIn("decide", out)
        self.assertFalse(self.path.exists())
        self.assertFalse(self.cfg.exists())

    def test_timeout_range(self):
        for t in ("59", "86401", "x"):
            self.assertEqual(self.install("--decisions", "on", "--decide-url", DECIDE, "--decide-timeout", t)[0], 1, t)
        self.assertEqual(self.install("--decisions", "on", "--decide-url", DECIDE, "--decide-timeout", "120")[0], 0)
        (_, g), = self.decide_groups()
        self.assertEqual(g["hooks"][0]["timeout"], 120)

    def test_on_writes_config_registers_and_copies(self):
        code, out = self.install("--decisions", "on", "--session-rules", "on", "--decide-url", DECIDE + "/")
        self.assertEqual(code, 0, out)
        self.assertEqual(json.loads(self.cfg.read_text()), {"decisions": True, "session_rules": True,
                                                             "decide_url": DECIDE, "decide_timeout_s": 43200})
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(self.cfg.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(self.cfg.parent.stat().st_mode), 0o700)
        self.assertEqual(self.decider.read_bytes(), bh.DECIDER_SRC.read_bytes())
        (event, group), = self.decide_groups()
        self.assertEqual(event, "PermissionRequest")
        self.assertEqual(group, {"matcher": "", "hooks": [{
            "type": "command", "command": os.path.abspath(sys.executable),
            "args": [str(self.decider), "--host", "pyra", "--token", "tok-ABCD1234", "--config", str(self.cfg)],
            "timeout": 43200}]})
        # the reporting hook on PermissionRequest is still there, first
        self.assertTrue(bh.is_command(self.load()["hooks"]["PermissionRequest"][0]["hooks"][0]))
        self.assertIn("decisions: on", out)
        # status still counts only the reporting handlers
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("installed (12 handlers on 12 events)", out)

    def test_idempotent_and_kept_without_flags(self):
        self.install("--decisions", "on", "--decide-url", DECIDE)
        first, cfg_first = self.path.read_bytes(), self.cfg.read_bytes()
        n = len(self.backups())
        for extra in (("--decisions", "on", "--decide-url", DECIDE), ()):
            code, out = self.install(*extra)
            self.assertEqual(code, 0)
            self.assertIn("No change", out)
            self.assertEqual(self.path.read_bytes(), first)
            self.assertEqual(self.cfg.read_bytes(), cfg_first)
        self.assertEqual(len(self.backups()), n)

    def test_token_file_is_used_by_the_decide_hook(self):
        tf = self.dir / "tok"
        tf.write_text("filetoken99\n")
        code, _ = run("install", "--host", "feng", "--url", URL, "--token-file", str(tf), "--settings", str(self.path),
                      "--python", sys.executable, "--decisions", "on", "--decide-url", DECIDE)
        self.assertEqual(code, 0)
        (_, g), = self.decide_groups()
        self.assertEqual(bh._arg(g["hooks"][0], "--token-file"), str(tf.resolve()))
        self.assertNotIn("filetoken99", self.path.read_text())

    def test_invalid_config(self):
        self.cfg.parent.mkdir(parents=True)
        self.cfg.write_text('{"decisions": true, "decide_url": "%s", "colour": 1}' % DECIDE)
        before = self.cfg.read_bytes()
        code, out = self.install("--decisions", "on", "--decide-url", DECIDE)
        self.assertEqual(code, 2)
        self.assertIn("invalid", out)
        self.assertFalse(self.path.exists())
        code, out = self.install()
        self.assertEqual(code, 0)
        self.assertIn("WARNING", out)
        self.assertEqual(self.decide_groups(), [])
        self.assertEqual(self.cfg.read_bytes(), before)
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("decisions: off (", out)
        self.assertIn("invalid", out)

    def test_dry_run_shows_config_and_writes_nothing(self):
        code, out = self.install("--decisions", "on", "--decide-url", DECIDE, "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn('+  "decisions": true,', out)
        self.assertIn("Would copy bridge_decide.py", out)
        self.assertIn("bridge_decide.py", out)
        self.assertNotIn("tok-ABCD1234", out)
        self.assertFalse(self.cfg.exists())
        self.assertFalse(self.path.exists())
        self.assertFalse(self.decider.exists())
        self.install("--decisions", "on", "--decide-url", DECIDE)
        code, out = self.install("--decisions", "off", "--dry-run")
        self.assertIn('-  "decisions": true,', out)
        self.assertIn('-              "--config",', out)
        self.assertTrue(json.loads(self.cfg.read_text())["decisions"])

    def test_uninstall_removes_the_decide_hook_and_keeps_the_config(self):
        self.write({"model": "opus"})
        orig = self.path.read_bytes()
        self.install("--decisions", "on", "--decide-url", DECIDE)
        self.decider.with_name("decide.log").write_text("x\n")
        code, out = run("uninstall", "--settings", str(self.path))
        self.assertEqual(code, 0, out)
        self.assertEqual(self.path.read_bytes(), orig)
        self.assertFalse(self.decider.parent.exists())
        self.assertTrue(self.cfg.exists())
        self.assertIn("Left %s in place" % self.cfg, out)

    def test_status_lines_and_verdict(self):
        srv = HTTPServer(("127.0.0.1", 0), _Health)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        base = "http://127.0.0.1:%d" % srv.server_address[1]
        self.install(url=base, token="SECRET-TOKEN-WXYZ")
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("decisions: off (no %s)" % self.cfg, out)
        self.assertTrue(out.rstrip().endswith("RESULT: OK. This host's events reach the hub."), out)
        self.install("--decisions", "on", "--session-rules", "on", "--decide-url", base, url=base,
                     token="SECRET-TOKEN-WXYZ")
        code, out = run("status", "--settings", str(self.path))
        for line in ("decisions: on (%s)" % self.cfg, "session rules: on", "decide url: " + base,
                     "decide hook: registered on PermissionRequest (time-out 43200 s)",
                     "decide hub %s/healthz: reachable (HTTP 200); the token is exercised on the first real request" % base):
            self.assertIn(line, out)
        self.assertNotIn("SECRET-TOKEN", out)
        self.assertTrue(out.rstrip().endswith("RESULT: OK. This host's events reach the hub."), out)
        # turned off by hand in the file: the registered hook is pointed out
        cfg = json.loads(self.cfg.read_text())
        cfg["decisions"] = False
        self.cfg.write_text(json.dumps(cfg))
        code, out = run("status", "--settings", str(self.path))
        self.assertIn("registered but decisions are off", out)
        self.assertTrue(out.rstrip().endswith("RESULT: OK. This host's events reach the hub."), out)

    def test_the_installed_decide_hook_runs_as_claude_code_would(self):
        hub = FakeHub([{"state": "pending", "id": "r1"}, {"state": "decided", "id": "r1",
                                                         "decision": {"behavior": "allow", "always": None}}])
        self.addCleanup(hub.close)
        self.install("--decisions", "on", "--decide-url", hub.url, token="tok-INSTALLED-1")
        (_, g), = self.decide_groups()
        h = g["hooks"][0]
        inp = {"session_id": "s", "cwd": "/w", "permission_mode": "default", "hook_event_name": "PermissionRequest",
               "tool_name": "Bash", "tool_input": {"command": "ls"}}
        proc = subprocess.run([h["command"]] + h["args"], input=json.dumps(inp).encode(), capture_output=True, timeout=30)
        self.assertEqual((proc.returncode, proc.stderr), (0, b""))
        self.assertEqual(json.loads(proc.stdout)["hookSpecificOutput"]["decision"], {"behavior": "allow"})
        self.assertEqual(hub.requests()[0][2]["Authorization"], "Bearer tok-INSTALLED-1")
        self.assertIn("Bash bridge-allowed", self.decider.with_name("decide.log").read_text())


class Wrappers(unittest.TestCase):
    def test_install_ps1_maps_the_powershell_style_flags(self):
        text = (HERE.parent / "install.ps1").read_text(encoding="utf-8")
        for ps, py in (("-Decisions", "--decisions"), ("-SessionRules", "--session-rules"),
                       ("-DecideUrl", "--decide-url"), ("-DecideTimeout", "--decide-timeout")):
            self.assertIn("'%s'" % ps, text)
            self.assertIn("'%s'" % py, text)
        self.assertNotIn("??", text)

    @unittest.skipIf(os.name == "nt", "sh wrapper")
    def test_install_sh_passes_flags_through(self):
        proc = subprocess.run(["sh", str(HERE.parent / "install.sh"), "install", "--help"], capture_output=True,
                              text=True, timeout=30)
        self.assertEqual(proc.returncode, 0)
        for flag in ("--decisions", "--session-rules", "--decide-url", "--decide-timeout", "--config"):
            self.assertIn(flag, proc.stdout)


if __name__ == "__main__":
    unittest.main()
