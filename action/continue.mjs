#!/usr/bin/env node
// The first step of the leanbump action (Critique M2.2 defect 2): a project many releases behind arrives over several
// runs. Each run stops at its time budget and opens the pull request with the releases that are green; this step makes
// the next run continue from that branch instead of starting over from the base.
//  - resolves the target (the input, else the newest Mathlib release),
//  - records the base (branch, commit, Mathlib pin) in .leanbump/base.json, which action/pr.mjs reads,
//  - when leanbump/bump-<target> exists on the remote and still sits on top of the base commit, checks it out.
// If the base moved on since (new commits on main), the branch is not continued: this run starts again from the base.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectPin, mathlibReleases } from "../src/lean.mjs";

function git(dir, ...args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  return { code: r.status, out: ((r.stdout || "") + (r.stderr || "")).trim() };
}

/** Returns { target, base, continued, reached }. Injectable remote and releases for the tests. */
export async function prepare({ dir, to, remote, releases = mathlibReleases }) {
  const target = to || (await releases()).slice(-1)[0];
  const base = { branch: git(dir, "rev-parse", "--abbrev-ref", "HEAD").out, sha: git(dir, "rev-parse", "HEAD").out, from: detectPin(dir) };
  mkdirSync(join(dir, ".leanbump"), { recursive: true });
  writeFileSync(join(dir, ".leanbump", "base.json"), JSON.stringify(base, null, 1) + "\n");
  const branch = `leanbump/bump-${target}`;
  const f = git(dir, "fetch", "-q", remote, `refs/heads/${branch}`);
  if (f.code) return { target, base, continued: false, why: `no branch ${branch} yet` };
  const tip = git(dir, "rev-parse", "FETCH_HEAD").out;
  if (tip === base.sha) return { target, base, continued: false, why: `${branch} has no commit on top of the base` };
  if (git(dir, "merge-base", "--is-ancestor", base.sha, tip).code) return { target, base, continued: false, why: `${branch} is not on top of ${base.branch} any more; starting again from ${base.branch}` };
  const c = git(dir, "checkout", "-q", "--detach", tip);
  if (c.code) return { target, base, continued: false, why: `could not check out ${branch}: ${c.out.slice(-300)}` };
  return { target, base, continued: true, reached: detectPin(dir), why: `continuing ${branch} from ${detectPin(dir)}` };
}

async function main() {
  const env = process.env;
  const dir = env.LEANBUMP_DIR || ".";
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const token = env.LEANBUMP_GITHUB_TOKEN || env.GITHUB_TOKEN || "";
  const remote = env.LEANBUMP_REMOTE || `${server.replace("://", `://x-access-token:${token}@`)}/${env.GITHUB_REPOSITORY}.git`;
  const r = await prepare({ dir, to: (env.LB_TO || "").trim(), remote });
  console.log(`leanbump: target ${r.target}; ${r.why}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `target=${r.target}\ncontinued=${r.continued}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((c) => process.exit(c), (e) => { console.error(`leanbump: ${e.message}`); process.exit(1); });
}
