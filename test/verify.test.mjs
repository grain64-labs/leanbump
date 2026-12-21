// The clean-clone verdict. A fake `lake` on PATH stands in for Lean: it fails unless Gen.lean exists in the
// project and the dependency Dep still says "pristine". Three fixtures: a clean tree (the fresh clone builds), a tree
// that builds only thanks to a gitignored file (the clone says no), and a tree that builds only thanks to an edited
// dependency checkout under .lake/packages (refused before any clone, the checkout survives).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { verifyClean } from "../src/verify.mjs";
import { prBody, issueTitle, verifyFailed } from "../action/pr.mjs";
import { renderMarkdown } from "../src/report.mjs";

const g = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

function project({ ignoreGen = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lb-verify-"));
  const bin = join(root, "bin"), dir = join(root, "proj");
  mkdirSync(bin); mkdirSync(dir);
  writeFileSync(join(bin, "lake"), `#!/bin/sh\n[ -f Gen.lean ] || { echo "error: A.lean:1:0: unknown module prefix 'Gen'"; exit 1; }\ngrep -q pristine .lake/packages/Dep/Dep.lean || { echo "error: A.lean:2:0: type mismatch"; exit 1; }\nexit 0\n`);
  chmodSync(join(bin, "lake"), 0o755);
  const dep = join(dir, ".lake", "packages", "Dep");
  mkdirSync(dep, { recursive: true });
  g(dep, "init", "-q"); writeFileSync(join(dep, "Dep.lean"), "-- pristine\n"); g(dep, "add", "-A"); g(dep, "commit", "-qm", "dep");
  const rev = g(dep, "rev-parse", "HEAD");
  g(dir, "init", "-q");
  writeFileSync(join(dir, ".gitignore"), ".lake/\n" + (ignoreGen ? "Gen.lean\n" : ""));
  writeFileSync(join(dir, "A.lean"), "import Gen\n");
  writeFileSync(join(dir, "Gen.lean"), "-- generated\n");
  writeFileSync(join(dir, "lake-manifest.json"), JSON.stringify({ version: 7, packages: [{ name: "Dep", type: "git", rev }] }));
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "init");
  return { dir, bin, dep };
}
async function withLake(bin, f) {
  const old = process.env.PATH; process.env.PATH = `${bin}:${old}`;
  try { return await f(); } finally { process.env.PATH = old; }
}

test("clean tree: the fresh clone builds", async () => {
  const { dir, bin, dep } = project();
  const v = await withLake(bin, () => verifyClean(dir));
  assert.equal(v.tree, "fresh-clone");
  assert.equal(v.ok, true, v.reason);
  assert.equal(v.commit, g(dir, "rev-parse", "HEAD"));
  assert.ok(existsSync(join(dep, "Dep.lean")), "the dependency checkout survives the clone's cleanup");
});

test("builds only thanks to a gitignored file: the fresh clone says no", async () => {
  const { dir, bin } = project({ ignoreGen: true });
  const wt = spawnSync("lake", [], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(wt.status, 0, "the working tree builds");
  const v = await withLake(bin, () => verifyClean(dir));
  assert.equal(v.ok, false);
  assert.match(v.reason, /fails in a fresh clone/);
  assert.equal(v.errors[0].file, "A.lean");
});

test("builds only thanks to an edited dependency (the APAP case): not green, no clone needed", async () => {
  const { dir, bin, dep } = project();
  writeFileSync(join(dep, "Dep.lean"), "-- pristine, patched by an agent\n");
  const v = await withLake(bin, () => verifyClean(dir));
  assert.equal(v.ok, false);
  assert.equal(v.edited_dependencies[0].name, "Dep");
  assert.match(v.reason, /edited dependency checkouts \(Dep: 1 changed/);
  assert.match(readFileSync(join(dep, "Dep.lean"), "utf8"), /patched/, "leanbump does not touch the user's checkout");
});

test("a failed fresh-clone verdict opens an issue, never a PR, and says why", () => {
  const rep = JSON.parse(readFileSync(new URL("./fixtures/report-green.json", import.meta.url), "utf8"));
  rep.green = false;
  rep.verify = { tree: "fresh-clone", commit: "abc1234567890", ok: false, reason: "lake build fails in a fresh clone of abc1234567", errors: [{ file: "A.lean", line: 1, col: 0, message: "unknown module prefix 'Gen'" }] };
  assert.ok(verifyFailed(rep));
  assert.match(issueTitle(rep), /not in a fresh clone/);
  const b = prBody(rep, { hasCommits: false });
  assert.match(b, /fails in a fresh clone of the result, so there is no pull request/);
  assert.match(b, /`A.lean:1:0`/);
  assert.match(renderMarkdown(rep), /Not green: `lake build` fails in a fresh clone/);
});

test("a passing verdict is stated in the PR body", () => {
  const rep = JSON.parse(readFileSync(new URL("./fixtures/report-green.json", import.meta.url), "utf8"));
  rep.verify = { tree: "fresh-clone", commit: "abc1234567890", ok: true };
  assert.match(prBody(rep), /Verified: `lake build` passes in a fresh clone of the committed tree \(`abc1234567`\)/);
});

// ---- the project's test and lint drivers
import { declaredDrivers } from "../src/verify.mjs";
import { checksLine } from "../action/pr.mjs";

test("declaredDrivers reads lakefile.toml and lakefile.lean", () => {
  const d = mkdtempSync(join(tmpdir(), "lb-drv-"));
  writeFileSync(join(d, "lakefile.toml"), 'name = "x"\ntestDriver = "Tests"\n');
  assert.deepEqual(declaredDrivers(d), ["test"]);
  const e = mkdtempSync(join(tmpdir(), "lb-drv-"));
  writeFileSync(join(e, "lakefile.lean"), "-- @[test_driver] in a comment does not count\n@[lint_driver]\nlean_exe lint where\n");
  assert.deepEqual(declaredDrivers(e), ["lint"]);
});

test("declared drivers run in the fresh clone and their outcome reaches the PR body", async () => {
  const { dir, bin } = project();
  writeFileSync(join(dir, "lakefile.toml"), 'name = "p"\ntestDriver = "T"\nlintDriver = "L"\n');
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "drivers");
  writeFileSync(join(bin, "lake"), `#!/bin/sh\ncase "$1" in test) exit 0;; lint) echo "lint: 2 problems"; exit 1;; esac\nexit 0\n`);
  const v = await withLake(bin, () => verifyClean(dir));
  assert.equal(v.ok, true);
  assert.deepEqual(v.checks.map((c) => [c.check, c.ok]), [["lake test", true], ["lake lint", false]]);
  const line = checksLine({ verify: v });
  assert.match(line, /`lake test` passes, `lake lint` \*\*fails\*\* in the fresh clone/);
  assert.match(line, /lint: 2 problems/);
  assert.match(checksLine({ verify: { tree: "fresh-clone", ok: true, checks: [] } }), /declares no test or lint driver/);
});

test("checkPackages: the first dirty file keeps its first letter", async () => {
  const { dep, dir } = project();
  writeFileSync(join(dep, "Dep.lean"), "-- edited\n");
  const { checkPackages } = await import("../src/verify.mjs");
  const [p] = await checkPackages(dir);
  assert.equal(p.pristine, false);
  assert.match(p.why, /: Dep\.lean$/);
});

test("checkPackages: an untracked .lake/ in a dependency is its own build output, not an edit", async () => {
  const { dep, dir } = project();
  mkdirSync(join(dep, ".lake", "build"), { recursive: true });
  writeFileSync(join(dep, ".lake", "build", "x.olean"), "x");
  const { checkPackages } = await import("../src/verify.mjs");
  const [p] = await checkPackages(dir);
  assert.equal(p.pristine, true, p.why);
});
