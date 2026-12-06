import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bumpLakefile } from "../src/lean.mjs";

const cases = [
  [`require mathlib from git\n  "https://github.com/leanprover-community/mathlib4.git" @ "v4.35.0"\n\nlean_lib X\n`,
   `require mathlib from git\n  "https://github.com/leanprover-community/mathlib4.git" @ "v4.36.0"\n\nlean_lib X\n`],
  [`require mathlib from git "https://github.com/leanprover-community/mathlib4" @ "v4.35.0"\n`,
   `require mathlib from git "https://github.com/leanprover-community/mathlib4" @ "v4.36.0"\n`],
  [`require "leanprover-community" / "mathlib" @ git "v4.35.0"\nrequire CompPoly from git "u" @ "v4.35.0"\n`,
   `require "leanprover-community" / "mathlib" @ git "v4.36.0"\nrequire CompPoly from git "u" @ "v4.35.0"\n`],
  [`require mathlib from git "https://github.com/leanprover-community/mathlib4"\n`,
   `require mathlib from git "https://github.com/leanprover-community/mathlib4" @ "v4.36.0"\n`],
  [`require "leanprover-community" / "mathlib"\n\npackage x\n`, `require "leanprover-community" / "mathlib" @ git "v4.36.0"\n\npackage x\n`],
];
for (const [i, [inp, want]] of cases.entries()) test(`bumpLakefile lakefile.lean form ${i}`, () => {
  const d = mkdtempSync(join(tmpdir(), "lb-"));
  writeFileSync(join(d, "lakefile.lean"), inp);
  bumpLakefile(d, "v4.36.0");
  assert.strictEqual(readFileSync(join(d, "lakefile.lean"), "utf8"), want);
});
