"""bridge_hooks.py --tools: registration through `claude mcp`, the permission, hooks.json (PHASE2.md 8.1).

A fake `claude` records its arguments; this machine's real Claude Code configuration is never touched.
"""
import json
import os
import subprocess
import sys
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_hooks as bh  # noqa: E402
from fake_hub import FakeHub  # noqa: E402
from test_bridge_hooks import Base, run  # noqa: E402

DECIDE = "https://bridge.example.net"

FAKE_CLAUDE = textwrap.dedent('''\
    #!%s
    import json, os, sys
    here = os.path.dirname(os.path.abspath(__file__))
    log, state = os.path.join(here, "calls.jsonl"), os.path.join(here, "registered.json")
    with open(log, "a") as f:
        f.write(json.dumps(sys.argv[1:]) + "\\n")
    a = sys.argv[1:]
    if a[:2] == ["mcp", "add-json"]:
        if os.environ.get("FAKE_CLAUDE_FAIL_ADD"):
            print("Error: something went wrong", file=sys.stderr); sys.exit(1)
        json.loads(a[-1])
        open(state, "w").write(a[-1]); print("Added stdio MCP server bridge to user config"); sys.exit(0)
    if a[:2] == ["mcp", "remove"]:
        if os.path.exists(state):
            os.unlink(state); print("Removed MCP server bridge from user config"); sys.exit(0)
        print('No MCP server named "bridge" in user scope', file=sys.stderr); sys.exit(1)
    if a[:2] == ["mcp", "get"]:
        if os.path.exists(state):
            print("bridge:\\n  Scope: User config\\n  Status: \\u2713 Connected\\n  Type: stdio"); sys.exit(0)
        print('No MCP server found with name: bridge', file=sys.stderr); sys.exit(1)
    sys.exit(2)
''') % sys.executable


@unittest.skipIf(os.name == "nt", "the fake claude is a POSIX script")
class Tools(Base):
    def setUp(self):
        super().setUp()
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        self.claude = self.bin / "claude"
        self.claude.write_text(FAKE_CLAUDE)
        self.claude.chmod(0o755)
        self.addCleanup(os.environ.pop, "FAKE_CLAUDE_FAIL_ADD", None)

    @property
    def cfg(self):
        return self.dir / ".config" / "bridge" / "hooks.json"

    @property
    def bdir(self):
        return self.path.parent / "bridge"

    def calls(self):
        f = self.bin / "calls.jsonl"
        return [json.loads(x) for x in f.read_text().splitlines()] if f.exists() else []

    def registered(self):
        f = self.bin / "registered.json"
        return json.loads(f.read_text()) if f.exists() else None

    def tools(self, *extra, **kw):
        return self.install("--claude", str(self.claude), *extra, **kw)

    def allow(self):
        return (self.load().get("permissions") or {}).get("allow")

    def test_no_flag_never_runs_claude_and_changes_nothing(self):
        self.install()
        plain = self.path.read_bytes()
        self.tools()
        self.assertEqual(self.path.read_bytes(), plain)
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.cfg.exists())

    def test_on_needs_the_hub_address(self):
        code, out = self.tools("--tools", "on")
        self.assertEqual(code, 1)
        self.assertIn("--tools on needs", out)
        self.assertEqual(self.calls(), [])

    def test_on_registers_copies_allows(self):
        code, out = self.tools("--tools", "on", "--decide-url", DECIDE)
        self.assertEqual(code, 0, out)
        cfg = json.loads(self.cfg.read_text())
        self.assertEqual((cfg["tools"], cfg["decisions"]), (True, False))
        self.assertEqual((self.bdir / "bridge_mcp.py").read_bytes(), bh.MCP_SRC.read_bytes())
        self.assertEqual((self.bdir / "bridge_decide.py").read_bytes(), bh.DECIDER_SRC.read_bytes())
        calls = self.calls()
        self.assertEqual(calls[0], ["mcp", "remove", "--scope", "user", "bridge"])
        self.assertEqual(calls[1][:5], ["mcp", "add-json", "--scope", "user", "bridge"])
        self.assertEqual(len(calls), 2)
        self.assertEqual(json.loads(calls[1][5]), {
            "type": "stdio", "command": os.path.abspath(sys.executable),
            "args": [str(self.bdir / "bridge_mcp.py"), "--host", "pyra", "--token", "tok-ABCD1234",
                     "--config", str(self.cfg)]})
        self.assertEqual(self.allow(), ["mcp__bridge"])
        self.assertTrue((self.bdir / bh.PERMISSION_MARKER).exists())
        self.assertIn("tools: on", out)
        # The decide hook was not registered (decisions are off) and still accepts this hooks.json.
        self.assertEqual(list(bh.find_decide(self.load())), [])

    def test_reinstall_keeps_tools_and_does_not_duplicate(self):
        self.tools("--tools", "on", "--decide-url", DECIDE)
        first = self.path.read_bytes()
        code, out = self.tools()
        self.assertEqual(code, 0)
        self.assertEqual(self.path.read_bytes(), first)
        self.assertEqual(self.allow(), ["mcp__bridge"])
        self.assertEqual([c[1] for c in self.calls()], ["remove", "add-json", "remove", "add-json"])
        self.assertIsNotNone(self.registered())

    def test_off_removes_everything_it_added(self):
        self.install()
        plain = self.path.read_bytes()
        self.tools("--tools", "on", "--decide-url", DECIDE)
        code, out = self.tools("--tools", "off")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.path.read_bytes(), plain)
        self.assertIsNone(self.registered())
        self.assertNotIn("tools", json.loads(self.cfg.read_text()))
        self.assertFalse((self.bdir / bh.PERMISSION_MARKER).exists())
        self.assertEqual(self.calls()[-1], ["mcp", "remove", "--scope", "user", "bridge"])

    def test_a_users_own_permission_is_kept(self):
        self.write({"permissions": {"allow": ["Bash(ls)", "mcp__bridge"], "deny": []}})
        self.tools("--tools", "on", "--decide-url", DECIDE)
        self.assertEqual(self.allow(), ["Bash(ls)", "mcp__bridge"])
        self.assertFalse((self.bdir / bh.PERMISSION_MARKER).exists())
        self.tools("--tools", "off")
        self.assertEqual(self.allow(), ["Bash(ls)", "mcp__bridge"])
        self.assertEqual(self.load()["permissions"]["deny"], [])

    def test_existing_permissions_kept_in_order(self):
        self.write({"permissions": {"allow": ["Bash(ls)"], "defaultMode": "auto"}})
        self.tools("--tools", "on", "--decide-url", DECIDE)
        self.assertEqual(self.load()["permissions"], {"allow": ["Bash(ls)", "mcp__bridge"], "defaultMode": "auto"})
        self.tools("--tools", "off")
        self.assertEqual(self.load()["permissions"], {"allow": ["Bash(ls)"], "defaultMode": "auto"})

    def test_bad_permissions_shape_refused(self):
        self.write({"permissions": {"allow": "mcp__bridge"}})
        code, out = self.tools("--tools", "on", "--decide-url", DECIDE)
        self.assertEqual(code, 2)
        self.assertIn("permissions.allow", out)

    def test_claude_missing(self):
        code, out = self.install("--claude", str(self.dir / "no-claude"), "--tools", "on", "--decide-url", DECIDE)
        self.assertEqual(code, 0, out)
        self.assertIn("claude is not on PATH", out)
        self.assertIsNone(self.allow())
        self.assertNotIn("tools", json.loads(self.cfg.read_text()))
        self.assertFalse((self.bdir / "bridge_mcp.py").exists())
        self.assertEqual(len(list(self.load()["hooks"])), 12)  # the rest proceeded

    def test_claude_found_on_path(self):
        old = os.environ.get("PATH", "")
        os.environ["PATH"] = str(self.bin) + os.pathsep + old
        self.addCleanup(os.environ.__setitem__, "PATH", old)
        self.assertEqual(bh.find_claude(), str(self.claude))
        self.assertEqual(self.install("--tools", "on", "--decide-url", DECIDE)[0], 0)
        self.assertIsNotNone(self.registered())

    def test_registration_failure_leaves_tools_off(self):
        os.environ["FAKE_CLAUDE_FAIL_ADD"] = "1"
        code, out = self.tools("--tools", "on", "--decide-url", DECIDE)
        self.assertIn("add-json` failed (exit 1): Error: something went wrong", out)
        self.assertIn("tools: OFF", out)
        self.assertIsNone(self.allow())
        self.assertNotIn("tools", json.loads(self.cfg.read_text()))

    def test_dry_run_shows_the_commands_and_does_nothing(self):
        code, out = self.tools("--tools", "on", "--decide-url", DECIDE, "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn("Would run (remove any earlier registration): %s mcp remove --scope user bridge" % self.claude, out)
        self.assertIn("Would run (register the server): %s mcp add-json --scope user bridge '{\"type\":\"stdio\"" % self.claude, out)
        self.assertIn("Would copy bridge_mcp.py", out)
        self.assertIn('+      "mcp__bridge"', out)
        self.assertIn('+  "tools": true', out)
        self.assertNotIn("tok-ABCD1234", out)
        self.assertIn("****1234", out)
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.path.exists())
        self.assertFalse(self.cfg.exists())
        self.assertFalse((self.bdir / bh.PERMISSION_MARKER).exists())

    def test_token_file_in_the_entry(self):
        tf = self.dir / "tok"
        tf.write_text("filetoken99\n")
        code, out = run("install", "--host", "feng", "--url", "http://x:1", "--token-file", str(tf), "--settings",
                        str(self.path), "--python", sys.executable, "--claude", str(self.claude), "--tools", "on",
                        "--decide-url", DECIDE)
        self.assertEqual(code, 0, out)
        entry = json.loads(self.calls()[1][5])
        self.assertEqual(entry["args"][3:6], ["--token-file", str(tf.resolve()), "--config"])
        self.assertNotIn("filetoken99", json.dumps(self.calls()))

    def test_status(self):
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1", "--claude", str(self.claude))
        self.assertIn("tools: off", out)
        self.assertEqual(self.calls(), [])
        self.tools("--tools", "on", "--decide-url", DECIDE)
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1", "--claude", str(self.claude))
        self.assertIn("tools: on", out)
        self.assertIn("Claude Code knows the server 'bridge' (Status: \u2713 Connected)", out)
        self.assertIn("permission mcp__bridge: allowed", out)
        (self.bin / "registered.json").unlink()
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1", "--claude", str(self.claude))
        self.assertIn("does NOT list the server 'bridge'", out)
        self.assertTrue(out.rstrip().splitlines()[-1].startswith(("RESULT", "  ")))

    def test_uninstall(self):
        self.write({"model": "opus"})
        orig = self.path.read_bytes()
        self.tools("--tools", "on", "--decide-url", DECIDE)
        (self.bdir / "mcp.log").write_text("x\n")
        code, out = run("uninstall", "--settings", str(self.path), "--claude", str(self.claude))
        self.assertEqual(code, 0, out)
        self.assertEqual(self.path.read_bytes(), orig)
        self.assertIsNone(self.registered())
        self.assertFalse(self.bdir.exists())
        self.assertTrue(self.cfg.exists())

    def test_the_registered_entry_really_serves_the_tools(self):
        hub = FakeHub([{"ok": True, "id": "r1"}])
        self.addCleanup(hub.close)
        self.tools("--tools", "on", "--decide-url", hub.url)
        entry = self.registered()
        p = subprocess.run([entry["command"]] + entry["args"], input=(
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
            + "\n" + json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n"
            + json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
                "name": "report", "arguments": {"kind": "done", "title": "t", "summary": "s"}}}) + "\n").encode(),
            capture_output=True, timeout=30)
        self.assertEqual(p.stderr, b"")
        out = [json.loads(x) for x in p.stdout.splitlines()]
        self.assertEqual([t["name"] for t in out[1]["result"]["tools"]], ["report", "ask", "submit_for_review", "review_result", "review_file", "get_attachments"])
        # stdin closed straight after the call: the report thread may or may not have answered; the hub got it
        self.assertEqual(hub.received[0][1], "/hooks/report")

    def test_decide_hook_accepts_a_config_with_tools(self):
        self.tools("--tools", "on", "--decisions", "on", "--decide-url", DECIDE)
        sys.path.insert(0, str(HERE.parent))
        import bridge_decide as bd
        cfg = bd.load_config(self.cfg)
        self.assertEqual((cfg["decisions"], cfg["tools"]), (True, True))
        self.assertEqual(len(list(bh.find_decide(self.load()))), 1)


class Wrappers(unittest.TestCase):
    def test_install_ps1_maps_tools(self):
        text = (HERE.parent / "install.ps1").read_text(encoding="utf-8")
        self.assertIn("'-Tools' = '--tools'", text)

    def test_cmd_shim_guard(self):
        argv = ["mcp", "add-json", "--scope", "user", "bridge", '{"args":["C:\\\\a&b\\\\x.py"]}']
        self.assertTrue(bh._cmd_shim_problem("C:\\npm\\claude.cmd", argv))
        self.assertFalse(bh._cmd_shim_problem("C:\\npm\\claude.exe", argv))
        self.assertFalse(bh._cmd_shim_problem("C:\\npm\\claude.cmd", argv[:5] + ['{"args":["C:\\\\x.py"]}']))


if __name__ == "__main__":
    unittest.main()
