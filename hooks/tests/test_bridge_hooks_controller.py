"""bridge_hooks.py controller install|status|uninstall (docs/PHASE4.md 5): registration through a fake
`claude` (scope local, keyed on the folder it runs in), never this machine's real Claude Code config."""
import json
import ntpath
import os
import sys
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_hooks as bh  # noqa: E402
from fake_control_hub import ControlHub  # noqa: E402
from fake_hub import Reply  # noqa: E402
from test_bridge_hooks import Base, run  # noqa: E402

TOKEN = "ctl-SECRET-TOKEN-0123456789abcdefghijklmnop"

FAKE_CLAUDE = textwrap.dedent('''\
    #!%s
    import json, os, sys
    here = os.path.dirname(os.path.abspath(__file__))
    log, state = os.path.join(here, "calls.jsonl"), os.path.join(here, "registered.json")
    a = sys.argv[1:]
    cwd = os.path.realpath(os.getcwd())
    with open(log, "a") as f:
        f.write(json.dumps({"argv": a, "cwd": cwd}) + "\\n")
    reg = json.load(open(state)) if os.path.exists(state) else {}
    def save():
        json.dump(reg, open(state, "w"))
    def scope_of(args):
        return args[args.index("--scope") + 1] if "--scope" in args else "local"
    if a[:2] == ["mcp", "add-json"]:
        json.loads(a[-1])
        key = "user" if scope_of(a) == "user" else "local:" + cwd
        reg[key] = a[-1]; save(); print("Added"); sys.exit(0)
    if a[:2] == ["mcp", "remove"]:
        key = "user" if scope_of(a) == "user" else "local:" + cwd
        if key in reg:
            del reg[key]; save(); print("Removed"); sys.exit(0)
        print('No MCP server named "bridge-control"', file=sys.stderr); sys.exit(1)
    if a[:2] == ["mcp", "get"]:
        if "local:" + cwd in reg:
            print("bridge-control:\\n  Scope: Local config (private to you in this project)\\n  Status: ok"); sys.exit(0)
        if "user" in reg:
            print("bridge-control:\\n  Scope: User config (available in all your projects)"); sys.exit(0)
        print("No MCP server found", file=sys.stderr); sys.exit(1)
    sys.exit(2)
''') % sys.executable


class ControllerSetup(Base):
    def setUp(self):
        super().setUp()
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        self.claude = self.bin / "claude"
        self.claude.write_bytes(FAKE_CLAUDE.encode())
        self.claude.chmod(0o755)
        self.agent = Path(os.path.realpath(str(self.dir))) / "agent"
        self.agent.mkdir()
        self.tf = self.dir / "ctl-token"
        self.tf.write_bytes((TOKEN + "\r\n").encode())
        self.hub = ControlHub()
        self.addCleanup(self.hub.close)

    @property
    def bdir(self):
        return self.path.parent / "bridge"

    def ctl(self, action, *extra, full=True):
        argv = ["controller", action, "--settings", str(self.path), "--claude", str(self.claude)]
        if full:
            argv += ["--dir", str(self.agent)]
            if action != "uninstall":
                argv += ["--host", "fyre", "--url", self.hub.url, "--token-file", str(self.tf)]
            if action == "install":
                argv += ["--python", sys.executable]
        return run(*(argv + list(extra)))

    def calls(self):
        f = self.bin / "calls.jsonl"
        return [json.loads(x) for x in f.read_bytes().decode().splitlines()] if f.exists() else []

    def registered(self):
        f = self.bin / "registered.json"
        return json.loads(f.read_bytes()) if f.exists() else {}

@unittest.skipIf(os.name == "nt", "the fake claude is a POSIX script")
class Controller(ControllerSetup):
    def test_install_registers_for_the_folder_only(self):
        code, out = self.ctl("install")
        self.assertEqual(code, 0, out)
        calls = self.calls()
        self.assertEqual([c["argv"][:5] for c in calls[:2]],
                         [["mcp", "remove", "--scope", "local", "bridge-control"],
                          ["mcp", "add-json", "--scope", "local", "bridge-control"]])
        self.assertTrue(all(c["cwd"] == str(self.agent) for c in calls[:2]))
        entry = json.loads(self.registered()["local:" + str(self.agent)])
        self.assertEqual(entry, {"type": "stdio", "command": os.path.abspath(sys.executable), "args": [
            str(self.bdir / "bridge_control.py"), "--url", self.hub.url, "--host", "fyre",
            "--token-file", str(self.tf.resolve())]})
        for name in ("bridge_control.py", "bridge_mcp.py", "bridge_decide.py"):
            self.assertEqual((self.bdir / name).read_bytes(), (HERE.parent / name).read_bytes())
        self.assertNotIn(TOKEN, json.dumps(self.calls()))
        self.assertNotIn(TOKEN, out)
        self.assertIn("registered for the folder: yes (Scope: Local config", out)
        self.assertIn("seen by other folders' sessions: no", out)
        self.assertIn("hub %s: answers, not paused; 2 need Joe, 5 sessions; a controller session is marked" % self.hub.url, out)
        self.assertTrue(out.rstrip().endswith("RESULT: OK."), out)
        self.assertEqual(self.hub.calls("POST", "/control/hello"), [])  # the check never moves the mark
        self.assertFalse(self.path.exists())  # the settings file is not touched

    def test_existing_commands_unchanged(self):
        self.assertFalse(self.path.exists())
        self.ctl("install")
        code, out = run("status", "--settings", str(self.path), "--url", "http://127.0.0.1:1")
        self.assertIn("Bridge hooks: NOT installed", out)

    def test_dry_run(self):
        code, out = self.ctl("install", "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertIn("Would run in %s (register the server for this folder only): %s mcp add-json --scope local "
                      "bridge-control '{\"type\":\"stdio\"" % (self.agent, self.claude), out)
        self.assertIn("Would copy bridge_control.py", out)
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.bdir.exists())

    def test_refusals(self):
        cases = [
            (["--url", "http://bridge.example.net"], "https://"),
            (["--dir", str(self.dir / "none")], "is not a folder"),
            (["--host", "Fyre!"], "--host"),
            (["--token-file", str(self.dir / "missing")], "cannot be read"),
        ]
        for extra, want in cases:
            argv = ["controller", "install", "--settings", str(self.path), "--claude", str(self.claude),
                    "--python", sys.executable, "--dir", str(self.agent), "--host", "fyre", "--url", self.hub.url,
                    "--token-file", str(self.tf)]
            for i in range(0, len(extra), 2):
                argv[argv.index(extra[i]) + 1] = extra[i + 1]
            code, out = run(*argv)
            self.assertEqual(code, 1, extra)
            self.assertIn(want, out)
        self.tf.write_bytes(b"short\n")
        code, out = self.ctl("install")
        self.assertIn("shorter than 32", out)
        self.tf.write_bytes((TOKEN + "\n").encode())
        code, out = run("controller", "install", "--settings", str(self.path), "--claude", str(self.dir / "nope"),
                        "--dir", str(self.agent), "--host", "fyre", "--url", self.hub.url, "--token-file", str(self.tf))
        self.assertEqual(code, 1)
        self.assertIn("claude is not on PATH", out)
        self.assertEqual(self.calls(), [])

    def test_status_finds_problems(self):
        self.ctl("install")
        reg = self.registered()
        reg["user"] = reg["local:" + str(self.agent)]
        (self.bin / "registered.json").write_bytes(json.dumps(reg).encode())
        self.hub.set("GET", "/control/status", Reply(200, {"paused": True, "needs": [], "sessions": []}))
        code, out = self.ctl("status", full=False)  # folder, host, url and token file from the last install
        self.assertIn("seen by other folders' sessions: YES (Scope: User config", out)
        self.assertIn("PAUSED by Joe", out)
        self.assertIn("no controller session is marked yet", out)
        self.assertIn("RESULT: PROBLEM: visible outside the agent's folder", out)
        self.hub.set("GET", "/control/status", Reply(404, b""))
        self.assertIn("switched off on the hub", self.ctl("status", full=False)[1])
        self.hub.set("GET", "/control/status", Reply(401, b""))
        self.assertIn("does not accept this token", self.ctl("status", full=False)[1])
        self.tf.unlink()
        out = self.ctl("status", full=False)[1]
        self.assertIn("cannot be read", out)
        self.assertNotIn(TOKEN, out)

    def test_status_when_not_registered(self):
        code, out = self.ctl("status")
        self.assertIn("registered for the folder: NO", out)
        self.assertIn("scripts: MISSING", out)
        self.assertIn("RESULT: PROBLEM", out)

    def test_uninstall(self):
        self.ctl("install")
        (self.bdir / "control.log").write_bytes(b"x\n")
        code, out = self.ctl("uninstall", "--dry-run", full=False)
        self.assertIn("Would run in %s" % self.agent, out)
        self.assertTrue((self.bdir / "bridge_control.py").exists())
        code, out = self.ctl("uninstall", full=False)
        self.assertEqual(code, 0, out)
        self.assertEqual(self.registered(), {})
        self.assertFalse((self.bdir / "bridge_control.py").exists())
        self.assertFalse((self.bdir / "control.log").exists())
        self.assertTrue(self.tf.exists())
        self.assertEqual(self.calls()[-1]["cwd"], str(self.agent))


R = ["mcp__bridge-control__bridge_status", "mcp__bridge-control__bridge_session", "mcp__bridge-control__bridge_places"]
A = R + ["mcp__bridge-control__start_session", "mcp__bridge-control__send_prompt",
         "mcp__bridge-control__interrupt_session", "mcp__bridge-control__answer_question"]


@unittest.skipIf(os.name == "nt", "the fake claude is a POSIX script")
class Allow(ControllerSetup):
    @property
    def local(self):
        return self.agent / ".claude" / "settings.local.json"

    def allow(self):
        return json.loads(self.local.read_bytes()).get("permissions", {}).get("allow")

    def test_entries_come_from_the_server_and_cover_it(self):
        import bridge_control as bc
        self.assertEqual(bh.control_allow_entries("reads"), R)
        self.assertEqual(bh.control_allow_entries("all"), A)
        self.assertEqual(sorted(e.split("__")[-1] for e in A), sorted(bc.TOOL_NAMES))
        self.assertEqual(bh.control_allow_entries("none"), [])

    def test_default_reads_in_the_folder_only(self):
        code, out = self.ctl("install")
        self.assertEqual(code, 0, out)
        self.assertEqual(json.loads(self.local.read_bytes()), {"permissions": {"allow": R}})
        self.assertFalse(self.path.exists())  # the user settings file is never touched
        self.assertIn("allowed without asking: bridge_status, bridge_session, bridge_places", out)
        self.assertIn("will ask first (aloud, by voice, and as a card on the Bridge): start_session, send_prompt, "
                      "interrupt_session, answer_question", out)
        state = json.loads((self.bdir / "controller.json").read_bytes())
        self.assertEqual((state["allow"], state["allow_added"]), ("reads", R))

    def test_transitions_keep_foreign_entries_and_keys(self):
        self.local.parent.mkdir()
        self.local.write_bytes(b'{\r\n  "model": "opus",\r\n  "permissions": {"allow": ["Bash(ls)", '
                               b'"mcp__bridge-control__bridge_status"], "deny": ["Bash(rm:*)"]}\r\n}\r\n')
        self.ctl("install", "--allow", "all")
        self.assertEqual(self.allow(), ["Bash(ls)"] + A)
        self.ctl("install", "--allow", "reads")
        self.assertEqual(self.allow(), ["Bash(ls)"] + R)
        before = self.local.read_bytes()
        self.ctl("install", "--allow", "reads")
        self.assertEqual(self.local.read_bytes(), before)  # idempotent
        self.ctl("install", "--allow", "none")
        data = json.loads(self.local.read_bytes())
        # bridge_status was there before the installer: it stays
        self.assertEqual(data, {"model": "opus", "permissions": {"allow": ["Bash(ls)", R[0]], "deny": ["Bash(rm:*)"]}})
        self.ctl("install", "--allow", "all")
        self.ctl("uninstall", full=False)
        self.assertEqual(json.loads(self.local.read_bytes())["permissions"]["allow"], ["Bash(ls)", R[0]])

    def test_none_from_a_missing_file_and_back(self):
        self.ctl("install", "--allow", "none")
        self.assertFalse(self.local.exists())
        self.ctl("install", "--allow", "reads")
        self.ctl("install", "--allow", "none")
        self.assertEqual(json.loads(self.local.read_bytes()), {})

    def test_dry_run_changes_nothing(self):
        code, out = self.ctl("install", "--allow", "all", "--dry-run")
        self.assertIn("Would change %s: allow %s" % (self.local, ", ".join(A)), out)
        self.assertFalse(self.local.exists())

    def test_malformed_local_settings_refused_before_anything(self):
        for content in (b"{not json", b"[]", b'{"permissions": []}', b'{"permissions": {"allow": "x"}}'):
            self.local.parent.mkdir(exist_ok=True)
            self.local.write_bytes(content)
            code, out = self.ctl("install")
            self.assertEqual(code, 2, content)
            self.assertIn("Nothing was changed", out)
            self.assertEqual(self.local.read_bytes(), content)
            self.assertEqual(self.calls(), [])

    def test_status_sees_a_broad_entry(self):
        self.ctl("install", "--allow", "none")
        self.path.parent.mkdir(exist_ok=True)
        self.path.write_bytes(b'{"permissions": {"allow": ["mcp__bridge-control"]}}\n')
        code, out = self.ctl("status", full=False)
        self.assertIn("will ask first (aloud, by voice, and as a card on the Bridge): none", out)
        self.assertIn("everything is allowed by mcp__bridge-control in user settings", out)

    def test_windows_style_folder_name(self):
        self.agent = Path(os.path.realpath(str(self.dir))) / "Users" / "joev.8TY20" / "my agent"
        self.agent.mkdir(parents=True)
        code, out = self.ctl("install", "--allow", "all")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.allow(), A)


class Shapes(unittest.TestCase):
    def test_windows_paths_in_the_entry_and_command_line(self):
        entry = bh.controller_entry("fyre", "https://bridge.8ty20.net", "C:\\Users\\joev.8TY20\\.bridge-controller-token",
                                    python=("C:\\Windows\\py.exe", ["-3"]),
                                    server=ntpath.join("C:\\Users\\joev.8TY20\\.claude\\bridge", "bridge_control.py"))
        self.assertEqual(entry["args"][:2], ["-3", "C:\\Users\\joev.8TY20\\.claude\\bridge\\bridge_control.py"])
        argv = bh.controller_commands(entry)[1][0]
        self.assertEqual(json.loads(argv[-1]), entry)
        self.assertEqual(bh._cmd_shim_problem("C:\\npm\\claude.cmd", argv), "")
        self.assertTrue(bh._cmd_shim_problem("C:\\npm\\claude.cmd", argv[:-1] + [argv[-1].replace("joev", "jo&ev")]))

    def test_install_ps1_maps_dir_and_allow(self):
        text = (HERE.parent / "install.ps1").read_bytes().decode()
        self.assertIn("'-Dir' = '--dir'", text)
        self.assertIn("'-Allow' = '--allow'", text)


if __name__ == "__main__":
    unittest.main()
