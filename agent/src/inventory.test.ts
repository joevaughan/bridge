import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  link,
  linuxClaudeProcs,
  parseLsofCwd,
  parseLstart,
  parseMacPs,
  parsePanes,
  parseProcStat,
  parseSessions,
  SEP,
  takeInventory,
  ttyFromNr,
} from "./inventory";
import { PrivateTmux, TMUX_MISSING, tmpDir } from "./testkit";

const row = (...f: string[]) => f.join(SEP);

test("inventory: list-sessions output; malformed lines dropped", () => {
  const out = [row("$0", "1797435813", "1", "claude-main"), row("$3", "1797435900", "0", "weird name ~ with:colon"), "junk", row("x", "1", "0", "n"), ""].join("\n");
  const s = parseSessions(out);
  assert.deepEqual(
    s.map((x) => [x.id, x.name, x.attached, x.created]),
    [
      ["$0", "claude-main", 1, new Date(1797435813000).toISOString()],
      ["$3", "weird name ~ with:colon", 0, new Date(1797435900000).toISOString()],
    ],
  );
});

test("inventory: list-panes output; path is the last field and may contain the separator", () => {
  const out = [
    row("$0", "@0", "%0", "1", "1", "4242", "120", "40", "/dev/pts/3", "claude", "/home/joe/src/bridge"),
    row("$0", "@1", "%4", "1", "0", "4300", "120", "40", "/dev/pts/5", "bash", "/tmp/odd" + SEP + "dir"),
    row("$0", "@1", "%5", "x", "0", "1", "1", "1", "/dev/pts/6", "bash", "/"),
  ].join("\n");
  const p = parsePanes(out);
  assert.equal(p.length, 2);
  assert.deepEqual(p[0], {
    session: "$0",
    pane: { id: "%0", window: "@0", active: true, tty: "/dev/pts/3", cwd: "/home/joe/src/bridge", command: "claude", pid: 4242, cols: 120, rows: 40 },
  });
  assert.equal(p[1].pane.active, false, "active pane of an inactive window is not the active pane");
  assert.equal(p[1].pane.cwd, "/tmp/odd" + SEP + "dir");
});

test("inventory: /proc stat parsing, tty numbers, a fake /proc tree", () => {
  const st = "4242 (claude) S 4200 4242 4200 34819 4242 4194560 1 2 3 4 5 6 7 8 20 0 12 0 123456 1000 200 18446744073709551615";
  const p = parseProcStat(st);
  assert.deepEqual(p, { comm: "claude", ttyNr: 34819, startTicks: 123456 });
  assert.equal(ttyFromNr(34819), "/dev/pts/3"); // major 136, minor 3
  assert.equal(ttyFromNr(0), null);
  assert.equal(parseProcStat("1 (a) b) c) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99")?.comm, "a) b) c");

  const root = tmpDir();
  fs.writeFileSync(path.join(root, "stat"), "cpu  1 2 3\nbtime 1797400000\nprocesses 9\n");
  const mk = (pid: number, comm: string, argv: string[], cwd: string, fd0: string, ttyNr: number) => {
    const d = path.join(root, String(pid));
    fs.mkdirSync(path.join(d, "fd"), { recursive: true });
    fs.writeFileSync(path.join(d, "stat"), `${pid} (${comm}) S 1 ${pid} 1 ${ttyNr} ${pid} 0 0 0 0 0 0 0 0 0 20 0 1 0 5000 0 0`);
    fs.writeFileSync(path.join(d, "cmdline"), argv.join("\0") + "\0");
    fs.symlinkSync(cwd, path.join(d, "cwd"));
    fs.symlinkSync(fd0, path.join(d, "fd", "0"));
  };
  mk(100, "claude", ["claude"], "/home/joe/a", "/dev/pts/3", 34819);
  mk(101, "node", ["/usr/local/bin/claude", "--resume"], "/home/joe/b", "/dev/null", 34820); // no tty on fd 0: use tty_nr
  mk(102, "bash", ["bash"], "/home/joe", "/dev/pts/9", 0);
  mk(103, "claude-helper", ["claude-helper"], "/", "/dev/pts/1", 0);
  const procs = linuxClaudeProcs(root, 100);
  assert.deepEqual(
    procs.sort((a, b) => a.pid - b.pid),
    [
      { pid: 100, cwd: "/home/joe/a", tty: "/dev/pts/3", started_at: new Date((1797400000 + 50) * 1000).toISOString() },
      { pid: 101, cwd: "/home/joe/b", tty: "/dev/pts/4", started_at: new Date((1797400000 + 50) * 1000).toISOString() },
    ],
  );
  fs.rmSync(root, { recursive: true });
});

// Written down from the shape of macOS `ps -axww -o pid= -o tty= -o lstart= -o args=`
// and `lsof -a -d cwd -p <pids> -Fn`. Not captured on a Mac in this workspace.
const MAC_PS = `    1 ??       Mon Dec 14 08:01:12 2026     /sbin/launchd
  612 ??       Mon Dec 14 08:01:30 2026     /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder
 4242 ttys003  Wed Dec 16 15:43:33 2026     claude
 4250 ttys004  Wed Dec 16  9:05:01 2026     claude --resume 3f2a9c1e-0000-4a7b-9c1e-1234567890ab
 4251 ttys004  Wed Dec 16 09:05:02 2026     /Users/joe/.local/bin/claude -p hi
 4300 ttys005  Wed Dec 16 10:00:00 2026     node /opt/homebrew/bin/claudette
 4400 ??       Wed Dec  2 10:00:00 2026     /opt/homebrew/bin/claude mcp serve
`;
const MAC_LSOF = `p4242
fcwd
n/Users/joe/src/bridge
p4250
fcwd
n/Users/joe/src/with space
p4400
fcwd
n/
`;

test("inventory: macOS ps and lsof parsing", () => {
  const procs = parseMacPs(MAC_PS);
  assert.deepEqual(
    procs.map((p) => [p.pid, p.tty]),
    [
      [4242, "/dev/ttys003"],
      [4250, "/dev/ttys004"],
      [4251, "/dev/ttys004"],
      [4400, null],
    ],
  );
  assert.equal(procs[0].started_at, new Date(2026, 11, 16, 15, 43, 33).toISOString());
  assert.equal(procs[1].started_at, new Date(2026, 11, 16, 9, 5, 1).toISOString());
  assert.equal(procs[3].started_at, new Date(2026, 11, 2, 10, 0, 0).toISOString());
  assert.equal(parseLstart("garbage"), null);
  const cwd = parseLsofCwd(MAC_LSOF);
  assert.equal(cwd.get(4242), "/Users/joe/src/bridge");
  assert.equal(cwd.get(4250), "/Users/joe/src/with space");
  assert.equal(cwd.get(9999), undefined);
});

test("inventory: a pane whose tty equals a process's tty links the two", () => {
  const tmux = [
    { name: "main", id: "$0", created: null, attached: 1, panes: [{ id: "%0", window: "@0", active: true, tty: "/dev/pts/3", cwd: "/a", command: "claude", pid: 1, cols: 80, rows: 24 }] },
  ];
  const l = link(tmux, [
    { pid: 7, cwd: "/a", tty: "/dev/pts/3", started_at: null },
    { pid: 5, cwd: "/b", tty: "/dev/pts/8", started_at: null },
    { pid: 6, cwd: null, tty: null, started_at: null },
  ]);
  assert.deepEqual(
    l.map((c) => [c.pid, c.pane, c.tmux]),
    [
      [5, null, null],
      [6, null, null],
      [7, "%0", "main"],
    ],
  );
});

test("inventory: real tmux (private server)", { skip: TMUX_MISSING }, async () => {
  const t = new PrivateTmux();
  try {
    assert.deepEqual((await takeInventory({ tmux: t.tmux, procs: async () => [] })).tmux, [], "no server is not an error");
    t.newSession("alpha", 90, 30);
    t.newSession("beta gamma", 80, 24);
    t.run("split-window", "-t", "alpha", "cat");
    const inv = await takeInventory({ tmux: t.tmux, procs: async () => [] });
    assert.deepEqual(
      inv.tmux.map((s) => [s.name, s.panes.length, s.attached]),
      [
        ["alpha", 2, 0],
        ["beta gamma", 1, 0],
      ],
    );
    const a = inv.tmux[0];
    assert.match(a.id, /^\$\d+$/);
    assert.equal(a.panes.filter((p) => p.active).length, 1);
    assert.ok(a.panes.every((p) => /^%\d+$/.test(p.id) && /^@\d+$/.test(p.window) && p.tty.startsWith("/dev/") && p.command === "cat" && p.cols > 0));
  } finally {
    t.kill();
  }
});
