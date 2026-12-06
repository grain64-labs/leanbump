import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBuild, cmpTag, identAt } from "../src/lean.mjs";
import { rewriteToken, planEdits, renameFacts, deprecationFacts } from "../src/fix.mjs";
import { parseReply } from "../src/agent.mjs";
import { renderMarkdown } from "../src/report.mjs";

const LOG = `✖ [3/9] Building Foo.Bar
trace: .> LEAN_PATH=...
error: ././././Foo/Bar.lean:12:4: Unknown identifier \`Nat.foo_old\`
error: ././././Foo/Bar.lean:20:2: unsolved goals
x : ℕ
⊢ x + 0 = x
warning: ././././Foo/Bar.lean:7:10: \`Finset.card_le_of_subset\` has been deprecated: use \`Finset.card_le_card\` instead
error: Lean exited with code 1
Some required targets logged failures:
- Foo.Bar`;

test("parseBuild reads errors, goal states and deprecations", () => {
  const p = parseBuild(LOG);
  assert.equal(p.errors.length, 2);
  assert.equal(p.errors[0].file, "Foo/Bar.lean");
  assert.equal(p.errors[0].kind, "unknown-identifier");
  assert.equal(p.errors[0].ident, "Nat.foo_old");
  assert.equal(p.errors[1].kind, "proof-failed");
  assert.deepEqual(p.errors[1].detail, ["x : ℕ", "⊢ x + 0 = x"]);
  assert.deepEqual(p.deprecations, [{ file: "Foo/Bar.lean", line: 7, col: 10, old: "Finset.card_le_of_subset", new: "Finset.card_le_card" }]);
});

test("tags sort with rc below release", () => {
  assert.deepEqual(["v4.36.0", "v4.9.0", "v4.36.0-rc1", "v4.35.1"].sort(cmpTag), ["v4.9.0", "v4.35.1", "v4.36.0-rc1", "v4.36.0"]);
});

test("rewriteToken keeps the written form", () => {
  assert.equal(rewriteToken("Finset.card_le_of_subset", "Finset.card_le_of_subset", "Finset.card_le_card"), "Finset.card_le_card");
  assert.equal(rewriteToken("card_le_of_subset", "Finset.card_le_of_subset", "Finset.card_le_card"), "card_le_card");
  assert.equal(rewriteToken("h.card_le_of_subset", "Finset.card_le_of_subset", "Finset.card_le_card"), "h.card_le_card");
  assert.equal(rewriteToken("foo", "Nat.foo", "Int.bar"), "Int.bar");
  assert.equal(rewriteToken("unrelated", "Nat.foo", "Nat.bar"), null);
});

test("identAt handles unicode columns", () => {
  const line = "  exact (𝓝 x).foo_bar h";
  const id = identAt(line, 15);
  assert.equal(id.text, "foo_bar");
});

test("planEdits rewrites at positions, right to left on one line", () => {
  const files = new Map([["A.lean", "theorem t : True := by\n  simp [Nat.a_old, Nat.b_old]\n"]]);
  const facts = [
    { file: "A.lean", line: 2, col: 8, old: "Nat.a_old", new: "Nat.a_new" },
    { file: "A.lean", line: 2, col: 19, old: "Nat.b_old", new: "Nat.b_new" },
  ];
  const r = planEdits(facts, files);
  assert.equal(r.edits.length, 2);
  assert.equal(files.get("A.lean"), "theorem t : True := by\n  simp [Nat.a_new, Nat.b_new]\n");
});

test("renameFacts uses the map only when unambiguous", () => {
  const errors = [{ file: "A.lean", line: 1, col: 0, kind: "unknown-identifier", ident: "foo_old" }];
  assert.equal(renameFacts(errors, [{ old: "Nat.foo_old", new: "Nat.foo_new", confidence: 1 }]).length, 1);
  assert.equal(renameFacts(errors, [{ old: "Nat.foo_old", new: "Nat.foo_new", confidence: 1 }, { old: "Int.foo_old", new: "Int.foo_other", confidence: 1 }]).length, 0);
  assert.equal(deprecationFacts([{ file: "A", line: 1, col: 0, old: "x", new: null }]).length, 0);
});

test("parseReply accepts fenced JSON and reports junk", () => {
  assert.equal(parseReply('```json\n{"edits":[{"file":"A.lean","old":"a","new":"b"}]}\n```').edits.length, 1);
  assert.ok(parseReply("no json here").error);
});

test("report renders a failed tag with its unresolved goal", () => {
  const rep = {
    from: "v4.35.0", target: "v4.36.0", reached: "v4.35.0", green: false, tool: "leanbump test", started_at: "now", start_commit: "abcdef1234567", branch: "main",
    agent: { provider: "none" },
    totals: { tags_green: 0, errors_before: 2, errors_fixed_without_model: 1, changes: 1, changes_by_label: { rename: 1 }, changes_by_source: { "rename-map": 1 }, model_calls: 0, tokens_input: 0, tokens_output: 0, tokens_measured: true, wall_clock_s: 100, agent_wait_s: 0, unresolved: 1, rewrites_without_model: 1 },
    tags: [{ tag: "v4.36.0", toolchain: "leanprover/lean4:v4.36.0", status: "failed", errors_before: 2, errors_after_deterministic: 1, errors_after: 1, iterations: 0, tokens: { input: 0, output: 0 }, wall_clock_s: 100, builds: 2, commit: null, attempt_branch: "leanbump/attempt-v4.36.0", deterministic: [], notes: ["no model"],
      changes: [{ file: "A.lean", line: 3, label: "rename", by: "rename-map", reason: "a -> b" }], unresolved: [{ file: "A.lean", line: 9, col: 2, kind: "proof-failed", message: "unsolved goals", goal: "⊢ 1 = 1" }] }],
  };
  const md = renderMarkdown(rep);
  assert.match(md, /Fixed without a model \(compiler deprecations \+ rename map\): \*\*1\*\*/);
  assert.match(md, /\*\*1\*\*; 1 deprecated name\(s\) rewritten ahead of their removal/);
  assert.match(md, /⊢ 1 = 1/);
  assert.match(md, /green at \*\*v4.35.0\*\*/);
});

import { mkdtempSync, writeFileSync as wf, readFileSync as rf } from "node:fs";
import { tmpdir } from "node:os";
import { join as pj } from "node:path";
import { bumpLakefile } from "../src/lean.mjs";

test("bumpLakefile adds a rev inside the mathlib block only", () => {
  const d = mkdtempSync(pj(tmpdir(), "lb-"));
  wf(pj(d, "lakefile.toml"), 'name = "x"\n\n[[require]]\nname = "mathlib"\ngit = "https://github.com/leanprover-community/mathlib4.git"\n\n[[lean_lib]]\nname = "X"\n');
  bumpLakefile(d, "v4.36.0");
  assert.equal(rf(pj(d, "lakefile.toml"), "utf8"), 'name = "x"\n\n[[require]]\nname = "mathlib"\ngit = "https://github.com/leanprover-community/mathlib4.git"\nrev = "v4.36.0"\n\n[[lean_lib]]\nname = "X"\n');
  wf(pj(d, "lakefile.toml"), '[[require]]\nname = "mathlib"\nscope = "leanprover-community"\nrev = "v4.35.0"\n');
  bumpLakefile(d, "v4.36.0");
  assert.match(rf(pj(d, "lakefile.toml"), "utf8"), /rev = "v4.36.0"/);
});
