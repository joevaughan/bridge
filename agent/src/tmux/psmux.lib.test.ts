// Section 21's pure rules, fed with the values the fyre runs reported
// (docs/SPIKE-fyre-psmux.md, spikes/fyre-psmux/report-multi-fyre.md).
// No tmux, no psmux: runs on Windows and on Node 22/24 (library subset).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSessionSettings, ConfigError } from "../config";
import {
  commandName,
  folderAllowed,
  hexWords,
  isClaudeCommand,
  isToken,
  MAX_KEYS_BYTES,
  namespaceOf,
  noColorIn,
  paneTarget,
  parseFlavour,
  parsePsmuxSocket,
  pasteChunks,
  psmuxSupported,
  sameFolder,
  SESSION_NAME_RE,
  sessionTarget,
  startLineMatches,
  windowsPathAllowed,
} from "./psmux";
import { checkTargets, tmuxEnv } from "./runner";
import { findExecutable } from "./sessions";

test("psmux: flavour from -V (fyre's output and real tmux's)", () => {
  assert.deepEqual(parseFlavour("tmux 3.4.0\npsmux 3.4.0 (20aa1d7 2026-10-13)\n"), { flavour: "psmux", version: "3.4.0" });
  assert.deepEqual(parseFlavour("tmux 3.4.0\r\npsmux 3.4.0 (20aa1d7 2026-10-13)\r\n"), { flavour: "psmux", version: "3.4.0" });
  assert.deepEqual(parseFlavour("psmux 3.5.1"), { flavour: "psmux", version: "3.5.1" });
  assert.deepEqual(parseFlavour("psmux dev"), { flavour: "psmux", version: null });
  assert.deepEqual(parseFlavour("tmux 3.4\n"), { flavour: "tmux", version: "3.4" });
  assert.deepEqual(parseFlavour("tmux 3.5a"), { flavour: "tmux", version: "3.5a" });
  assert.deepEqual(parseFlavour("something else"), { flavour: "tmux", version: null });
  assert.deepEqual(parseFlavour(""), { flavour: "tmux", version: null });
  for (const [v, ok] of [["3.4.0", true], ["3.4", true], ["3.4.1", true], ["3.10.0", true], ["4.0.0", true], ["3.3.9", false], ["2.9", false], [null, false], ["3.4.0-rc1", false], ["x", false]] as [string | null, boolean][])
    assert.equal(psmuxSupported(v), ok, String(v));
});

test("psmux: rule 1 targets: only =S:.%N, =S: and =S pass the runner when the flavour is psmux; a bare %N never", () => {
  for (const ok of [
    ["send-keys", "-t", "=m-b:.%1", "-H", "66"],
    ["capture-pane", "-p", "-e", "-t", "=bridge-0000abcd:.%1", ";", "display-message", "-p", "-t", "=bridge-0000abcd:.%1", "#{pane_id}"],
    ["kill-session", "-t", "=m-b"],
    ["set-option", "-t", "=m-b:", "@bridge-launch", "x"],
    ["has-session", "-t", "=project/role+x_y"],
    ["list-sessions", "-F", "#{session_id}"],
  ])
    assert.doesNotThrow(() => checkTargets(ok, "psmux"), ok.join(" "));
  for (const bad of [
    ["send-keys", "-t", "%1", "x"], // M3: reaches the newest session
    ["send-keys", "-t", "$44", "x"],
    ["send-keys", "-t", "$44:", "x"],
    ["send-keys", "-t", "=m-b:%1", "x"], // M5.1: psmux refuses it anyway
    ["send-keys", "-t", "=m-b:0.0", "x"],
    ["send-keys", "-t", "=m-b:@1.%1", "x"],
    ["send-keys", "-t", "m-b:", "x"],
    ["send-keys", "-t", "=m b:", "x"],
    ["send-keys", "-t", "=m.b:", "x"],
    ["send-keys", "-t", "=:.%1", "x"],
    ["send-keys", "-t", "=-x:.%1", "x"],
    ["send-keys", "-t", "=" + "a".repeat(129), "x"],
    ["send-keys", "-t%1", "x"],
    ["send-keys", "-t", "=m-b:.%1;", "x"],
    ["new-session", "-d", "x;"],
  ])
    assert.throws(() => checkTargets(bad, "psmux"), bad.join(" "));
  // The tmux rules are unchanged.
  assert.doesNotThrow(() => checkTargets(["send-keys", "-t", "%1", "x"]));
  assert.throws(() => checkTargets(["send-keys", "-t", "=m-b:.%1", "x"]));
  assert.throws(() => checkTargets(["send-keys", "-t", "%1"], "other" as never));
  assert.equal(paneTarget("m-b", "%1"), "=m-b:.%1");
  assert.equal(sessionTarget("bridge-0000abcd"), "=bridge-0000abcd");
  assert.throws(() => paneTarget("m b", "%1"));
  assert.throws(() => paneTarget("m-b", "1"));
  assert.throws(() => sessionTarget(""));
  for (const n of ["m-a", "bridge-35723e84", "proj/role", "A+b_c", "x".repeat(128)]) assert.ok(SESSION_NAME_RE.test(n), n);
  for (const n of ["", "-x", "_x", "a b", "a.b", "a:b", "a;b", "a$b", "x".repeat(129), "ä"]) assert.ok(!SESSION_NAME_RE.test(n), n);
});

test("psmux: the hook's socket and the namespace (values from fyre)", () => {
  assert.deepEqual(parsePsmuxSocket("/tmp/psmux-39272/bridgeprobe3"), { pid: 39272, ns: "bridgeprobe3" });
  assert.deepEqual(parsePsmuxSocket("/tmp/psmux-23632/bridgeprobe2"), { pid: 23632, ns: "bridgeprobe2" });
  assert.deepEqual(parsePsmuxSocket("/tmp/psmux-38308/default"), { pid: 38308, ns: "default" });
  for (const bad of ["/tmp/tmux-0/default", "/tmp/psmux-0/x", "/tmp/psmux-x/y", "/tmp/psmux-1/", "/tmp/psmux-1/a/b", "C:\\Users\\user\\.psmux/bridgeprobe3", "/tmp/psmux-1/a b", "/tmp/psmux-12345678901/x", 7, null, ""])
    assert.equal(parsePsmuxSocket(bad), null, String(bad));
  assert.equal(namespaceOf(["-L", "bridgeprobe3"]), "bridgeprobe3");
  assert.equal(namespaceOf(["-L", "a", "-f", "/dev/null", "-L", "b"]), "b");
  assert.equal(namespaceOf([]), "default");
  assert.equal(namespaceOf(["-L"]), "default");
});

test("psmux: rule 4 tokens, the start line and the executable's name", () => {
  for (const ok of ["claude", "C:\\Users\\user\\.local\\bin\\claude.exe", "--permission-mode", "acceptEdits", "--session-id", "3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab", "BRIDGE_LABEL=proj/role", "BRIDGE_LAUNCH=x", "/usr/local/bin/claude", "a+b=c:d"])
    assert.ok(isToken(ok), ok);
  for (const bad of ["", "a b", "x;New-Item INJ", "$(x)", "#(y)", "a&b", "%PATH%", "q'uote", 'd"q', "C:\\Program Files\\claude.exe", "tab\t", "ünï", "a|b", "a`b", "x".repeat(1025), 5, null])
    assert.ok(!isToken(bad), String(bad));
  const argv = ["claude", "--permission-mode", "manual", "--session-id", "3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab"];
  assert.ok(startLineMatches("claude --permission-mode manual --session-id 3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab", argv));
  assert.ok(startLineMatches("claude --permission-mode manual --session-id 3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab\r\n", argv));
  assert.ok(!startLineMatches("claude --permission-mode manual --session-id 3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab; x", argv));
  assert.ok(!startLineMatches("pwsh -c claude --permission-mode manual --session-id 3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab", argv));
  assert.ok(!startLineMatches("claude  --permission-mode manual --session-id 3f2a9c1e-5d6b-4a7b-9c1e-1234567890ab", argv));
  assert.ok(!startLineMatches("a b", ["a b"]), "never with a non-token argument");
  assert.equal(commandName("C:\\Users\\user\\.local\\bin\\claude.exe"), "claude");
  assert.equal(commandName("/usr/local/bin/claude"), "claude");
  assert.equal(commandName("CLAUDE.EXE"), "claude");
  assert.ok(isClaudeCommand("claude", "C:\\Users\\user\\.local\\bin\\claude.exe"));
  assert.ok(isClaudeCommand("Claude.exe\n", "claude"));
  assert.ok(!isClaudeCommand("node", "claude"));
  assert.ok(!isClaudeCommand("pwsh", "claude"));
  assert.ok(!isClaudeCommand("claude-wrapper", "claude"));
  assert.ok(!isClaudeCommand("", ""));
});

test("psmux: Windows folders: drive paths only; same folder with case, slashes and a trailing separator ignored", () => {
  for (const ok of ["E:\\src", "e:/src/x", "C:\\Users\\USER~1\\AppData\\Local\\Temp\\bridge-probe\\p2", "C:\\"]) assert.ok(windowsPathAllowed(ok), ok);
  for (const bad of ["\\\\server\\share", "//server/share", "\\\\?\\C:\\", "\\\\.\\C:\\", "/tmp", "src", "C:", "C:src", "E:\\a\0b", 3]) assert.ok(!windowsPathAllowed(bad), String(bad));
  assert.ok(folderAllowed("/tmp/x", "linux") && !folderAllowed("tmp", "linux") && !folderAllowed("/tmp/\0", "linux"));
  assert.ok(folderAllowed("E:\\src", "win32") && !folderAllowed("/tmp", "win32") && !folderAllowed("\\\\server\\share", "win32"));
  assert.ok(sameFolder("C:\\Users\\user\\AppData\\Local\\Temp\\p2", "c:/users/USER/appdata/local/temp/p2\\", "win32"));
  assert.ok(sameFolder("C:\\", "c:\\", "win32"));
  assert.ok(!sameFolder("C:\\Users\\USER~1\\p2", "C:\\Users\\user\\p2", "win32"), "8.3 names are resolved before (realpathSync.native), not here");
  assert.ok(!sameFolder("D:\\src", "C:\\src", "win32"));
  assert.ok(!sameFolder("\\\\server\\share", "\\\\server\\share", "win32"));
  assert.ok(sameFolder("/a/b", "/a/b", "linux") && !sameFolder("/a/B", "/a/b", "linux"));
});

test("psmux: findExecutable on Windows: .exe only, drive paths only, PATH searched", () => {
  const files = new Set(["C:\\Users\\user\\.local\\bin\\claude.exe", "D:\\tools\\claude.cmd", "D:\\tools\\other.exe"]);
  const isFile = (p: string) => files.has(p);
  const env = { PATH: "D:\\tools;relative\\dir;\\\\server\\share;C:\\Users\\user\\.local\\bin" };
  assert.equal(findExecutable("claude", "win32", env, isFile), "C:\\Users\\user\\.local\\bin\\claude.exe");
  assert.equal(findExecutable("claude.exe", "win32", env, isFile), "C:\\Users\\user\\.local\\bin\\claude.exe");
  assert.equal(findExecutable("C:\\Users\\user\\.local\\bin\\claude", "win32", env, isFile), "C:\\Users\\user\\.local\\bin\\claude.exe");
  assert.equal(findExecutable("other", "win32", env, isFile), "D:\\tools\\other.exe");
  assert.equal(findExecutable("claude", "win32", { PATH: "D:\\tools" }, isFile), null, "a .cmd is never used");
  assert.equal(findExecutable("\\\\server\\share\\claude.exe", "win32", env, isFile), null);
  assert.equal(findExecutable("nope", "win32", env, isFile), null);
});

test("psmux: Windows launch settings: drive roots only (UNC refused), launch.claude a name or a drive path", () => {
  const s = parseSessionSettings({ roots: ["E:\\src", "c:/work"], claude: "C:\\Users\\user\\.local\\bin\\claude.exe" }, { modes: ["plan"] }, "win32");
  assert.deepEqual(s.launch.roots, ["E:\\src", "c:\\work"]);
  assert.equal(s.launch.claude, "C:\\Users\\user\\.local\\bin\\claude.exe");
  assert.deepEqual(s.steer.modes, ["plan"]);
  assert.equal(parseSessionSettings({ claude: "claude" }, undefined, "win32").launch.claude, "claude");
  for (const roots of [["\\\\server\\share"], ["//server/share"], ["\\\\?\\C:\\src"], ["/srv"], ["src"]]) assert.throws(() => parseSessionSettings({ roots }, undefined, "win32"), ConfigError, roots[0]);
  assert.throws(() => parseSessionSettings({ claude: "bin\\claude.exe" }, undefined, "win32"), ConfigError);
  assert.throws(() => parseSessionSettings({ claude: "a;b" }, undefined, "win32"), ConfigError);
  assert.throws(() => parseSessionSettings({ modes: ["bypassPermissions"] }, undefined, "win32"), ConfigError);
  // Linux rules unchanged; a non-token claude path is still a valid config on tmux (launching is off only on psmux).
  assert.deepEqual(parseSessionSettings({ roots: ["/srv"], claude: "/opt/my tools/claude" }, undefined, "linux").launch.claude, "/opt/my tools/claude");
  assert.throws(() => parseSessionSettings({ roots: ["E:\\src"] }, undefined, "linux"), ConfigError);
});

test("psmux: rule 3: the paste as send-keys -H pieces: at most 1,000 bytes, never inside a character or a bracket", () => {
  const OPEN = "\x1b[200~";
  const CLOSE = "\x1b[201~";
  const whole = (cs: Buffer[]) => Buffer.concat(cs).toString("utf8");
  // Every piece is valid UTF-8 once its bracket sequences are taken out, and no bracket is split.
  const check = (text: string, max = MAX_KEYS_BYTES) => {
    const cs = pasteChunks(text, max);
    for (const c of cs) {
      assert.ok(c.length <= max && c.length > 0);
      new TextDecoder("utf-8", { fatal: true }).decode(c);
      const s = c.toString("latin1");
      assert.ok(!/\x1b(?!\[20[01]~)/.test(s), "a bracket split across pieces");
    }
    assert.ok(cs[0].toString("latin1").startsWith(OPEN));
    assert.ok(cs[cs.length - 1].toString("latin1").endsWith(CLOSE));
    return cs;
  };
  assert.deepEqual(check("").map((c) => c.toString("latin1")), [OPEN + CLOSE]);
  assert.equal(whole(check("a\r\nb\nc\rd")), OPEN + "a\rb\rc\rd" + CLOSE, "line ends as CR");
  assert.deepEqual(check("a".repeat(988)).map((c) => c.length), [1000], "exactly 1,000 bytes: one piece");
  assert.deepEqual(check("a".repeat(989)).map((c) => c.length), [995, 6], "the closing bracket is never split: a piece of its own");
  assert.deepEqual(check("a".repeat(994)).map((c) => c.length), [1000, 6]);
  assert.deepEqual(check("a".repeat(995)).map((c) => c.length), [1000, 7]);
  // Multi-byte characters at the boundary: 6 + 993 = 999, then € (3 bytes) starts the next piece.
  assert.deepEqual(check("a".repeat(993) + "€").map((c) => c.length), [999, 9]);
  assert.deepEqual(check("a".repeat(992) + "€").map((c) => c.length), [998, 9]);
  assert.deepEqual(check("a".repeat(991) + "€").map((c) => c.length), [1000, 6], "a character that ends exactly at 1,000");
  assert.deepEqual(check("a".repeat(991) + "😀").map((c) => c.length), [997, 10], "4-byte character");
  assert.deepEqual(check("a".repeat(990) + "😀").map((c) => c.length), [1000, 6]);
  for (let i = 0; i < 300; i++) {
    const t = Array.from({ length: 1 + ((i * 37) % 2400) }, (_, k) => ["a", "é", "€", "😀", "\n", " "][(k * 7 + i) % 6]).join("");
    assert.equal(whole(check(t)), OPEN + t.replace(/\n/g, "\r") + CLOSE);
    assert.equal(whole(check(t, 7)), OPEN + t.replace(/\n/g, "\r") + CLOSE, "smallest pieces");
  }
  assert.throws(() => pasteChunks("x", 5));
  assert.deepEqual(hexWords(Buffer.from([0x1b, 0x5b, 0x0d, 0xff])), ["1b", "5b", "0d", "ff"]);
});

test("psmux: doctor's NO_COLOR line reads show-environment -g", () => {
  assert.equal(noColorIn("HOME=C:\\Users\\user\nNO_COLOR=1\nPATH=x"), true);
  assert.equal(noColorIn("NO_COLOR=\r\n"), true);
  assert.equal(noColorIn("-NO_COLOR\nXNO_COLOR=1\nHOME=x"), false);
  assert.equal(noColorIn(""), false);
});

test("psmux: children never inherit TMUX, TMUX_PANE or PSMUX_* (PSMUX_TARGET_SESSION redirects commands)", () => {
  const keep = { ...process.env };
  try {
    Object.assign(process.env, { TMUX: "/tmp/psmux-1/x,1,0", TMUX_PANE: "%1", PSMUX_TARGET_SESSION: "x__y", PSMUX_SESSION: "y", PSMUX_CLAUDE_TEAMMATE_MODE: "tmux", BRIDGE_KEEP: "1" });
    const env = tmuxEnv();
    for (const k of ["TMUX", "TMUX_PANE", "PSMUX_TARGET_SESSION", "PSMUX_SESSION", "PSMUX_CLAUDE_TEAMMATE_MODE"]) assert.equal(env[k], undefined, k);
    assert.equal(env.BRIDGE_KEEP, "1");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});
