import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpDir } from "./testkit";

const AGENT_DIR = path.resolve(__dirname, "..");
const SCRIPT = path.join(AGENT_DIR, "install.sh");
const MAIN = path.join(fs.realpathSync(AGENT_DIR), "dist", "main.js");

function fakeEnv(os: string) {
  const home = tmpDir("bridge-install-home-");
  const bin = path.join(home, "fake bin%dir"); // a space and a % to check quoting
  fs.mkdirSync(bin);
  for (const [name, out] of [
    ["tmux", "tmux 3.4"],
    ["claude", "2.1.3 (Claude Code)"],
  ]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${out}"\n`, { mode: 0o755 });
  }
  const env = {
    HOME: home,
    USER: "joe",
    PATH: `${bin}:/usr/bin:/bin`,
    NODE: process.execPath,
    BRIDGE_AGENT_OS: os,
  };
  return { home, bin: fs.realpathSync(bin), env };
}

function run(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

test("install.sh: bash -n", () => {
  execFileSync("bash", ["-n", SCRIPT]);
});

test("install.sh: Linux dry run prints the systemd user unit and writes nothing", () => {
  const { home, bin, env } = fakeEnv("Linux");
  const before = filesUnder(home);
  const r = run(["install", "--dry-run"], env);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, new RegExp(`would write ${home}/\\.config/systemd/user/bridge-agent\\.service:`));
  const nodeAbs = fs.realpathSync(process.execPath);
  assert.ok(out.includes(`ExecStart="${nodeAbs}" "${MAIN}" run`), out);
  assert.ok(out.includes("Restart=always\n"));
  assert.ok(out.includes("RestartSec=5\n"));
  assert.ok(out.includes("WantedBy=default.target"));
  const pathLine = /^Environment="PATH=(.*)"$/m.exec(out);
  assert.ok(pathLine, "PATH line");
  const dirs = pathLine![1].split(":");
  assert.ok(dirs.includes(path.dirname(nodeAbs)));
  assert.ok(dirs.includes(bin.replace(/%/g, "%%")), "tmux/claude folder, with % doubled for systemd");
  assert.equal(new Set(dirs).size, dirs.length, "no duplicates");
  assert.match(out, /would run: systemctl --user daemon-reload/);
  assert.match(out, /would run: systemctl --user enable bridge-agent\.service/);
  assert.match(out, /would run: systemctl --user restart bridge-agent\.service/);
  assert.deepEqual(filesUnder(home), before, "dry run wrote nothing");

  const u = run(["uninstall", "--dry-run"], env);
  assert.equal(u.status, 0);
  assert.match(u.stdout, /would run: systemctl --user disable --now bridge-agent\.service/);
  assert.match(u.stdout, /would run: rm -f .*bridge-agent\.service/);
  const s = run(["status", "--dry-run"], env);
  assert.match(s.stdout, /would run: journalctl --user -u bridge-agent\.service -n 20 --no-pager/);
  fs.rmSync(home, { recursive: true });
});

test("install.sh: macOS dry run prints the LaunchAgent plist", () => {
  const { home, bin, env } = fakeEnv("Darwin");
  const r = run(["install", "--dry-run"], env);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.ok(out.includes(`would write ${home}/Library/LaunchAgents/net.8ty20.bridge-agent.plist:`));
  const plist = out.split("----\n")[1];
  assert.match(plist, /<key>Label<\/key>\s*<string>net\.8ty20\.bridge-agent<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  const args = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  assert.deepEqual(args.slice(1, 4), [fs.realpathSync(process.execPath), MAIN, "run"]);
  assert.ok(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)![1].split(":").includes(bin), "tmux/claude folder on PATH");
  assert.ok(plist.includes(`<string>${home}/Library/Logs/bridge-agent.log</string>`));
  assert.match(out, /would run: launchctl bootstrap gui\/\d+ .*net\.8ty20\.bridge-agent\.plist/);
  assert.ok(!fs.existsSync(path.join(home, "Library")), "dry run wrote nothing");
  const u = run(["uninstall", "--dry-run"], env);
  assert.match(u.stdout, /would run: launchctl bootout gui\/\d+\/net\.8ty20\.bridge-agent/);
  fs.rmSync(home, { recursive: true });
});

test("install.sh: refuses an old Node, bad arguments, unknown systems", () => {
  const { home, env } = fakeEnv("Linux");
  const old = path.join(home, "old-node");
  fs.writeFileSync(old, "#!/bin/sh\necho 22.11.0\n", { mode: 0o755 });
  let r = run(["install", "--dry-run"], { ...env, NODE: old });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /too old \(needs >= 26\.15\.0\)/);
  r = run(["frobnicate"], env);
  assert.equal(r.status, 2);
  r = run(["install", "--dry-run"], { ...env, BRIDGE_AGENT_OS: "FreeBSD" });
  assert.match(r.stderr, /unsupported system/);
  fs.rmSync(home, { recursive: true });
});

test("install.sh: refuses to install over a config the agent would reject, and writes nothing", () => {
  for (const os of ["Linux", "Darwin"]) {
    const { home, env } = fakeEnv(os);
    const dir = path.join(home, ".config", "bridge-agent");
    fs.mkdirSync(dir, { recursive: true });
    // Indentation as non-breaking spaces (code point 160), spelled out so the source holds no invisible characters.
    const nbsp = String.fromCharCode(160).repeat(2);
    fs.writeFileSync(path.join(dir, "config.json"), `{\n${nbsp}"url": "wss://bridge.example",\n${nbsp}"host": "feng"\n}\n`);
    const before = filesUnder(home).sort();
    const r = run(["install"], env);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /PROBLEM config: config is not valid JSON .*non-breaking/);
    assert.match(r.stderr, /nothing was installed/);
    assert.deepEqual(filesUnder(home).sort(), before, "no unit or plist written");
    const dry = run(["install", "--dry-run"], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /would run: .* check-config/);
  }
});

test("install.sh status (macOS): shows only the log of the current run, never failures from before the last start", () => {
  const { home, bin, env } = fakeEnv("Darwin");
  fs.writeFileSync(path.join(bin, "launchctl"), '#!/bin/sh\nprintf "x = {\\n\\tstate = running\\n\\tpid = 4242\\n\\tenvironment = {\\n\\t\\tNOISE => 1\\n\\t}\\n}\\n"\n', { mode: 0o755 });
  const logDir = path.join(home, "Library", "Logs");
  fs.mkdirSync(logDir, { recursive: true });
  const log = path.join(logDir, "bridge-agent.log");
  const refused = Array.from({ length: 30 }, (_, i) => `2026-12-16T17:28:${String(i).padStart(2, "0")}Z bridge-agent: refusing to start: config is not valid JSON`);

  // Never started: says so, shows only the last few lines.
  fs.writeFileSync(log, refused.join("\n") + "\n");
  let r = run(["status"], env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /state = running/);
  assert.doesNotMatch(r.stdout, /NOISE/);
  assert.match(r.stdout, /has not started successfully/);
  assert.equal((r.stdout.match(/refusing to start/g) ?? []).length, 5);

  // Started since: the old refusals are gone from the output.
  fs.appendFileSync(log, "2026-12-16T17:31:00Z bridge-agent: starting 0.1.0 for host feng\n2026-12-16T17:31:01Z bridge-agent: connected to hub as feng\n");
  r = run(["status"], env);
  assert.match(r.stdout, /since the agent last started/);
  assert.match(r.stdout, /connected to hub as feng/);
  assert.doesNotMatch(r.stdout, /refusing to start/);

  // No log at all.
  fs.rmSync(log);
  r = run(["status"], env);
  assert.match(r.stdout, /no log yet/);
});

/**
 * A fake launchctl for `install` on macOS. `print` succeeds PRINT_OK times
 * (the old service is still there), then fails. `bootstrap` fails BOOT_FAIL
 * times ("Bootstrap failed: 5: Input/output error"), then succeeds. Every call
 * is logged.
 */
function macInstall(printOk: number, bootFail: number) {
  const { home, bin, env } = fakeEnv("Darwin");
  const state = path.join(home, "lc");
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(bin, "launchctl"),
    `#!/bin/sh
d="${state}"
echo "$*" >> "$d/calls"
n() { c=$(cat "$d/$1" 2>/dev/null || echo 0); c=$((c + 1)); echo "$c" > "$d/$1"; echo "$c"; }
case "$1" in
  print) [ "$(n print)" -le ${printOk} ] && { echo "state = running"; exit 0; }; echo "Could not find service" >&2; exit 113 ;;
  bootstrap) [ "$(n boot)" -le ${bootFail} ] && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; }; exit 0 ;;
  *) exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
  const cfgDir = path.join(home, ".config", "bridge-agent");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ url: "wss://bridge.example", host: "feng" }));
  const t0 = Date.now();
  const r = run(["install"], { ...env, BRIDGE_INSTALL_SLEEP: "0.01" });
  const calls = fs.readFileSync(path.join(state, "calls"), "utf8").trim().split("\n").map((l) => l.split(" ")[0]);
  const plist = fs.existsSync(path.join(home, "Library", "LaunchAgents", "net.8ty20.bridge-agent.plist"));
  fs.rmSync(home, { recursive: true, force: true });
  return { r, calls, plist, ms: Date.now() - t0 };
}

test("install.sh (macOS): waits for the old service to go before bootstrap", () => {
  const { r, calls, plist, ms } = macInstall(2, 0);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls, ["bootout", "print", "print", "print", "bootstrap"]);
  assert.match(r.stdout, /started net\.8ty20\.bridge-agent/);
  assert.ok(plist);
  assert.ok(ms < 10_000);
});

test("install.sh (macOS): a bootstrap that fails twice is retried and succeeds", () => {
  const { r, calls } = macInstall(0, 2);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls, ["bootout", "print", "bootstrap", "bootstrap", "bootstrap"]);
  assert.match(r.stdout, /started net\.8ty20\.bridge-agent/);
});

test("install.sh (macOS): a bootstrap that always fails exits 1 and says the agent is NOT running", () => {
  const { r, calls } = macInstall(0, 99);
  assert.equal(r.status, 1);
  assert.equal(calls.filter((c) => c === "bootstrap").length, 5);
  assert.match(r.stderr, /could not start net\.8ty20\.bridge-agent after 5 tries \(last: Bootstrap failed: 5: Input\/output error\)\. The agent is NOT running\./);
  assert.doesNotMatch(r.stdout, /started net\.8ty20/);
});
