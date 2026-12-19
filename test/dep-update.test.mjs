import { test } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { depErrorPackages } from "../src/run.mjs";
import { stepSentence } from "../src/words.mjs";

// YaelDillies/APAP on v4.37.0: the one error was in AddCombi (Mathlib now declares Finset.dens_product), not in APAP
test("depErrorPackages finds errors whose file lives in a required package", () => {
  const d = mkdtempSync(join(tmpdir(), "lb-"));
  mkdirSync(join(d, "LeanAPAP"), { recursive: true });
  writeFileSync(join(d, "LeanAPAP", "A.lean"), "");
  mkdirSync(join(d, ".lake", "packages", "AddCombi", "AddCombi", "Mathlib"), { recursive: true });
  writeFileSync(join(d, ".lake", "packages", "AddCombi", "AddCombi", "Mathlib", "Density.lean"), "");
  const errs = [{ file: "AddCombi/Mathlib/Density.lean", line: 14 }, { file: "LeanAPAP/A.lean", line: 3 }, { file: "Nowhere/B.lean", line: 1 }];
  assert.deepStrictEqual([...depErrorPackages(d, errs, ["AddCombi"])], [["AddCombi", 1]]);
  assert.strictEqual(depErrorPackages(d, errs.slice(1), ["AddCombi"]).size, 0);
});

test("a dependency-update step reads as its own sentence", () => {
  assert.match(stepSentence({ pass: "dependency-update", sentence: "Dependency update: AddCombi e9e0a67 -> c5d9da6 (lake-manifest.json), kept (errors 1 → 0)." }), /AddCombi e9e0a67 -> c5d9da6/);
});
