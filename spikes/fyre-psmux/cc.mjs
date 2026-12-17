#!/usr/bin/env node
// Part 2 helper: drive ONE real Claude Code session inside psmux, in a private
// namespace, the way the Bridge host agent would, and read its screen with the
// agent's own reader. Every command goes to `-L <ns>` (default bridgeprobe2):
// your own psmux sessions are never touched or listed.
//
//   node spikes/fyre-psmux/cc.mjs start <name> <folder> [permission-mode] [-- extra claude args]
//   node spikes/fyre-psmux/cc.mjs cap <%pane> <capture-name>     capture, save, classify
//   node spikes/fyre-psmux/cc.mjs paste <%pane> <text|@file>     bracketed paste (load-buffer + paste-buffer -p -d)
//   node spikes/fyre-psmux/cc.mjs key <%pane> <Key> [<Key>…]     send-keys: Enter Escape BTab Down Up C-u C-c
//   node spikes/fyre-psmux/cc.mjs list
//   node spikes/fyre-psmux/cc.mjs kill <name>                    kill-session -t =<name>
//   node spikes/fyre-psmux/cc.mjs kill-server                    ends the private namespace only
//
// Options anywhere: --bin psmux   --ns bridgeprobe2
// `cap` writes spikes/fyre-psmux/captures/<capture-name>.txt (raw `capture-pane
// -p -e`) and .json (what the agent's reader said). The reader comes from
// agent/dist: run `npm ci && npm run build` in agent/ first.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const raw = process.argv.slice(2);
const take = (n, d) => {
  const i = raw.indexOf(n);
  if (i < 0) return d;
  const v = raw[i + 1];
  raw.splice(i, 2);
  return v;
};
const BIN = take("--bin", "psmux");
const NS = take("--ns", "bridgeprobe2");
const [cmd, ...rest] = raw;

function mux(argv, { input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = execFile(BIN, ["-L", NS, ...argv], { cwd, timeout: 15000, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : err.killed ? "timeout" : String(err.code ?? "error")) : 0, stdout: stdout ?? "", stderr: stderr ?? "" }),
    );
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}
const die = (m) => {
  console.error("cc: " + m);
  process.exit(1);
};
const needPane = (p) => (/^%\d+$/.test(p ?? "") ? p : die("pane must be %N (see `list`)"));
const report = (r) => {
  if (r.stdout.trim()) console.log(r.stdout.trimEnd());
  if (r.stderr.trim()) console.error(r.stderr.trimEnd());
  if (r.code !== 0) console.error(`(exit ${r.code})`);
  return r.code === 0 ? 0 : 2;
};

function classify(text) {
  const mod = path.join(HERE, "..", "..", "agent", "dist", "tmux", "classify.js");
  if (!fs.existsSync(mod)) return { error: "agent/dist is missing: run `npm ci && npm run build` in agent/" };
  try {
    return createRequire(import.meta.url)(mod).classifyPane(text);
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

const SEP = "~|~";
switch (cmd) {
  case "start": {
    const dash = rest.indexOf("--");
    const [name, folder, mode = "manual"] = dash >= 0 ? rest.slice(0, dash) : rest;
    const extra = dash >= 0 ? rest.slice(dash + 1) : [];
    if (!name || !folder) die("usage: start <name> <folder> [permission-mode] [-- extra claude args]");
    if (!/^probe2-[a-z0-9-]+$/.test(name)) die("name the session probe2-<something>");
    const cwd = path.resolve(folder);
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) die("no such folder: " + cwd);
    // As the agent does it: no -c (the folder is this command's working directory), no shell.
    const r = await mux(["new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-e", "BRIDGE_LABEL=probe/" + name.slice(7), "claude", "--permission-mode", mode, ...extra], { cwd });
    report(r);
    const p = await mux(["list-panes", "-t", "=" + name + ":", "-F", ["#{session_id}", "#{pane_id}", "#{pane_pid}", "#{pane_current_path}", "#{pane_current_command}"].join(SEP)]);
    console.log("session | pane | pane_pid | folder | command:");
    process.exit(report(p));
  }
  case "cap": {
    const [pane, name] = rest;
    needPane(pane);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? "")) die("capture name: lower-case letters, digits, dashes");
    const r = await mux(["capture-pane", "-p", "-e", "-t", pane]);
    if (r.code !== 0) process.exit(report(r));
    const dir = path.join(HERE, "captures");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name + ".txt"), r.stdout);
    const c = classify(r.stdout);
    fs.writeFileSync(path.join(dir, name + ".json"), JSON.stringify({ name, said: c, right: null, should_be: null }, null, 1) + "\n");
    const plain = r.stdout.replace(/\x1b\[[0-9;:]*m/g, "").replace(/\s+$/, "").split("\n");
    console.log(plain.slice(-14).join("\n"));
    console.log("\nthe agent's reader says: " + JSON.stringify(c));
    console.log(`saved captures/${name}.txt and .json (set "right" to true or false, and "should_be" when false)`);
    break;
  }
  case "paste": {
    const [pane, textArg] = rest;
    needPane(pane);
    if (textArg === undefined) die("usage: paste <%pane> <text|@file>");
    const text = textArg.startsWith("@") ? fs.readFileSync(textArg.slice(1), "utf8") : textArg;
    const buf = "bridge-probe2-" + process.pid;
    const l = await mux(["load-buffer", "-b", buf, "-"], { input: text });
    if (l.code !== 0) {
      console.error("load-buffer failed:");
      process.exit(report(l));
    }
    const r = await mux(["paste-buffer", "-p", "-d", "-b", buf, "-t", pane]);
    if (r.code !== 0) await mux(["delete-buffer", "-b", buf]);
    console.log(`pasted ${[...text].length} characters (no Enter sent)`);
    process.exit(report(r));
  }
  case "key": {
    const [pane, ...keys] = rest;
    needPane(pane);
    const ok = new Set(["Enter", "Escape", "BTab", "Down", "Up", "C-u", "C-c", "C-d", "Tab"]);
    for (const k of keys) if (!ok.has(k)) die("key not in the list: " + k);
    let code = 0;
    for (const k of keys) {
      code = report(await mux(["send-keys", "-t", pane, k])) || code;
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log("sent: " + keys.join(" "));
    process.exit(code);
  }
  case "list":
    process.exit(report(await mux(["list-panes", "-a", "-F", ["#{session_name}", "#{session_id}", "#{pane_id}", "#{pane_pid}", "#{pane_current_command}", "#{pane_current_path}"].join(" | ")])));
  case "kill": {
    const [name] = rest;
    if (!/^probe2-[a-z0-9-]+$/.test(name ?? "")) die("only probe2-* sessions");
    process.exit(report(await mux(["kill-session", "-t", "=" + name])));
  }
  case "kill-server":
    process.exit(report(await mux(["kill-server"])));
  default:
    die("commands: start, cap, paste, key, list, kill, kill-server (see the header of this file)");
}
