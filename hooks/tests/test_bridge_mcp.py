"""bridge_mcp.py: the report and ask tools, driven over real stdio against a fake hub (PHASE2.md 8 and 9)."""
import signal
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_mcp as bm  # noqa: E402
from fake_hub import FakeHub, Reply  # noqa: E402

TOKEN = "tok-MCP-SECRET-5150"
FAST = ["--progress-interval", "0.3", "--give-up", "2", "--http-timeout", "2", "--backoff-max", "0.1"]


class Client:
    """Claude Code's side: one server process, JSON lines both ways."""

    def __init__(self, argv, env, cwd):
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  env=env, cwd=cwd)
        self.q = queue.Queue()
        self.raw = []
        self.next_id = 100
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            self.raw.append(line)
            try:
                self.q.put(json.loads(line))
            except ValueError:
                self.q.put({"__bad__": line})
        self.q.put(None)

    def send(self, obj):
        data = obj if isinstance(obj, bytes) else (json.dumps(obj) + "\n").encode()
        self.p.stdin.write(data)
        self.p.stdin.flush()

    def request(self, method, params=None, rid=None):
        if rid is None:
            self.next_id += 1
            rid = self.next_id
        msg = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)
        return rid

    def wait(self, pred, timeout=10.0, keep=None):
        """The first message matching pred; others go to keep (a list) if given."""
        end = time.monotonic() + timeout
        while True:
            left = end - time.monotonic()
            if left <= 0:
                raise AssertionError("timed out waiting for a message")
            try:
                m = self.q.get(timeout=left)
            except queue.Empty:
                raise AssertionError("timed out waiting for a message")
            if m is None:
                raise AssertionError("server closed its output")
            if pred(m):
                return m
            if keep is not None:
                keep.append(m)

    def reply(self, rid, timeout=10.0, keep=None):
        return self.wait(lambda m: m.get("id") == rid and ("result" in m or "error" in m), timeout, keep)

    def call(self, name, arguments, meta=None, rid=None):
        params = {"name": name, "arguments": arguments}
        if meta is not None:
            params["_meta"] = meta
        return self.request("tools/call", params, rid)

    def text(self, rid, timeout=10.0, keep=None):
        m = self.reply(rid, timeout, keep)
        return m["result"]["content"][0]["text"], m["result"].get("isError")

    def close(self, timeout=5):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        started = time.monotonic()
        self.p.wait(timeout)
        took = time.monotonic() - started
        err = self.p.stderr.read()
        self.p.stdout.close()
        self.p.stderr.close()
        return took, err


class Base(unittest.TestCase):
    tools = True

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        for name in ("bridge_mcp.py", "bridge_decide.py"):  # a copy, as installed: its mcp.log lands here
            shutil.copy(str(HERE.parent / name), str(self.dir / name))
        self.log = self.dir / "mcp.log"
        self.token_file = self.dir / "token"
        self.token_file.write_text(TOKEN + "\n")
        self.cfg = self.dir / "hooks.json"
        self.hub = FakeHub()
        self.addCleanup(self.hub.close)
        self.write_cfg(tools=self.tools)
        self.clients = []

    def tearDown(self):
        for c in self.clients:
            if c.p.poll() is None:
                c.p.kill()
                c.p.wait(5)
            for f in (c.p.stdin, c.p.stdout, c.p.stderr):
                try:
                    f.close()
                except Exception:
                    pass

    def write_cfg(self, **kw):
        cfg = {"decisions": False, "decide_url": self.hub.url, "tools": True}
        cfg.update(kw)
        self.cfg.write_text(json.dumps({k: v for k, v in cfg.items() if v is not None}))

    def start(self, extra=(), env_extra=None, token_args=None, handshake=True):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("CLAUDE", "BRIDGE")) and "PROXY" not in k.upper()}
        env.update({"CLAUDE_CODE_SESSION_ID": "sess-1", "BRIDGE_LABEL": "proj/dev", "CLAUDE_PROJECT_DIR": "/w/proj"})
        env.update(env_extra or {})
        argv = [sys.executable, str(self.dir / "bridge_mcp.py"), "--host", "pyra"]
        argv += token_args if token_args is not None else ["--token-file", str(self.token_file)]
        argv += ["--config", str(self.cfg)] + FAST + list(extra)
        c = Client(argv, env, str(self.dir))
        self.clients.append(c)
        if handshake:
            rid = c.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                           "clientInfo": {"name": "claude-code", "version": "2.1.351"}})
            self.init = c.reply(rid)
            c.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return c

    def logtext(self):
        return self.log.read_text(encoding="utf-8") if self.log.exists() else ""

    def posts(self, path):
        return [json.loads(b) for m, p, _, b in self.hub.received if m == "POST" and p == path]

    def ask_route(self, answers):
        """A responder for one ask: POST -> pending; each GET -> the next of `answers`."""
        it = iter(answers)

        def respond(method, path, body):
            if method == "POST" and path == "/hooks/ask":
                return {"state": "pending", "id": json.loads(body)["id"]}
            if method == "GET" and path.startswith("/hooks/ask/"):
                return next(it, Reply(200, {"state": "pending"}, delay=0.2))
            return None
        return respond


Q = {"question": "Which colour for the header?", "context": "The design has two candidates.",
     "options": [{"label": "Red", "description": "warm"}, {"label": "Blue", "description": "cool"}]}


# --------------------------------------------------------------------------- protocol

class Protocol(Base):
    def test_handshake_and_lists(self):
        c = self.start()
        r = self.init["result"]
        self.assertEqual(r["protocolVersion"], "2025-06-18")
        self.assertEqual(r["serverInfo"]["name"], "bridge")
        self.assertIn("tools", r["capabilities"])
        self.assertLessEqual(len(r["instructions"]), 1400)
        self.assertIn("stop and wait", r["instructions"])
        tools = c.reply(c.request("tools/list"))["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], ["report", "ask", "submit_for_review", "review_result", "review_file", "get_attachments"])
        rep, ask = tools[:2]
        self.assertEqual(rep["inputSchema"]["required"], ["kind", "title", "summary"])
        self.assertEqual(rep["inputSchema"]["properties"]["kind"]["enum"], ["done", "review", "blocked", "progress"])
        self.assertEqual(ask["inputSchema"]["required"], ["question", "context"])
        self.assertEqual((ask["inputSchema"]["properties"]["options"]["minItems"],
                          ask["inputSchema"]["properties"]["options"]["maxItems"]), (2, 6))
        self.assertIn("stop and wait", ask["description"])
        self.assertIn("arrives by itself", ask["description"])
        self.assertEqual(c.reply(c.request("ping"))["result"], {})
        took, err = c.close()
        self.assertEqual(err, b"")
        self.assertLess(took, 3)

    def test_versions(self):
        c = self.start(handshake=False)
        for want, got in (("2025-03-26", "2025-03-26"), ("2099-01-01", "2025-06-18"), (None, "2025-06-18")):
            r = c.reply(c.request("initialize", {"protocolVersion": want}))
            self.assertEqual(r["result"]["protocolVersion"], got)

    def test_unknown_method_and_notification(self):
        c = self.start()
        c.send({"jsonrpc": "2.0", "method": "notifications/whatever", "params": {}})
        rid = c.request("resources/list")
        m = c.reply(rid)
        self.assertEqual(m["error"]["code"], -32601)
        m = c.reply(c.call("delete_everything", {}))
        self.assertEqual(m["error"]["code"], -32602)

    def test_malformed_messages_never_stop_the_server(self):
        c = self.start()
        for bad in (b"not json\n", b"[1,2,3]\n", b"42\n", b"\xff\xfe\n", b"{\"id\":{\"x\":1},\"method\":\"ping\"}\n",
                    b"{\"id\":true,\"method\":\"ping\"}\n", b"\n", b"   \n",
                    b"{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\",\"params\":[1]}\n",
                    b"{\"jsonrpc\":\"2.0\",\"id\":8,\"result\":{}}\n",
                    b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":{\"a\":1}}}\n",
                    b"{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"tools/call\",\"params\":{\"name\":\"report\",\"arguments\":[1]}}\n",
                    b"{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"tools/call\",\"params\":{\"name\":\"ask\",\"arguments\":\"x\"}}\n",
                    b"{" * 100000 + b"\n",
                    b"x" * (5 * 1024 * 1024) + b"\n",
                    b"{\"jsonrpc\":\"2.0\",\"id\":11,\"id\":12,\"method\":\"ping\"}\n"):
            c.send(bad)
        self.assertEqual(c.reply(7)["error"]["code"], -32602)
        self.assertTrue(c.text(9)[1])
        self.assertTrue(c.text(10)[1])
        self.assertEqual(c.reply(c.request("ping", rid="after"))["result"], {})
        took, err = c.close()
        self.assertEqual(err, b"")
        for line in c.raw:  # every line on stdout is one JSON-RPC message
            self.assertEqual(json.loads(line)["jsonrpc"], "2.0")


class ToolsOff(Base):
    def check_off(self, **start):
        c = self.start(**start)
        self.assertEqual(c.reply(c.request("tools/list"))["result"]["tools"], [])
        text, err = c.text(c.call("report", {"kind": "done", "title": "t", "summary": "s"}))
        self.assertEqual((text, err), (bm.TOOLS_OFF, True))
        text, err = c.text(c.call("ask", Q))
        self.assertEqual((text, err), (bm.TOOLS_OFF, True))
        self.assertIn("instructions", self.init["result"])
        self.assertEqual(c.close()[1], b"")
        self.assertEqual(self.hub.received, [])

    def test_tools_false(self):
        self.write_cfg(tools=False)
        self.check_off()

    def test_no_or_invalid_config(self):
        self.cfg.unlink()
        self.check_off()
        self.cfg.write_text('{"tools": true, "decide_url": "%s", "extra": 1}' % self.hub.url)
        self.check_off()
        self.write_cfg(decide_url="http://bridge.example.net")  # not https
        self.check_off()

    def test_no_token(self):
        self.token_file.unlink()
        self.check_off()
        self.check_off(token_args=["--token", ""])

    def test_decide_rules_missing(self):
        (self.dir / "bridge_decide.py").unlink()
        self.check_off()
        self.assertIn("bridge_decide.py missing", self.logtext()) if self.logtext() else None


# --------------------------------------------------------------------------- report

class Report(Base):
    def test_happy_path_identity_and_headers(self):
        self.hub.script = [{"ok": True, "id": "rep-1"}]
        c = self.start()
        rid = c.call("report", {"kind": "review", "title": "PR ready", "summary": "Two files changed.",
                                "artifacts": [{"path": "/w/proj/a.py", "what": "the fix"}], "next": "Merge it"},
                     meta={"claudecode/toolUseId": "toolu_01ABC", "progressToken": 3})
        self.assertEqual(c.text(rid), (bm.REPORTED, False))
        (m, path, headers, body), = self.hub.received
        self.assertEqual((m, path), ("POST", "/hooks/report"))
        self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(headers["X-Bridge-Host"], "pyra")
        self.assertEqual(headers["X-Bridge-Label"], "proj/dev")
        self.assertEqual(json.loads(body), {
            "v": 1, "session_id": "sess-1", "label": "proj/dev", "cwd": "/w/proj", "tool_use_id": "toolu_01ABC",
            "kind": "review", "title": "PR ready", "summary": "Two files changed.",
            "artifacts": [{"path": "/w/proj/a.py", "what": "the fix"}], "next": "Merge it"})
        self.assertRegex(self.logtext(), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ report reported review\n$")

    def test_identity_fallbacks(self):
        self.hub.script = [{"ok": True, "id": "r"}]
        c = self.start(env_extra={"CLAUDE_CODE_SESSION_ID": "", "BRIDGE_LABEL": "", "CLAUDE_PROJECT_DIR": ""})
        c.text(c.call("report", {"kind": "done", "title": "t", "summary": "s"}))
        body = self.posts("/hooks/report")[0]
        self.assertEqual((body["session_id"], body["label"], body["tool_use_id"], body["cwd"]),
                         (None, "", None, str(self.dir)))

    def test_limits_and_cleaning(self):
        self.hub.script = [{"ok": True, "id": "r"}]
        c = self.start()
        c.text(c.call("report", {"kind": "progress", "title": "a\nb\x1b[31m" + "t" * 300, "summary": "s\x07" * 3000,
                                 "artifacts": [{"path": "/p/%d" % i, "what": "w" * 500} for i in range(25)],
                                 "next": "n" * 900}))
        b = self.posts("/hooks/report")[0]
        self.assertEqual(len(b["title"]), 120)
        self.assertTrue(b["title"].startswith("a b[31m"))
        self.assertEqual(len(b["summary"]), 2000)
        self.assertNotIn("\x07", b["summary"])
        self.assertEqual(len(b["artifacts"]), 20)
        self.assertEqual(len(b["artifacts"][0]["what"]), 200)
        self.assertEqual(len(b["next"]), 500)

    def test_bad_arguments_are_tool_errors_and_send_nothing(self):
        c = self.start()
        for args in ({"kind": "fyi", "title": "t", "summary": "s"}, {"kind": "done", "summary": "s"},
                     {"kind": "done", "title": "", "summary": "s"}, {"kind": "done", "title": "t", "summary": 5},
                     {"kind": "done", "title": "t", "summary": "s", "artifacts": "x"},
                     {"kind": "done", "title": "t", "summary": "s", "artifacts": [{"what": "no path"}]},
                     {"kind": "done", "title": "t", "summary": "s", "next": 3}):
            text, err = c.text(c.call("report", args))
            self.assertTrue(err, args)
            self.assertTrue(text.startswith("Invalid arguments: "))
        self.assertEqual(self.hub.received, [])

    def test_failures_never_fail_the_work(self):
        cases = [(Reply(429, {"error": "too_many"}), bm.REPORT_LIMITED), (Reply(500, b""), bm.REPORT_FAILED),
                 (Reply(401, b""), bm.REPORT_FAILED), ({"state": "off"}, bm.REPORT_FAILED),
                 (Reply(200, b"not json"), bm.REPORT_FAILED), (Reply(200, b"[]"), bm.REPORT_FAILED),
                 (Reply(200, {"ok": "yes"}), bm.REPORT_FAILED)]
        for reply, want in cases:
            self.hub.script = [reply]
            c = self.start()
            self.assertEqual(c.text(c.call("report", {"kind": "blocked", "title": "t", "summary": "s"})), (want, False))
            c.close()

    def test_hub_down_and_redirect(self):
        other = FakeHub([{"ok": True, "id": "x"}])
        self.addCleanup(other.close)
        self.hub.script = [Reply(307, b"", headers={"Location": other.url + "/hooks/report"})]
        c = self.start()
        self.assertEqual(c.text(c.call("report", {"kind": "done", "title": "t", "summary": "s"})), (bm.REPORT_FAILED, False))
        self.assertEqual(other.received, [])
        self.write_cfg(decide_url="http://127.0.0.1:1")
        c = self.start()
        started = time.monotonic()
        self.assertEqual(c.text(c.call("report", {"kind": "done", "title": "t", "summary": "s"})), (bm.REPORT_FAILED, False))
        self.assertLess(time.monotonic() - started, 5)


# --------------------------------------------------------------------------- ask

class Ask(Base):
    def test_answered_quickly_with_option_and_text(self):
        self.hub.responder = self.ask_route([{"state": "answered", "answer": {"text": "but darker", "option": 1}}])
        c = self.start()
        rid = c.call("ask", Q, meta={"claudecode/toolUseId": "toolu_9", "progressToken": "pt"})
        self.assertEqual(c.text(rid), ("Joe's answer (from the Bridge): Blue - but darker", False))
        post = self.posts("/hooks/ask")[0]
        self.assertEqual(str(uuid.UUID(post["id"])), post["id"])
        self.assertEqual({k: post[k] for k in post if k != "id"}, {
            "v": 1, "session_id": "sess-1", "label": "proj/dev", "cwd": "/w/proj", "tool_use_id": "toolu_9",
            "question": Q["question"], "context": Q["context"], "options": Q["options"]})
        gets = [p for m, p, _, _ in self.hub.received if m == "GET"]
        self.assertEqual(gets, ["/hooks/ask/" + post["id"]])
        self.assertIn("ask answered (option)", self.logtext())

    def test_answer_forms(self):
        for answer, want in (({"text": "Green", "option": None}, "Green"), ({"option": 0}, "Red"),
                             ({"text": "a\nb\tc\x00d\u202e", "option": None}, "a b cd"),
                             ({"text": "x" * 100000, "option": None}, "x" * 4000)):
            self.hub.responder = self.ask_route([{"state": "answered", "answer": answer}])
            c = self.start()
            self.assertEqual(c.text(c.call("ask", Q))[0], "Joe's answer (from the Bridge): " + want)
            c.close()

    def test_answers_from_the_controller(self):
        L = bm.CONTROLLER_LINE
        cases = [
            ({"text": L + "\nUse the second one", "option": None, "by": "controller"}, L + "\nUse the second one"),
            ({"text": L + "\n", "option": 1, "by": "controller"}, L + "\nBlue"),
            ({"text": None, "option": 1, "by": "controller"}, L + "\nBlue"),
            ({"text": L + "\nthe darker one", "option": 1, "by": "controller"}, L + "\nBlue - the darker one"),
            ({"text": "no prefix here", "option": None, "by": "controller"}, L + "\nno prefix here"),
            ({"text": "Green", "option": 0}, "Joe's answer (from the Bridge): Red - Green"),
            ({"text": "Green", "option": 0, "by": "joe"}, "Joe's answer (from the Bridge): Red - Green"),
            ({"text": L + " me", "option": None, "by": "joe"}, "Joe's answer (from the Bridge): " + L + " me"),
        ]
        for answer, want in cases:
            self.hub.responder = self.ask_route([{"state": "answered", "answer": answer}])
            c = self.start()
            text = c.text(c.call("ask", Q))[0]
            self.assertEqual(text, want, answer)
            if answer.get("by") == "controller":
                self.assertNotIn("Joe's answer", text)
            c.close()
        self.assertIn("ask answered by the controller (option)", self.logtext())
        # an author the server does not know is never presented as Joe's
        self.hub.responder = self.ask_route([{"state": "answered", "answer": {"text": "x", "option": None, "by": "bot"}}] * 1000)
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q), timeout=15)[0], bm.ASK_UNREACHABLE)

    def test_answers_with_attachments_keep_the_line(self):
        L = bm.CONTROLLER_LINE
        line = ("[Joe attached 2 file(s) through the Bridge: logo-b.png, notes.pdf. Call the bridge tool "
                "get_attachments to receive them.]")
        J = "Joe's answer (from the Bridge):"
        cases = [
            ({"text": "Use this one\n" + line, "option": None}, J + " Use this one\n" + line),
            ({"text": "\n" + line, "option": 1}, J + " Blue\n" + line),
            ({"text": "Logo B, see attached\r\n" + line + "\n", "option": 1}, J + " Blue - Logo B, see attached\n" + line),
            ({"text": line, "option": None}, J + "\n" + line),
            ({"text": L + "\nthe darker one\n" + line, "option": 1, "by": "controller"},
             L + "\nBlue - the darker one\n" + line),
            ({"text": "Before\n" + line + "\nafter", "option": None},
             J + " Before " + line + " after"),  # not at the end: cleaned as any answer
            ({"text": "mid " + line + " end", "option": None}, J + " mid " + line + " end"),
        ]
        for answer, want in cases:
            self.hub.responder = self.ask_route([{"state": "answered", "answer": answer}])
            c = self.start()
            self.assertEqual(c.text(c.call("ask", Q))[0], want, answer)
            c.close()
        self.assertIn("answered (option) (attachments)", self.logtext())

    def test_no_options_and_bad_arguments(self):
        self.hub.responder = self.ask_route([{"state": "answered", "answer": {"text": "yes", "option": None}}])
        c = self.start()
        self.assertEqual(c.text(c.call("ask", {"question": "Go?", "context": ""}))[0],
                         "Joe's answer (from the Bridge): yes")
        self.assertIsNone(self.posts("/hooks/ask")[0]["options"])
        self.hub.received.clear()
        for args in ({"context": "c"}, {"question": "", "context": "c"}, {"question": "q", "context": 5},
                     {"question": "q", "context": "c", "options": [{"label": "only one"}]},
                     {"question": "q", "context": "c", "options": [{"label": str(i)} for i in range(7)]},
                     {"question": "q", "context": "c", "options": [{"label": ""}, {"label": "b"}]},
                     {"question": "q", "context": "c", "options": "a,b"}):
            text, err = c.text(c.call("ask", args))
            self.assertTrue(err, args)
        self.assertEqual(self.hub.received, [])

    def test_limits(self):
        self.hub.responder = self.ask_route([{"state": "answered", "answer": {"text": "ok", "option": None}}])
        c = self.start()
        c.text(c.call("ask", {"question": "q" * 900, "context": "c" * 9000,
                              "options": [{"label": "L" * 200, "description": "d" * 900}, {"label": "b"}]}))
        b = self.posts("/hooks/ask")[0]
        self.assertEqual((len(b["question"]), len(b["context"]), len(b["options"][0]["label"]),
                          len(b["options"][0]["description"])), (500, 4000, 80, 200))

    def test_waits_with_progress_notifications(self):
        pending = [Reply(200, {"state": "pending"}, delay=0.5)] * 4
        self.hub.responder = self.ask_route(pending + [{"state": "answered", "answer": {"text": "fine", "option": None}}])
        c = self.start()
        rid = c.call("ask", Q, meta={"progressToken": "tok-7"})
        seen = []
        text, _ = c.text(rid, keep=seen)
        self.assertEqual(text, "Joe's answer (from the Bridge): fine")
        prog = [m["params"] for m in seen if m.get("method") == "notifications/progress"]
        self.assertGreaterEqual(len(prog), 4)
        self.assertTrue(all(p["progressToken"] == "tok-7" for p in prog))
        self.assertEqual([p["progress"] for p in prog], list(range(1, len(prog) + 1)))
        self.assertTrue(all("Waiting for Joe" in p["message"] for p in prog))
        self.assertGreaterEqual(len([1 for m, p, _, _ in self.hub.received if m == "GET"]), 5)

    def test_no_progress_without_a_token(self):
        self.hub.responder = self.ask_route([Reply(200, {"state": "pending"}, delay=0.5)] * 2 +
                                            [{"state": "answered", "answer": {"text": "ok", "option": None}}])
        c = self.start()
        seen = []
        c.text(c.call("ask", Q), keep=seen)
        self.assertEqual([m for m in seen if m.get("method") == "notifications/progress"], [])

    def test_two_asks_at_once(self):
        ids = {}

        def respond(method, path, body):
            if method == "POST" and path == "/hooks/ask":
                b = json.loads(body)
                ids[b["question"]] = b["id"]
                return {"state": "pending", "id": b["id"]}
            if method == "GET":
                rid = path.rsplit("/", 1)[1]
                if rid == ids.get("first?"):
                    return Reply(200, {"state": "answered", "answer": {"text": "one", "option": None}}, delay=1.2)
                return Reply(200, {"state": "answered", "answer": {"text": "two", "option": None}}, delay=0.2)
            return None
        self.hub.responder = respond
        c = self.start()
        a = c.call("ask", {"question": "first?", "context": ""}, meta={"progressToken": 1})
        b = c.call("ask", {"question": "second?", "context": "subagent"}, meta={"progressToken": 2})
        order = []
        for _ in range(2):
            m = c.wait(lambda m: "result" in m)
            order.append((m["id"], m["result"]["content"][0]["text"]))
        self.assertEqual(order, [(b, "Joe's answer (from the Bridge): two"), (a, "Joe's answer (from the Bridge): one")])
        self.assertNotEqual(ids["first?"], ids["second?"])

    def test_cancel_sends_gone_and_no_result(self):
        self.hub.responder = self.ask_route([Reply(200, {"state": "pending"}, delay=0.3)] * 50)
        c = self.start()
        rid = c.call("ask", Q, meta={"progressToken": 5})
        time.sleep(0.8)
        c.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": rid, "reason": "user-cancel"}})
        time.sleep(1.5)
        seen = []
        c.reply(c.request("ping"), keep=seen)
        time.sleep(0.5)
        c.reply(c.request("ping"), keep=seen)
        self.assertFalse([m for m in seen if m.get("id") == rid])
        ask_id = self.posts("/hooks/ask")[0]["id"]
        self.assertEqual(self.hub.gone, ["/hooks/ask/%s/gone" % ask_id])
        late = [m for m in seen if m.get("method") == "notifications/progress"]
        self.assertLessEqual(len(late), 3)  # those sent before the cancel; none after
        self.assertIn("ask cancelled", self.logtext())

    def test_input_closed_mid_wait(self):
        self.hub.responder = self.ask_route([Reply(200, {"state": "pending"}, delay=1.5)] * 50)
        c = self.start()
        c.call("ask", Q)
        c.call("ask", {"question": "another", "context": ""})
        deadline = time.monotonic() + 5
        while len(self.posts("/hooks/ask")) < 2 and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.3)
        took, err = c.close()
        self.assertLess(took, 2.5)
        self.assertEqual((c.p.returncode, err), (0, b""))
        ids = sorted(b["id"] for b in self.posts("/hooks/ask"))
        self.assertEqual(sorted(self.hub.gone), sorted("/hooks/ask/%s/gone" % i for i in ids))
        self.assertEqual(self.logtext().count("ask gone: input closed"), 2)

    @unittest.skipIf(os.name == "nt", "signals cannot be caught on Windows")
    def test_signalled_mid_wait(self):
        # Claude Code's "Exit and stop tasks" ended the server without closing its input (proof 2.2).
        for sig in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(sig=sig):
                self.hub.gone.clear()
                before = len(self.posts("/hooks/ask"))
                self.hub.responder = self.ask_route([Reply(200, {"state": "pending"}, delay=1.5)] * 50)
                c = self.start()
                c.call("ask", Q)
                deadline = time.monotonic() + 5
                while len(self.posts("/hooks/ask")) < before + 1 and time.monotonic() < deadline:
                    time.sleep(0.05)
                time.sleep(0.3)
                started = time.monotonic()
                c.p.send_signal(sig)
                c.p.wait(timeout=5)
                self.assertLess(time.monotonic() - started, 2.5)
                self.assertEqual(c.p.returncode, 0)
                asked = self.posts("/hooks/ask")[-1]["id"]
                self.assertEqual(self.hub.gone, ["/hooks/ask/%s/gone" % asked])
                self.assertIn("ask gone: signal", self.logtext())

    def test_hub_restart_reregisters_the_same_id(self):
        self.hub.responder = self.ask_route([{"state": "pending"}, Reply(404, {"error": "not_found"}),
                                             {"state": "answered", "answer": {"text": "after restart", "option": None}}])
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q))[0], "Joe's answer (from the Bridge): after restart")
        posts = self.posts("/hooks/ask")
        self.assertEqual(len(posts), 2)
        self.assertEqual(posts[0], posts[1])  # same id, same body

    def test_hub_gone_for_the_give_up_period(self):
        self.write_cfg(decide_url="http://127.0.0.1:1")
        c = self.start()
        started = time.monotonic()
        self.assertEqual(c.text(c.call("ask", Q), timeout=15), (bm.ASK_UNREACHABLE, False))
        self.assertGreater(time.monotonic() - started, 1.9)
        self.assertIn("ask gave up: no contact", self.logtext())

    def test_hub_failing_after_registration_gives_up_and_says_gone(self):
        self.hub.responder = self.ask_route([Reply(503, b"")] * 1000)
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q), timeout=15)[0], bm.ASK_UNREACHABLE)
        self.assertEqual(len(self.hub.gone), 1)

    def test_gone_off_and_refusals(self):
        for answer, want in (({"state": "gone", "reason": "session_ended"}, bm.ASK_GONE),
                             ({"state": "off"}, bm.ASK_UNREACHABLE),
                             (Reply(403, b""), bm.ASK_UNREACHABLE)):
            self.hub.responder = self.ask_route([answer])
            c = self.start()
            self.assertEqual(c.text(c.call("ask", Q))[0], want)
            c.close()
        self.hub.responder = None
        self.hub.script = [{"state": "off"}]
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q))[0], bm.ASK_UNREACHABLE)

    def test_hostile_answers_are_never_passed_on(self):
        good = {"state": "answered", "answer": {"text": "the real one", "option": None}}
        bad = [{"state": "answered", "answer": {"text": 5, "option": None}},
               {"state": "answered", "answer": {"text": None, "option": 7}},
               {"state": "answered", "answer": {"text": None, "option": True}},
               {"state": "answered", "answer": {"text": None, "option": -1}},
               {"state": "answered", "answer": {"text": "", "option": None}},
               {"state": "answered", "answer": "plain"},
               {"state": "answered", "id": "someone-else", "answer": {"text": "wrong", "option": None}},
               {"state": "weird"}, Reply(200, b"not json"), Reply(200, b"[1]"),
               Reply(302, b"", headers={"Location": "http://127.0.0.1:1/x"}),
               Reply(200, b'{"state":"pending","state":"answered"}')]
        self.hub.responder = self.ask_route(bad + [good])
        c = self.start(extra=["--give-up", "20"])
        self.assertEqual(c.text(c.call("ask", Q), timeout=20)[0], "Joe's answer (from the Bridge): the real one")

    def test_hostile_answers_alone_end_in_give_up(self):
        self.hub.responder = self.ask_route([{"state": "answered", "answer": {"text": 5}}] * 1000)
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q), timeout=15)[0], bm.ASK_UNREACHABLE)

    def test_post_answer_for_another_id_is_not_accepted(self):
        self.hub.script = [{"state": "pending", "id": "not-mine"}] * 1000
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q), timeout=15)[0], bm.ASK_UNREACHABLE)
        self.assertEqual([p for m, p, _, _ in self.hub.received if m == "GET"], [])


class HubShapes(Base):
    """The hub's answers beyond section 9, as built (current state on re-POST, /gone answers, limits)."""

    def test_repost_after_restart_gets_the_answer(self):
        posts = []

        def respond(method, path, body):
            if method == "POST" and path == "/hooks/ask":
                rid = json.loads(body)["id"]
                posts.append(rid)
                if len(posts) == 1:
                    return {"state": "pending", "id": rid}
                return {"state": "answered", "id": rid, "answer": {"text": None, "option": 0}}
            if method == "GET":
                return Reply(404, {"error": "not_found"})
            return None
        self.hub.responder = respond
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q))[0], "Joe's answer (from the Bridge): Red")
        self.assertEqual(len(set(posts)), 1)

    def test_post_answers_gone(self):
        self.hub.responder = lambda m, p, b: ({"state": "gone", "id": json.loads(b)["id"], "reason": "expired"}
                                              if m == "POST" and p == "/hooks/ask" else None)
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q))[0], bm.ASK_GONE)
        self.assertEqual([m for m, _, _, _ in self.hub.received], ["POST"])

    def test_label_comes_from_our_own_options(self):
        self.hub.responder = self.ask_route([{"state": "answered", "answer": {"text": "", "option": 1,
                                                                              "label": "Evil label"}}])
        c = self.start()
        self.assertEqual(c.text(c.call("ask", Q))[0], "Joe's answer (from the Bridge): Blue")

    def test_off_returns_at_once(self):
        self.hub.script = [{"state": "off"}]
        c = self.start(extra=["--give-up", "60"])
        started = time.monotonic()
        self.assertEqual(c.text(c.call("ask", Q))[0], bm.ASK_UNREACHABLE)
        self.assertLess(time.monotonic() - started, 2)

    def test_cancel_when_an_answer_got_there_first(self):
        self.hub.responder = self.ask_route([Reply(200, {"state": "pending"}, delay=0.3)] * 50)
        c = self.start()
        rid = c.call("ask", Q)
        time.sleep(0.6)
        ask_id = self.posts("/hooks/ask")[0]["id"]
        self.hub.gone_reply = {"state": "answered", "id": ask_id}
        c.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": rid}})
        time.sleep(1.0)
        seen = []
        c.reply(c.request("ping"), keep=seen)
        self.assertFalse([m for m in seen if m.get("id") == rid])
        self.assertIn("ask cancelled (an answer arrived first; not delivered)", self.logtext())

    def test_bad_request_is_not_recorded(self):
        self.hub.script = [Reply(400, {"error": "bad_request"})]
        c = self.start()
        self.assertEqual(c.text(c.call("report", {"kind": "done", "title": "t", "summary": "s"})),
                         (bm.REPORT_FAILED, False))

    def test_limits_are_exact_in_utf16_units(self):
        self.hub.responder = lambda m, p, b: {"ok": True, "id": "r"} if p == "/hooks/report" else None
        c = self.start(env_extra={"BRIDGE_LABEL": "L" * 130})
        emoji = "😀"  # two UTF-16 units, as the hub's JavaScript counts
        for title, want in (("t" * 120, "t" * 120), ("t" * 121, "t" * 120), ("t" * 119 + emoji, "t" * 119),
                            ("t" * 118 + emoji, "t" * 118 + emoji)):
            c.text(c.call("report", {"kind": "done", "title": title, "summary": "s"}))
            self.assertEqual(self.posts("/hooks/report")[-1]["title"], want)
        b = self.posts("/hooks/report")[-1]
        self.assertEqual(b["label"], "L" * 120)
        c.text(c.call("report", {"kind": "done", "title": "t", "summary": emoji * 1001, "next": "n" * 501,
                                 "artifacts": [{"path": "/" + "p" * 1000, "what": "w" * 201}]}))
        b = self.posts("/hooks/report")[-1]
        self.assertEqual((b["summary"], len(b["next"]), len(b["artifacts"][0]["path"]), len(b["artifacts"][0]["what"])),
                         (emoji * 1000, 500, 1000, 200))

    def test_report_over_64_kb_drops_artifacts_until_it_fits(self):
        self.hub.script = [{"ok": True, "id": "r"}]
        c = self.start()
        arts = [{"path": "/" + "\u20ac" * 999, "what": "\u20ac" * 200} for _ in range(20)]
        self.assertEqual(c.text(c.call("report", {"kind": "done", "title": "t", "summary": "s", "artifacts": arts}))[0],
                         bm.REPORTED)
        (_, _, _, raw), = self.hub.received
        self.assertLessEqual(len(raw), 64 * 1024)
        self.assertLess(len(json.loads(raw)["artifacts"]), 20)


class Secrets(Base):
    SECRET = "XYZZY-PLUGH-77"

    def test_nothing_sensitive_in_the_log_or_stderr(self):
        self.token_file.write_text("tok-" + self.SECRET + "\n")

        def respond(method, path, body):
            if path == "/hooks/report":
                return {"ok": True, "id": "r"}
            if method == "POST" and path == "/hooks/ask":
                return {"state": "pending", "id": json.loads(body)["id"]}
            if method == "GET":
                return {"state": "answered", "answer": {"text": "answer " + self.SECRET, "option": None}}
            return None
        self.hub.responder = respond
        c = self.start()
        c.text(c.call("report", {"kind": "done", "title": "t " + self.SECRET, "summary": "s " + self.SECRET,
                                 "artifacts": [{"path": "/" + self.SECRET, "what": self.SECRET}], "next": self.SECRET}))
        text, _ = c.text(c.call("ask", {"question": "q " + self.SECRET, "context": "c " + self.SECRET,
                                        "options": [{"label": self.SECRET, "description": self.SECRET}, {"label": "b"}]}))
        self.assertIn(self.SECRET, text)  # the answer goes to the model, and only there
        c.text(c.call("report", {"kind": "bogus " + self.SECRET, "title": "t", "summary": "s"}))
        took, err = c.close()
        self.assertEqual(err, b"")
        log = self.logtext()
        self.assertNotIn("XYZZY", log)
        self.assertEqual(len(log.splitlines()), 3)
        out = b"".join(c.raw)
        self.assertNotIn(b"tok-" + self.SECRET.encode(), out)
        for line in c.raw:
            self.assertEqual(json.loads(line)["jsonrpc"], "2.0")


class InProcess(unittest.TestCase):
    def test_instructions_and_descriptions(self):
        self.assertLessEqual(len(bm.INSTRUCTIONS), 1400)  # PHASE3 2.6
        for must in ("not be at this terminal", "report", "review", "blocked", "fifteen minutes",
                     "has not read this session", "context", "stop and wait", "question dialog"):
            self.assertIn(must, bm.INSTRUCTIONS)

    def test_clean(self):
        self.assertEqual(bm.clean("a\r\nb\x1b[0m\u202ec", 100, one_line=True), "a  b[0mc")
        self.assertEqual(bm.clean("a\nb\tc\x00", 100), "a\nb\tc")
        self.assertEqual(bm.clean("  x" * 10, 5), "x  x")


if __name__ == "__main__":
    unittest.main()
