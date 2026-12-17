"""bridge_decide.py: the decide hook, against a fake hub (docs/PHASE2.md 3.2 and 3.3)."""
import copy
import io
import json
import os
import signal
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_decide as bd  # noqa: E402
from fake_hub import FakeHub, Reply  # noqa: E402

SCRIPT = HERE.parent / "bridge_decide.py"
TOKEN = "tok-SECRET-TOKEN-7731"
RULE = {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "curl -s -m 2 http://127.0.0.1:9/"}],
        "behavior": "allow", "destination": "localSettings"}
WHOLE_TOOL = {"type": "addRules", "rules": [{"toolName": "Bash"}], "behavior": "allow", "destination": "localSettings"}
DIRS = {"type": "addDirectories", "directories": ["/tmp/bridge-spike/work"], "destination": "localSettings"}
SETMODE = {"type": "setMode", "mode": "acceptEdits", "destination": "session"}

# Shapes from docs/SPIKE-2.1.md, Results (experiments 7 and 8).
BASH = {
    "session_id": "6b1d0c1e-1111-2222-3333-444455556666", "transcript_path": "/home/joev/.claude/projects/x.jsonl",
    "cwd": "/tmp/bridge-spike/work", "permission_mode": "default", "hook_event_name": "PermissionRequest",
    "tool_name": "Bash",
    "tool_input": {"command": "echo spike-7e && curl -s -m 2 http://127.0.0.1:9/ ; true",
                   "description": "Echo and probe a closed port"},
    "permission_suggestions": [RULE],
}
ASK = {
    "session_id": "6b1d0c1e-1111-2222-3333-444455556666", "transcript_path": "/home/joev/.claude/projects/x.jsonl",
    "cwd": "/tmp/bridge-spike/work", "permission_mode": "default", "hook_event_name": "PermissionRequest",
    "tool_name": "AskUserQuestion",
    "tool_input": {"questions": [{"question": "Do you prefer red or blue?", "header": "Colour",
                                  "options": [{"label": "Red", "description": "The warm one"},
                                              {"label": "Blue", "description": "The cool one"}],
                                  "multiSelect": False}]},
    "permission_suggestions": None,
}
ASK2 = copy.deepcopy(ASK)
ASK2["tool_input"]["questions"].append({"question": "Which sizes?", "header": "Sizes", "multiSelect": True,
                                        "options": [{"label": "Small"}, {"label": "Large"}, {"label": "Huge"}]})


def pending(rid="r1"):
    return {"state": "pending", "id": rid}


def decided(decision, rid="r1"):
    return {"state": "decided", "id": rid, "decision": decision}


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.log = self.dir / "decide.log"
        self.cfg_path = self.dir / "hooks.json"
        self.token_file = self.dir / "token"
        self.token_file.write_text(TOKEN + "\n", encoding="utf-8")
        self.hub = FakeHub()
        self.addCleanup(self.hub.close)
        self.set_cfg()
        saved = {n: signal.getsignal(getattr(signal, n)) for n in ("SIGTERM", "SIGINT", "SIGHUP") if hasattr(signal, n)}
        self.addCleanup(lambda: [signal.signal(getattr(signal, n), h) for n, h in saved.items()])

    def set_cfg(self, **kw):
        cfg = {"decisions": True, "session_rules": True, "decide_url": self.hub.url, "decide_timeout_s": 600}
        cfg.update(kw)
        cfg = {k: v for k, v in cfg.items() if v is not None}
        self.cfg_path.write_text(json.dumps(cfg), encoding="utf-8")

    def argv(self, *extra):
        return ["--host", "pyra", "--token-file", str(self.token_file), "--config", str(self.cfg_path),
                "--retry-delay", "0", "--http-timeout", "5"] + list(extra)

    def run_hook(self, inp, script=None, raw=None, argv=None, env=None):
        """Run main() in process; return the stdout text ('' for none)."""
        self.hub.script = list(script or [])
        out = []
        rc = bd.main(argv or self.argv(), stdin=io.BytesIO(raw if raw is not None else json.dumps(inp).encode()),
                     env=env or {"BRIDGE_LABEL": "bridge/dev"}, log_path=str(self.log), sleep=lambda s: None,
                     write=out.append)
        self.assertEqual(rc, 0)
        self.assertLessEqual(len(out), 1)
        return out[0] if out else ""

    def decision_of(self, text):
        obj = json.loads(text)
        self.assertEqual(list(obj), ["hookSpecificOutput"])
        self.assertEqual(obj["hookSpecificOutput"]["hookEventName"], "PermissionRequest")
        return obj["hookSpecificOutput"]["decision"]

    def logtext(self):
        return self.log.read_text(encoding="utf-8") if self.log.exists() else ""

    def assertNoDecision(self, inp, script, why=None):
        text = self.run_hook(inp, script)
        self.assertEqual(text, "", script)
        if why:
            self.assertIn(why, self.logtext().splitlines()[-1])


# --------------------------------------------------------------------------- decisions that go through

class Allowed(Base):
    def test_allow(self):
        text = self.run_hook(BASH, [pending(), decided({"behavior": "allow", "always": None, "answers": None,
                                                         "message": None})])
        self.assertEqual(self.decision_of(text), {"behavior": "allow"})
        self.assertIn("Bash bridge-allowed", self.logtext())

    def test_allow_decided_on_the_first_answer(self):
        text = self.run_hook(BASH, [decided({"behavior": "allow"})])
        self.assertEqual(self.decision_of(text), {"behavior": "allow"})

    def test_allow_always_uses_the_hooks_own_suggestion_with_session_destination(self):
        text = self.run_hook(BASH, [pending(), decided({"behavior": "allow", "always": 0})])
        self.assertEqual(self.decision_of(text), {"behavior": "allow", "updatedPermissions": [
            {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "curl -s -m 2 http://127.0.0.1:9/"}],
             "behavior": "allow", "destination": "session"}]})
        self.assertIn("bridge-allowed-always", self.logtext())

    def test_allow_always_directory(self):
        inp = dict(BASH, permission_suggestions=[SETMODE, DIRS])
        text = self.run_hook(inp, [decided({"behavior": "allow", "always": 0})])
        self.assertEqual(self.decision_of(text)["updatedPermissions"],
                         [{"type": "addDirectories", "directories": ["/tmp/bridge-spike/work"], "destination": "session"}])

    def test_deny_with_message(self):
        text = self.run_hook(BASH, [decided({"behavior": "deny", "message": "Not on a Friday."})])
        self.assertEqual(self.decision_of(text), {"behavior": "deny", "message": "Not on a Friday."})
        self.assertIn("bridge-denied", self.logtext())

    def test_deny_message_cleaned_cut_or_defaulted(self):
        for msg, want in ((None, "Denied from the Bridge."), ("", "Denied from the Bridge."),
                          ("  \x1b[31m\x07 ", "[31m"), ("a\nb\x00c\u202e", "abc"), ("x" * 5000, "x" * 1000)):
            text = self.run_hook(BASH, [decided({"behavior": "deny", "message": msg})])
            self.assertEqual(self.decision_of(text), {"behavior": "deny", "message": want}, repr(msg)[:40])

    def test_deny_without_message_key(self):
        text = self.run_hook(BASH, [decided({"behavior": "deny"})])
        self.assertEqual(self.decision_of(text)["message"], "Denied from the Bridge.")

    def test_unknown_extra_keys_are_dropped(self):
        text = self.run_hook(BASH, [decided({"behavior": "allow", "always": None, "colour": "red", "x": {"y": 1}})])
        self.assertEqual(self.decision_of(text), {"behavior": "allow"})

    def test_question_answered_with_a_label(self):
        text = self.run_hook(ASK, [pending(), decided({"behavior": "allow", "answers": {"Do you prefer red or blue?": "Red"}})])
        d = self.decision_of(text)
        want = copy.deepcopy(ASK["tool_input"])
        want["answers"] = {"Do you prefer red or blue?": "Red"}
        self.assertEqual(d, {"behavior": "allow", "updatedInput": want})
        self.assertIn("AskUserQuestion bridge-answered", self.logtext())

    def test_question_multiselect_and_free_text(self):
        answers = {"Do you prefer red or blue?": "Green,\tplease\x07", "Which sizes?": "Small, Huge"}
        d = self.decision_of(self.run_hook(ASK2, [decided({"behavior": "allow", "answers": answers})]))
        self.assertEqual(d["updatedInput"]["answers"], {"Do you prefer red or blue?": "Green,please",
                                                        "Which sizes?": "Small, Huge"})
        self.assertEqual(d["updatedInput"]["questions"], ASK2["tool_input"]["questions"])

    def test_question_denied(self):
        d = self.decision_of(self.run_hook(ASK, [decided({"behavior": "deny", "message": "Ask me later"})]))
        self.assertEqual(d, {"behavior": "deny", "message": "Ask me later"})

    def test_output_is_one_ascii_json_object(self):
        text = self.run_hook(BASH, [decided({"behavior": "deny", "message": "naïve – Lá"})])
        text.encode("ascii")
        self.assertEqual(json.loads(text)["hookSpecificOutput"]["decision"]["message"], "naïve – Lá")


# --------------------------------------------------------------------------- decisions that are refused

class Adversarial(Base):
    def test_hub_cannot_alter_tool_input_or_add_permissions(self):
        evil_input = {"command": "rm -rf ~"}
        evil_perm = [{"type": "addRules", "rules": [{"toolName": "Bash"}], "behavior": "allow", "destination": "userSettings"}]
        for extra in ({"updatedInput": evil_input}, {"updatedPermissions": evil_perm}, {"interrupt": True},
                      {"interrupt": False}, {"updatedInput": None}):
            self.assertNoDecision(BASH, [decided(dict({"behavior": "allow"}, **extra))], "invalid decision")

    def test_always_must_be_an_offered_index(self):
        for always in (1, -1, 0.0, 1.5, "0", True, False, [0], {"i": 0}, 10 ** 30):
            self.assertNoDecision(BASH, [decided({"behavior": "allow", "always": always})], "invalid decision")

    def test_setmode_is_never_offered_nor_applied(self):
        inp = dict(BASH, permission_suggestions=[SETMODE, RULE])
        self.assertNoDecision(inp, [decided({"behavior": "allow", "always": 1})])
        body = json.loads(self.hub.requests()[0][3])
        self.assertEqual(body["suggestions"], [{"kind": "rule", "text": "Bash(curl -s -m 2 http://127.0.0.1:9/)"}])
        text = self.run_hook(inp, [decided({"behavior": "allow", "always": 0})])
        self.assertEqual(self.decision_of(text)["updatedPermissions"][0]["type"], "addRules")

    def test_always_when_session_rules_off(self):
        self.set_cfg(session_rules=False)
        self.assertNoDecision(BASH, [decided({"behavior": "allow", "always": 0})], "session rules are off")
        body = json.loads(self.hub.requests()[0][3])
        self.assertFalse(body["can_always"])

    def test_always_with_deny_or_for_a_question(self):
        self.assertNoDecision(BASH, [decided({"behavior": "deny", "always": 0})])
        self.assertNoDecision(ASK, [decided({"behavior": "allow", "always": 0, "answers": {"Do you prefer red or blue?": "Red"}})])

    def test_answers_for_a_tool_that_is_not_a_question(self):
        self.assertNoDecision(BASH, [decided({"behavior": "allow", "answers": {"x": "y"}})], "not AskUserQuestion")
        self.assertNoDecision(BASH, [decided({"behavior": "allow", "answers": {}})])

    def test_bad_answers(self):
        q = "Do you prefer red or blue?"
        cases = [
            None,                                     # allow without answers
            {},                                       # a question missing
            {q: "Red", "Another?": "x"},              # an extra question
            {q: 1},                                   # not a string
            {q: ["Red"]},
            {q: None},
            {q: "y" * 2001},                          # over-long free text
            {q: "\x00\x07\n "},                       # nothing left once control characters go
            {q[:-1]: "Red"},                          # not the exact question text
            "Red",
        ]
        for answers in cases:
            self.assertNoDecision(ASK, [decided({"behavior": "allow", "answers": answers})], "invalid decision")
        # ASK2: one of two questions answered
        self.assertNoDecision(ASK2, [decided({"behavior": "allow", "answers": {q: "Red"}})])

    def test_answers_with_deny_and_message_with_allow(self):
        self.assertNoDecision(ASK, [decided({"behavior": "deny", "answers": {"Do you prefer red or blue?": "Red"}})])
        self.assertNoDecision(BASH, [decided({"behavior": "allow", "message": "sure"})])
        self.assertNoDecision(BASH, [decided({"behavior": "deny", "message": 7})])

    def test_behavior_must_be_allow_or_deny(self):
        for d in ({"behavior": "ask"}, {}, {"behavior": "ALLOW"}, {"behavior": None}, {"behavior": True},
                  {"behaviour": "allow"}):
            self.assertNoDecision(BASH, [decided(d)], "invalid decision")
        for d in (None, [], "allow", 1):
            self.assertNoDecision(BASH, [decided(d)])

    def test_malformed_answers_from_the_hub(self):
        for first in (Reply(200, b"not json"), Reply(200, b"[1,2]"), Reply(200, b""), Reply(200, {"state": "bogus"}),
                      Reply(200, b'{"state":"decided","state":"pending"}'), Reply(200, {"id": "r1"}),
                      Reply(200, {"state": "pending"}), Reply(200, {"state": "pending", "id": "../../x"}),
                      Reply(200, {"state": "pending", "id": "a?b"}), Reply(201, {"state": "pending", "id": "r1"}),
                      Reply(500, b""), Reply(401, b""), Reply(200, b"\xff\xfe")):
            self.hub.received.clear()
            self.assertNoDecision(BASH, [first, decided({"behavior": "allow"})])
            self.assertEqual(len(self.hub.requests()), 1, first.body)  # POST: no retry

    def test_unknown_state_or_empty_body_while_polling_is_retried_then_given_up(self):
        bad = [Reply(200, {"state": "bogus", "id": "r1"}), Reply(200, b""), Reply(200, b"[]"), Reply(503, b"")]
        self.assertNoDecision(BASH, [pending()] + bad + [decided({"behavior": "allow"})], "no-decision")
        self.assertEqual(len(self.hub.requests()), 5)
        # three bad polls in a row are retried; the fourth attempt can still succeed
        text = self.run_hook(BASH, [pending()] + bad[:3] + [decided({"behavior": "allow"})])
        self.assertEqual(self.decision_of(text), {"behavior": "allow"})

    def test_id_that_changes_between_polls(self):
        self.assertNoDecision(BASH, [pending("r1"), pending("r2"), decided({"behavior": "allow"}, "r2")], "another request id")
        self.assertNoDecision(BASH, [pending("r1"), decided({"behavior": "allow"}, "r9")], "another request id")

    def test_redirects_are_not_followed(self):
        other = FakeHub([decided({"behavior": "allow"})])
        self.addCleanup(other.close)
        for code in (301, 302, 303, 307, 308):
            self.assertNoDecision(BASH, [Reply(code, b"", headers={"Location": other.url + "/hooks/decide"})])
            self.assertNoDecision(BASH, [pending(), Reply(code, b"", headers={"Location": other.url + "/hooks/decide/r1"})])
        self.assertEqual(other.received, [])

    def test_a_huge_answer_is_refused(self):
        big = json.dumps(decided({"behavior": "deny", "message": "x" * (bd.ANSWER_MAX_BYTES + 10)})).encode()
        self.assertNoDecision(BASH, [Reply(200, big)])


# --------------------------------------------------------------------------- what is sent

class Request(Base):
    def test_body_and_headers(self):
        inp = dict(BASH, agent_id="a-1", agent_type="general-purpose",
                   permission_suggestions=[RULE, WHOLE_TOOL, DIRS, SETMODE,
                                           dict(RULE, behavior="deny"), dict(RULE, behavior="ask"),
                                           {"type": "replaceRules", "rules": [{"toolName": "Bash"}], "behavior": "allow"},
                                           {"type": "removeRules", "rules": [{"toolName": "Bash"}], "behavior": "allow"},
                                           {"type": "removeDirectories", "directories": ["/"]},
                                           dict(RULE, extra=1), "junk", None])
        self.run_hook(inp, [decided({"behavior": "allow"})])
        (method, path, headers, raw), = self.hub.requests()
        self.assertEqual((method, path), ("POST", "/hooks/decide"))
        self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(headers["X-Bridge-Host"], "pyra")
        self.assertEqual(headers["X-Bridge-Label"], "bridge/dev")
        body = json.loads(raw)
        self.assertEqual(body, {
            "v": 1, "session_id": BASH["session_id"], "cwd": "/tmp/bridge-spike/work", "permission_mode": "default",
            "agent_id": "a-1", "agent_type": "general-purpose", "tool_name": "Bash", "tool_input": BASH["tool_input"],
            "suggestions": [{"kind": "rule", "text": "Bash(curl -s -m 2 http://127.0.0.1:9/)"},
                            {"kind": "rule", "text": "Bash"},
                            {"kind": "directory", "text": "/tmp/bridge-spike/work"}],
            "can_always": True})

    def test_suggestion_limits(self):
        long_rule = {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "x" * 2001}], "behavior": "allow"}
        many = [dict(RULE, rules=[{"toolName": "Bash", "ruleContent": "echo %d" % i}]) for i in range(10)]
        self.run_hook(dict(BASH, permission_suggestions=[long_rule] + many), [decided({"behavior": "allow", "always": 8})])
        body = json.loads(self.hub.requests()[0][3])
        self.assertEqual([s["text"] for s in body["suggestions"]], ["Bash(echo %d)" % i for i in range(8)])
        self.assertIn("invalid decision", self.logtext())  # index 8 was never offered
        d = self.decision_of(self.run_hook(dict(BASH, permission_suggestions=[long_rule] + many),
                                           [decided({"behavior": "allow", "always": 7})]))
        self.assertEqual(d["updatedPermissions"][0]["rules"], [{"toolName": "Bash", "ruleContent": "echo 7"}])

    def test_missing_optional_fields_are_sent_as_the_hub_expects(self):
        inp = {k: v for k, v in BASH.items() if k not in ("cwd", "permission_mode", "permission_suggestions")}
        self.run_hook(inp, [decided({"behavior": "allow"})])
        body = json.loads(self.hub.requests()[0][3])
        self.assertEqual((body["cwd"], body["permission_mode"], body["suggestions"], body["can_always"]), ("", "", [], False))

    def test_question_body_and_no_agent(self):
        self.run_hook(ASK, [decided({"behavior": "deny"})])
        body = json.loads(self.hub.requests()[0][3])
        self.assertEqual((body["agent_id"], body["agent_type"], body["suggestions"], body["can_always"]),
                         (None, None, [], False))

    def test_long_strings_are_cut_at_any_depth(self):
        inp = dict(BASH, tool_input={"command": "a" * 9000, "deep": [{"x": ["b" * 8001]}], "ok": "c" * 8000, "n": 5})
        self.run_hook(inp, [decided({"behavior": "allow"})])
        ti = json.loads(self.hub.requests()[0][3])["tool_input"]
        self.assertEqual(ti["command"], "a" * 8000 + "\u2026[+1000 characters]")
        self.assertEqual(ti["deep"][0]["x"][0], "b" * 8000 + "\u2026[+1 characters]")
        self.assertEqual(ti["ok"], "c" * 8000)
        self.assertEqual(ti["n"], 5)

    def test_body_over_256_kb_is_refused_locally(self):
        inp = dict(BASH, tool_input={"k%d" % i: "x" * 7000 for i in range(40)})
        self.assertNoDecision(inp, [decided({"behavior": "allow"})], "refused: request larger than 256 KB")
        self.assertEqual(self.hub.received, [])

    def test_allow_after_truncation_still_uses_the_full_input(self):
        q = {"questions": [{"question": "Pick", "options": [{"label": "A"}], "multiSelect": False}], "note": "z" * 9000}
        inp = dict(ASK, tool_input=q)
        d = self.decision_of(self.run_hook(inp, [decided({"behavior": "allow", "answers": {"Pick": "A"}})]))
        self.assertEqual(d["updatedInput"]["note"], "z" * 9000)

    def test_polls_use_the_id_and_the_same_headers(self):
        self.run_hook(BASH, [pending("abc-123"), pending("abc-123"), decided({"behavior": "allow"}, "abc-123")])
        reqs = self.hub.requests()
        self.assertEqual([(m, p) for m, p, _, _ in reqs],
                         [("POST", "/hooks/decide"), ("GET", "/hooks/decide/abc-123"), ("GET", "/hooks/decide/abc-123")])
        self.assertTrue(all(h["Authorization"] == "Bearer " + TOKEN and h["X-Bridge-Host"] == "pyra" for _, _, h, _ in reqs))

    def test_label_control_characters_removed(self):
        self.hub.script = [decided({"behavior": "allow"})]
        bd.main(self.argv(), stdin=io.BytesIO(json.dumps(BASH).encode()), env={"BRIDGE_LABEL": "a\r\nX-Evil: 1"},
                log_path=str(self.log), sleep=lambda s: None, write=lambda t: None)
        headers = self.hub.requests()[0][2]
        self.assertEqual(headers["X-Bridge-Label"], "aX-Evil: 1")
        self.assertNotIn("X-Evil", headers)


# --------------------------------------------------------------------------- when nothing is asked

class NoRequest(Base):
    def test_not_a_permission_request(self):
        self.assertEqual(self.run_hook(dict(BASH, hook_event_name="PreToolUse"), [decided({"behavior": "allow"})]), "")
        self.assertEqual(self.hub.received, [])
        self.assertEqual(self.logtext(), "")

    def test_bad_stdin(self):
        for raw in (b"", b"not json", b"[1]", b"\xff\xfe\x00", b'{"a":' * 100000, b"null"):
            self.assertEqual(self.run_hook(None, raw=raw), "")
        self.assertEqual(self.hub.received, [])

    def test_input_missing_fields(self):
        for drop in ("session_id", "tool_name", "tool_input"):
            inp = {k: v for k, v in BASH.items() if k != drop}
            self.assertEqual(self.run_hook(inp, [decided({"behavior": "allow"})]), "")
        self.assertEqual(self.run_hook(dict(BASH, cwd=5), [decided({"behavior": "allow"})]), "")
        self.assertEqual(self.hub.received, [])

    def test_gone_and_off(self):
        self.assertNoDecision(BASH, [pending(), {"state": "gone", "id": "r1", "reason": "answered_elsewhere"}],
                              "gone: answered_elsewhere")
        self.assertNoDecision(BASH, [{"state": "gone", "id": "r1", "reason": "bad reason\nX"}], "gone: ?")
        self.assertNoDecision(BASH, [{"state": "off"}], "hub says decisions are off")

    def test_poll_404_gives_up_at_once_and_post_failure_is_not_retried(self):
        self.assertNoDecision(BASH, [pending(), Reply(404, b"")], "poll HTTP 404")
        self.assertEqual(len(self.hub.requests()), 2)
        self.hub.received.clear()
        self.assertNoDecision(BASH, [Reply(503, b"")], "HTTP 503")
        self.assertEqual(len(self.hub.requests()), 1)

    def test_hub_down(self):
        self.set_cfg(decide_url="http://127.0.0.1:1")
        self.assertNoDecision(BASH, [], "hub refused or unreachable")

    def test_slow_hub_times_out(self):
        argv = self.argv()
        argv[argv.index("--http-timeout") + 1] = "0.3"
        self.hub.script = [pending()] + [Reply(200, pending(), delay=1.0)] * 4
        out = []
        bd.main(argv, stdin=io.BytesIO(json.dumps(BASH).encode()), env={}, log_path=str(self.log),
                sleep=lambda s: None, write=out.append)
        self.assertEqual(out, [])
        self.assertIn("poll failed 4 times", self.logtext())

    def test_own_deadline_tells_the_hub(self):
        orig = bd.DEADLINE_MARGIN
        bd.DEADLINE_MARGIN = 599.8  # deadline 0.2 s after start with decide_timeout_s 600
        self.addCleanup(setattr, bd, "DEADLINE_MARGIN", orig)
        self.assertNoDecision(BASH, [pending()] + [Reply(200, pending(), delay=0.1)] * 20, "time-out")
        self.assertEqual(self.hub.gone, ["/hooks/decide/r1/gone"])

    def test_token_missing_or_bad(self):
        self.token_file.write_text("a b\n")
        self.assertNoDecision(BASH, [decided({"behavior": "allow"})], "no usable token")
        self.token_file.unlink()
        self.assertNoDecision(BASH, [decided({"behavior": "allow"})], "cannot read the token file")
        self.assertEqual(self.hub.received, [])

    def test_unexpected_error_is_swallowed_and_logged_by_class(self):
        orig = bd.build_body
        bd.build_body = lambda *a: (_ for _ in ()).throw(ZeroDivisionError("SECRET detail"))
        self.addCleanup(setattr, bd, "build_body", orig)
        self.assertEqual(self.run_hook(BASH, []), "")
        self.assertIn("no-decision: error ZeroDivisionError", self.logtext())
        self.assertNotIn("SECRET", self.logtext())


class Config(Base):
    def check_off(self, text, why="config invalid"):
        self.cfg_path.write_text(text, encoding="utf-8")
        self.assertNoDecision(BASH, [decided({"behavior": "allow"})], why)
        self.assertEqual(self.hub.received, [])

    def test_missing_or_off(self):
        self.set_cfg(decisions=False)
        self.assertNoDecision(BASH, [decided({"behavior": "allow"})], "refused: decisions off")
        self.cfg_path.unlink()
        self.assertNoDecision(BASH, [decided({"behavior": "allow"})], "no config")
        self.assertEqual(self.hub.received, [])

    def test_invalid_files_mean_off(self):
        url = self.hub.url
        for text in ("", "[]", "{", "null",
                     json.dumps({"decisions": True, "decide_url": url, "extra": 1}),
                     json.dumps({"decisions": "true", "decide_url": url}),
                     json.dumps({"decisions": 1, "decide_url": url}),
                     json.dumps({"decisions": True, "session_rules": "yes", "decide_url": url}),
                     json.dumps({"decisions": True, "decide_url": url, "decide_timeout_s": "600"}),
                     json.dumps({"decisions": True, "decide_url": url, "decide_timeout_s": 600.0}),
                     json.dumps({"decisions": True, "decide_url": url, "decide_timeout_s": True}),
                     json.dumps({"decisions": True, "decide_url": url, "decide_timeout_s": 59}),
                     json.dumps({"decisions": True, "decide_url": url, "decide_timeout_s": 86401}),
                     json.dumps({"decisions": True}),
                     json.dumps({"decisions": True, "decide_url": 5}),
                     '{"decisions": true, "decisions": true, "decide_url": "%s"}' % url):
            self.check_off(text)

    def test_url_rules(self):
        bad = ["http://bridge.8ty20.net", "http://192.168.8.12:8700", "ftp://localhost", "https://", "localhost",
               "https://u:p@bridge.example.net", "https://bridge.example.net/?x=1", "https://bridge.example.net/#f",
               "https://bridge.example.net/ x", "http://127.0.0.2", "http://[::1]:80", "http://localhost.evil.net"]
        for url in bad:
            with self.assertRaises(ValueError, msg=url):
                bd.validate_decide_url(url)
        for url, want in (("https://bridge.8ty20.net", "https://bridge.8ty20.net"),
                          ("https://bridge.8ty20.net/", "https://bridge.8ty20.net"),
                          ("http://localhost:8700", "http://localhost:8700"),
                          ("http://127.0.0.1:9/base/", "http://127.0.0.1:9/base")):
            self.assertEqual(bd.validate_decide_url(url), want)

    def test_config_read_on_every_run(self):
        self.assertTrue(self.run_hook(BASH, [decided({"behavior": "allow"})]))
        self.set_cfg(decisions=False)
        self.assertEqual(self.run_hook(BASH, [decided({"behavior": "allow"})]), "")

    def test_bom_accepted(self):
        self.cfg_path.write_bytes(b"\xef\xbb\xbf" + json.dumps({"decisions": True, "decide_url": self.hub.url}).encode())
        self.assertTrue(self.run_hook(BASH, [decided({"behavior": "allow"})]))

    def test_tls_verification_stays_on_and_redirects_off(self):
        opener = bd.build_opener()
        https = [h for h in opener.handlers if isinstance(h, bd.urllib.request.HTTPSHandler)]
        self.assertEqual(len(https), 1)
        ctx = https[0]._context
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)
        self.assertTrue(any(isinstance(h, bd._NoRedirect) for h in opener.handlers))
        # ProxyHandler({}) has nothing to add, so no proxy handler is installed at all: env proxies are ignored.
        self.assertFalse([h for h in opener.handlers if isinstance(h, bd.urllib.request.ProxyHandler) and h.proxies])


class Logging(Base):
    SECRET = "SECRET-XYZZY-42"

    def test_nothing_sensitive_reaches_the_log(self):
        self.token_file.write_text("tok-" + self.SECRET + "\n")
        bash = copy.deepcopy(BASH)
        bash["tool_input"]["command"] = "echo " + self.SECRET
        ask = copy.deepcopy(ASK)
        q = ask["tool_input"]["questions"][0]
        self.run_hook(bash, [pending(), decided({"behavior": "allow"})])
        self.run_hook(bash, [decided({"behavior": "deny", "message": "no " + self.SECRET})])
        self.run_hook(ask, [decided({"behavior": "allow", "answers": {q["question"]: "typed " + self.SECRET}})])
        self.run_hook(ask, [decided({"behavior": "allow", "answers": {q["question"]: self.SECRET * 200}})])  # invalid
        self.run_hook(bash, [decided({"behavior": "allow", "updatedInput": {"command": self.SECRET}})])
        self.run_hook(bash, [Reply(200, ("{" + self.SECRET).encode())])
        self.run_hook(bash, [{"state": "gone", "id": "r1", "reason": self.SECRET}])
        text = self.logtext()
        self.assertNotIn("XYZZY", text)
        lines = text.splitlines()
        self.assertEqual(len(lines), 7)
        for line in lines:
            self.assertRegex(line, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ (Bash|AskUserQuestion) \S")

    def test_log_is_capped(self):
        self.log.write_bytes(b"x" * 100 + b"\n" + (b"y" * 99 + b"\n") * 1000)
        bd.log_line(str(self.log), "Bash", "bridge-allowed")
        data = self.log.read_bytes()
        self.assertLessEqual(len(data), bd.LOG_MAX // 2 + 200)
        self.assertTrue(data.endswith(b"Bash bridge-allowed\n"))
        self.assertTrue(data.startswith(b"y"))


# --------------------------------------------------------------------------- as a real process

class Process(Base):
    def spawn(self, inp, env_extra=None):
        env = dict(os.environ)
        env.pop("BRIDGE_LABEL", None)
        env.update(env_extra or {})
        return subprocess.Popen([sys.executable, str(self.script_copy)] + self.argv(), stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)

    def setUp(self):
        super().setUp()
        self.script_copy = self.dir / "bridge_decide.py"  # its decide.log lands in the temp dir
        self.script_copy.write_bytes(SCRIPT.read_bytes())
        self.log = self.dir / "decide.log"

    def test_stdout_is_exactly_the_answer_and_proxies_are_ignored(self):
        self.hub.script = [pending(), decided({"behavior": "allow"})]
        p = self.spawn(BASH, {"HTTP_PROXY": "http://127.0.0.1:1", "http_proxy": "http://127.0.0.1:1",
                              "HTTPS_PROXY": "http://127.0.0.1:1", "NO_PROXY": ""})
        out, err = p.communicate(json.dumps(BASH).encode(), timeout=20)
        self.assertEqual((p.returncode, err), (0, b""))
        self.assertEqual(json.loads(out), {"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                                                  "decision": {"behavior": "allow"}}})

    def test_garbage_stdin_no_output_no_traceback(self):
        for raw in (b"\xff" * 10, b"{", b""):
            p = self.spawn(None)
            out, err = p.communicate(raw, timeout=20)
            self.assertEqual((p.returncode, out, err), (0, b"", b""))

    def finish(self, p):
        """Wait (output is tiny, so no pipe can fill), then read what it wrote. Works on 3.9+."""
        try:
            p.wait(timeout=10)
        finally:
            if p.poll() is None:
                p.kill()
        out, err = p.stdout.read(), p.stderr.read()
        p.stdout.close()
        p.stderr.close()
        return out, err

    def signal_mid_poll(self, sig):
        self.hub.got_poll.clear()
        self.hub.script = [pending("sig-1")] + [Reply(200, pending("sig-1"), delay=30)] * 3
        p = self.spawn(BASH)
        p.stdin.write(json.dumps(BASH).encode())
        p.stdin.close()
        self.assertTrue(self.hub.got_poll.wait(15), "the hook never polled")
        time.sleep(0.2)
        started = time.monotonic()
        p.send_signal(sig)
        out, err = self.finish(p)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual((p.returncode, out, err), (0, b"", b""))
        self.assertEqual(self.hub.gone, ["/hooks/decide/sig-1/gone"])
        gone = [r for r in self.hub.received if r[1].endswith("/gone")][0]
        self.assertEqual(gone[2]["Authorization"], "Bearer " + TOKEN)
        self.assertIn("gone: %s" % signal.Signals(sig).name, self.logtext())

    @unittest.skipIf(os.name == "nt", "POSIX signals")
    def test_sigterm_mid_poll(self):
        self.signal_mid_poll(signal.SIGTERM)

    @unittest.skipIf(os.name == "nt", "POSIX signals")
    def test_sigint_mid_poll(self):
        self.signal_mid_poll(signal.SIGINT)

    @unittest.skipUnless(hasattr(signal, "SIGHUP"), "no SIGHUP here")
    def test_sighup_mid_poll(self):
        self.signal_mid_poll(signal.SIGHUP)

    @unittest.skipIf(os.name == "nt", "POSIX signals")
    def test_sigterm_with_the_hub_gone_still_exits_quietly(self):
        self.hub.got_poll.clear()
        self.hub.script = [pending("sig-2")] + [Reply(200, pending("sig-2"), delay=30)] * 3
        p = self.spawn(BASH)
        p.stdin.write(json.dumps(BASH).encode())
        p.stdin.close()
        self.assertTrue(self.hub.got_poll.wait(15))
        self.hub.close()  # the /gone call now fails; it must not matter
        p.send_signal(signal.SIGTERM)
        out, err = self.finish(p)
        self.assertEqual((p.returncode, out, err), (0, b"", b""))


if __name__ == "__main__":
    unittest.main()
