// 13.1 configuration: launch and steer.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { checkClaude, checkRoot, ConfigError, parseConfig } from "./config";
import { configSummary } from "./doctor";

const base = { url: "wss://b.example", host: "pyra" };
const cfg = (o: Record<string, unknown>) => parseConfig(JSON.stringify({ ...base, ...o }));
// The real parser follows process.platform: roots must suit the OS the tests run on.
const WIN = process.platform === "win32";
const SRC = WIN ? "E:\\srv\\src" : "/srv/src";

test("13.1: launch and steer default to off; defaults for the rest", () => {
  const c = cfg({});
  assert.equal(c.allow.launch ?? false, false);
  assert.equal(c.allow.steer ?? false, false);
  assert.deepEqual(c.launch, { roots: ["/"], modes: ["default", "acceptEdits", "plan", "auto"], max: 8, claude: "claude" });
  assert.deepEqual(c.steer, { modes: ["default", "acceptEdits", "plan", "auto"] });
  assert.equal(configSummary(c), "host pyra, wss://b.example; launch off, steer off");
});

test("13.1: a full config", () => {
  const c = cfg({
    allow: { transcripts: true, terminals: true, keys: true, launch: true, steer: true },
    launch: { roots: [SRC, "~/work"], modes: ["default", "plan"], max: 3, claude: "~/.local/bin/claude" },
    steer: { modes: ["plan", "default", "plan"] },
  });
  assert.equal(c.allow.launch, true);
  assert.deepEqual(c.launch!.roots, [path.resolve(SRC), path.join(os.homedir(), "work")]);
  assert.equal(c.launch!.claude, path.join(os.homedir(), ".local/bin/claude"));
  assert.deepEqual(c.steer!.modes, ["plan", "default"]);
  assert.equal(configSummary(c), "host pyra, wss://b.example; launch on, steer on");
});

test("13.1: clear errors for unknown keys, wrong types, relative roots, modes", () => {
  const no = (o: Record<string, unknown>, re: RegExp) => assert.throws(() => cfg(o), (e: unknown) => e instanceof ConfigError && re.test(e.message), JSON.stringify(o));
  no({ allow: { launch: "yes" } }, /allow\.launch must be true or false/);
  no({ allow: { lanch: true } }, /unknown allow key "lanch"/);
  no({ launch: { root: ["/"] } }, /unknown launch key "root"/);
  no({ steer: { mode: ["plan"] } }, /unknown steer key "mode"/);
  no({ launch: [] }, /launch must be an object/);
  no({ launch: { roots: [] } }, /non-empty list/);
  no({ launch: { roots: ["src"] } }, WIN ? /launch\.roots\[0\] \("src"\) must be a drive path/ : /launch\.roots\[0\] \("src"\) is not absolute/);
  no({ launch: { roots: [1] } }, /launch\.roots\[0\] must be a folder path/);
  no({ launch: { modes: ["bypassPermissions"] } }, /never allowed from the Bridge: it lets Claude Code act without asking anyone/);
  no({ steer: { modes: ["dontAsk"] } }, /"dontAsk" is never allowed/);
  no({ launch: { modes: ["manual"] } }, /"manual" is not a mode the Bridge can use \(allowed: default, acceptEdits, plan, auto\)/);
  no({ launch: { modes: [] } }, /non-empty list of modes/);
  no({ launch: { max: 0 } }, /launch\.max must be a whole number from 1 to 64/);
  no({ launch: { max: 2.5 } }, /launch\.max/);
  no({ launch: { claude: "bin/claude" } }, WIN ? /name looked up on PATH or a drive path/ : /name looked up on PATH or an absolute path/);
  no({ launch: { claude: "claude;rm" } }, /no control characters or ;/);
});

test("13.1: the root and claude rules are pure functions of (value, platform): every platform checked on every OS", () => {
  const bad = (f: () => unknown, re: RegExp) => assert.throws(f, (e: unknown) => e instanceof ConfigError && re.test(e.message));
  for (const pf of ["linux", "darwin"]) {
    assert.equal(checkRoot("/srv/src", 0, pf), "/srv/src");
    assert.equal(checkRoot("/srv/a/../b/", 1, pf), "/srv/b");
    bad(() => checkRoot("src", 0, pf), /launch\.roots\[0\] \("src"\) is not absolute/);
    bad(() => checkRoot("E:\\src", 2, pf), /launch\.roots\[2\] \("E:\\\\src"\) is not absolute/);
    bad(() => checkRoot("", 0, pf), /must be a folder path/);
    bad(() => checkRoot(1, 0, pf), /must be a folder path/);
    bad(() => checkRoot("/a\0b", 0, pf), /must be a folder path/);
    assert.equal(checkClaude("claude", pf), "claude");
    assert.equal(checkClaude("/opt/my tools/claude", pf), "/opt/my tools/claude");
    bad(() => checkClaude("bin/claude", pf), /name looked up on PATH or an absolute path/);
    bad(() => checkClaude("claude;rm", pf), /no control characters or ;/);
  }
  assert.equal(checkRoot("E:\\src", 0, "win32"), "E:\\src");
  assert.equal(checkRoot("c:/work/", 0, "win32"), "c:\\work");
  for (const r of ["\\\\server\\share", "//server/share", "\\\\?\\C:\\src", "/srv/src", "src", "C:src"]) bad(() => checkRoot(r, 0, "win32"), /must be a drive path such as E:\\src \(UNC paths are not allowed\)/);
  assert.equal(checkClaude("claude", "win32"), "claude");
  assert.equal(checkClaude("C:\\Users\\me\\.local\\bin\\claude.exe", "win32"), "C:\\Users\\me\\.local\\bin\\claude.exe");
  for (const b of ["bin\\claude.exe", "/usr/bin/claude", "\\\\server\\claude.exe"]) bad(() => checkClaude(b, "win32"), /name looked up on PATH or a drive path/);
  // ~ follows the home folder, which is always in this OS's own form: checked for the native platform only.
  assert.equal(checkRoot("~/work", 0, process.platform), path.join(os.homedir(), "work"));
});
