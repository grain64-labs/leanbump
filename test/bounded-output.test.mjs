// A build that prints more than a JS string holds must not crash `leanbump run` (M3, teorth/Analysis, 16 Dec:
// RangeError: Invalid string length in sh()). Output is bounded; error headers survive so parseBuild still works.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { boundedOutput, parseBuild, sh } from "../src/lean.mjs";

test("long lines are cut, headers kept past the total cap", () => {
  const b = boundedOutput(100, 1000);
  b.push("error: ./A.lean:3:2: Type mismatch\n" + "x".repeat(500) + "\n");
  for (let i = 0; i < 50; i++) b.push("y".repeat(50) + "\n");
  b.push("error: B.lean:7:1: unknown identifier `foo`\n");
  const t = b.done();
  assert.ok(t.length < 2000);
  assert.match(t, /line cut, 400 more chars/);
  assert.match(t, /bytes of lines dropped/);
  const errs = parseBuild(t).errors;
  assert.deepEqual(errs.map((e) => [e.file, e.line]), [["A.lean", 3], ["B.lean", 7]]);
});

test("a line split across chunks and multibyte text stay intact", () => {
  const b = boundedOutput();
  b.push("error: A.lean:1:0: ∃ a, IsB"); b.push("ot a\nok\n");
  assert.equal(b.done(), "error: A.lean:1:0: ∃ a, IsBot a\nok\n");
});

test("sh survives a command printing far more than the cap", async () => {
  const r = await sh("sh", ["-c", "head -c 200000000 /dev/zero | tr '\\0' 'z'; echo; echo 'error: C.lean:1:1: boom'"]);
  assert.equal(r.code, 0);
  assert.ok(r.out.length < 70 * 1024 * 1024);
  assert.equal(parseBuild(r.out).errors[0].file, "C.lean");
});

test("a flood of warning headers stays inside an 800 MB heap (the old cap needed over 1.2 GB) (Analysis OOM, 16 Dec)", () => {
  const r = spawnSync(process.execPath, ["--max-old-space-size=800", fileURLToPath(new URL("./fixtures/heap-probe.mjs", import.meta.url))], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr.slice(-500));
  const o = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.ok(o.len <= 2 * 64 * 1024 * 1024 + 1000);
  assert.deepEqual(o.err, ["C.lean"]);
});
