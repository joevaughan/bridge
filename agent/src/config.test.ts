import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentEndpoint, checkUrl, ConfigError, looseMode, parseConfig, readToken } from "./config";
import { tmpDir } from "./testkit";

const ok = (o: unknown) => parseConfig(JSON.stringify(o));

test("config: minimal config gets defaults", () => {
  const c = ok({ url: "wss://bridge.8ty20.net", host: "pyra" });
  assert.equal(c.host, "pyra");
  assert.equal(c.tokenFile, path.join(os.homedir(), ".bridge-token"));
  assert.deepEqual(c.allow, { transcripts: true, terminals: true, keys: true });
});

test("config: allow switches and token_file", () => {
  const c = ok({ url: "wss://x.example", host: "feng", token_file: "~/t/tok", allow: { keys: false } });
  assert.deepEqual(c.allow, { transcripts: true, terminals: true, keys: false });
  assert.equal(c.tokenFile, path.join(os.homedir(), "t/tok"));
});

test("config: url rules (wss, or ws only to localhost/127.0.0.1)", () => {
  for (const u of ["wss://bridge.8ty20.net", "wss://10.0.0.5:8443/base", "ws://localhost:8080", "ws://127.0.0.1:3000"]) assert.equal(checkUrl(u), u);
  for (const u of ["ws://192.168.1.10:8080", "ws://bridge.8ty20.net", "ws://127.0.0.2", "ws://[::1]:80", "ws://localhost.evil.com", "http://localhost", "https://bridge", "ftp://x", "", "nonsense", "wss://u:p@host", "wss://host/?a=1"])
    assert.throws(() => checkUrl(u), ConfigError, u);
});

test("config: refuses missing or bad fields and unknown keys", () => {
  assert.throws(() => ok({ host: "pyra" }), /url/);
  assert.throws(() => ok({ url: "wss://x" }), /host/);
  assert.throws(() => ok({ url: "wss://x", host: "bad host" }), /host/);
  assert.throws(() => ok({ url: "wss://x", host: "pyra", allow: { terminal: false } }), /unknown allow key/);
  assert.throws(() => ok({ url: "wss://x", host: "pyra", allow: { keys: "no" } }), /true or false/);
  assert.throws(() => ok({ url: "wss://x", host: "pyra", tokens: "x" }), /unknown config key/);
  assert.throws(() => ok({ url: "wss://x", host: "pyra", token_file: "relative/tok" }), /absolute/);
  assert.throws(() => parseConfig("{nope"), /JSON/);
  assert.throws(() => parseConfig("[]"), /object/);
});

test("config: token file read and checked; mode reported", () => {
  const d = tmpDir();
  const f = path.join(d, "tok");
  fs.writeFileSync(f, "  abc123  \n", { mode: 0o600 });
  assert.equal(readToken(f), "abc123");
  assert.equal(looseMode(f), null);
  fs.chmodSync(f, 0o644);
  assert.equal(looseMode(f), "644");
  fs.writeFileSync(f, "\n");
  assert.throws(() => readToken(f), /empty/);
  fs.writeFileSync(f, "a b");
  assert.throws(() => readToken(f), /one token/);
  assert.throws(() => readToken(path.join(d, "missing")), /ENOENT/);
  fs.rmSync(d, { recursive: true });
});

test("config: agent endpoint keeps a path prefix", () => {
  assert.equal(agentEndpoint("wss://bridge.8ty20.net"), "wss://bridge.8ty20.net/agent");
  assert.equal(agentEndpoint("wss://h/base/"), "wss://h/base/agent");
  assert.equal(agentEndpoint("ws://127.0.0.1:9000"), "ws://127.0.0.1:9000/agent");
});

test("config: invalid JSON says where, and names pasted non-breaking spaces", () => {
  const good = '{\n  "url": "wss://bridge.example",\n  "host": "feng"\n}';
  assert.equal(parseConfig(good).host, "feng");
  // The same text with its indentation turned into non-breaking spaces, as a paste can do.
  // Code point 160 is spelled out so the source holds no invisible characters.
  const pasted = good.replace(/\n {2}/g, "\n" + String.fromCharCode(160).repeat(2));
  assert.throws(
    () => parseConfig(pasted),
    (e: Error) => /not valid JSON \(.*position 2.*\)/.test(e.message) && /non-breaking/.test(e.message) && /single line/.test(e.message),
  );
  // An ordinary syntax error gets the position but no talk of spaces.
  assert.throws(() => parseConfig('{"url": }'), (e: Error) => /not valid JSON \(/.test(e.message) && !/non-breaking/.test(e.message));
});
