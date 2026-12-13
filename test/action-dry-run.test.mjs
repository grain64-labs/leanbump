// The action's PR step with dry-run: true. It must write the body it would have used and touch nothing on GitHub:
// no token in the environment, a GitHub API that fails the test if called, and a push remote that does not exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDryRun } from "../action/pr.mjs";

const PR = fileURLToPath(new URL("../action/pr.mjs", import.meta.url));
const fixture = (n) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${n}.json`, import.meta.url)), "utf8"));
const g = (dir, ...a) => { const r = spawnSync("git", a, { cwd: dir, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

function project(commitOnTop) {
  const d = mkdtempSync(join(tmpdir(), "lbdry-"));
  g(d, "init", "-q", "-b", "main");
  g(d, "config", "user.email", "t@example.com"); g(d, "config", "user.name", "t");
  writeFileSync(join(d, "Main.lean"), "theorem t : 1 = 1 := rfl\n");
  g(d, "add", "-A"); g(d, "commit", "-q", "-m", "start");
  const start = g(d, "rev-parse", "HEAD");
  mkdirSync(join(d, ".leanbump"));
  writeFileSync(join(d, ".leanbump", "base.json"), JSON.stringify({ branch: "main", sha: start, from: "v4.35.0" }));
  if (commitOnTop) { writeFileSync(join(d, "Main.lean"), "theorem t : 2 = 2 := rfl\n"); g(d, "commit", "-qam", "Bump Mathlib to v4.36.0"); }
  const rep = { ...fixture(commitOnTop ? "report-green" : "report-partial"), start_commit: start, branch: "main" };
  writeFileSync(join(d, "leanbump-report.json"), JSON.stringify(rep));
  return d;
}

function runPr(dir, api) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LEANBUMP_DRY_RUN: "true", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "42",
      GITHUB_API_URL: api, LEANBUMP_REMOTE: join(dir, "no-such-remote.git"), LEANBUMP_HOST: api,
      GITHUB_OUTPUT: join(dir, "out.txt"), GITHUB_STEP_SUMMARY: join(dir, "summary.md") };
    const p = spawn(process.execPath, [PR], { cwd: dir, env });
    let out = ""; p.stdout.on("data", (c) => (out += c)); p.stderr.on("data", (c) => (out += c));
    p.on("close", (code) => resolve({ code, out }));
  });
}

async function withTrap(fn) {
  const calls = [];
  const srv = createServer((req, res) => { calls.push(`${req.method} ${req.url}`); res.writeHead(500); res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`, calls); } finally { srv.close(); }
}

test("isDryRun reads only an explicit true", () => {
  assert.equal(isDryRun("true"), true); assert.equal(isDryRun(" TRUE "), true);
  for (const v of ["false", "", undefined, "1", "yes"]) assert.equal(isDryRun(v), false);
});

test("dry run with a green commit: writes the PR body, no GitHub call, no push, no token needed", async () => {
  const d = project(true);
  try {
    await withTrap(async (api, calls) => {
      const r = await runPr(d, api);
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(calls, [], "dry run called GitHub or the upload host");
      const body = readFileSync(join(d, ".leanbump", "pr-body.md"), "utf8");
      assert.match(body, /^Pull request \(branch leanbump\/bump-v4\.\d+\.0\): Bump Mathlib /);
      assert.match(body, /<!-- leanbump:bump-v4\.\d+\.0 -->/);
      assert.match(body, /actions\/runs\/42/);
      const out = readFileSync(join(d, "out.txt"), "utf8");
      assert.match(out, /^kind=pull$/m);
      assert.match(out, /^pr-body=.*\.leanbump\/pr-body\.md$/m);
      assert.match(out, /^report=.*leanbump-report\.json$/m);
      assert.match(readFileSync(join(d, "summary.md"), "utf8"), /^Leanbump dry run: the pull request it would open\./);
      assert.match(r.out, /dry run; nothing pushed, uploaded or opened\. 1 commit on top of the base/);
    });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("dry run with nothing committed: the issue it would open", async () => {
  const d = project(false);
  try {
    await withTrap(async (api, calls) => {
      const r = await runPr(d, api);
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(calls, []);
      assert.match(readFileSync(join(d, ".leanbump", "pr-body.md"), "utf8"), /^Issue \(branch /);
      assert.match(readFileSync(join(d, "out.txt"), "utf8"), /^kind=issue$/m);
    });
  } finally { rmSync(d, { recursive: true, force: true }); }
});
