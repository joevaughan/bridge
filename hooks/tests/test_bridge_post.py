"""bridge_post.py, run the way Claude Code runs the installed hook: exec form, JSON on stdin."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import bridge_hooks as bh  # noqa: E402

EVENT = {"session_id": "s-1", "cwd": "/tmp", "hook_event_name": "Stop", "last_assistant_message": "done ü"}


class _Hub(BaseHTTPRequestHandler):
    received = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        type(self).received.append((self.path, dict(self.headers), body))
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


class Post(unittest.TestCase):
    def setUp(self):
        _Hub.received = []
        self.srv = HTTPServer(("127.0.0.1", 0), _Hub)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.url = "http://127.0.0.1:%d/hooks/claude" % self.srv.server_address[1]
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def run_hook(self, handler, payload, label=None, tmux=None):
        # Never the runner's own tmux: an event must be byte-for-byte what the test sent unless asked.
        env = {k: v for k, v in os.environ.items() if k not in (bh.LABEL_VAR, "TMUX", "TMUX_PANE")}
        env.update(tmux or {})
        if label is not None:
            env[bh.LABEL_VAR] = label
        started = time.monotonic()
        proc = subprocess.run([handler["command"]] + handler["args"], input=payload,
                              capture_output=True, env=env, timeout=handler["timeout"])
        return proc, time.monotonic() - started

    def test_forwards_stdin_with_headers_and_prints_nothing(self):
        payload = json.dumps(EVENT).encode("utf-8")
        h, _ = self.installed(self.url)
        proc, _ = self.run_hook(h, payload, label="bridge/dev")
        self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (0, b"", b""))
        (path, headers, body), = _Hub.received
        self.assertEqual(path, "/hooks/claude")
        self.assertEqual(body, payload)
        self.assertEqual(headers["Authorization"], "Bearer tok-ABCD1234")
        self.assertEqual(headers["X-Bridge-Host"], "fyre")
        self.assertEqual(headers["X-Bridge-Label"], "bridge/dev")
        self.assertEqual(headers["Content-Type"], "application/json")

    def test_token_file_and_no_label(self):
        tf = self.dir / "tok"
        tf.write_text("from-file-99\n", encoding="utf-8")
        h = bh.build_handler(self.url, "pyra", None, 1, token_file=str(tf), poster=self.installed(self.url)[0]["args"][0])
        proc, _ = self.run_hook(h, b"{}")
        self.assertEqual((proc.returncode, proc.stdout), (0, b""))
        (_, headers, _), = _Hub.received
        self.assertEqual(headers["Authorization"], "Bearer from-file-99")
        self.assertEqual(headers["X-Bridge-Label"], "")

    def test_failures_are_silent_and_exit_0(self):
        poster = str(self.installed(self.url)[0]["args"][0])  # a temp copy: its log stays out of the repo
        cases = {
            "hub down": bh.build_handler("http://127.0.0.1:1/hooks/claude", "fyre", "t-1234", 1, poster=poster),
            "token file missing": bh.build_handler(self.url, "fyre", None, 1, token_file=str(self.dir / "nope"),
                                                   poster=poster),
        }
        for name, h in cases.items():
            proc, took = self.run_hook(h, b'{"x":1}')
            self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (0, b"", b""), name)
            self.assertLess(took, h["timeout"], name)
        self.assertEqual(_Hub.received, [])

    def installed(self, url, token="tok-ABCD1234"):
        """A handler that runs a copy of bridge_post.py in a temp dir, as install does."""
        copy = self.dir / "bridge" / "bridge_post.py"
        copy.parent.mkdir(exist_ok=True)
        copy.write_bytes(bh.POSTER_SRC.read_bytes())
        return bh.build_handler(url, "fyre", token, 1, poster=str(copy)), copy.with_name("post.log")

    def test_failures_are_logged_next_to_the_script_without_the_token(self):
        h, log = self.installed("http://127.0.0.1:1/hooks/claude", token="tok-SECRET99")
        proc, _ = self.run_hook(h, json.dumps({"hook_event_name": "Stop", "session_id": "x"}).encode())
        self.assertEqual((proc.returncode, proc.stdout), (0, b""))
        text = log.read_text(encoding="utf-8")
        self.assertRegex(text, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ Stop \S")
        self.assertNotIn("SECRET99", text)

    def test_success_logs_nothing(self):
        h, log = self.installed(self.url)
        self.run_hook(h, b'{"hook_event_name":"Stop","session_id":"x"}')
        self.assertFalse(log.exists())

    def test_log_is_capped(self):
        sys.path.insert(0, str(bh.POSTER_SRC.parent))
        import bridge_post as bp
        log = self.dir / "post.log"
        log.write_bytes(b"x" * 100 + b"\n" + (b"y" * 99 + b"\n") * 1000)
        bp.log_failure("Stop", "HTTP 500", str(log))
        data = log.read_bytes()
        self.assertLessEqual(len(data), bp.LOG_MAX // 2 + 200)
        self.assertTrue(data.endswith(b"Stop HTTP 500\n"))
        self.assertTrue(data.startswith(b"y"))  # cut on a line boundary

    def test_check_mode_prints_and_sets_the_exit_code(self):
        h, _ = self.installed(self.url)
        proc = subprocess.run([h["command"]] + h["args"] + ["--check"], capture_output=True, text=True, timeout=10,
                              stdin=subprocess.DEVNULL)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("ok: hub accepted a test event (HTTP 200)", proc.stdout)
        (_, _, body), = _Hub.received
        self.assertEqual(json.loads(body), {"hook_event_name": "BridgePing"})
        h, _ = self.installed("http://127.0.0.1:1/hooks/claude")
        proc = subprocess.run([h["command"]] + h["args"] + ["--check"], capture_output=True, text=True, timeout=10,
                              stdin=subprocess.DEVNULL)
        self.assertEqual(proc.returncode, 1)
        self.assertTrue(proc.stdout.startswith("failed: "))


    def test_tmux_pane_and_socket_are_added_when_both_are_valid(self):
        payload = json.dumps(EVENT, indent=1).encode("utf-8")
        h, _ = self.installed(self.url)
        proc, _ = self.run_hook(h, payload, tmux={"TMUX_PANE": "%12", "TMUX": "/tmp/tmux-1000/default,4242,0"})
        self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (0, b"", b""))
        (_, _, body), = _Hub.received
        self.assertEqual(json.loads(body), dict(EVENT, tmux_pane="%12", tmux_socket="/tmp/tmux-1000/default"))
        self.assertTrue(body.startswith(payload.rstrip()[:-1]))  # what Claude Code sent is untouched

    def test_no_valid_pair_sends_the_event_unchanged(self):
        payload = json.dumps(EVENT).encode("utf-8") + b"\n"
        h, _ = self.installed(self.url)
        good_sock = "/tmp/tmux-1000/default,4242,0"
        cases = [{}, {"TMUX_PANE": "%3"}, {"TMUX": good_sock},
                 {"TMUX_PANE": "%", "TMUX": good_sock}, {"TMUX_PANE": "%12; rm", "TMUX": good_sock},
                 {"TMUX_PANE": "12", "TMUX": good_sock}, {"TMUX_PANE": "%1234567", "TMUX": good_sock},
                 {"TMUX_PANE": "%3", "TMUX": "tmux-1000/default,1,0"},          # relative
                 {"TMUX_PANE": "%3", "TMUX": "/tmp/a\nb,1,0"},                   # newline
                 {"TMUX_PANE": "%3", "TMUX": "/" + "s" * 255 + ",1,0"},          # 256 characters
                 {"TMUX_PANE": "%3", "TMUX": "/tmp/tmux-1000/default"},          # no comma
                 {"TMUX_PANE": "%3", "TMUX": ",1,0"}]
        for env in cases:
            _Hub.received = []
            self.run_hook(h, payload, tmux=env)
            (_, _, body), = _Hub.received
            self.assertEqual(body, payload, env)

    def test_splice_edge_cases(self):
        sys.path.insert(0, str(bh.POSTER_SRC.parent))
        import bridge_post as bp
        env = {"TMUX_PANE": "%0", "TMUX": "/" + "s" * 254 + ",1,0"}
        self.assertEqual(json.loads(bp.with_tmux(b"{}", env)), {"tmux_pane": "%0", "tmux_socket": "/" + "s" * 254})
        self.assertEqual(json.loads(bp.with_tmux(b'{ "a" : [1] }\r\n', env))["a"], [1])
        for body in (b"[1]", b"not json", b'{"tmux_pane":"%9"}', b"", b"\xff"):
            self.assertEqual(bp.with_tmux(body, env), body)
        windows = {"USERPROFILE": "C:\\Users\\joev.8TY20", "COMSPEC": "C:\\Windows\\system32\\cmd.exe"}
        self.assertIsNone(bp.tmux_pair(windows))
        self.assertEqual(bp.with_tmux(b'{"a":1}', windows), b'{"a":1}')
        self.assertEqual(bp.tmux_pair({"TMUX_PANE": "%7", "TMUX": "/private/tmp/tmux-501/default,99,2"}),
                         ("%7", "/private/tmp/tmux-501/default"))

    def test_psmux_session_name_is_added_beside_a_valid_pair(self):
        # Measured on fyre: three psmux sessions, each with pane %1; only the name tells them apart.
        sys.path.insert(0, str(bh.POSTER_SRC.parent))
        import bridge_post as bp
        psmux = {"TMUX_PANE": "%1", "TMUX": "/tmp/psmux-39272/default,62332,0", "PSMUX_SESSION": "tintean/lead",
                 "PSMUX_TARGET_SESSION": "default__tintean/lead"}
        self.assertEqual(json.loads(bp.with_tmux(b'{"a":1}', psmux)),
                         {"a": 1, "tmux_pane": "%1", "tmux_socket": "/tmp/psmux-39272/default", "tmux_session": "tintean/lead"})
        # real tmux sets no PSMUX_SESSION: exactly the two fields, as before
        tmux = {"TMUX_PANE": "%1", "TMUX": "/tmp/tmux-1000/default,1,0"}
        self.assertEqual(bp.with_tmux(b'{"a":1}', tmux), b'{"a":1,"tmux_pane":"%1","tmux_socket":"/tmp/tmux-1000/default"}')
        # a name that could not be used safely in a target is left out; the pair is still sent
        for bad in ("", "a:b", "a.b", "=a", "a;b", "a b", "a$(x)", "#(x)", "%1", "x" * 129, "a\nb", "-a"):
            out = json.loads(bp.with_tmux(b'{"a":1}', dict(psmux, PSMUX_SESSION=bad)))
            self.assertNotIn("tmux_session", out, bad)
            self.assertEqual(out["tmux_pane"], "%1", bad)
        # the name alone, without a valid pair, adds nothing; an event that already has the key is left alone
        self.assertEqual(bp.with_tmux(b'{"a":1}', {"PSMUX_SESSION": "m-a"}), b'{"a":1}')
        self.assertEqual(bp.with_tmux(b'{"tmux_session":"x"}', psmux), b'{"tmux_session":"x"}')

    def test_a_pane_declared_by_the_session_host(self):
        # 4.1: agent-shell's Chat session is not in tmux; its host declares where it is.
        sys.path.insert(0, str(bh.POSTER_SRC.parent))
        import bridge_post as bp
        chat = {"BRIDGE_PANE": "%0", "BRIDGE_PANE_SOCKET": "/agent-shell/chat", "BRIDGE_PANE_SESSION": "agent-shell-chat"}
        self.assertEqual(json.loads(bp.with_tmux(b'{"a":1}', chat)),
                         {"a": 1, "tmux_pane": "%0", "tmux_socket": "/agent-shell/chat", "tmux_session": "agent-shell-chat"})
        # all three or nothing, each by the rules of the tmux values
        for bad in (dict(chat, BRIDGE_PANE="0"), dict(chat, BRIDGE_PANE_SOCKET="agent-shell/chat"),
                    dict(chat, BRIDGE_PANE_SOCKET="/a\x1bb"), dict(chat, BRIDGE_PANE_SESSION="has space"),
                    {k: v for k, v in chat.items() if k != "BRIDGE_PANE_SESSION"},
                    {k: v for k, v in chat.items() if k != "BRIDGE_PANE_SOCKET"}):
            self.assertEqual(bp.with_tmux(b'{"a":1}', bad), b'{"a":1}', bad)
        # real tmux or psmux wins over a declaration
        both = dict(chat, TMUX_PANE="%7", TMUX="/tmp/tmux-1000/default,123,0")
        self.assertEqual(json.loads(bp.with_tmux(b'{"a":1}', both)),
                         {"a": 1, "tmux_pane": "%7", "tmux_socket": "/tmp/tmux-1000/default"})


if __name__ == "__main__":
    unittest.main()
