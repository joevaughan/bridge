"""bridge_mcp.py audio review (docs/PHASE3.md 9): reading and checking audio, duration and peaks,
timelines, ffprobe/ffmpeg, sending (POST, streamed PUTs) and the result text, over real stdio."""
import array
import hashlib
import json
import math
import ntpath
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge_mcp as bm  # noqa: E402
from fake_hub import Reply  # noqa: E402
from test_bridge_mcp import Base  # noqa: E402

SECRET = "MAGENTA-WHALE-3301"
RID = "0b7f8c3e-1111-4222-8333-444455556666"
POSIX = os.name != "nt"


def write_wav(path, samples, channels=1, width=2, rate=8000):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        if width == 2:
            a = array.array("h", samples)
            if sys.byteorder == "big":
                a.byteswap()
            w.writeframes(a.tobytes())
        else:
            w.writeframes(bytes(samples))


FAKES = {
    "ogg": b"OggS\x00\x02" + b"\x00" * 100, "oga": b"OggS" + b"\x01" * 50, "opus": b"OggS" + b"\x02" * 50,
    "flac": b"fLaC\x00\x00\x00\x22" + b"\x00" * 50, "mp3": b"ID3\x04\x00" + b"\x00" * 50,
    "m4a": b"\x00\x00\x00\x20ftypM4A " + b"\x00" * 50,
}


def make_tool(dirpath, name, body):
    """A fake ffprobe/ffmpeg: a tiny Python script on a private PATH."""
    p = Path(dirpath) / name
    p.write_text("#!%s\nimport sys, os, time\n%s\n" % (sys.executable, body))
    p.chmod(0o755)
    return p


FFMPEG_PCM = ("import array\nargs = sys.argv[1:]\nopen(os.path.join(os.path.dirname(__file__), 'ffmpeg.args'), 'w')"
              ".write(repr(args))\na = array.array('h', [16384] * 8000 + [-8192] * 8000)\n"
              "sys.byteorder == 'big' and a.byteswap()\nsys.stdout.buffer.write(a.tobytes())")
FFPROBE_DUR = ("open(os.path.join(os.path.dirname(__file__), 'ffprobe.args'), 'w').write(repr(sys.argv[1:]))\n"
               "print('12.5')")


# --------------------------------------------------------------------------- in process

class Formats(unittest.TestCase):
    def test_audio_format_by_name(self):
        for name, fmt in (("mix.wav", "wav"), ("a/b/MASTER.OGG", "ogg"), ("x.opus", "opus"), ("x.oga", "oga"),
                          ("x.mp3", "mp3"), ("x.flac", "flac"), ("x.m4a", "m4a"), ("script.md", None),
                          ("wav", None), ("dir.wav/notes", None), (".wav", "wav")):
            self.assertEqual(bm.audio_format(name), fmt, name)

    def test_magic(self):
        riff = b"RIFF\x00\x00\x00\x00WAVEfmt "
        self.assertTrue(bm.magic_ok("wav", riff))
        self.assertFalse(bm.magic_ok("wav", b"RIFF\x00\x00\x00\x00AVI "))
        for fmt, head in FAKES.items():
            self.assertTrue(bm.magic_ok(fmt, head[:12]), fmt)
            self.assertFalse(bm.magic_ok(fmt, b"<html><body>"), fmt)
        self.assertTrue(bm.magic_ok("mp3", b"\xff\xfb\x90\x00"))
        self.assertFalse(bm.magic_ok("mp3", b"\xff\x00"))
        self.assertFalse(bm.magic_ok("ogg", riff))


class Wav(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def test_mono_known_signal(self):
        # 4000 frames: the first half loud and positive, the second quiet and negative.
        write_wav(self.dir / "m.wav", [32767] * 2000 + [-8192] * 2000)
        d, p = bm.wav_info(str(self.dir / "m.wav"))
        self.assertEqual(d, 0.5)
        self.assertEqual((p["v"], p["n"], len(p["min"]), len(p["max"])), (1, 2000, 2000, 2000))
        self.assertEqual((p["min"][0], p["max"][0]), (127, 127))
        self.assertEqual((p["min"][-1], p["max"][-1]), (-32, -32))

    def test_stereo_takes_both_channels(self):
        frames = []
        for i in range(8000):
            frames += [16384, -32768]
        write_wav(self.dir / "s.wav", frames, channels=2)
        d, p = bm.wav_info(str(self.dir / "s.wav"))
        self.assertEqual(d, 1.0)
        self.assertEqual(set(p["max"]), {64})
        self.assertEqual(set(p["min"]), {-127})

    def test_shorter_than_2000_frames(self):
        write_wav(self.dir / "t.wav", [0, 32767, -32768, 100, 200], rate=1000)
        d, p = bm.wav_info(str(self.dir / "t.wav"))
        self.assertEqual(d, 0.005)
        self.assertEqual(p["n"], 2000)
        self.assertEqual(p["max"][0], 0)
        self.assertEqual(p["max"][500], 127)
        self.assertEqual(p["min"][900], -127)

    def test_8_bit_has_duration_but_no_stdlib_peaks(self):
        write_wav(self.dir / "e.wav", [128] * 800, width=1)
        self.assertEqual(bm.wav_info(str(self.dir / "e.wav")), (0.1, None))

    def test_empty_and_broken(self):
        write_wav(self.dir / "z.wav", [])
        self.assertEqual(bm.wav_info(str(self.dir / "z.wav")), (None, None))
        (self.dir / "b.wav").write_bytes(b"RIFF\x00\x00\x00\x00WAVEjunk")
        self.assertEqual(bm.wav_info(str(self.dir / "b.wav")), (None, None))

    def test_read_in_pieces_never_whole(self):
        write_wav(self.dir / "big.wav", [1000, -1000] * 1_500_000)  # 6 MB
        sizes = []
        real_read = os.read

        def spy(fd, n):
            sizes.append(n)
            return real_read(fd, n)
        bm.os.read = spy
        try:
            sha, n = bm.hash_audio(str(self.dir / "big.wav"), "wav", bm.AUDIO_FILE_BYTES)
        finally:
            bm.os.read = real_read
        self.assertEqual(sha, hashlib.sha256((self.dir / "big.wav").read_bytes()).hexdigest())
        self.assertLessEqual(max(sizes), bm.PIECE)
        self.assertGreater(len(sizes), 5)
        frames = []
        orig = wave.Wave_read.readframes
        wave.Wave_read.readframes = lambda self_, k: (frames.append(k), orig(self_, k))[1]
        try:
            bm.wav_info(str(self.dir / "big.wav"))
        finally:
            wave.Wave_read.readframes = orig
        self.assertEqual(len(frames), 2000)
        self.assertLessEqual(max(frames), 3_000_000 // 2000 + 1)


class Timeline(unittest.TestCase):
    GOOD = [{"id": "1289311686b586e5", "start": 361.2, "end": 364.9, "kind": "line", "who": "Gimbolt",
             "text": "It is a very good drawing of a sword, Marv."},
            {"start": 21.0, "end": 25.1, "kind": "sfx", "text": "THEME STING", "extra": "dropped"}]

    def test_good_is_sorted_and_cleaned(self):
        cues = bm.parse_timeline(json.dumps(self.GOOD))
        self.assertEqual([c["start"] for c in cues], [21.0, 361.2])
        self.assertEqual(cues[1], {"start": 361.2, "end": 364.9, "kind": "line", "who": "Gimbolt",
                                   "text": "It is a very good drawing of a sword, Marv.", "id": "1289311686b586e5"})
        self.assertNotIn("extra", cues[0])

    def test_each_bad_form(self):
        g = self.GOOD[1]
        cases = [("{", "not valid JSON"), ("{}", "JSON list"), ("[1]", "cue 1 is not an object"),
                 (json.dumps([dict(g, start="1")]), "start must be a number"),
                 (json.dumps([dict(g, start=True)]), "start must be a number"),
                 ('[{"start": NaN, "end": 2, "kind": "sfx", "text": ""}]', "not valid JSON"),
                 (json.dumps([dict(g, start=-1)]), "at least 0"), (json.dumps([dict(g, end=21.0)]), "less than end"),
                 (json.dumps([dict(g, kind="dialogue")]), "kind must be"),
                 (json.dumps([dict(g, text=None)]), "text must be a string"),
                 (json.dumps([dict(g, text="x" * 2001)]), "longer than 2000"),
                 (json.dumps([dict(g, who="w" * 81)]), "who must be"),
                 (json.dumps([dict(g, id="bad id!")]), "id must be"),
                 (json.dumps([dict(g, id="a"), dict(g, id="a")]), "cue 2: id a is used twice"),
                 (json.dumps([g] * 2001), "at most 2000"),
                 ('[{"start": 1, "start": 2, "end": 3, "kind": "sfx", "text": ""}]', "not valid JSON")]
        for text, want in cases:
            with self.assertRaises(ValueError, msg=text[:40]) as cm:
                bm.parse_timeline(text)
            self.assertIn(want, str(cm.exception), text[:60])
        self.assertEqual(len(bm.parse_timeline(json.dumps([dict(g, text="x" * 2000)] * 2000))), 2000)


@unittest.skipUnless(POSIX, "fake tools are POSIX scripts")
class Media(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        self.old_path = os.environ.get("PATH", "")
        os.environ["PATH"] = str(self.bin)
        self.addCleanup(os.environ.__setitem__, "PATH", self.old_path)
        self.ogg = self.dir / "-master.ogg"  # a name that looks like an option
        self.ogg.write_bytes(FAKES["ogg"])

    def test_nothing_on_path_means_null(self):
        self.assertEqual(bm.media_info(str(self.ogg), "ogg", 5), (None, None))

    def test_fixed_argument_lists_and_the_path_as_one_file_argument(self):
        make_tool(self.bin, "ffprobe", FFPROBE_DUR)
        make_tool(self.bin, "ffmpeg", FFMPEG_PCM)
        d, p = bm.media_info(str(self.ogg), "ogg", 10)
        self.assertEqual(d, 12.5)  # ffprobe's duration wins over the decoded length
        src = "file:" + str(self.ogg)
        self.assertEqual(eval((self.bin / "ffprobe.args").read_text()),
                         ["-v", "error", "-show_entries", "format=duration", "-of",
                          "default=noprint_wrappers=1:nokey=1", "-i", src])
        self.assertEqual(eval((self.bin / "ffmpeg.args").read_text()),
                         ["-nostdin", "-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le",
                          "-acodec", "pcm_s16le", "pipe:1"])
        self.assertEqual(p["n"], 2000)
        self.assertEqual(set(p["max"][:999]), {bm._scale(16384)})
        self.assertEqual(set(p["min"][1001:]), {bm._scale(-8192)})

    def test_ffmpeg_alone_gives_duration_too(self):
        make_tool(self.bin, "ffmpeg", FFMPEG_PCM)
        d, p = bm.media_info(str(self.ogg), "ogg", 10)
        self.assertEqual(d, 2.0)
        self.assertIsNotNone(p)

    def test_8_bit_wav_falls_back_to_ffmpeg(self):
        write_wav(self.dir / "e.wav", [128] * 800, width=1)
        make_tool(self.bin, "ffmpeg", FFMPEG_PCM)
        d, p = bm.media_info(str(self.dir / "e.wav"), "wav", 10)
        self.assertEqual(d, 0.1)  # the header's duration
        self.assertIsNotNone(p)

    def test_hanging_and_failing_tools_mean_null_in_time(self):
        make_tool(self.bin, "ffprobe", "time.sleep(30)")
        make_tool(self.bin, "ffmpeg", "sys.stdout.buffer.write(b'\\x00\\x10' * 100); sys.stdout.flush(); time.sleep(30)")
        started = time.monotonic()
        self.assertEqual(bm.media_info(str(self.ogg), "ogg", 1.0), (None, None))
        self.assertLess(time.monotonic() - started, 5)
        make_tool(self.bin, "ffprobe", "print('12'); sys.exit(1)")
        make_tool(self.bin, "ffmpeg", "sys.exit(3)")
        self.assertEqual(bm.media_info(str(self.ogg), "ogg", 5), (None, None))
        make_tool(self.bin, "ffprobe", "print('rm -rf /')")
        self.assertIsNone(bm.ffprobe_duration(str(self.ogg), 5))
        make_tool(self.bin, "ffprobe", "print('99999999')")  # more than six hours: not a duration
        self.assertEqual(bm.media_info(str(self.ogg), "ogg", 5)[0], None)

    def test_only_ffprobe_and_ffmpeg_can_ever_be_started(self):
        make_tool(self.bin, "rm", "sys.exit(0)")
        for name in ("rm", "sh", "ffmpeg.exe;rm", "", "/usr/bin/ffmpeg"):
            with self.assertRaises(ValueError):
                bm.media_program(name)
        started = []
        orig = subprocess.Popen

        class Spy(orig):
            def __init__(self, argv, *a, **kw):
                started.append((argv, kw.get("shell")))
                super().__init__(argv, *a, **kw)
        bm.subprocess.Popen = Spy
        try:
            make_tool(self.bin, "ffprobe", FFPROBE_DUR)
            make_tool(self.bin, "ffmpeg", FFMPEG_PCM)
            bm.media_info(str(self.ogg), "ogg", 10)
        finally:
            bm.subprocess.Popen = orig
        self.assertEqual([os.path.basename(a[0]) for a, _ in started], ["ffprobe", "ffmpeg"])
        self.assertTrue(all(shell is False for _, shell in started))
        self.assertTrue(all(a.count("file:" + str(self.ogg)) == 1 for a, _ in started))


class Reading(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.proj = Path(os.path.realpath(tmp.name)) / "S01E01"
        self.proj.mkdir()
        self.old_path = os.environ.get("PATH", "")
        os.environ["PATH"] = str(self.proj / "no-bin")
        self.addCleanup(os.environ.__setitem__, "PATH", self.old_path)
        write_wav(self.proj / "mix.wav", [1000, -1000] * 4000)
        # Bytes, not write_text: on Windows that writes \r\n and the size below is one more (fyre, PR 43).
        (self.proj / "script.md").write_bytes(b"# S01E01\n")
        (self.proj / "cues.json").write_text(json.dumps(Timeline.GOOD))

    def read(self, *entries):
        es = [e if isinstance(e, dict) else {"path": e} for e in entries]
        for e in es:
            e.setdefault("label", None)
            e.setdefault("timeline", None)
        return bm.read_review_files(es, str(self.proj), timeout=5)

    def code(self, *entries):
        try:
            self.read(*entries)
        except bm.PathRefused as exc:
            return exc.code, exc.path, exc.why
        return None

    def test_mixed_text_and_audio(self):
        files, total, sources = self.read("script.md", {"path": "mix.wav", "label": "the mix", "timeline": "cues.json"})
        t, a = files
        self.assertEqual(t["kind"], "text")
        raw = (self.proj / "mix.wav").read_bytes()
        self.assertEqual({k: a[k] for k in a if k not in ("peaks", "timeline")}, {
            "kind": "audio", "path": "mix.wav", "label": "the mix", "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw), "format": "wav", "duration": 1.0})
        self.assertNotIn("text", a)
        self.assertEqual(a["peaks"]["n"], 2000)
        self.assertEqual([c["start"] for c in a["timeline"]], [21.0, 361.2])
        self.assertEqual(sources, {1: (str(self.proj / "mix.wav"), "mix.wav", a["sha256"], len(raw))})
        self.assertEqual(total, len(raw) + len("# S01E01\n"))

    def test_other_formats_without_tools(self):
        for fmt, head in FAKES.items():
            (self.proj / ("x." + fmt)).write_bytes(head)
            files, _, _ = self.read("x." + fmt)
            self.assertEqual((files[0]["format"], files[0]["duration"], files[0]["peaks"]), (fmt, None, None))

    def test_refusals(self):
        (self.proj / "fake.mp3").write_bytes(b"<html>not audio</html>")
        self.assertEqual(self.code("fake.mp3")[:2], ("not_audio", "fake.mp3"))
        self.assertIn("does not begin as a .mp3 file does", self.code("fake.mp3")[2])
        for i in range(5):
            write_wav(self.proj / ("w%d.wav" % i), [0] * 10)
        c = self.code(*["w%d.wav" % i for i in range(5)])
        self.assertEqual(c[:2], ("too_many", "w4.wav"))
        self.assertIn("at most 4", c[2])
        self.assertIsNone(self.code(*["w%d.wav" % i for i in range(4)] + ["script.md"]))
        self.assertEqual(self.code("mix.wav", "mix.wav")[:2], ("duplicate", "mix.wav"))
        self.assertEqual(self.code("../x.wav")[:2], ("outside_folder", "../x.wav"))
        self.assertEqual(self.code({"path": "script.md", "timeline": "cues.json"})[:2], ("bad_timeline", "script.md"))
        self.assertEqual(self.code({"path": "mix.wav", "timeline": "../cues.json"})[:2],
                         ("outside_folder", "../cues.json"))
        (self.proj / "bad.json").write_text('[{"start": 5, "end": 1, "kind": "sfx", "text": ""}]')
        c = self.code({"path": "mix.wav", "timeline": "bad.json"})
        self.assertEqual(c[:2], ("bad_timeline", "bad.json"))
        self.assertIn("cue 1: start must be at least 0 and less than end", c[2])
        (self.proj / "big.json").write_text("[" + " " * bm.TIMELINE_BYTES + "]")
        self.assertEqual(self.code({"path": "mix.wav", "timeline": "big.json"})[:2], ("too_large", "big.json"))

    def test_size_limits(self):
        orig = (bm.AUDIO_FILE_BYTES, bm.AUDIO_TOTAL_BYTES)
        self.addCleanup(lambda: (setattr(bm, "AUDIO_FILE_BYTES", orig[0]), setattr(bm, "AUDIO_TOTAL_BYTES", orig[1])))
        size = (self.proj / "mix.wav").stat().st_size
        bm.AUDIO_FILE_BYTES = size - 1
        c = self.code("mix.wav")
        self.assertEqual(c[:2], ("too_large", "mix.wav"))
        self.assertIn("256 MiB", c[2])
        bm.AUDIO_FILE_BYTES = size
        self.assertIsNone(self.code("mix.wav"))
        shutil.copy(str(self.proj / "mix.wav"), str(self.proj / "mix2.wav"))
        bm.AUDIO_TOTAL_BYTES = 2 * size - 1
        c = self.code("mix.wav", "mix2.wav")
        self.assertEqual(c[:2], ("too_large", "mix2.wav"))
        self.assertIn("512 MiB", c[2])

    def test_windows_paths_still_hold(self):
        folder = "E:\\src\\veoj\\Lattice-Studio\\shows\\sparks_and_shrapnel\\S01E01"
        self.assertEqual(bm.place("mix.wav", folder, ntpath, ntpath.normpath)[1], "mix.wav")
        self.assertEqual(bm.place("e:\\SRC\\veoj\\lattice-studio\\shows\\sparks_and_shrapnel\\s01e01\\takes\\a.wav",
                                  folder, ntpath, ntpath.normpath)[1], "takes/a.wav")
        for bad in ("C:\\src\\mix.wav", "..\\S01E02\\mix.wav", "\\\\?\\E:\\src\\mix.wav", "mix.wav:x"):
            with self.assertRaises(bm.PathRefused):
                bm.place(bad, folder, ntpath, ntpath.normpath)


# --------------------------------------------------------------------------- the result text

CUES = [{"id": "c%d" % i, "start": 180.0 + i * 3, "end": 182.0 + i * 3, "kind": "line", "who": "Marv",
         "text": "Line number %d." % i} for i in range(10)]
CUES += [{"start": 21.0, "end": 25.1, "kind": "sfx", "text": "THEME STING: brass, gears, one enormous anvil hit."},
         {"id": "1289311686b586e5", "start": 361.2, "end": 364.9, "kind": "line", "who": "Gimbolt",
          "text": "It is a very good drawing of a sword, Marv."}]
CUES.sort(key=lambda c: c["start"])
GIM = [i for i, c in enumerate(CUES) if c.get("who") == "Gimbolt"][0]
EDITS = [
    {"kind": "fade_out", "start": 843.0, "end": 860.0, "text": None},
    {"kind": "rerender", "cue": {"index": GIM, "id": "1289311686b586e5", "who": "Gimbolt",
                                 "text": "It is a very good drawing of a sword, Marv."},
     "start": 361.2, "end": 364.9, "text": "more weary. He has seen this sword before."},
    {"kind": "cut", "start": 21.0, "end": 25.1, "text": "Trim the sting, it runs long"},
    {"kind": "note", "start": 185.0, "end": 215.0, "text": "The tangent repeats itself"},
    {"kind": "line_note", "cue": GIM, "text": "Lovely."},
]


def audio_verdict(v="changes", edits=EDITS, text_edit=False):
    files = [{"path": "mix.wav", "kind": "audio", "edits": edits, "timeline": CUES},
             {"path": "master.ogg", "kind": "audio", "edits": [], "timeline": None},
             {"path": "script.md", "kind": "text", "sha256": "a" * 64, "edited": text_edit}]
    if text_edit:
        files[2].update(text="a\n", edited_text="b\n")
    return {"state": "answered", "title": "S01E01 mix", "verdict": v, "note": "Good.", "comments": [], "files": files}


class AudioResult(unittest.TestCase):
    def build(self, ans, limit=bm.RESULT_MAX):
        v = bm.parse_verdict(ans)
        self.assertIsNotNone(v)
        return bm.build_result(RID, v, lambda p: "a" * 64, limit)

    def test_edit_list(self):
        t = self.build(audio_verdict())
        want = "\n".join([
            "His edit list for mix.wav (5), in order of time:",
            "1. 0:21.0 to 0:25.1 (4.1 s) CUT: Trim the sting, it runs long",
            "   covers: [sfx] THEME STING: brass, gears, one enormous anvil hit.",
            "2. 3:05.0 to 3:35.0 (30.0 s) NOTE: The tangent repeats itself",
            # c1 ends at 3:05.0 exactly, so it does not overlap; c2 to c9 do: six named, 2 more
            '   covers: line "Line number 2." (Marv, id c2); line "Line number 3." (Marv, id c3); '
            'line "Line number 4." (Marv, id c4); line "Line number 5." (Marv, id c5); '
            'line "Line number 6." (Marv, id c6); line "Line number 7." (Marv, id c7); 2 more',
            "3. line at 6:01.2 (Gimbolt, id 1289311686b586e5) RE-RENDER: more weary. He has seen this sword before.",
            '   the line: "It is a very good drawing of a sword, Marv."',
            "4. line at 6:01.2 (Gimbolt, id 1289311686b586e5) NOTE ON THE LINE: Lovely.",
            '   the line: "It is a very good drawing of a sword, Marv."',
            "5. 14:03.0 to 14:20.0 (17.0 s) FADE OUT",
            "master.ogg: no edits.",
            "script.md: not edited.",
            "Edit list as JSON: "])
        self.assertIn(want, t)
        js = json.loads(t.split("Edit list as JSON: ", 1)[1].split("\n", 1)[0])
        self.assertEqual(js["mix.wav"][0], {"kind": "cut", "start": 21.0, "end": 25.1, "cue": None,
                                            "text": "Trim the sting, it runs long"})
        self.assertEqual(js["mix.wav"][2]["cue"], "1289311686b586e5")
        self.assertEqual(list(js), ["mix.wav"])
        self.assertTrue(t.endswith(
            "What to do: Apply his edit list in your own pipeline and render a new version. He heard the cuts and "
            "fades as a preview in his browser only: nothing has been rendered or changed. He asked for the re-renders "
            'himself, on the Bridge. Then address his note and comments, and submit the new version with revises="%s".'
            % RID))

    def test_what_to_do_for_each_verdict(self):
        t = self.build(audio_verdict("approved", edits=EDITS[:1]))
        # "Approve as it is": the marks are for the record, and no new version is asked for.
        self.assertTrue(t.endswith("What to do: He approved the audio as it is. His marks on it are listed for the "
                                   "record: do not render a new version for them unless he asks. Carry on."), t[-300:])
        self.assertNotIn("revises=", t.split("What to do:")[1])
        t = self.build(audio_verdict("approved", edits=EDITS[:1], text_edit=True))
        self.assertIn("What to do: Apply his edits to your files exactly (review_file returns his full text of a "
                      "file). He approved the audio as it is.", t)
        t = self.build(audio_verdict("rejected", text_edit=True))
        self.assertTrue(t.endswith(
            "What to do: Apply his edits to your files exactly (review_file returns his full text of a file). He heard "
            "the cuts and fades as a preview in his browser only: nothing has been rendered or changed. Joe rejected "
            "this. Tell him in the conversation what you will do next, and do not submit it again unless he asks; if "
            'he does, pass revises="%s".' % RID))
        t = self.build(audio_verdict("rejected", edits=[]))
        self.assertTrue(t.endswith("What to do: Joe rejected this. Tell him in the conversation what you will do next, "
                                   'and do not submit it again unless he asks; if he does, pass revises="%s".' % RID))
        t = self.build(audio_verdict("approved", edits=[]))
        self.assertTrue(t.endswith("What to do: Nothing to apply. Carry on."))
        self.assertNotIn("Edit list as JSON", t)
        t = self.build(audio_verdict("changes", edits=EDITS[:1], text_edit=True))
        self.assertIn("What to do: Apply his edits to your files exactly (review_file returns his full text of a "
                      "file). Apply his edit list in your own pipeline", t)
        self.assertIn("script.md: he changed this file. Unified diff", t)

    def test_clock(self):
        for t, want in ((0, "0:00.0"), (21.04, "0:21.0"), (59.96, "1:00.0"), (3599.9, "59:59.9"), (3723.45, "1:02:03.5")):
            self.assertEqual(bm.clock(t), want)

    def test_cap_keeps_every_first_line(self):
        many = [{"kind": "note", "start": float(i), "end": i + 0.5, "text": "n%d " % i + "x" * 250} for i in range(200)]
        cues = [{"start": float(i), "end": i + 1.0, "kind": "line", "who": "W", "id": "c%d" % i, "text": "y" * 2000}
                for i in range(200)]
        ans = audio_verdict(edits=many)
        ans["files"][0]["timeline"] = cues
        t = self.build(ans)
        self.assertLessEqual(len(t), bm.RESULT_MAX)
        for i in range(200):
            self.assertIn("\n%d. 0:" % (i + 1) if i < 60 else "\n%d. " % (i + 1), t)
        self.assertNotIn("covers:", t)
        self.assertIn("(To fit, these were left out: the cues each edit covers", t)
        self.assertTrue(t.rstrip().endswith('revises="%s".' % RID))

    def test_malformed_audio_answers(self):
        for e in ({"kind": "explode", "start": 1, "end": 2}, {"kind": "cut", "start": 2, "end": 1},
                  {"kind": "cut", "start": "1", "end": 2}, {"kind": "note", "start": 1, "end": 2, "text": 5},
                  {"kind": "rerender", "cue": "zero", "text": "x"}, {"kind": "rerender", "cue": 99, "text": "x"}, "x"):
            self.assertIsNone(bm.parse_verdict(audio_verdict(edits=[e])), e)
        bad_tl = audio_verdict(edits=[{"kind": "cut", "start": 1, "end": 2}])
        bad_tl["files"][0]["timeline"] = "nonsense"
        self.assertIsNotNone(bm.parse_verdict(bad_tl))  # a bad timeline only loses the covers lines


# --------------------------------------------------------------------------- over stdio

class Stdio(Base):
    def setUp(self):
        super().setUp()
        self.proj = Path(os.path.realpath(str(self.dir))) / "S01E01"
        self.proj.mkdir()
        write_wav(self.proj / "mix.wav", [3000, -3000] * 300000)  # 1.2 MB, 75 s
        (self.proj / "script.md").write_text("# S01E01\nMARV: Hello.\n")
        (self.proj / "cues.json").write_text(json.dumps([{"id": "c1", "start": 1.0, "end": 2.5, "kind": "line",
                                                           "who": "Marv", "text": "Hello."}]))
        self.mix = (self.proj / "mix.wav").read_bytes()
        self.posted, self.puts, self.polls = [], [], []
        self.put_replies = []

    def go(self, **kw):
        env = dict(kw.pop("env_extra", {}), CLAUDE_PROJECT_DIR=str(self.proj), PATH=str(self.proj / "no-bin"))
        return self.start(env_extra=env, **kw)

    def route(self, polls, need=(1,), post=None):
        it = iter(polls)

        def respond(method, path, body):
            if method == "POST" and path == "/hooks/review":
                b = json.loads(body)
                self.posted.append(b)
                if post:
                    return post(b)
                return {"state": "uploading" if need else "pending", "id": b["id"], "version": 1, "need": list(need)}
            if method == "PUT":
                self.puts.append((path, body))
                if self.put_replies:
                    return self.put_replies.pop(0)
                return {"ok": True, "need": []}
            if method == "GET" and path.startswith("/hooks/review/"):
                self.polls.append(path)
                return next(it, Reply(200, {"state": "pending"}, delay=0.2))
            return None
        self.hub.responder = respond

    ARGS = {"title": "S01E01 mix", "ask": "Does the middle drag?",
            "files": [{"path": "script.md"}, {"path": "mix.wav", "label": "the mix", "timeline": "cues.json"}]}

    def test_submit_upload_and_verdict(self):
        ans = audio_verdict(edits=[{"kind": "cut", "start": 1.0, "end": 2.0, "text": "tighten"}])
        ans["files"][0]["timeline"] = [{"id": "c1", "start": 1.0, "end": 2.5, "kind": "line", "who": "Marv",
                                        "text": "Hello."}]
        self.route([ans])
        c = self.go()
        text, err = c.text(c.call("submit_for_review", self.ARGS, meta={"progressToken": 4}), timeout=20)
        self.assertFalse(err, text)
        b = self.posted[0]
        t, a = b["files"]
        self.assertEqual(t["kind"], "text")
        self.assertEqual({k: a[k] for k in a if k != "peaks"}, {
            "kind": "audio", "path": "mix.wav", "label": "the mix", "sha256": hashlib.sha256(self.mix).hexdigest(),
            "bytes": len(self.mix), "format": "wav", "duration": 75.0,
            "timeline": [{"start": 1.0, "end": 2.5, "kind": "line", "text": "Hello.", "who": "Marv", "id": "c1"}]})
        self.assertEqual(set(a["peaks"]["max"]), {bm._scale(3000)})
        (path, body), = self.puts
        self.assertEqual(path, "/hooks/review/%s/files/1/content" % b["id"])
        self.assertEqual(body, self.mix)
        put = [h for m, p, h, _ in self.hub.received if m == "PUT"][0]
        self.assertEqual((put["Content-Length"], put["Content-Type"], put["X-Bridge-Sha256"], put["Authorization"]),
                         (str(len(self.mix)), "application/octet-stream", a["sha256"], "Bearer tok-MCP-SECRET-5150"))
        self.assertIn("His edit list for mix.wav (1), in order of time:\n1. 0:01.0 to 0:02.0 (1.0 s) CUT: tighten\n"
                      '   covers: line "Hello." (Marv, id c1)', text)
        log = self.logtext()
        self.assertIn("audio wav 75.0s", log)
        self.assertIn("1 audio edits", log)

    def test_bytes_already_held_are_not_sent(self):
        self.route([audio_verdict("approved", edits=[])], need=())
        c = self.go()
        self.assertTrue(c.text(c.call("submit_for_review", self.ARGS))[0].endswith("Nothing to apply. Carry on."))
        self.assertEqual(self.puts, [])
        # The log says so, sizes only, so a run on a host can show that nothing was sent again.
        self.assertRegex(self.logtext(), r"submit_for_review review [0-9a-f]{8}, audio: 0 to upload \(0 bytes\), 1 already held\n")

    def test_an_upload_is_noted_in_the_log(self):
        self.route([audio_verdict("approved", edits=[])])
        c = self.go()
        c.text(c.call("submit_for_review", self.ARGS))
        self.assertEqual(len(self.puts), 1)
        self.assertRegex(self.logtext(), r"audio: 1 to upload \(\d+ bytes\), 0 already held\n")

    def test_retries_then_success(self):
        self.put_replies = [Reply(500, b""), Reply(400, {"error": "mismatch"})]
        self.route([audio_verdict("approved", edits=[])])
        c = self.go()
        self.assertTrue(c.text(c.call("submit_for_review", self.ARGS), timeout=20)[0].endswith("Carry on."))
        self.assertEqual(len(self.puts), 3)
        self.assertEqual(self.hub.gone, [])

    def test_retries_exhausted_posts_gone(self):
        self.put_replies = [Reply(503, b"")] * 3
        self.route([])
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", self.ARGS), timeout=20)
        self.assertEqual(text, bm.AUDIO_NOT_SENT % "HTTP 503")
        self.assertEqual(len(self.puts), 3)
        self.assertEqual(self.hub.gone, ["/hooks/review/%s/gone" % self.posted[0]["id"]])
        self.assertEqual([p for p in self.polls], [])  # the wait never began

    def test_store_full_and_too_large(self):
        self.put_replies = [Reply(507, {"error": "store_full"})]
        self.route([])
        c = self.go()
        self.assertEqual(c.text(c.call("submit_for_review", self.ARGS))[0], bm.AUDIO_STORE_FULL)
        self.assertEqual(len(self.puts), 1)
        self.assertEqual(len(self.hub.gone), 1)
        self.put_replies = [Reply(413, b"")]
        self.assertIn("(too_large", c.text(c.call("submit_for_review", self.ARGS))[0])
        self.hub.responder = None
        self.hub.script = [Reply(507, {"error": "store_full"})]
        self.assertEqual(c.text(c.call("submit_for_review", self.ARGS))[0], bm.AUDIO_STORE_FULL)

    def test_hostile_need(self):
        for need in ((0,), (7,), ("1",)):
            self.posted.clear()
            self.route([], post=lambda b, n=need: {"state": "uploading", "id": b["id"], "version": 1, "need": list(n)})
            c = self.go(extra=["--give-up", "1"])
            self.assertEqual(c.text(c.call("submit_for_review", self.ARGS), timeout=15)[0], bm.REVIEW_UNREACHABLE)
            c.close()
        self.assertEqual(self.puts, [])

    def test_progress_while_uploading(self):
        self.put_replies = [Reply(200, {"ok": True, "need": []}, delay=1.5)]
        self.route([audio_verdict("approved", edits=[])])
        c = self.go()
        seen = []
        c.text(c.call("submit_for_review", self.ARGS, meta={"progressToken": "up"}), keep=seen, timeout=20)
        msgs = [m["params"]["message"] for m in seen if m.get("method") == "notifications/progress"]
        self.assertTrue(any(m.startswith("Sending audio to the Bridge") for m in msgs), msgs)

    def test_cancel_while_uploading_posts_gone(self):
        self.put_replies = [Reply(200, {"ok": True, "need": []}, delay=3)]
        self.route([])
        c = self.go()
        rid = c.call("submit_for_review", self.ARGS)
        deadline = time.monotonic() + 10
        while not self.posted and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.5)
        c.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": rid}})
        time.sleep(1.0)
        seen = []
        c.reply(c.request("ping"), keep=seen)
        self.assertFalse([m for m in seen if m.get("id") == rid])
        self.assertEqual(self.hub.gone, ["/hooks/review/%s/gone" % self.posted[0]["id"]])

    def test_refusals_over_stdio(self):
        (self.proj / "fake.flac").write_bytes(b"ID3 not flac")
        c = self.go()
        text, err = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "fake.flac"}])))
        self.assertTrue(err)
        self.assertEqual(text, 'Nothing was submitted for review: "fake.flac" does not begin as a .flac file does, so '
                               'it is not that kind of audio (not_audio). Fix that and call submit_for_review again.')
        (self.proj / "bad.json").write_text("[]x")
        text, err = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "mix.wav", "timeline": "bad.json"}])))
        self.assertTrue(err)
        self.assertIn('"bad.json" is not a timeline the Bridge can read: it is not valid JSON', text)
        self.assertIn("(bad_timeline)", text)
        text, err = c.text(c.call("submit_for_review", dict(self.ARGS, files=[{"path": "mix.wav", "timeline": 3}])))
        self.assertTrue(err)
        self.assertEqual(self.hub.received, [])

    def test_review_file_on_audio(self):
        c = self.go()
        self.assertEqual(c.text(c.call("review_file", {"review": RID, "path": "mix.wav"}))[0], bm.AUDIO_TEXT % "mix.wav")
        self.assertEqual(self.hub.received, [])

    def test_ping_answered_while_hashing(self):
        self.route([audio_verdict("approved", edits=[])])
        c = self.go()
        rid = c.call("submit_for_review", self.ARGS)
        started = time.monotonic()
        c.reply(c.request("ping"))
        self.assertLess(time.monotonic() - started, 1.0)
        c.text(rid, timeout=20)

    def test_secrets_never_reach_the_log_or_stderr(self):
        (self.proj / "cues.json").write_text(json.dumps([{"id": "c1", "start": 1.0, "end": 2.5, "kind": "line",
                                                           "who": SECRET, "text": SECRET}]))
        edits = [{"kind": "note", "start": 1.0, "end": 2.0, "text": SECRET},
                 {"kind": "rerender", "cue": {"id": "c1", "who": SECRET, "text": SECRET}, "start": 1.0, "text": SECRET}]
        ans = audio_verdict(edits=edits)
        ans["files"][0]["timeline"] = [{"start": 1.0, "end": 2.5, "kind": "line", "who": SECRET, "text": SECRET}]
        ans["note"] = SECRET
        self.route([ans])
        c = self.go()
        text, _ = c.text(c.call("submit_for_review", dict(self.ARGS, title=SECRET, ask=SECRET)), timeout=20)
        self.assertIn(SECRET, text)
        took, err = c.close()
        self.assertEqual(err, b"")
        self.assertNotIn("MAGENTA", self.logtext())
        self.assertNotIn(SECRET, json.dumps([h for _, _, h, _ in self.hub.received]))


if __name__ == "__main__":
    unittest.main()
