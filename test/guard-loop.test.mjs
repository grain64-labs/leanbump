// A refused edit, through the agent loop's applyReply. A fake `lake` on PATH stands in for Lean: the
// build fails while A.lean still says `old_name`. Checks: the refused edit is not written, it is recorded on the release
// record with its rule, the reason reaches the model's history for the next round, and an allowed edit in the same
// reply still applies and turns the build green.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyReply } from "../src/run.mjs";

function project() {
  const dir = mkdtempSync(join(tmpdir(), "lb-guard-"));
  const bin = join(dir, "..", `bin-${dir.split("-").pop()}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "lake"), `#!/bin/sh\nif grep -q old_name A.lean; then echo "error: A.lean:2:8: Unknown identifier \\\`old_name\\\`"; exit 1; fi\nexit 0\n`);
  chmodSync(join(bin, "lake"), 0o755);
  mkdirSync(join(dir, ".leanbump"));
  mkdirSync(join(dir, ".lake", "packages", "Dep"), { recursive: true });
  writeFileSync(join(dir, ".lake", "packages", "Dep", "Dep.lean"), "theorem d : True := trivial\n");
  writeFileSync(join(dir, "A.lean"), "theorem t : True := by\n  exact old_name\n");
  writeFileSync(join(dir, "lean-toolchain"), "leanprover/lean4:v4.37.0\n");
  return { dir, bin };
}
const record = () => ({ tag: "v4.37.0", builds: 0, build_s: 0, notes: [], changes: [], refused: [], iterations: 1, _agent: { extra: [], history: [] } });
const st = { opt: { buildTimeout: 0 } };
const cur = { code: 1, errors: [{ file: "A.lean", line: 2, col: 8, kind: "unknown-identifier", ident: "old_name", msg: "Unknown identifier", detail: [] }], deprecations: [] };

async function withLake(bin, f) {
  const old = process.env.PATH; process.env.PATH = `${bin}:${old}`;
  try { return await f(); } finally { process.env.PATH = old; }
}

const CASES = [
  ["protected-path (.lake)", { file: ".lake/packages/Dep/Dep.lean", old: "trivial", new: "by trivial" }, ".lake/packages/Dep/Dep.lean"],
  ["protected-path (lean-toolchain)", { file: "lean-toolchain", old: "v4.37.0", new: "v4.36.0" }, "lean-toolchain"],
  ["sorry", { file: "A.lean", old: "exact old_name", new: "sorry" }, "A.lean"],
  ["admit", { file: "A.lean", old: "exact old_name", new: "admit" }, "A.lean"],
  ["native_decide", { file: "A.lean", old: "exact old_name", new: "native_decide" }, "A.lean"],
  ["axiom", { file: "A.lean", old: "theorem t : True := by\n  exact old_name", new: "axiom t : True" }, "A.lean"],
  ["maxHeartbeats", { file: "A.lean", old: "theorem t", new: "set_option maxHeartbeats 1000000 in\ntheorem t" }, "A.lean"],
  ["synthInstance.maxHeartbeats", { file: "A.lean", old: "theorem t", new: "set_option synthInstance.maxHeartbeats 100000 in\ntheorem t" }, "A.lean"],
];

for (const [name, edit, file] of CASES) {
  test(`refused through the loop: ${name}`, async () => {
    const { dir, bin } = project();
    const before = readFileSync(join(dir, file), "utf8");
    const rec = record();
    const r = await withLake(bin, () => applyReply(dir, st, rec, { edits: [{ ...edit, label: "reproof", reason: "x" }], read: [], grep: [] }, cur));
    assert.equal(readFileSync(join(dir, file), "utf8"), before, "the refused edit must not be written");
    assert.equal(rec.refused.length, 1);
    assert.equal(rec.refused[0].rule, name.replace(/ \(.*\)$/, ""));
    assert.equal(rec.changes.length, 0);
    assert.match(rec._agent.history.at(-1), /REFUSED/);
    assert.equal(rec.builds, 0, "a reply with only refused edits costs no build");
    assert.equal(r.stop, undefined, "the loop goes on to the next round");
  });
}

test("an allowed edit in the same reply still applies and goes green", async () => {
  const { dir, bin } = project();
  const rec = record();
  const reply = { edits: [
    { file: "A.lean", old: "theorem t", new: "set_option maxHeartbeats 0 in\ntheorem t", label: "reproof", reason: "x" },
    { file: "A.lean", old: "exact old_name", new: "trivial", label: "rename", reason: "old_name was removed" },
  ], read: [], grep: [] };
  const r = await withLake(bin, () => applyReply(dir, st, rec, reply, cur));
  assert.equal(r.cur.code, 0);
  assert.equal(rec.refused.map((x) => x.rule).join(), "maxHeartbeats");
  assert.equal(rec.changes.length, 1);
  assert.doesNotMatch(readFileSync(join(dir, "A.lean"), "utf8"), /maxHeartbeats/);
  assert.match(rec._agent.history.at(-1), /applied 1 edit.*REFUSED/);
});
