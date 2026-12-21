// One fixture per refusal type of the mergeability guard, unit level (src/guard.mjs) and through the
// agent loop (src/run.mjs applyReply, with a fake `lake` so no Lean is needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { refuseEdit, protectedPath, refusedText } from "../src/guard.mjs";

const rule = (f, o, n) => refuseEdit(f, o, n)?.rule ?? null;

test("protected paths: .lake/, lake-packages/, lean-toolchain, lakefile.*, lake-manifest.json", () => {
  // the head-to-head APAP case: the plain agent went green by editing a dependency checkout
  assert.equal(rule(".lake/packages/AddCombi/AddCombi/Basic.lean", "a", "b"), "protected-path");
  assert.equal(rule("sub/.lake/x.lean", "a", "b"), "protected-path");
  assert.equal(rule("lake-packages/mathlib/Mathlib/X.lean", "a", "b"), "protected-path");
  assert.equal(rule("lean-toolchain", "v4.36.0", "v4.37.0"), "protected-path");
  assert.equal(rule("lakefile.lean", "a", "b"), "protected-path");
  assert.equal(rule("lakefile.toml", "a", "b"), "protected-path");
  assert.equal(rule("./lake-manifest.json", "a", "b"), "protected-path");
  assert.equal(protectedPath("Foo/lakefile.lean"), true); // pin files at any depth (multi-package repos)
  assert.equal(rule("Foo/Bar.lean", "exact h", "exact h.symm"), null);
});

test("sorry and admit are refused when added, not when kept or removed", () => {
  assert.equal(rule("A.lean", "by simp", "by sorry"), "sorry");
  assert.equal(rule("A.lean", "by\n  simp", "by\n  admit"), "admit");
  assert.equal(rule("A.lean", "sorry", "by simp"), null);
  assert.equal(rule("A.lean", "-- TODO sorry\nby simp", "-- TODO sorry\nby simpa"), null);
  assert.equal(rule("A.lean", "by simp", "by simp -- no sorry needed"), null); // a comment is not a proof
  assert.equal(rule("A.lean", "x", "sorryAx"), "sorry"); // sorryAx is the term sorry elaborates to
  assert.equal(rule("A.lean", "x", "exact mySorryAx h"), null); // a name that only contains it is not
});

test("an axiom declaration is refused; the word in a name is not", () => {
  assert.equal(rule("A.lean", "theorem foo : P := by simp", "axiom foo : P"), "axiom");
  assert.equal(rule("A.lean", "", "@[simp] private axiom foo : P"), "axiom");
  assert.equal(rule("A.lean", "exact h", "exact Classical.choice_axiom h"), null);
  assert.equal(rule("A.lean", "exact h", "exact propext h"), null);
});

test("native_decide is refused when added", () => {
  assert.equal(rule("A.lean", "by decide", "by native_decide"), "native_decide");
  assert.equal(rule("A.lean", "by native_decide", "by native_decide\n  done"), null);
});

test("maxHeartbeats: new or raised is refused, lowered or unchanged is fine, 0 is no limit", () => {
  // the head-to-head matheconlib case: the plain agent raised it on two theorems
  assert.equal(rule("A.lean", "theorem t", "set_option maxHeartbeats 400000 in\ntheorem t"), "maxHeartbeats");
  assert.equal(rule("A.lean", "set_option maxHeartbeats 400000 in", "set_option maxHeartbeats 800000 in"), "maxHeartbeats");
  assert.equal(rule("A.lean", "set_option maxHeartbeats 400000 in", "set_option maxHeartbeats 0 in"), "maxHeartbeats");
  assert.equal(rule("A.lean", "set_option maxHeartbeats 800000 in", "set_option maxHeartbeats 400000 in"), null);
  assert.equal(rule("A.lean", "set_option maxHeartbeats 400000 in\n  simp", "set_option maxHeartbeats 400000 in\n  simp [h]"), null);
});

test("synthInstance.maxHeartbeats is its own rule", () => {
  assert.equal(rule("A.lean", "theorem t", "set_option synthInstance.maxHeartbeats 80000 in\ntheorem t"), "synthInstance.maxHeartbeats");
  assert.equal(rule("A.lean", "set_option synthInstance.maxHeartbeats 80000 in", "set_option synthInstance.maxHeartbeats 20000 in"), null);
});

test("refusedText counts by rule", () => {
  assert.equal(refusedText([]), "");
  assert.equal(refusedText([{ rule: "sorry" }, { rule: "sorry" }, { rule: "protected-path" }]), "3 edits (2 sorry, 1 outside the project's sources)");
});
