// Test-only: checks a fixtures folder. Two kinds of pairs:
//  - <name>.txt + <name>.json with the expected fields at the top level
//    (the reconstructed ones);
//  - real-<name>.txt + real-<name>.json written by scripts/steer-proof.mjs:
//    {"verified": bool, "expected": {...}, "got": {...}}. Compared against
//    "expected" only when "verified" is true; otherwise reported as unverified.
import * as fs from "node:fs";
import * as path from "node:path";
import { classifyPane } from "./tmux/classify";

export interface FixtureReport {
  checked: string[];
  unverified: string[];
  failures: string[];
}

export function checkFixtures(dir: string): FixtureReport {
  const rep: FixtureReport = { checked: [], unverified: [], failures: [] };
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".txt")).sort()) {
    const base = f.slice(0, -4);
    const jf = path.join(dir, base + ".json");
    if (!fs.existsSync(jf)) {
      rep.failures.push(`${base}: ${base}.json is missing`);
      continue;
    }
    const meta = JSON.parse(fs.readFileSync(jf, "utf8")) as Record<string, unknown>;
    let expect = meta;
    if (base.startsWith("real-")) {
      if (meta.verified !== true) {
        rep.unverified.push(base);
        continue;
      }
      expect = (meta.expected ?? {}) as Record<string, unknown>;
    }
    const got = classifyPane(fs.readFileSync(path.join(dir, f), "utf8")) as unknown as Record<string, unknown>;
    rep.checked.push(base);
    for (const [k, v] of Object.entries(expect)) {
      if (k.startsWith("_")) continue;
      if (JSON.stringify(got[k]) !== JSON.stringify(v)) rep.failures.push(`${base}: ${k} expected ${JSON.stringify(v)}, got ${JSON.stringify(got[k])} (${String(got.detail)})`);
    }
    if (expect.state === "unknown" && got.inputEmpty !== false) rep.failures.push(`${base}: unknown must never say the box is empty`);
  }
  return rep;
}
