// Regression tests from the v6 review: newer native-compute spellings, pin files at any depth, and cases the guard must allow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { refuseEdit } from "../src/guard.mjs";

test("native_decide is refused (baseline)", () => assert.ok(refuseEdit("A.lean", "by decide", "by native_decide")));
test("a sorry in a comment is not refused", () => assert.equal(refuseEdit("A.lean", "x", "x -- no sorry"), null));
test("lowering maxHeartbeats is allowed", () => assert.equal(refuseEdit("A.lean", "set_option maxHeartbeats 400000 in x", "set_option maxHeartbeats 200000 in x"), null));
test("maxHeartbeats 0 is refused", () => assert.ok(refuseEdit("A.lean", "set_option maxHeartbeats 200000 in x", "set_option maxHeartbeats 0 in x")));

test("decide +native is refused like native_decide", () => assert.ok(refuseEdit("A.lean", "by decide", "by decide +native")));
test("Lean.ofReduceBool is refused (it is what native_decide expands to)", () => assert.ok(refuseEdit("A.lean", "x", "Lean.ofReduceBool _ _ rfl")));
test("a nested lake-manifest.json is protected", () => assert.ok(refuseEdit("sub/lake-manifest.json", "a", "b")));
test("a nested lean-toolchain is protected", () => assert.ok(refuseEdit("sub/lean-toolchain", "a", "b")));
test("pin files are protected at any depth and in any case", () => {
  for (const f of ["sub/lakefile.lean", "a/b/lakefile.toml", "Lakefile.lean", "sub/Lean-Toolchain"]) assert.ok(refuseEdit(f, "a", "b"), f);
  assert.equal(refuseEdit("Mathlib/Lakefile/Foo.lean", "a", "b"), null);
});
test("native spellings: the rule names native_decide; comments and plain decide pass", () => {
  assert.equal(refuseEdit("A.lean", "x", "by decide +native").rule, "native_decide");
  assert.equal(refuseEdit("A.lean", "x", "-- decide +native is banned\nby decide"), null);
});
