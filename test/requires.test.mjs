import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { otherRequires } from "../src/run.mjs";

test("otherRequires lists non-mathlib requires (toml)", () => {
  const d = mkdtempSync(join(tmpdir(), "lb-"));
  writeFileSync(join(d, "lakefile.toml"), `name = "x"\n[[require]]\nname = "mathlib"\nscope = "leanprover-community"\n[[require]]\nname = "ray"\ngit = "https://github.com/girving/ray"\n`);
  assert.deepStrictEqual(otherRequires(d), ["ray"]);
});
test("otherRequires lists non-mathlib requires (lean)", () => {
  const d = mkdtempSync(join(tmpdir(), "lb-"));
  writeFileSync(join(d, "lakefile.lean"), `require mathlib from git "x"\nrequire «series» from git "y"\n`);
  assert.deepStrictEqual(otherRequires(d), ["series"]);
});
import { mathlibFork } from "../src/lean.mjs";
test("mathlibFork flags a non-upstream Mathlib", () => {
  const d = mkdtempSync(join(tmpdir(), "lb-"));
  writeFileSync(join(d, "lake-manifest.json"), JSON.stringify({ packages: [{ name: "mathlib", url: "https://github.com/riccardobrasca/mathlib4.git", inputRev: "less_choice" }] }));
  assert.match(mathlibFork(d), /riccardobrasca.*less_choice/);
  writeFileSync(join(d, "lake-manifest.json"), JSON.stringify({ packages: [{ name: "mathlib", url: "https://github.com/leanprover-community/mathlib4", inputRev: "v4.35.0" }] }));
  assert.strictEqual(mathlibFork(d), null);
});
