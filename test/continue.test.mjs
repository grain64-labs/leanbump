// Critique M2.2 defect 2: a run stops before the next release when its budget would run out, the pull request says
// how far it got, and the next run continues from that branch instead of starting over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stopReason } from "../src/run.mjs";
import { prepare } from "../action/continue.mjs";
import { prTitle, prBody } from "../action/pr.mjs";
import { renderMarkdown } from "../src/report.mjs";

const fixture = (n) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${n}.json`, import.meta.url)), "utf8"));

test("stopReason: release cap, then time budget judged by the longest release so far", () => {
  assert.equal(stopReason({}, 5, 1e6, 1e6), null);
  assert.equal(stopReason({ maxReleases: 2 }, 1, 0, 0), null);
  assert.match(stopReason({ maxReleases: 2 }, 2, 0, 0), /release cap reached \(2 per run\)/);
  assert.equal(stopReason({ timeBudget: 240 }, 0, 0, 0), null, "never stops before the first release");
  assert.equal(stopReason({ timeBudget: 240 }, 3, 150 * 60, 60 * 60), null, "150 + 60 fits 240");
  assert.match(stopReason({ timeBudget: 240 }, 4, 200 * 60, 60 * 60), /time budget: 200 of 240 min used, and the longest release took 60 min/);
});

function stopped() {
  const r = structuredClone(fixture("report-green"));
  r.green = false; r.target = "v4.36.0"; r.stopped = { reason: "release cap reached (1 per run)", next: "v4.99.0" };
  return r;
}

test("a stopped run's PR title and body say how far it got and that the next run continues", () => {
  const r = stopped();
  assert.equal(prTitle(r), `Bump Mathlib ${r.from} → ${r.reached} of v4.36.0 (leanbump, lake build passes; the next run continues)`);
  const b = prBody(r, { commitCount: 1 });
  assert.match(b, /passes at Mathlib .*, on the way to v4\.36\.0/);
  assert.match(b, /This run stopped before v4\.99\.0 \(release cap reached \(1 per run\)\)\. The next run of this workflow continues from this branch/);
  assert.doesNotMatch(b, /errors? left; each is listed/);
  assert.match(renderMarkdown(r), /on the way to v4\.36\.0.*Run it again: it continues from/);
});

test("a continued run's PR starts at the first run's pin and counts every commit on the branch", () => {
  const r = stopped();
  r.first_from = "v4.1.0";
  assert.ok(prTitle(r).startsWith(`Bump Mathlib v4.1.0 → ${r.reached} of v4.36.0`));
  const b = prBody(r, { commitCount: 3 });
  assert.match(b, /from v4\.1\.0 to .* in 3 commits/);
  assert.match(b, new RegExp(`Earlier runs committed v4\\.1\\.0 → ${r.from.replaceAll(".", "\\.")} on this branch`));
});

const g = (dir, ...a) => { const r = spawnSync("git", a, { cwd: dir, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
function project(root) {
  const d = join(root, "proj");
  spawnSync("git", ["init", "-q", "-b", "main", d]);
  g(d, "config", "user.email", "t@t"); g(d, "config", "user.name", "t");
  writeFileSync(join(d, "lean-toolchain"), "leanprover/lean4:v4.10.0\n");
  writeFileSync(join(d, "lake-manifest.json"), JSON.stringify({ packages: [{ name: "mathlib", inputRev: "v4.10.0" }] }));
  g(d, "add", "-A"); g(d, "commit", "-qm", "base");
  const remote = join(root, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", remote]);
  return { d, remote };
}
const bumpTo = (d, v) => { writeFileSync(join(d, "lake-manifest.json"), JSON.stringify({ packages: [{ name: "mathlib", inputRev: v }] })); g(d, "commit", "-qam", `Bump Mathlib to ${v}`); };

test("continue.mjs: no branch yet → starts from the base; branch on top of the base → checks it out; base moved → starts over", async () => {
  const root = mkdtempSync(join(tmpdir(), "lbcont-"));
  try {
    const { d, remote } = project(root);
    const base = g(d, "rev-parse", "HEAD");
    let r = await prepare({ dir: d, to: "v4.13.0", remote });
    assert.equal(r.continued, false); assert.match(r.why, /no branch leanbump\/bump-v4\.13\.0 yet/);
    assert.deepEqual(JSON.parse(readFileSync(join(d, ".leanbump", "base.json"), "utf8")), { branch: "main", sha: base, from: "v4.10.0" });
    // an earlier run committed two releases and pushed them
    bumpTo(d, "v4.11.0"); bumpTo(d, "v4.12.0");
    g(d, "push", "-q", remote, "HEAD:refs/heads/leanbump/bump-v4.13.0");
    g(d, "reset", "-q", "--hard", base);
    r = await prepare({ dir: d, to: "v4.13.0", remote });
    assert.equal(r.continued, true); assert.equal(r.reached, "v4.12.0");
    assert.equal(g(d, "rev-list", "--count", `${base}..HEAD`), "2");
    assert.equal(JSON.parse(readFileSync(join(d, ".leanbump", "base.json"), "utf8")).from, "v4.10.0", "base recorded before the checkout");
    // the base branch moved on: the old branch is not continued
    g(d, "checkout", "-q", "main"); writeFileSync(join(d, "README"), "x"); g(d, "add", "-A"); g(d, "commit", "-qm", "new work");
    r = await prepare({ dir: d, to: "v4.13.0", remote });
    assert.equal(r.continued, false); assert.match(r.why, /not on top of main any more/);
    // the target comes from the newest release when no input is given
    r = await prepare({ dir: d, to: "", remote, releases: async () => ["v4.12.0", "v4.14.0"] });
    assert.equal(r.target, "v4.14.0");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
