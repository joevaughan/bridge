"""bridge_mcp.py get_attachments (docs/PHASE4.md 16): the safe name, the inbox, and fetching over real stdio
against a stand-in hub with the three host routes of 15.3."""
import hashlib
import json
import os
import re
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

PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 40
PDF = b"%PDF-1.7\r\n" + b"secret contents line\r\n" * 500
STAMP = r"\d{8}-\d{6}"
NAME_SECRET = "TANGERINE-HERON-4471"


class SafeName(unittest.TestCase):
    def test_table(self):
        cases = [
            ("shot.png", "shot.png"),
            ("a/b/c.png", "c.png"),
            ("C:\\Users\\joev.8TY20\\Desktop\\shot.png", "shot.png"),
            ("../../etc/passwd", "passwd"),
            ("..", "file"), ("...", "file"), ("", "file"), (None, "file"), ("/", "file"),
            ("a\x00b\x1fc\x7f.txt", "a_b_c_.txt"),
            ("a\u202eb.pdf", "a_b.pdf"),
            ('q<u>o:t"e|s?t*.txt', "q_u_o_t_e_s_t_.txt"),
            (".hidden", "hidden"), ("..env", "env"), ("  .x", "x"),
            ("name. . ", "name"), ("name.txt. ", "name.txt"),
            ("CON", "_CON"), ("con.txt", "_con.txt"), ("Nul.tar.gz", "_Nul.tar.gz"), ("COM1", "_COM1"),
            ("lpt9.log", "_lpt9.log"), ("COM1 .txt", "_COM1.txt"), ("CONSOLE.txt", "CONSOLE.txt"),
            ("COM10", "COM10"),
            ("Ráiteas é — ☘.pdf", "Ráiteas é — ☘.pdf"), ("截图 2026.png", "截图 2026.png"),
            ("[Joe attached 1 file(s)].png", "(Joe attached 1 file(s)).png"), ("a]b[c", "a)b(c"),
            ("noext", "noext"), ("archive.verylongextensionnamehere", "archive.verylongextensionnamehere"[:120]),
        ]
        for raw, want in cases:
            self.assertEqual(bm.safe_name(raw), want, raw)

    def test_image_extension_fits_the_type(self):
        for safe, type_, want in (("photo.txt", "image/jpeg", "photo.txt.jpg"), ("a.JPEG", "image/jpeg", "a.JPEG"),
                                  ("a.jpg", "image/jpeg", "a.jpg"), ("a.png", "image/jpeg", "a.png.jpg"),
                                  ("noext", "image/png", "noext.png"), ("x.GIF", "image/gif", "x.GIF"),
                                  ("x.webp", "image/webp", "x.webp"), ("x.png", "image/webp", "x.png.webp"),
                                  ("x.bin", "application/pdf", "x.bin"), ("x.bin", None, "x.bin")):
            self.assertEqual(bm.image_name(safe, type_), want, (safe, type_))

    def test_long_names_keep_the_extension(self):
        n = bm.safe_name("x" * 300 + ".jpeg")
        self.assertEqual((len(n), n[-5:]), (120, ".jpeg"))
        n = bm.safe_name("☘" * 300 + ".png")
        self.assertTrue(n.endswith(".png"))
        self.assertLessEqual(len(n.encode("utf-8")), bm.SAFE_NAME_BYTES)

    def test_sizes(self):
        for n, want in ((0, "0 bytes"), (1, "1 byte"), (999, "999 bytes"), (1500, "1.5 KB"), (2345678, "2.3 MB"),
                        (45_000_000, "45 MB"), (100 * 1024 * 1024, "105 MB")):
            self.assertEqual(bm.size_words(n), want)


class Inbox(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.proj = Path(os.path.realpath(tmp.name)) / "proj"
        self.proj.mkdir()

    def test_made_with_gitignore_once(self):
        real = bm.open_inbox(str(self.proj))
        self.assertEqual(real, str(self.proj / ".bridge-inbox"))
        self.assertEqual((self.proj / ".bridge-inbox" / ".gitignore").read_bytes(), b"*\n")
        (self.proj / ".bridge-inbox" / ".gitignore").write_bytes(b"mine\r\n")
        bm.open_inbox(str(self.proj))
        self.assertEqual((self.proj / ".bridge-inbox" / ".gitignore").read_bytes(), b"mine\r\n")

    def test_refusals(self):
        with self.assertRaises(bm.InboxRefused):
            bm.open_inbox("relative/proj")
        with self.assertRaises(bm.InboxRefused):
            bm.open_inbox(str(self.proj / "missing"))
        (self.proj / ".bridge-inbox").write_bytes(b"x")
        with self.assertRaises(bm.InboxRefused):
            bm.open_inbox(str(self.proj))

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_link_refused_even_inside(self):
        (self.proj / "real").mkdir()
        os.symlink(str(self.proj / "real"), str(self.proj / ".bridge-inbox"))
        with self.assertRaises(bm.InboxRefused):
            bm.open_inbox(str(self.proj))
        os.unlink(str(self.proj / ".bridge-inbox"))
        outside = self.proj.parent / "elsewhere"
        outside.mkdir()
        os.symlink(str(outside), str(self.proj / ".bridge-inbox"))
        with self.assertRaises(bm.InboxRefused):
            bm.open_inbox(str(self.proj))
        self.assertEqual(list(outside.iterdir()), [])

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_project_through_a_link(self):
        link = self.proj.parent / "proj-link"
        os.symlink(str(self.proj), str(link))
        self.assertEqual(bm.open_inbox(str(link)), str(self.proj / ".bridge-inbox"))

    def test_clash_and_sweep(self):
        inbox = bm.open_inbox(str(self.proj))
        for n in ("20261219-120000-a.png", "20261219-120000-a-2.png"):
            Path(inbox, n).write_bytes(b"x")
        self.assertEqual(bm.place_name(inbox, "a.png", "20261219-120000"), "20261219-120000-a-3.png")
        self.assertEqual(bm.place_name(inbox, "noext", "20261219-120000"), "20261219-120000-noext")
        old, new = Path(inbox, ".part-aaaaaaaa"), Path(inbox, ".part-bbbbbbbb")
        old.write_bytes(b"x")
        new.write_bytes(b"y")
        os.utime(str(old), (time.time() - 7200, time.time() - 7200))
        self.assertEqual(bm.sweep_parts(inbox), 1)
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())

    def test_move_never_replaces(self):
        inbox = bm.open_inbox(str(self.proj))
        Path(inbox, "S-a.txt").write_bytes(b"old")
        Path(inbox, ".part-x").write_bytes(b"new")
        name = bm.move_into_place(str(Path(inbox, ".part-x")), inbox, "a.txt", "S")
        self.assertEqual(name, "S-a-2.txt")
        self.assertEqual(Path(inbox, "S-a.txt").read_bytes(), b"old")
        self.assertFalse(Path(inbox, ".part-x").exists())


def item(aid, name, data, type_="application/octet-stream", image=False, fetched=None, size=None, sha=None):
    return {"id": aid, "name": name, "size": len(data) if size is None else size, "type": type_,
            "sha256": sha or hashlib.sha256(data).hexdigest(), "image": image, "fetched_at": fetched,
            "sent_at": "2026-12-19T10:00:00Z"}


IMG_ID = "img00000-1111-4222-8333-444455556666"
PDF_ID = "pdf00000-1111-4222-8333-444455556666"


class Stdio(Base):
    def setUp(self):
        super().setUp()
        self.proj = Path(os.path.realpath(str(self.dir))) / "proj"
        self.proj.mkdir()
        self.items = []
        self.content = {}   # id -> list of replies (one per request), or bytes
        self.fetched = []
        self.hub.responder = self.respond

    def respond(self, method, path, body):
        u = urlsplit(path)
        if method == "GET" and u.path == "/hooks/attachments":
            self.list_query = parse_qs(u.query)
            return {"attachments": self.items}
        m = re.fullmatch(r"/hooks/attachments/([^/]+)/content", u.path)
        if method == "GET" and m:
            c = self.content.get(m.group(1))
            if isinstance(c, list):
                nxt = c.pop(0)
                return nxt(self.hub.received[-1][2]) if callable(nxt) else nxt
            return Reply(200, c) if c is not None else Reply(404, {"error": "not_found"})
        m = re.fullmatch(r"/hooks/attachments/([^/]+)/fetched", u.path)
        if method == "POST" and m:
            self.fetched.append((m.group(1), json.loads(body)))
            return {"ok": True}
        return None

    def go(self, **kw):
        env = dict({"CLAUDE_PROJECT_DIR": str(self.proj)}, **kw.pop("env_extra", {}))
        return self.start(env_extra=env, extra=kw.pop("extra", ["--attach-idle", "1"]))

    def inbox(self):
        d = self.proj / ".bridge-inbox"
        return sorted(p.name for p in d.iterdir()) if d.exists() else []

    def get(self, c, args=None, timeout=15):
        return c.text(c.call("get_attachments", args or {}), timeout=timeout)

    def test_image_and_pdf(self):
        self.items = [item(IMG_ID, "Screenshot 2026-12-19 at 10.00.png", PNG, "image/png", True),
                      item(PDF_ID, "C:\\Users\\joev\\Report <final>.pdf", PDF, "application/pdf")]
        self.content = {IMG_ID: PNG, PDF_ID: PDF}
        c = self.go()
        text, err = self.get(c)
        self.assertFalse(err)
        lines = text.split("\n")
        self.assertRegex(lines[0], r"^Saved \.bridge-inbox/%s-Screenshot 2026-12-19 at 10\.00\.png \(image/png, 10 KB\) "
                                   r"Open it with Read to see it\.$" % STAMP)
        self.assertRegex(lines[1], r"^Saved \.bridge-inbox/%s-Report _final_\.pdf \(application/pdf, 11 KB\)$" % STAMP)
        self.assertEqual(lines[2:], [bm.ATTACHED_BY])
        names = self.inbox()
        self.assertEqual(names[0], ".gitignore")
        saved = {n: (self.proj / ".bridge-inbox" / n).read_bytes() for n in names[1:]}
        self.assertEqual(sorted(saved.values()), sorted([PNG, PDF]))  # bytes exactly, CRLF untouched
        self.assertEqual(self.fetched, [(IMG_ID, {"session_id": "sess-1"}), (PDF_ID, {"session_id": "sess-1"})])
        self.assertEqual(self.list_query, {"session_id": ["sess-1"]})
        self.assertNotIn("secret contents", text)
        log = self.logtext()
        self.assertRegex(log, r"get_attachments saved 2, failed 0, left 0, %d bytes, ids img00000 pdf00000\n$"
                         % (len(PNG) + len(PDF)))
        self.assertNotIn("Screenshot", log)
        self.assertNotIn("Report", log)
        self.assertNotIn(".bridge-inbox", log)
        self.assertEqual(c.close()[1], b"")

    def test_extension_added_only_for_images(self):
        self.items = [item(IMG_ID, "photo.txt", PNG, "image/png", True),
                      item(PDF_ID, "notes.txt", PDF, "image/png", False)]
        self.content = {IMG_ID: PNG, PDF_ID: PDF}
        c = self.go()
        lines = self.get(c)[0].split("\n")
        self.assertRegex(lines[0], r"^Saved \.bridge-inbox/%s-photo\.txt\.png \(image/png, " % STAMP)
        self.assertRegex(lines[1], r"^Saved \.bridge-inbox/%s-notes\.txt \(image/png, " % STAMP)

    def test_again_and_nothing_new(self):
        self.items = [item(IMG_ID, "a.png", PNG, "image/png", True, fetched="2026-12-19T10:01:00Z")]
        self.content = {IMG_ID: PNG}
        c = self.go()
        self.assertEqual(self.get(c), ("Nothing new has been attached for this session; 1 attachment already fetched "
                                       "(call get_attachments with again: true to fetch it again).", False))
        self.assertEqual(self.inbox(), [])
        self.get(c, {"again": True})
        self.get(c, {"again": True})
        files = [n for n in self.inbox() if n != ".gitignore"]
        self.assertEqual(len(files), 2)
        self.assertTrue(any(n.endswith("-a-2.png") for n in files) or files[0][:15] != files[1][:15])
        self.assertTrue(self.get(c, {"again": "yes"})[1])

    def test_nothing_attached_and_no_session(self):
        c = self.go()
        self.assertEqual(self.get(c), (bm.NOTHING_ATTACHED, False))
        self.assertEqual(self.inbox(), [])
        c.close()
        for env in ({"CLAUDE_CODE_SESSION_ID": ""}, {"CLAUDE_PROJECT_DIR": ""}):
            self.hub.received.clear()
            c = self.go(env_extra=env)
            self.assertEqual(self.get(c), (bm.NO_SESSION, True))
            self.assertEqual(self.hub.received, [])
            c.close()

    def test_failed_checks_remove_the_temp_and_keep_the_others(self):
        self.items = [item("bad00001", "wrong-size.bin", PDF, size=len(PDF) + 5),
                      item("bad00002", "wrong-hash.bin", PDF, sha="0" * 64),
                      item("bad00003", "too-long.bin", PDF[:100]),
                      item("gone0004", "gone.bin", b"zz"),
                      item(IMG_ID, "fine.png", PNG, "image/png", True)]
        self.content = {"bad00001": PDF, "bad00002": PDF, "bad00003": PDF, IMG_ID: PNG}
        c = self.go(extra=["--attach-idle", "1"])
        text, err = self.get(c)
        self.assertFalse(err)
        lines = text.split("\n")
        self.assertEqual(lines[:4], [
            # body shorter than the listed size: a resume is tried, and this hub does not honour Range
            "Not saved: attachment bad00001 (the Bridge could not resume the download (HTTP 200)).",
            "Not saved: attachment bad00002 (its contents did not match the Bridge's checksum).",
            "Not saved: attachment bad00003 (its size did not match what the Bridge said).",
            "Not saved: attachment gone0004 (the Bridge no longer has it for this session)."])
        self.assertRegex(lines[4], r"^Saved \.bridge-inbox/%s-fine\.png" % STAMP)
        self.assertEqual(lines[5], bm.ATTACHED_BY)
        self.assertEqual([n for n in self.inbox() if n.startswith(".part")], [])
        self.assertEqual(len(self.inbox()), 2)
        self.assertEqual([f[0] for f in self.fetched], [IMG_ID])
        self.assertIn("failed bad00001 bad00002 bad00003 gone0004", self.logtext())

    def test_all_failed_is_an_error(self):
        self.items = [item("bad00002", "x.bin", PDF, sha="1" * 64)]
        self.content = {"bad00002": PDF}
        c = self.go()
        text, err = self.get(c)
        self.assertTrue(err)
        self.assertEqual(text, "Not saved: attachment bad00002 (its contents did not match the Bridge's checksum).\n"
                               + bm.ATTACHED_BY)

    def test_resumed_with_range(self):
        half = len(PDF) // 2

        def rest(headers):
            self.range = headers.get("Range")
            return Reply(206, PDF[half:], headers={"Content-Range": "bytes %d-%d/%d" % (half, len(PDF) - 1, len(PDF))})
        self.items = [item(PDF_ID, "r.pdf", PDF, "application/pdf")]
        self.content = {PDF_ID: [Reply(200, parts=[(PDF[:half], 0)], length=len(PDF)), rest]}
        c = self.go()
        text, err = self.get(c)
        self.assertFalse(err, text)
        self.assertEqual(self.range, "bytes=%d-" % half)
        (saved,) = [n for n in self.inbox() if n.endswith("r.pdf")]
        self.assertEqual((self.proj / ".bridge-inbox" / saved).read_bytes(), PDF)

    def test_cut_three_times_gives_up(self):
        half = len(PDF) // 2
        cut = Reply(200, parts=[(PDF[:half], 0)], length=len(PDF))
        again = lambda h: Reply(206, parts=[(PDF[half:half + 10], 0)], length=len(PDF) - half,  # noqa: E731
                                headers={"Content-Range": "bytes %d-%d/%d" % (half, len(PDF) - 1, len(PDF))})
        self.items = [item(PDF_ID, "r.pdf", PDF)]
        self.content = {PDF_ID: [cut, again, lambda h: Reply(206, b"", headers={"Content-Range": "bytes 1-2/3"})]}
        c = self.go()
        self.assertEqual(self.get(c)[0].split("\n")[0],
                         "Not saved: attachment pdf00000 (the Bridge resumed at the wrong place).")
        self.assertEqual([n for n in self.inbox() if n != ".gitignore"], [])

    def test_stalled_download(self):
        self.items = [item(PDF_ID, "s.pdf", PDF)]
        self.content = {PDF_ID: [Reply(200, parts=[(PDF[:100], 0), (PDF[100:], 3)])]}
        c = self.go(extra=["--attach-idle", "0.5"])
        text, _ = self.get(c)
        self.assertEqual(text.split("\n")[0], "Not saved: attachment pdf00000 (the download stalled (no data for 0 s)).")
        self.assertEqual([n for n in self.inbox() if n != ".gitignore"], [])

    def test_slow_but_steady_is_fine(self):
        parts = [(PDF[i:i + 1000], 0.2) for i in range(0, len(PDF), 1000)]  # ~2 s in all, never idle 1 s
        self.items = [item(PDF_ID, "slow.pdf", PDF)]
        self.content = {PDF_ID: [Reply(200, parts=parts)]}
        c = self.go(extra=["--attach-idle", "1"])
        self.assertFalse(self.get(c)[1])

    def test_cancel_stops_and_cleans_up(self):
        self.items = [item(PDF_ID, "c.pdf", PDF)]
        self.content = {PDF_ID: [Reply(200, parts=[(PDF[:100], 0)] + [(PDF[100 + i:101 + i], 0.3) for i in range(30)],
                                       length=len(PDF))]}
        c = self.go(extra=["--attach-idle", "5"])
        rid = c.call("get_attachments", {})
        self.assertTrue(self.wait_part())
        c.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": rid}})
        time.sleep(1.5)
        seen = []
        c.reply(c.request("ping"), keep=seen)
        self.assertFalse([m for m in seen if m.get("id") == rid])
        self.assertEqual([n for n in self.inbox() if n != ".gitignore"], [])
        self.assertEqual(self.fetched, [])
        self.assertIn("get_attachments cancelled", self.logtext())

    def wait_part(self):
        end = time.monotonic() + 5
        while time.monotonic() < end:
            if any(n.startswith(".part-") for n in self.inbox()):
                return True
            time.sleep(0.05)
        return False

    def test_at_most_five_a_call(self):
        self.items = [item("f%07d" % i, "f%d.txt" % i, b"x%d" % i) for i in range(7)]
        self.content = {"f%07d" % i: b"x%d" % i for i in range(7)}
        c = self.go()
        lines = self.get(c)[0].split("\n")
        self.assertEqual(sum(1 for ln in lines if ln.startswith("Saved")), 5)
        self.assertEqual(lines[5:7], ["Not fetched now: attachment f0000005 (over the limit of 5 files or 500 MB a "
                                      "call; call get_attachments again for it).",
                                      "Not fetched now: attachment f0000006 (over the limit of 5 files or 500 MB a "
                                      "call; call get_attachments again for it)."])

    def test_hub_answers(self):
        c = self.go()
        for reply, want in ((Reply(404, {"error": "not_found"}), "HTTP 404"), (Reply(403, b""), "token (HTTP 403)"),
                            (Reply(401, b""), "token (HTTP 401)"), ({"state": "off"}, "sign-in mode is off"),
                            ({"attachments": "x"}, "malformed")):
            self.hub.responder = lambda m, p, b, r=reply: r
            text, err = self.get(c)
            self.assertTrue(err)
            self.assertIn(want, text)
        c.close()
        self.write_cfg(decide_url="http://127.0.0.1:1")
        c = self.go()
        text, err = self.get(c)
        self.assertTrue(text.startswith("The Bridge could not be reached ("), text)
        self.assertEqual(self.inbox(), [])

    def test_bad_inbox_saves_nothing(self):
        (self.proj / ".bridge-inbox").write_bytes(b"not a folder")
        self.items = [item(IMG_ID, "a.png", PNG, "image/png", True)]
        self.content = {IMG_ID: PNG}
        c = self.go()
        self.assertEqual(self.get(c), ("Nothing was saved: .bridge-inbox in the project is a link or not a folder; it "
                                       "was left alone.", True))
        self.assertEqual([m for m, p, _, _ in self.hub.received if "/content" in p], [])

    def test_hostile_listing(self):
        self.items = [{"id": "../../x", "name": "a", "size": 1, "sha256": "0" * 64},
                      {"id": "ok000001", "name": "a", "size": -1, "sha256": "0" * 64},
                      {"id": "ok000002", "name": "a", "size": 200 * 1024 * 1024, "sha256": "0" * 64},
                      item("ok000003", "../../.bashrc", b"hello", "text/plain\r\nX-Evil: 1")]
        self.content = {"ok000003": b"hello"}
        c = self.go()
        lines = self.get(c)[0].split("\n")
        self.assertEqual(lines[:3], ["Not saved: an attachment the Bridge described badly was skipped."] * 3)
        self.assertRegex(lines[3], r"^Saved \.bridge-inbox/%s-bashrc \(unknown type, 5 bytes\)$" % STAMP)
        self.assertFalse((self.proj.parent / ".bashrc").exists())

    def test_names_and_secrets_never_logged(self):
        self.items = [item(IMG_ID, NAME_SECRET + ".png", PNG, "image/png", True),
                      item("bad00002", NAME_SECRET + ".pdf", PDF, sha="0" * 64)]
        self.content = {IMG_ID: PNG, "bad00002": PDF}
        c = self.go()
        text, _ = self.get(c)
        self.assertIn(NAME_SECRET, text.split("\n")[0])  # only inside the saved name
        self.assertNotIn(NAME_SECRET, text.split("\n")[1])  # the failure names the id, not the file
        took, err = c.close()
        self.assertEqual(err, b"")
        self.assertNotIn("TANGERINE", self.logtext())
        self.assertNotIn("proj", self.logtext())


if __name__ == "__main__":
    unittest.main()
