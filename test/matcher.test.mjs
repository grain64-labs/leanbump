import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIndex, scanFile, stripLean, totals, totalsLine, inSpan, tagIdx } from "../src/matcher.mjs";
const row = (o) => ({
    new: null, conf: 1, module: "Mathlib.X", since: "2025-03-05", first_idx: 20, last_idx: 27, removed: true, ...o,
});
const rows = [
    row({ old: "mul_right_eq_self", new: "mul_eq_left" }),
    row({ old: "Nat.foo_bar", new: "Nat.baz", conf: 0.8 }),
    row({ old: "Nat.gone", new: null, conf: 0 }),
    row({ old: "Finset.sum_old", new: "Finset.sum_new", first_idx: 33, last_idx: 35, removed: false }),
];
const index = buildIndex(rows);
test("stripLean blanks comments and strings, keeps newlines and length", () => {
    const src = 'a -- mul_right_eq_self\n/- x /- nested -/ mul_right_eq_self -/\nb "mul_right_eq_self" c';
    const out = stripLean(src);
    assert.equal(out.length, src.length);
    assert.equal(out.split("\n").length, 3);
    assert.ok(!out.includes("mul_right_eq_self"));
    assert.ok(out.includes("a ") && out.includes(" c"));
});
test("exact hit, with file, line and column", () => {
    const src = "theorem t : 1 = 1 := by\n  rw [mul_right_eq_self]\n  simp";
    const hits = scanFile("A.lean", src, index, 35);
    assert.equal(hits.length, 1);
    assert.deepEqual([hits[0].line, hits[0].col, hits[0].certainty, hits[0].new, hits[0].breaks], [2, 7, "exact", "mul_eq_left", true]);
});
test("a name inside a comment or a string is not a hit", () => {
    const src = "-- mul_right_eq_self\n/-- doc `mul_right_eq_self` -/\ndef s := \"mul_right_eq_self\"";
    assert.equal(scanFile("A.lean", src, index, 35).length, 0);
});
test("declaration site is not a use", () => {
    assert.equal(scanFile("A.lean", "theorem mul_right_eq_self : True := trivial", index, 35).length, 0);
});
test("by-open: namespace and open make a short use resolve to the old name", () => {
    const a = scanFile("A.lean", "namespace Nat\nexample := foo_bar\nend Nat", index, 35);
    assert.equal(a.length, 1);
    assert.equal(a[0].certainty, "by-open");
    const b = scanFile("B.lean", "open Nat in\nexample := foo_bar\n", index, 35);
    assert.equal(b[0].certainty, "by-open");
    const c = scanFile("C.lean", "namespace Nat\nend Nat\nexample := foo_bar", index, 35);
    assert.equal(c[0].certainty, "possible"); // after `end Nat` the namespace is closed
});
test("full dotted name is exact; dotted namespace closes with one end", () => {
    const a = scanFile("A.lean", "example := Nat.foo_bar", index, 35);
    assert.equal(a[0].certainty, "exact");
    const b = scanFile("B.lean", "namespace Foo.Nat\nend Foo.Nat\nopen Nat\nexample := foo_bar", index, 35);
    assert.equal(b[0].certainty, "by-open");
});
test("suffix-only is possible and kept out of the headline", () => {
    const hits = scanFile("A.lean", "example (h : Nat) := h.foo_bar", index, 35);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].certainty, "possible");
    const t = totals(hits);
    assert.equal(t.occurrences, 0);
    assert.equal(t.possible, 1);
});
test("deprecated-but-present is a warning, not a break; no replacement is a removal", () => {
    const hits = scanFile("A.lean", "example := Finset.sum_old\nexample := Nat.gone", index, 35);
    assert.equal(hits[0].breaks, false);
    assert.equal(hits[1].label, "removed");
    assert.equal(hits[1].breaks, true);
    const t = totals(hits);
    assert.deepEqual([t.warn_only, t.will_break, t.removed_no_alias, t.safe_renames], [1, 1, 1, 1]);
    assert.match(totalsLine(t), /^2 occurrences in 1 file: 1 safe rename, 1 with no replacement named$/);
});
test("identifiers are not matched inside longer identifiers", () => {
    const hits = scanFile("A.lean", "example := my_mul_right_eq_self\nexample := mul_right_eq_self'", index, 35);
    assert.equal(hits.length, 0);
});
test("span: names gone before the pin or deprecated after the target do not matter", () => {
    const r = rows[0]; // first 20, last 27, removed
    assert.equal(inSpan(r, 14, 35), true);
    assert.equal(inSpan(r, 28, 35), false); // already gone at the pin
    assert.equal(inSpan(r, 14, 19), false); // not yet deprecated at the target
    assert.equal(tagIdx("v4.14.0"), 14);
    assert.equal(tagIdx("master"), null);
});
test("unicode names and «quoted» segments tokenise", () => {
    const idx = buildIndex([row({ old: "Foo.α_bar", new: "Foo.β_bar" })]);
    assert.equal(scanFile("A.lean", "example := Foo.α_bar", idx, 35).length, 1);
    assert.equal(scanFile("A.lean", "example := «x y».z Foo.α_bar", idx, 35).length, 1);
});
test("a bare lowercase word that is an old name (`lo`) is possible-only, never exact", () => {
    const idx = buildIndex([row({ old: "lo", new: "leadingTerm", conf: 0.8 })]);
    const hits = scanFile("A.lean", "def f (lo : Nat) := lo + 1\nexample : lo = lo := rfl", idx, 35);
    assert.ok(hits.length > 0);
    assert.ok(hits.every((h) => h.certainty === "possible"));
    assert.equal(totals(hits).occurrences, 0);
});
test("a bare lowercase tactic word with the namespace open (`cases` under `open Classical`) is possible-only", () => {
    const idx = buildIndex([row({ old: "Classical.cases", new: null, conf: 0 })]);
    const hits = scanFile("A.lean", "open Classical\nexample (h : p ∨ q) : q ∨ p := by\n  cases h with\n  | inl a => exact Or.inr a", idx, 35);
    assert.ok(hits.every((h) => h.certainty === "possible"));
    assert.equal(totals(hits).occurrences, 0);
});
