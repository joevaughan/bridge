// The conformance harness against in-process fake providers (no tmux).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECKS, runProviderConformance, type ConformanceResult } from "./conformance";
import { FakeEchoProvider, type FakeFlags } from "./testfakes";

async function run(flags: FakeFlags = {}, name = "echo"): Promise<ConformanceResult> {
  const p = new FakeEchoProvider(flags);
  p.add("echo", 80, 24);
  return runProviderConformance(p, { name, timeoutMs: 600 });
}

const failed = (r: ConformanceResult) => r.checks.filter((c) => !c.ok).map((c) => c.name);

test("conformance: a correct echo provider passes every check", async () => {
  const r = await run();
  assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1));
  assert.deepEqual(
    r.checks.map((c) => c.name),
    [...CHECKS],
  );
  for (const c of r.checks) assert.ok(c.detail.length > 0);
  assert.match(r.checks.find((c) => c.name.startsWith("resize"))!.detail, /^applied: 85x26/);
  assert.match(r.checks.find((c) => c.name.startsWith("exit"))!.detail, /session_ended/);
});

test("conformance: declining a resize through onSize is allowed", async () => {
  const r = await run({ declineResize: true });
  assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1));
  assert.match(r.checks.find((c) => c.name.startsWith("resize"))!.detail, /^declined: onSize reported 80x24/);
});

test("conformance: a provider that resizes when watching fails, and says why", async () => {
  const r = await run({ resizeOnWatch: true });
  assert.equal(r.ok, false);
  assert.ok(failed(r).includes("watch does not change the size"), failed(r).join());
  assert.ok(failed(r).includes("size reported"));
  assert.match(r.checks.find((c) => c.name === "watch does not change the size")!.detail, /watching changed the size: list\(\) now says 73x21, was 80x24/);
});

test("conformance: a provider that drops input in keys mode fails, and says why", async () => {
  const r = await run({ dropInput: true });
  assert.equal(r.ok, false);
  assert.ok(failed(r).includes("input in keys mode comes back"));
  assert.ok(failed(r).includes("output arrives"));
  assert.match(r.checks.find((c) => c.name === "input in keys mode comes back")!.detail, /^typed "bridge-conformance-\w+" in keys mode; not seen/);
});

test("conformance: a provider whose close leaves data flowing fails, and says why", async () => {
  const r = await run({ leakAfterClose: true });
  assert.equal(r.ok, false);
  assert.deepEqual(failed(r), ["close is idempotent"]);
  assert.match(r.checks.find((c) => c.name === "close is idempotent")!.detail, /a closed handle still received \d+ bytes/);
});

test("conformance: a provider that ignores resize fails; an unknown name stops early", async () => {
  const r = await run({ ignoreResize: true });
  assert.deepEqual(failed(r), ["resize in keys mode is applied or declined through onSize"]);
  assert.match(r.checks.find((c) => c.name.startsWith("resize"))!.detail, /neither applied nor declined/);
  const n = await run({}, "missing");
  assert.equal(n.ok, false);
  assert.match(n.checks[0].detail, /no terminal named "missing"/);
  assert.ok(n.checks.slice(1).every((c) => !c.ok && c.detail.startsWith("not run")));
  // Not a provider at all: still a result, never a throw.
  const x = await runProviderConformance({} as never, { name: "x" });
  assert.equal(x.ok, false);
  assert.equal(x.checks.length, CHECKS.length);
});
