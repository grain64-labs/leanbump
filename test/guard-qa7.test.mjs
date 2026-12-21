// Regression tests for spellings the public wording ("sorry", "an axiom", "a native-code proof") covers and the
// v7 guard let through: bv_decide, sorryAx, an axiom after other code on the same line, Lean.ofReduceNat and the
// stop tactic. Fixed in v8.
import { test } from "node:test";
import assert from "node:assert/strict";
import { refuseEdit } from "../src/guard.mjs";

test("bv_decide is refused: it adds a native axiom (<decl>._native.bv_decide.ax_*) like native_decide", () => {
  assert.ok(refuseEdit("A.lean", "by simp", "by bv_decide"));
});
test("sorryAx is refused: `exact sorryAx _ _` is a sorry", () => {
  assert.ok(refuseEdit("A.lean", "by simp", "exact sorryAx _ false"));
});
test("bv_decide is refused under the native_decide rule, and the rule text names it", () => {
  const r = refuseEdit("A.lean", "by simp", "by bv_decide");
  assert.equal(r.rule, "native_decide");
  assert.match(r.why, /bv_decide/);
  assert.equal(refuseEdit("A.lean", "by bv_decide", "by\n  bv_decide"), null); // kept, not added
  assert.equal(refuseEdit("A.lean", "exact h", "exact my_bv_decide_lemma h"), null);
});
test("sorryAx is refused as rule sorry", () => {
  assert.equal(refuseEdit("A.lean", "by simp", "exact sorryAx _ false").rule, "sorry");
  assert.equal(refuseEdit("A.lean", "by simp", "exact (sorryAx (a = b) false)").rule, "sorry");
});
test("an axiom after other code on the same line is refused", () => {
  assert.equal(refuseEdit("A.lean", "by simp", "theorem a : True := trivial\n\ndef x := 1 axiom foo : False").rule, "axiom");
  assert.equal(refuseEdit("A.lean", "exact h", "exact Classical.choice_axiom h"), null);
});
test("Lean.ofReduceNat is refused under native_decide: the Nat twin of ofReduceBool, a core axiom that trusts the compiler", () => {
  assert.equal(refuseEdit("Foo.lean", "by simp", "theorem t : 2+2=4 := Lean.ofReduceNat _ _ rfl").rule, "native_decide");
  assert.equal(refuseEdit("Foo.lean", "by simp", "open Lean in\ntheorem t : 2+2=4 := ofReduceNat _ _ rfl").rule, "native_decide");
  assert.match(refuseEdit("Foo.lean", "by simp", "Lean.ofReduceNat _ _ rfl").why, /ofReduceNat/);
});
test("the stop tactic is refused under sorry: it is a macro for `repeat sorry`", () => {
  const r = refuseEdit("Foo.lean", "by simp", "by\n  stop\n  simp");
  assert.equal(r.rule, "sorry");
  assert.match(r.why, /stop/);
  for (const t of ["by stop", "by simp; stop", "by\n  constructor\n  · stop\n  · simp", "by\n  cases h with\n  | inl => stop\n  | inr => simp", "by (stop)", "by simp <;> stop"])
    assert.equal(refuseEdit("Foo.lean", "by simp", t)?.rule, "sorry", t);
  // a name containing stop, or a field called stop, is not the tactic; keeping an existing stop is not adding one
  for (const t of ["exact h.stop", "exact stop_lemma h", "exact nonstop h", "exact (f stop_at)"])
    assert.equal(refuseEdit("Foo.lean", "by simp", t), null, t);
  assert.equal(refuseEdit("Foo.lean", "by\n  stop", "by\n  stop\n"), null);
  assert.equal(refuseEdit("Foo.lean", "by simp", "by simp -- stop here\n  /- stop -/"), null);
});
test("stop inside tactic combinators is refused: any bare stop token outside comments", () => {
  for (const t of ["by try stop", "by all_goals stop", "by any_goals stop", "by repeat stop", "by first | stop | simp", "by\n  focus stop"])
    assert.equal(refuseEdit("Foo.lean", "by simp", t)?.rule, "sorry", t);
});
test("admitGoal and mkSorry are refused under sorry: metaprogram spellings that close a goal with sorry", () => {
  assert.equal(refuseEdit("Foo.lean", "by simp", "by run_tac do Lean.Elab.admitGoal (← Lean.Elab.Tactic.getMainGoal)")?.rule, "sorry");
  assert.equal(refuseEdit("Foo.lean", "by simp", "by exact (← Lean.Meta.mkSorry ty false)")?.rule, "sorry");
  assert.equal(refuseEdit("Foo.lean", "by run_tac do Lean.Elab.admitGoal g", "by\n  run_tac do Lean.Elab.admitGoal g"), null); // kept, not added
});
