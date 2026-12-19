"""A fake Bridge hub for the decide hook's tests: scripted answers, everything recorded.

    hub = FakeHub([answer, answer, ...])   # one per POST /hooks/decide or GET /hooks/decide/<id>
    hub.url                                # http://127.0.0.1:<port>
    hub.received                           # [(method, path, headers, body bytes)]
    hub.gone                               # paths of POST .../gone calls (always answered 200, not scripted)

An answer is a dict (sent as JSON, HTTP 200) or a Reply(status, body, delay, headers).
When the script runs out, the hub answers {"state":"gone","id":...,"reason":"hub_test_end"}.

    hub = FakeHub(responder=fn)            # fn(method, path, body) -> answer, or None to use the script

A responder lets one hub serve several concurrent requests (two asks at once) by path.
"""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def _set(holder, value):
    holder[0] = value
    return value is not None


class Reply:
    """parts: [(bytes, delay before them)] to send a body slowly; length: the Content-Length to claim
    (a shorter body then ends with the connection closed, as a cut download)."""

    def __init__(self, status=200, body=b"", delay=0.0, headers=None, parts=None, length=None):
        self.status, self.delay, self.headers = status, delay, headers or {}
        self.body = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.parts, self.length = parts, length


class FakeHub:
    def __init__(self, script=None, responder=None):
        self.script = list(script or [])
        self.responder = responder
        self.gone_reply = {"state": "gone", "reason": "cancelled"}  # what every .../gone call gets
        self.received = []
        self.gone = []
        self.lock = threading.Lock()
        self.got_poll = threading.Event()
        hub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _body(self):
                n = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(n) if n else b""

            def _send(self, reply):
                if reply.delay:
                    time.sleep(reply.delay)
                try:
                    self.send_response(reply.status)
                    for k, v in reply.headers.items():
                        self.send_header(k, v)
                    parts = reply.parts if reply.parts is not None else [(reply.body, 0)]
                    total = sum(len(b) for b, _ in parts)
                    self.send_header("Content-Length", str(reply.length if reply.length is not None else total))
                    self.end_headers()
                    for b, wait in parts:
                        if wait:
                            self.wfile.flush()
                            time.sleep(wait)
                        self.wfile.write(b)
                    if reply.length is not None and reply.length != total:
                        self.close_connection = True
                except OSError:
                    pass

            def _handle(self, method):
                body = self._body()
                holder = [None]
                with hub.lock:
                    hub.received.append((method, self.path, dict(self.headers), body))
                    if method == "POST" and self.path.endswith("/gone"):
                        hub.gone.append(self.path)
                        reply = Reply(200, hub.gone_reply)
                    elif self.path == "/healthz":
                        reply = Reply(200, {"ok": True})
                    elif hub.responder is not None and _set(holder, hub.responder(method, self.path, body)):
                        reply = holder[0]
                    elif hub.script:
                        reply = hub.script.pop(0)
                    else:
                        reply = {"state": "gone", "id": "r1", "reason": "hub_test_end"}
                    if method == "GET":
                        hub.got_poll.set()
                if callable(reply):
                    reply = reply(method, self.path, body)
                if isinstance(reply, dict):
                    reply = Reply(200, reply)
                self._send(reply)

            def do_GET(self):
                self._handle("GET")

            def do_POST(self):
                self._handle("POST")

            def do_PUT(self):
                self._handle("PUT")

            def log_message(self, *a):
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.srv.daemon_threads = True
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]

    def requests(self, path_prefix="/hooks/decide"):
        return [r for r in self.received if r[1].startswith(path_prefix) and not r[1].endswith("/gone")]

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()
