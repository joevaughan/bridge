// 13.1 configuration: launch and steer.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigError, parseConfig } from "./config";
import { configSummary } from "./doctor";

const base = { url: "wss://b.example", host: "pyra" };
const cfg = (o: Record<string, unknown>) => parseConfig(JSON.stringify({ ...base, ...o }));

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
    launch: { roots: ["/srv/src", "~/work"], modes: ["default", "plan"], max: 3, claude: "~/.local/bin/claude" },
    steer: { modes: ["plan", "default", "plan"] },
  });
  assert.equal(c.allow.launch, true);
  assert.deepEqual(c.launch!.roots, [path.resolve("/srv/src"), path.join(os.homedir(), "work")]);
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
  no({ launch: { roots: ["src"] } }, /launch\.roots\[0\] \("src"\) is not absolute/);
  no({ launch: { roots: [1] } }, /launch\.roots\[0\] must be a folder path/);
  no({ launch: { modes: ["bypassPermissions"] } }, /never allowed from the Bridge: it lets Claude Code act without asking anyone/);
  no({ steer: { modes: ["dontAsk"] } }, /"dontAsk" is never allowed/);
  no({ launch: { modes: ["manual"] } }, /"manual" is not a mode the Bridge can use \(allowed: default, acceptEdits, plan, auto\)/);
  no({ launch: { modes: [] } }, /non-empty list of modes/);
  no({ launch: { max: 0 } }, /launch\.max must be a whole number from 1 to 64/);
  no({ launch: { max: 2.5 } }, /launch\.max/);
  no({ launch: { claude: "bin/claude" } }, /name looked up on PATH or an absolute path/);
  no({ launch: { claude: "claude;rm" } }, /no control characters or ;/);
});
