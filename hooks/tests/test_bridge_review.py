"""bridge_mcp.py text review (docs/PHASE3.md 3.1): path rules, reading, the result text, and the
three tools over real stdio against a fake hub."""
import hashlib
import json
import ntpath
import os
import posixpath
import sys
import tempfile
import time
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_mcp as bm  # noqa: E402
from fake_hub import Reply  # noqa: E402
from test_bridge_mcp import Base  # noqa: E402

SECRET = "OCTARINE-7741"


def refused(code, fn, *a):
    try:
        fn(*a)
    except bm.PathRefused as exc:
        return exc.code == code
    return False


# --------------------------------------------------------------------------- pure path rules

class PosixPaths(unittest.TestCase):
    def place(self, arg, folder="/w/proj", links=None):
        links = links or {}

        def realpath(p):
            p = posixpath.normpath(p)
            for src, dst in links.items():
                if p == src or p.startswith(src + "/"):
                    p = dst + p[len(src):]
            return p
        return bm.place(arg, folder, posixpath, realpath)

    def test_inside(self):
        self.assertEqual(self.place("ch1.md"), ("/w/proj/ch1.md", "ch1.md"))
        self.assertEqual(self.place("/w/proj/book/./ch2.md"), ("/w/proj/book/ch2.md", "book/ch2.md"))
        self.assertEqual(self.place("book/../ch3.md"), ("/w/proj/ch3.md", "ch3.md"))
        self.assertEqual(self.place("ch1.md", folder="/w/proj/"), ("/w/proj/ch1.md", "ch1.md"))

    def test_outside(self):
        for arg in ("../x.md", "/w/proj2/x.md", "/etc/passwd", "/w/proj", ".", "", "a\nb", "x\x00"):
            self.assertTrue(refused("outside_folder", self.place, arg), arg)
        self.assertTrue(refused("outside_folder", self.place, "x.md", "relative/folder"))

    def test_link_that_leaves(self):
        links = {"/w/proj/out": "/etc"}
        self.assertTrue(refused("outside_folder", self.place, "out/passwd", "/w/proj", links))
        self.assertEqual(self.place("in/a.md", links={"/w/proj/in": "/w/proj/real"}), ("/w/proj/real/a.md", "real/a.md"))

    def test_git(self):
        for arg in (".git/config", "sub/.git/HEAD", ".GIT/config"):
            self.assertTrue(refused("outside_folder", self.place, arg), arg)
        self.assertEqual(self.place(".gitignore")[1], ".gitignore")

    def test_what_the_hub_would_refuse(self):
        self.assertTrue(refused("outside_folder", self.place, "a\\b.md"))
        self.assertTrue(refused("outside_folder", self.place, "x" * 1001))
        self.assertEqual(self.place("x" * 1000)[1], "x" * 1000)
        self.assertTrue(refused("outside_folder", self.place, "ln/a.md", "/w/proj", {"/w/proj/ln": "/w/proj/a\x07b"}))

    def test_case_matters_on_posix(self):
        self.assertTrue(refused("outside_folder", self.place, "/W/proj/a.md"))


class WindowsPaths(unittest.TestCase):
    """The same rules with ntpath, as on fyre."""

    def place(self, arg, folder="C:\\Users\\joev\\Quills", realpath=ntpath.normpath):
        return bm.place(arg, folder, ntpath, realpath)

    def test_inside(self):
        self.assertEqual(self.place("ch1.md"), ("C:\\Users\\joev\\Quills\\ch1.md", "ch1.md"))
        self.assertEqual(self.place("book/ch2.md")[1], "book/ch2.md")
        self.assertEqual(self.place("C:\\Users\\joev\\Quills\\book\\ch2.md")[1], "book/ch2.md")

    def test_case_differences_are_inside(self):
        target, rel = self.place("c:\\USERS\\joev\\quills\\Book\\Ch1.md")
        self.assertEqual(rel, "Book/Ch1.md")

    def test_outside(self):
        for arg in ("..\\x.md", "C:\\Users\\joev\\Other\\x.md", "\\Windows\\win.ini", "/Windows/win.ini",
                    "D:\\Quills\\x.md", "D:x.md", "\\\\server\\share\\x.md", "//server/share/x.md",
                    "\\\\?\\C:\\Users\\joev\\Quills\\x.md", "\\\\.\\C:\\Users\\joev\\Quills\\x.md",
                    "ch1.md:secret", ".git\\config", "sub\\.Git\\HEAD"):
            self.assertTrue(refused("outside_folder", self.place, arg), arg)

    def test_strange_folders_refuse_everything(self):
        for folder in ("\\\\server\\share\\Quills", "\\\\?\\C:\\Quills", "Quills", "\\Quills"):
            self.assertTrue(refused("outside_folder", self.place, "ch1.md", folder), folder)

    def test_realpath_to_long_form_or_elsewhere(self):
        self.assertTrue(refused("outside_folder", self.place, "ch1.md", "C:\\Quills",
                                lambda p: "\\\\?\\" + ntpath.normpath(p)))
        self.assertTrue(refused("outside_folder", self.place, "link\\a.md", "C:\\Quills",
                                lambda p: ntpath.normpath(p).replace("C:\\Quills\\link", "D:\\elsewhere")))


# --------------------------------------------------------------------------- reading real files

class Reading(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))
        self.proj = self.root / "proj"
        self.proj.mkdir()

    def put(self, name, data):
        p = self.proj / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        return name

    def read(self, *names):
        return bm.read_review_files([{"path": n, "label": None} for n in names], str(self.proj))[:2]

    def code(self, *names):
        try:
            self.read(*names)
        except bm.PathRefused as exc:
            return exc.code, exc.path
        return None

    def test_bom_eol_hash(self):
        raw = b"\xef\xbb\xbfOne\r\nTwo\r\n"
        self.put("crlf.md", raw)
        self.put("lf.md", b"a\nb")
        self.put("mixed.md", b"a\r\nb\nc")
        self.put("none.md", b"single line")
        self.put("cr.md", b"a\rb")
        files, total = self.read("crlf.md", "lf.md", "mixed.md", "none.md", "cr.md")
        self.assertEqual(files[0], {"kind": "text", "path": "crlf.md", "label": None, "sha256": hashlib.sha256(raw).hexdigest(),
                                    "bytes": len(raw), "eol": "crlf", "text": "One\r\nTwo\r\n"})
        self.assertEqual([f["eol"] for f in files], ["crlf", "lf", "mixed", "lf", "mixed"])
        self.assertEqual(total, len(raw) + 3 + 6 + 11 + 3)

    def test_not_text(self):
        self.put("latin1.md", "café".encode("latin-1"))
        self.put("nul.md", b"a\x00b")
        self.put("surrogate.md", b"\xed\xa0\x80")
        for n in ("latin1.md", "nul.md", "surrogate.md"):
            self.assertEqual(self.code(n), ("not_text", n))

    def test_sizes_and_counts(self):
        self.put("exact.md", b"x" * bm.REVIEW_FILE_BYTES)
        self.put("over.md", b"x" * (bm.REVIEW_FILE_BYTES + 1))
        self.assertIsNone(self.code("exact.md"))
        self.assertEqual(self.code("over.md"), ("too_large", "over.md"))
        names = [self.put("f%d.md" % i, b"y" * bm.REVIEW_FILE_BYTES) for i in range(5)]
        self.assertEqual(self.code(*names), ("too_large", "f4.md"))  # 2 MB together
        many = [self.put("m%d.md" % i, b"z") for i in range(11)]
        self.assertEqual(self.code(*many), ("too_many", "m10.md"))
        self.assertIsNone(self.code(*many[:10]))

    def test_not_a_file_and_duplicates(self):
        (self.proj / "dir").mkdir()
        self.assertEqual(self.code("dir"), ("not_a_file", "dir"))
        self.assertEqual(self.code("missing.md"), ("not_a_file", "missing.md"))
        self.put("a.md", b"a")
        self.assertEqual(self.code("a.md", str(self.proj / "a.md")), ("duplicate", str(self.proj / "a.md")))
        if hasattr(os, "mkfifo"):
            os.mkfifo(str(self.proj / "fifo"))
            self.assertEqual(self.code("fifo"), ("not_a_file", "fifo"))

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_real_links(self):
        (self.root / "secret.txt").write_text("outside")
        os.symlink(str(self.root / "secret.txt"), str(self.proj / "leak.md"))
        os.symlink(str(self.root), str(self.proj / "up"))
        self.assertEqual(self.code("leak.md"), ("outside_folder", "leak.md"))
        self.assertEqual(self.code("up/secret.txt"), ("outside_folder", "up/secret.txt"))
        self.put("real.md", b"r")
        os.symlink(str(self.proj / "real.md"), str(self.proj / "alias.md"))
        files, _ = self.read("alias.md")
        self.assertEqual(files[0]["path"], "real.md")
        self.assertEqual(self.code("real.md", "alias.md"), ("duplicate", "alias.md"))
        (self.proj / ".git").mkdir()
        self.put(".git/config", b"[core]")
        self.assertEqual(self.code(".git/config"), ("outside_folder", ".git/config"))

    def test_current_sha(self):
        self.put("a.md", b"abc")
        self.assertEqual(bm.current_sha("a.md", str(self.proj)), hashlib.sha256(b"abc").hexdigest())
        self.assertIsNone(bm.current_sha("gone.md", str(self.proj)))
        self.assertIsNone(bm.current_sha("../x", str(self.proj)))
        self.put("big.md", b"x" * (bm.REVIEW_FILE_BYTES + 1))
        self.assertEqual(bm.current_sha("big.md", str(self.proj)), "")


# --------------------------------------------------------------------------- the result text

RID = "0b7f8c3e-1111-4222-8333-444455556666"
SUB = "Line one\r\nLine two\r\nLine three\r\n"
EDIT = "Line one\nLine 2\nLine three\n"


def verdict(v="changes", edited=True, note="Tighten the middle.", comments=None, files=None):
    sha = hashlib.sha256(SUB.encode()).hexdigest()
    if files is None:
        files = [{"path": "book/ch1.md", "sha256": sha, "edited": edited}, {"path": "notes.md", "sha256": sha, "edited": False}]
        if edited:
            files[0].update(text=SUB, edited_text=EDIT)
    return {"state": "answered", "title": "Chapter 1", "verdict": v, "note": note,
            "comments": comments if comments is not None else
            [{"path": "book/ch1.md", "line": 2, "quote": "Line two", "text": "Too flat.\nSay more."}],
            "files": files}


class ResultText(unittest.TestCase):
    def build(self, ans, sha=lambda p: hashlib.sha256(SUB.encode()).hexdigest(), limit=bm.RESULT_MAX):
        return bm.build_result(RID, bm.parse_verdict(ans), sha, limit)

    def test_changes_with_edits(self):
        t = self.build(verdict())
        self.assertTrue(t.startswith('Joe\'s verdict on review %s ("Chapter 1"), from the Bridge: CHANGES REQUESTED\n\n'
                                     "His note:\nTighten the middle.\n\nHis comments (1):\n"
                                     '1. book/ch1.md, line 2, on "Line two":\n   Too flat.\n   Say more.\n\nHis edits:\n'
                                     "book/ch1.md: he changed this file. Unified diff from your submitted text to his text:\n"
                                     "--- a/book/ch1.md\n+++ b/book/ch1.md\n" % RID), t)
        self.assertIn("-Line two\n+Line 2\n", t)
        self.assertNotIn("\r", t)
        self.assertIn("\nnotes.md: not edited.\n", t)
        self.assertTrue(t.endswith('What to do: Apply his edits to your files exactly (review_file returns his full '
                                   'text of a file), then address his note and comments, and submit the new version '
                                   'with revises="%s".' % RID))

    def test_each_verdict_and_edit_combination(self):
        ends = {("approved", False): "Nothing to apply. Carry on.",
                ("approved", True): "then carry on.",
                ("changes", False): 'Address his note and comments, then submit the new version with revises="%s".' % RID,
                ("rejected", False): 'What to do: Joe rejected this. Tell him in the conversation what you will do next, '
                                     'and do not submit it again unless he asks; if he does, pass revises="%s".' % RID,
                ("rejected", True): 'What to do: Apply his edits to your files exactly (review_file returns his full '
                                    'text of a file). Joe rejected this. Tell him in the conversation what you will do '
                                    'next, and do not submit it again unless he asks; if he does, pass revises="%s".' % RID}
        for (v, e), end in ends.items():
            t = self.build(verdict(v, e, note=None, comments=[]))
            self.assertTrue(t.endswith(end), (v, e))
            self.assertIn("His note:\n(none)\n\nHis comments (0):\n", t)
            self.assertIn(bm.VERDICTS[v], t.splitlines()[0])

    def test_changed_and_unreadable_copy(self):
        t = self.build(verdict(), sha=lambda p: "0" * 64)
        self.assertIn("book/ch1.md: he changed this file, and YOUR COPY HAS CHANGED since you submitted it. Merge his "
                      "edits by hand; do not overwrite your newer work. Unified diff", t)
        t = self.build(verdict(), sha=lambda p: None)
        self.assertIn("book/ch1.md: he changed this file, and your copy could not be read now. Unified diff", t)

    def test_cap_replaces_the_largest_diffs_first(self):
        big_sub = "".join("line %d\n" % i for i in range(6000))
        big_edit = big_sub.replace("line", "LINE")
        small = {"path": "small.md", "sha256": "a" * 64, "edited": True, "text": "a\n", "edited_text": "b\n"}
        large = {"path": "large.md", "sha256": "a" * 64, "edited": True, "text": big_sub, "edited_text": big_edit}
        t = self.build(verdict(files=[large, small]), sha=lambda p: "a" * 64)
        self.assertLessEqual(len(t), bm.RESULT_MAX)
        self.assertIn("large.md: he changed this file. The diff is too long to show; call review_file to read his text.", t)
        self.assertIn("-a\n+b", t)
        many = [{"path": "c.md", "line": 1, "quote": "q", "text": "x" * 2000}] * 40
        t = self.build(verdict(comments=many))
        self.assertLessEqual(len(t), bm.RESULT_MAX)
        self.assertTrue(t.endswith('revises="%s".' % RID))

    def test_cleaning_and_malformed(self):
        t = self.build(verdict(note="ok\x1b[31m\u202e then", comments=[{"path": "p\n.md", "line": 1, "quote": "q\x07" * 300,
                                                                        "text": "c\x00"}]))
        self.assertIn("His note:\nok[31m then\n", t)
        self.assertIn('1. p .md, line 1, on "%s":\n   c\n' % ("q" * 200), t)
        for bad in ({"verdict": "maybe"}, dict(verdict(), comments=[{"line": 0}]), dict(verdict(), files="x"),
                    dict(verdict(), files=[{"path": "a", "sha256": "x", "edited": False}]),
                    dict(verdict(), files=[{"path": "a", "sha256": "a" * 64, "edited": True}]),
                    dict(verdict(), note=5), dict(verdict(), title=None)):
            self.assertIsNone(bm.parse_verdict(bad), bad)

    def test_page_text(self):
        text = "".join("L%d\r\n" % i for i in range(1, 5001))
        t = bm.page_text(text, 1, 2000, "ch.md")
        self.assertTrue(t.startswith("Lines 1 to 2000 of 5000 of Joe's edited text of ch.md:\nL1\r\nL2\r\n"))
        self.assertTrue(t.endswith("L2000\r\n"))
        self.assertTrue(bm.page_text(text, 4001, 2000, "ch.md").startswith("Lines 4001 to 5000 of 5000"))
        self.assertIn("past the end", bm.page_text(text, 5001, 10, "ch.md"))
        self.assertTrue(bm.page_text("a\nb", 2, 5, "x").endswith(":\nb"))
        long = ("x" * 1000 + "\n") * 200
        t = bm.page_text(long, 1, 2000, "x")
        self.assertTrue(t.startswith("Lines 1 to 59 of 200"))


# --------------------------------------------------------------------------- over stdio

class Stdio(Base):
    def setUp(self):
        super().setUp()
        self.proj = Path(os.path.realpath(str(self.dir))) / "proj"
        (self.proj / "book").mkdir(parents=True)
        (self.proj / "book" / "ch1.md").write_bytes(SUB.encode())
        (self.proj / "notes.md").write_bytes(b"notes\n")
        self.posted = []
        self.polls = []

    def go(self, **kw):
        env = dict(kw.pop("env_extra", {}), CLAUDE_PROJECT_DIR=str(self.proj))
        return self.start(env_extra=env, **kw)

    def route(self, polls, post=None):
        """POST /hooks/review -> post(body) or pending; each GET -> the next of `polls`."""
        it = iter(polls)

        def respond(method, path, body):
            if method == "POST" and path == "/hooks/review":
                b = json.loads(body)
                self.posted.append(b)
                return post(b) if post else {"state": "pending", "id": b["id"], "version": 1}
            if method == "GET" and path.startswith("/hooks/review/"):
                self.polls.append(path)
                nxt = next(it, Reply(200, {"state": "pending"}, delay=0.2))
                return nxt(path) if callable(nxt) else nxt
            return None
        self.hub.responder = respond

    ARGS = {"title": "Chapter 1", "ask": "Is the middle too slow?",
            "files": [{"path": "book/ch1.md", "label": "the chapter"}, {"path": "notes.md"}]}

    def test_submit_and_verdict(self):
        self.route([verdict()])
        c = self.go()
        text, err = c.text(c.call("submit_for_review", self.ARGS, meta={"claudecode/toolUseId": "toolu_r1",
                                                                       "progressToken": 9}))
        self.assertFalse(err)
        b = self.posted[0]
        rid = b["id"]
        self.assertEqual({k: b[k] for k in b if k not in ("id", "files")}, {
            "v": 1, "session_id": "sess-1", "label": "proj/dev", "cwd": str(self.proj), "tool_use_id": "toolu_r1",
            "title": "Chapter 1", "ask": "Is the middle too slow?", "revises": None})
        self.assertEqual(b["files"][0], {"kind": "text", "path": "book/ch1.md", "label": "the chapter",
                                         "sha256": hashlib.sha256(SUB.encode()).hexdigest(), "bytes": len(SUB),
                                         "eol": "crlf", "text": SUB})
        self.assertIsNone(b["files"][1]["label"])
        self.assertEqual(self.polls, ["/hooks/review/" + rid])
        self.assertTrue(text.startswith('Joe\'s verdict on review %s ("Chapter 1")' % rid))
        self.assertIn("book/ch1.md: he changed this file. Unified diff", text)
        self.assertRegex(self.logtext(), r"submit_for_review verdict changes, 1 edited, 0 audio edits, review %s, 2 files, %d bytes\n$"
                         % (rid[:8], len(SUB) + 6))

    def test_changed_copy_seen_on_disk(self):
        def later(path):
            (self.proj / "book" / "ch1.md").write_bytes(b"newer work\n")
            return verdict()
        self.route([Reply(200, {"state": "pending"}, delay=0.2), later])
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", self.ARGS))
        self.assertIn("YOUR COPY HAS CHANGED", text)

    def test_revises_and_bad_arguments(self):
        self.route([verdict("approved", False, comments=[])])
        c = self.go()
        c.text(c.call("submit_for_review", dict(self.ARGS, revises=RID.upper())))
        self.assertEqual(self.posted[0]["revises"], RID)
        for args in ({"ask": "a", "files": [{"path": "notes.md"}]}, dict(self.ARGS, files=[]),
                     dict(self.ARGS, files="notes.md"), dict(self.ARGS, files=[{"label": "x"}]),
                     dict(self.ARGS, revises="not-an-id"), dict(self.ARGS, title=""),
                     dict(self.ARGS, files=[{"path": "notes.md", "label": 3}])):
            text, err = c.text(c.call("submit_for_review", args))
            self.assertTrue(err, args)
            self.assertTrue(text.startswith("Invalid arguments: "))
        self.assertEqual(len(self.posted), 1)

    def test_each_refusal_names_the_file(self):
        (self.proj / "bin.dat").write_bytes(b"\xff\xfe")
        (self.proj / "big.md").write_bytes(b"x" * (bm.REVIEW_FILE_BYTES + 1))
        cases = [("../outside.md", "outside_folder"), ("book", "not_a_file"), ("big.md", "too_large"),
                 ("bin.dat", "not_text")]
        c = self.go()
        for path, code in cases:
            text, err = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "notes.md"}, {"path": path}])))
            self.assertTrue(err)
            self.assertEqual(text, 'Nothing was submitted for review: "%s" %s (%s). Fix that and call submit_for_review '
                                   'again.' % (path, bm.REFUSALS[code], code))
        text, _ = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "notes.md"}] * 2)))
        self.assertIn("(duplicate)", text)
        text, _ = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "notes.md"}] * 11)))
        self.assertIn("(too_many)", text)
        self.assertEqual(self.hub.received, [])
        self.assertIn("submit_for_review refused: outside_folder, 2 files", self.logtext())

    def test_body_over_3_mb_is_refused_before_sending(self):
        for i in range(4):  # 2 MB of quotes: the JSON doubles it
            (self.proj / ("q%d.md" % i)).write_bytes(b'"' * (bm.REVIEW_FILE_BYTES - 10))
        c = self.go()
        text, err = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "q%d.md" % i} for i in range(4)])))
        self.assertTrue(err)
        self.assertIn("(too_large)", text)
        self.assertEqual(self.hub.received, [])

    def test_waits_in_the_background_with_progress(self):
        self.route([Reply(200, {"state": "pending"}, delay=0.5)] * 4 + [verdict("approved", False, comments=[])])
        c = self.go()
        rid = c.call("submit_for_review", self.ARGS, meta={"progressToken": "p1"})
        seen = []
        text, _ = c.text(rid, keep=seen)
        self.assertTrue(text.endswith("Nothing to apply. Carry on."))
        prog = [m["params"] for m in seen if m.get("method") == "notifications/progress"]
        self.assertGreaterEqual(len(prog), 4)
        self.assertTrue(all("Waiting for Joe's verdict" in p["message"] for p in prog))

    def test_cancel_posts_gone(self):
        self.route([Reply(200, {"state": "pending"}, delay=0.3)] * 50)
        c = self.go()
        rid = c.call("submit_for_review", self.ARGS)
        time.sleep(0.8)
        c.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": rid}})
        time.sleep(1.0)
        seen = []
        c.reply(c.request("ping"), keep=seen)
        self.assertFalse([m for m in seen if m.get("id") == rid])
        self.assertEqual(self.hub.gone, ["/hooks/review/%s/gone" % self.posted[0]["id"]])
        self.assertIn("submit_for_review cancelled", self.logtext())

    def test_input_closed_posts_nothing(self):
        self.route([Reply(200, {"state": "pending"}, delay=1.0)] * 50)
        c = self.go()
        c.call("submit_for_review", self.ARGS)
        deadline = time.monotonic() + 5
        while not self.polls and time.monotonic() < deadline:
            time.sleep(0.05)
        took, err = c.close()
        self.assertLess(took, 2.5)
        self.assertEqual(err, b"")
        time.sleep(0.3)
        self.assertEqual(self.hub.gone, [])
        self.assertIn("submit_for_review stopped: input closed", self.logtext())

    @unittest.skipIf(os.name == "nt", "POSIX signals")
    def test_signal_posts_nothing(self):
        import signal
        self.route([Reply(200, {"state": "pending"}, delay=1.0)] * 50)
        c = self.go()
        c.call("submit_for_review", self.ARGS)
        deadline = time.monotonic() + 5
        while not self.polls and time.monotonic() < deadline:
            time.sleep(0.05)
        c.p.send_signal(signal.SIGTERM)
        c.p.wait(5)
        self.assertEqual(self.hub.gone, [])

    def test_hub_silent_after_acceptance(self):
        self.route([Reply(503, b"")] * 1000)
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", self.ARGS), timeout=15)
        self.assertEqual(text, bm.REVIEW_STOPPED % self.posted[0]["id"])
        self.assertEqual(self.hub.gone, [])
        self.assertIn("stopped: hub silent", self.logtext())

    def test_hub_unreachable_refused_limited_off(self):
        self.write_cfg(decide_url="http://127.0.0.1:1")
        c = self.go()
        self.assertEqual(c.text(c.call("submit_for_review", self.ARGS), timeout=15)[0], bm.REVIEW_UNREACHABLE)
        c.close()
        self.write_cfg()
        for reply, want in ((Reply(400, {"error": "too_large", "path": "book/ch1.md"}),
                             bm.REVIEW_REFUSED % "too_large, book/ch1.md"),
                            (Reply(400, b"junk"), bm.REVIEW_REFUSED % "bad_request"),
                            (Reply(429, {"error": "rate_limited"}), bm.REVIEW_LIMITED),
                            ({"state": "off"}, bm.REVIEW_UNREACHABLE)):
            self.hub.responder = None
            self.hub.script = [reply]
            c = self.go(extra=["--give-up", "60"])
            started = time.monotonic()
            self.assertEqual(c.text(c.call("submit_for_review", self.ARGS))[0], want)
            self.assertLess(time.monotonic() - started, 3)
            c.close()

    def test_404_reposts_the_same_id_and_gone(self):
        self.route([Reply(404, {"error": "not_found"}), {"state": "gone", "reason": "dismissed"}])
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", self.ARGS))
        self.assertEqual(len(self.posted), 2)
        self.assertEqual(self.posted[0], self.posted[1])
        self.assertEqual(text, bm.REVIEW_GONE % self.posted[0]["id"])

    def test_repost_answered_fetches_the_verdict(self):
        n = [0]

        def post(b):
            n[0] += 1
            return {"state": "pending" if n[0] == 1 else "answered", "id": b["id"]}
        self.route([Reply(404, {}), verdict("approved", False, comments=[])], post=post)
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", self.ARGS))
        self.assertTrue(text.endswith("Nothing to apply. Carry on."))
        self.assertTrue(self.polls[-1].endswith("?wait=0"))

    def test_hostile_verdicts_are_retried(self):
        bad = [dict(verdict(), verdict="maybe"), dict(verdict(), id="someone-else"), {"state": "weird"},
               Reply(200, b"not json"), dict(verdict(), files=[{"path": "x", "edited": True}]),
               Reply(302, b"", headers={"Location": "http://127.0.0.1:1/"})]
        self.route(bad + [verdict("approved", False, comments=[])])
        c = self.go(extra=["--give-up", "20"])
        self.assertTrue(c.text(c.call("submit_for_review", self.ARGS), timeout=20)[0].endswith("Nothing to apply. Carry on."))

    def test_review_result_with_id(self):
        answers = iter([{"state": "pending"}, verdict(), Reply(404, {})])
        self.hub.responder = lambda m, p, b: next(answers) if p.startswith("/hooks/review/") else None
        c = self.go()
        self.assertEqual(c.text(c.call("review_result", {"review": RID}))[0], bm.NO_VERDICT % RID)
        self.assertTrue(c.text(c.call("review_result", {"review": RID}))[0].startswith("Joe's verdict on review " + RID))
        self.assertIn("knows no review", c.text(c.call("review_result", {"review": RID}))[0])
        self.assertTrue(all(p.endswith("?wait=0") for _, p, _, _ in self.hub.received))
        self.assertTrue(c.text(c.call("review_result", {"review": "x"}))[1])

    def test_review_result_without_id(self):
        r2 = "1b7f8c3e-1111-4222-8333-444455556666"
        r3 = "2b7f8c3e-1111-4222-8333-444455556666"
        seen = {}

        def respond(m, p, b):
            if p.startswith("/hooks/reviews?"):
                seen["q"] = parse_qs(urlsplit(p).query)
                return {"items": [{"id": RID, "title": "Chapter 1", "state": "answered"},
                                  {"id": r2, "title": "Chapter 2", "state": "pending"},
                                  {"id": r3, "title": "Chapter 3", "state": "answered"}]}
            if p.startswith("/hooks/review/%s" % RID):
                return verdict()
            if p.startswith("/hooks/review/%s" % r3):
                return dict(verdict("approved", False, comments=[]), title="Chapter 3")
            return None
        self.hub.responder = respond
        c = self.go()
        text, _ = c.text(c.call("review_result", {}))
        self.assertEqual(seen["q"], {"cwd": [str(self.proj)], "undelivered": ["1"]})
        first, second, last = text.split("\n\n" + "Joe's verdict")[0], text.index('("Chapter 3")'), text.splitlines()[-1]
        self.assertTrue(first.startswith("Joe's verdict on review %s" % RID))
        self.assertGreater(second, text.index('("Chapter 1")'))
        self.assertEqual(last, 'Still waiting for Joe: review %s ("Chapter 2").' % r2)
        self.hub.responder = lambda m, p, b: {"items": []} if p.startswith("/hooks/reviews?") else None
        self.assertEqual(c.text(c.call("review_result", {}))[0], bm.NOTHING_WAITING)

    def test_review_file(self):
        def respond(m, p, b):
            q = parse_qs(urlsplit(p).query)
            if q.get("path") == ["book/ch1.md"]:
                return {"edited": True, "edited_text": EDIT}
            return {"edited": False}
        self.hub.responder = respond
        c = self.go()
        self.assertEqual(c.text(c.call("review_file", {"review": RID, "path": "book/ch1.md"}))[0],
                         "Lines 1 to 3 of 3 of Joe's edited text of book/ch1.md:\n" + EDIT)
        self.assertEqual(c.text(c.call("review_file", {"review": RID, "path": "book/ch1.md", "from_line": 2,
                                                       "max_lines": 1}))[0],
                         "Lines 2 to 2 of 3 of Joe's edited text of book/ch1.md:\nLine 2\n")
        self.assertIn("did not edit notes.md", c.text(c.call("review_file", {"review": RID, "path": "notes.md"}))[0])
        self.assertEqual(urlsplit(self.hub.received[0][1]).path, "/hooks/review/%s/file" % RID)
        for bad in ({"review": RID}, {"path": "x"}, {"review": RID, "path": "x", "max_lines": 2001},
                    {"review": RID, "path": "x", "from_line": 0}, {"review": RID, "path": "x", "from_line": True}):
            self.assertTrue(c.text(c.call("review_file", bad))[1], bad)

    def test_tools_off_lists_no_review_tools(self):
        self.write_cfg(tools=False)
        c = self.go()
        self.assertEqual(c.reply(c.request("tools/list"))["result"]["tools"], [])
        self.assertEqual(c.text(c.call("submit_for_review", self.ARGS)), (bm.TOOLS_OFF, True))

    def test_secrets_never_reach_the_log_or_stderr(self):
        (self.proj / ("%s.md" % SECRET)).write_text("text %s\n" % SECRET)
        files = [{"path": "%s.md" % SECRET, "label": SECRET}]
        v = verdict(note=SECRET, comments=[{"path": SECRET, "line": 1, "quote": SECRET, "text": SECRET}],
                    files=[{"path": "%s.md" % SECRET, "sha256": "a" * 64, "edited": True,
                            "text": "text %s\n" % SECRET, "edited_text": "edited %s\n" % SECRET}])
        v["title"] = SECRET

        def respond(m, p, b):
            if m == "POST" and p == "/hooks/review":
                return {"state": "pending", "id": json.loads(b)["id"]}
            if p.startswith("/hooks/reviews?"):
                return {"items": [{"id": RID, "title": SECRET, "state": "pending"}]}
            if "/file?" in p:
                return {"edited": True, "edited_text": SECRET}
            return v
        self.hub.responder = respond
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", {"title": SECRET, "ask": SECRET, "files": files}))
        self.assertIn(SECRET, text)
        c.text(c.call("review_result", {}))
        c.text(c.call("review_result", {"review": RID}))
        c.text(c.call("review_file", {"review": RID, "path": SECRET}))
        c.text(c.call("submit_for_review", {"title": SECRET, "ask": SECRET, "files": [{"path": "../" + SECRET}]}))
        took, err = c.close()
        self.assertEqual(err, b"")
        log = self.logtext()
        self.assertNotIn("OCTARINE", log)
        self.assertEqual(len(log.splitlines()), 5)


if __name__ == "__main__":
    unittest.main()
