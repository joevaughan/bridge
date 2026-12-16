// What `npm pack` puts in the tarball an embedder installs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";

test("npm pack: dist (with embed.js and types), package.json, README; no tests, sources or secrets", () => {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: path.join(__dirname, ".."), encoding: "utf8" });
  const files: string[] = JSON.parse(out)[0].files.map((f: { path: string }) => f.path).sort();
  for (const f of ["package.json", "README.md", "dist/embed.js", "dist/embed.d.ts", "dist/core.js", "dist/core.d.ts", "dist/provider.d.ts", "dist/conformance.js", "dist/main.js", "dist/tmux/provider.js", "dist/tmux/provider.d.ts"])
    assert.ok(files.includes(f), `missing ${f}`);
  for (const f of files) {
    assert.ok(f === "package.json" || f === "README.md" || f.startsWith("dist/"), `unexpected ${f}`);
    assert.ok(!/\.test\.(js|d\.ts)$/.test(f), `test in the tarball: ${f}`);
    assert.ok(!/testkit|testfakes/.test(f), `test helper in the tarball: ${f}`);
    assert.ok(!/(^|\/)(src|node_modules)\//.test(f), f);
    assert.ok(!/token|\.env|\.npmrc|config\.json$/i.test(f), `secret-looking file: ${f}`);
  }
});
