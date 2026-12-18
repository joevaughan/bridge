"""A stand-in hub for the controller's /control/* routes (docs/PHASE4.md section 3), scriptable per route.

    hub = ControlHub()
    hub.set("GET", "/control/status", answer)           # every call gets this answer
    hub.queue("POST", "/control/hello", a1, a2)          # answered in turn, then the route's default
    hub.calls("POST", "/control/sessions/")              # [(path, headers, body obj)] whose path starts so

An answer is a dict (HTTP 200 JSON) or a fake_hub.Reply. A route nobody set answers 404 {"error":"not_found"}.
"""
import json
import threading

from fake_hub import FakeHub, Reply

SELF_ID = "5e1f0000-aaaa-4bbb-8ccc-000000000001"
DEV_ID = "d3v00000-1111-4222-8333-444455556666"
OPS_ID = "0p500000-1111-4222-8333-444455556666"
QUILLS_ID = "qu1110000-111-4222-8333-444455556666"
OLD_ID = "01d00000-1111-4222-8333-444455556666"
Q_ID = "9a0e0000-1111-4222-8333-444455556666"

STATUS = {
    "paused": False,
    "needs": [
        {"kind": "question", "id": Q_ID, "session_id": DEV_ID, "host": "pyra", "project": "tintean", "role": "dev",
         "age_s": 190, "title": "Which colour for the header?"},
        {"kind": "permission", "id": "perm-1", "session_id": QUILLS_ID, "host": "fyre", "project": "quills",
         "role": "writer", "age_s": 5, "title": "Bash: rm -rf build"},
    ],
    "sessions": [
        {"id": SELF_ID, "host": "fyre", "project": "agent", "role": "chat", "label": "agent/chat", "cwd": "E:\\agent",
         "status": "working", "since_s": 30, "detail": None, "started_by": None, "steer": False, "self": True},
        {"id": DEV_ID, "host": "pyra", "project": "tintean", "role": "dev", "label": "tintean/dev",
         "cwd": "/home/joev/src/tintean", "status": "waiting", "since_s": 190, "detail": "Asked about the header",
         "started_by": None, "steer": True},
        {"id": OPS_ID, "host": "feng", "project": "tintean", "role": "ops", "label": "tintean/ops",
         "cwd": "/Users/joev/src/tintean", "status": "done", "since_s": 3700, "detail": "Deployed v2",
         "started_by": "controller", "steer": True},
        {"id": QUILLS_ID, "host": "fyre", "project": "quills", "role": "writer", "label": "quills/writer",
         "cwd": "E:\\src\\quills", "status": "needs_permission", "since_s": 5, "detail": None, "started_by": None,
         "steer": False},
        {"id": OLD_ID, "host": "pyra", "project": "tintean", "role": "old", "label": "tintean/old", "cwd": "/x",
         "status": "ended", "since_s": 7200, "detail": None, "started_by": None, "steer": False},
    ],
    "hosts": [{"host": "pyra", "online": True, "can": {"launch": True, "steer": True}},
              {"host": "feng", "online": False, "can": {"launch": False, "steer": False}}],
}

PLACES = {  # the hub's shape, exactly
    "hosts": [{"host": "pyra", "online": True, "can": {"launch": True, "steer": True},
               "launch": {"modes": ["default", "plan"], "default_mode": "default", "roots": ["/home/joev/src"]}},
              {"host": "feng", "online": False, "can": {"launch": True, "steer": True},
               "launch": {"modes": ["default"], "default_mode": "default", "roots": []}},
              {"host": "fawkes", "online": True, "can": {"launch": False, "steer": True},
               "launch": {"modes": ["default"], "default_mode": "default", "roots": ["/srv"]}},
              {"host": "fyre", "online": True, "can": {"launch": True, "steer": False}, "launch": None}],
    "projects": [{"id": "tintean", "name": "Tintean", "hosts": [{"host": "pyra", "folder": "/home/joev/src/tintean"},
                                                                 {"host": "feng", "folder": "/Users/joev/src/tintean"}]},
                 {"id": "quills", "name": "Quills & Swoon", "hosts": [{"host": "fyre", "folder": "E:\\src\\quills"}]}],
}

SESSION = {
    "session": STATUS["sessions"][1],
    "questions": [{"id": Q_ID, "question": "Which colour for the header?", "context": "Two candidates.",
                   "options": [{"label": "Red", "description": "warm"}, {"label": "Blue", "description": "cool"}],
                   "age_s": 190}],
    "reports": [{"id": "r1", "kind": "blocked", "title": "Tests fail", "summary": "Two tests fail on CI.",
                 "next": "Need the API key", "age_s": 600}],
    "requests": [{"id": "p1", "tool": "Bash", "input": {"command": "npm test"}, "age_s": 70}],
    "reviews": [{"id": "v1", "title": "Chapter 1", "ask": "Is the middle slow?", "age_s": 4000}],
    "timeline": [{"age_s": 300, "kind": "prompt", "text": "fix the header", "by": "controller"},
                 {"age_s": 190, "kind": "ask", "text": "Which colour for the header?"}],
}


class ControlHub(FakeHub):
    def __init__(self):
        self.routes = {}
        self.queues = {}
        self.qlock = threading.Lock()
        super().__init__(responder=self._respond)
        self.set("POST", "/control/hello", {"ok": True, "paused": False,
                                            "limits": {"launches": 6, "prompts": 30, "answers": 30,
                                                       "open_sessions": 4}})
        self.set("GET", "/control/status", STATUS)
        self.set("GET", "/control/places", PLACES)
        self.set("GET", "/control/sessions/" + DEV_ID, SESSION)
        self.set("POST", "/control/sessions/", {"ok": True})
        self.set("POST", "/control/questions/", {"ok": True})
        self.set("POST", "/control/launches", Reply(201, {"launch": {
            "id": "1a0c0000-1111-4222-8333-444455556666", "host": "pyra", "cwd": "/home/joev/src/tintean",
            "mode": "default", "label": "tintean/dev", "state": "starting", "session_id": None}}))

    def set(self, method, path, answer):
        self.routes[(method, path)] = answer

    def queue(self, method, path, *answers):
        with self.qlock:
            self.queues.setdefault((method, path), []).extend(answers)

    def _respond(self, method, path, body):
        with self.qlock:
            q = self.queues.get((method, path))
            if q:
                return q.pop(0)
        if (method, path) in self.routes:
            return self.routes[(method, path)]
        for (m, p), a in sorted(self.routes.items(), key=lambda kv: -len(kv[0][1])):
            if m == method and p.endswith("/") and path.startswith(p):
                return a
        return Reply(404, {"error": "not_found"})

    def calls(self, method, prefix):
        out = []
        for m, p, h, b in self.received:
            if m == method and p.startswith(prefix):
                try:
                    obj = json.loads(b) if b else None
                except ValueError:
                    obj = b
                out.append((p, h, obj))
        return out
