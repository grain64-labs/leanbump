import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPath, safePath, runLookups } from "../src/agent.mjs";

function project() {
  const d = mkdtempSync(join(tmpdir(), "lb-"));
  mkdirSync(join(d, "Foo"), { recursive: true });
  writeFileSync(join(d, "Foo", "A.lean"), "theorem a : True := trivial\n");
  mkdirSync(join(d, ".lake/packages/mathlib/Mathlib/Algebra"), { recursive: true });
  writeFileSync(join(d, ".lake/packages/mathlib/Mathlib/Algebra/X.lean"), "line1\nabbrev Polynomial := Nat\n");
  return d;
}

test("reads reach project files and Mathlib sources by grep path, edits stay in the project", async () => {
  const d = project();
  assert.equal(readPath(d, "Foo/A.lean"), join(d, "Foo/A.lean"));
  assert.ok(readPath(d, "Mathlib/Algebra/X.lean").endsWith("mathlib/Mathlib/Algebra/X.lean"));
  assert.ok(readPath(d, ".lake/packages/mathlib/Mathlib/Algebra/X.lean"));
  assert.equal(readPath(d, "Mathlib/../../etc/passwd"), null);
  assert.equal(readPath(d, "/etc/passwd"), null);
  assert.equal(safePath(d, ".lake/packages/mathlib/Mathlib/Algebra/X.lean"), null);
  const out = await runLookups(d, { read: [{ file: "Mathlib/Algebra/X.lean", start: 1, end: 2 }] });
  assert.match(out[0], /abbrev Polynomial/);
});
