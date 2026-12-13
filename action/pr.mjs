#!/usr/bin/env node
// The GitHub step of the leanbump action: after `leanbump run` has committed one change per green Mathlib release,
// push the branch, upload the report (unless upload: false) and open the pull request, or update the one already open.
// With nothing to propose (no release went green) it opens or updates an issue with the same report instead.
// Pure parts (branch name, title, body) are exported for the tests; the GitHub calls take an injectable base URL.
import { readFileSync, existsSync, appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { plural, byText, modelText, summaryLine } from "../src/words.mjs";

export const BODY_CAP = 65000; // GitHub refuses bodies over 65 536 characters
export const MARKER = (target) => `<!-- leanbump:bump-${target} -->`;
const LABELS = [
  ["rename", "Renames", "a name Lean or Mathlib renamed or deprecated, rewritten to the new name"],
  ["signature", "Signature changes", "the lemma still exists but its statement or arguments changed; the call site was adapted"],
  ["reproof", "Reproofs", "the statement is unchanged but the old proof no longer goes through; it was proved again"],
];
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").replace(/`/g, "'");
const fmtS = (s) => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s || 0)} s`);

export const branchName = (rep) => `leanbump/bump-${rep.target}`;

/** "auto" (default) uploads only for public repositories; "true" always; "false" never. Unknown visibility counts as private. */
/** The event payload says whether the repo is private for push/PR/dispatch events, not for `schedule`. Then ask the API;
 * anything but an explicit `private: false` counts as private. */
export async function repoPrivate(gh, repo, fromEvent) {
  const v = String(fromEvent ?? "").trim().toLowerCase();
  if (v === "true" || v === "false") return v;
  try { const r = await gh("GET", `/repos/${repo}`); return r && r.private === false ? "false" : "true"; }
  catch { return "true"; }
}

export function shouldUpload(setting, isPrivate) {
  const s = String(setting || "auto").trim().toLowerCase();
  if (s === "false") return false;
  if (s === "true") return true;
  return String(isPrivate).trim().toLowerCase() === "false";
}

/** Where the pull request starts: an earlier run's start when this run continued its branch (action/continue.mjs). */
export const firstFrom = (rep) => rep.first_from || rep.from;

export function prTitle(rep) {
  if (rep.green) return `Bump Mathlib ${firstFrom(rep)} → ${rep.target} (leanbump, lake build passes)`;
  if (rep.stopped) return `Bump Mathlib ${firstFrom(rep)} → ${rep.reached} of ${rep.target} (leanbump, lake build passes; the next run continues)`;
  return `Bump Mathlib ${firstFrom(rep)} → ${rep.reached} (leanbump; ${rep.target} has ${plural(unresolvedCount(rep), "error")} left)`;
}

export function issueTitle(rep) {
  return `Mathlib ${rep.target}: ${plural(unresolvedCount(rep), "error")} leanbump could not fix`;
}

function unresolvedCount(rep) {
  const last = rep.tags[rep.tags.length - 1];
  return last && !last.status.startsWith("green") ? (last.errors_after ?? last.unresolved.length) : 0;
}

/** Markdown body of the PR (or issue). ctx: { runUrl, workflowUrl, hasCommits, maxRows } */
export function prBody(rep, ctx = {}) {
  for (const maxRows of [ctx.maxRows ?? 40, 15, 5, 0]) {
    const b = renderBody(rep, { ...ctx, maxRows, maxGoals: maxRows ? 8 : 2 });
    if (b.length <= BODY_CAP) return b;
  }
  return renderBody(rep, { ...ctx, maxRows: 0, maxGoals: 0 }).slice(0, BODY_CAP - 200) + "\n\n(cut to fit GitHub's limit; the run page has everything)\n";
}

function renderBody(rep, ctx) {
  const T = rep.totals;
  const greens = rep.tags.filter((t) => t.status.startsWith("green"));
  const failed = rep.tags.find((t) => !t.status.startsWith("green"));
  const noModel = !rep.agent || rep.agent.provider === "none" || rep.agent.provider == null;
  const L = [MARKER(rep.target), ""];
  const from0 = firstFrom(rep), nCommits = ctx.commitCount || greens.length;
  if (rep.green) {
    L.push(`**\`lake build\` passes at Mathlib ${rep.target}.** This moves the project from ${from0} to ${rep.target} in ${nCommits === 1 ? "one commit" : `${nCommits} commits, one per Mathlib release; each commit builds on its own`}.`);
  } else if (rep.stopped) {
    L.push(`**\`lake build\` passes at Mathlib ${rep.reached}, on the way to ${rep.target}.** This moves the project from ${from0} to ${rep.reached} in ${nCommits === 1 ? "one commit" : `${nCommits} commits, one per Mathlib release; each commit builds on its own`}. This run stopped before ${rep.stopped.next} (${rep.stopped.reason}). The next run of this workflow continues from this branch and updates this pull request; you can also merge it now.`);
  } else if (greens.length || nCommits) {
    L.push(`**\`lake build\` passes at Mathlib ${rep.reached}, not yet at ${rep.target}.** This moves the project from ${from0} to ${rep.reached} in ${plural(nCommits, "green commit")}. At ${failed.tag}, ${plural(failed.errors_after ?? failed.unresolved.length, "error")} ${(failed.errors_after ?? failed.unresolved.length) === 1 ? "is" : "are"} left; each is listed below with its goal state.`);
  } else {
    L.push(`**Leanbump could not make Mathlib ${failed ? failed.tag : rep.target} build.** No release went green, so there is no commit to propose. ${failed ? `${failed.errors_after ?? failed.unresolved.length} of ${plural(failed.errors_before, "error")} left` : ""}; each is listed below with its goal state.`);
  }
  if (from0 !== rep.from) L.push("", `Earlier runs committed ${from0} → ${rep.from} on this branch; this run continued from ${rep.from}, and the table below is this run's.`);
  L.push("", summaryLine(rep), "");
  L.push(`| Mathlib release | errors at the new pin | changes without a model | errors left | commit |`);
  L.push(`|---|---|---|---|---|`);
  for (const t of rep.tags) {
    L.push(`| ${t.tag} | ${t.errors_before ?? "-"} | ${(t.changes || []).filter((c) => c.by !== "agent").length} | ${t.errors_after ?? "-"} | ${t.commit ? "`" + t.commit.slice(0, 10) + "`" : t.status.startsWith("green") ? "-" : "not committed"} |`);
  }
  L.push("");
  const changes = rep.tags.flatMap((t) => (t.commit ? t.changes.map((c) => ({ ...c, tag: t.tag })) : []));
  if (changes.length) {
    L.push(`### What changed (${changes.length})`, "");
    for (const [label, head, explain] of LABELS) {
      const cs = changes.filter((c) => c.label === label);
      if (!cs.length) continue;
      L.push(`#### ${head} (${cs.length})`, "", `_${explain}._`, "");
      L.push(`| file:line | release | by | why |`, `|---|---|---|---|`);
      for (const c of cs.slice(0, ctx.maxRows)) L.push(`| \`${esc(c.file)}:${c.line}\` | ${c.tag} | ${esc(byText(c.by))} | ${esc(c.reason).slice(0, 300)} |`);
      if (cs.length > ctx.maxRows) L.push(`| … | | | ${cs.length - ctx.maxRows} more${ctx.runUrl ? ` on the [run page](${ctx.runUrl})` : " in leanbump-report.json"} |`);
      L.push("");
    }
    const other = changes.filter((c) => !LABELS.some(([l]) => l === c.label));
    if (other.length) L.push(`Other changes: ${other.length}.`, "");
  } else if (rep.tags.some((t) => t.commit)) {
    L.push("The pins moved with no source change needed.", "");
  }
  if (failed && failed.unresolved.length) {
    L.push(`### Left to do at ${failed.tag} (${failed.unresolved.length})`, "");
    if (failed.attempt_branch && ctx.attemptPushed) L.push(`The unfinished attempt (its partial fixes) is on branch \`${failed.attempt_branch}\`.`, "");
    const maxUnres = Math.max(5, ctx.maxRows * 2);
    failed.unresolved.slice(0, maxUnres).forEach((u, i) => {
      L.push(`- \`${esc(u.file)}:${u.line}:${u.col}\` (${esc(u.kind)}): ${esc(u.message).slice(0, 400)}`);
      if (u.goal && i < ctx.maxGoals) {
        const g = u.goal.split("\n").slice(0, 30).join("\n").replace(/```/g, "'''");
        L.push(`  <details><summary>${/⊢/.test(u.goal) ? "goal state" : "what Lean says"}</summary>`, "", "  ```lean", ...g.split("\n").map((l) => "  " + l), "  ```", "  </details>");
      }
    });
    if (failed.unresolved.length > maxUnres) L.push(`- … ${failed.unresolved.length - maxUnres} more${ctx.runUrl ? ` on the [run page](${ctx.runUrl})` : " in leanbump-report.json"}`);
    if (failed.unresolved.length > ctx.maxGoals) L.push("", `Goal states beyond the first ${ctx.maxGoals}${ctx.runUrl ? ` are on the [run page](${ctx.runUrl})` : " are in leanbump-report.json"}.`);
    L.push("");
  }
  L.push("---");
  if (noModel) L.push(`No model key was set, so this run made only the fixes that need no model (compiler deprecations and the rename map). To let leanbump repair the rest, add an \`ANTHROPIC_API_KEY\` or \`OPENROUTER_API_KEY\` repository secret and pass it to the action.`, "");
  const bits = [];
  if (ctx.runUrl) bits.push(`[Run page](${ctx.runUrl})`);
  if (ctx.workflowUrl) bits.push(`[workflow run](${ctx.workflowUrl})`);
  if (!noModel) bits.push(modelText(rep.agent, T.model_calls), `${T.tokens_input}/${T.tokens_output} tokens in/out`);
  bits.push(`${fmtS(T.wall_clock_s)} of leanbump work`);
  L.push(bits.join(" · "), "");
  L.push(ctx.hasCommits === false
    ? `Opened by the [leanbump action](https://leanbump.grain64.com/docs/ci/) (${esc(rep.tool)}). Re-runs update this issue rather than opening another; once a release goes green the action opens a pull request instead.`
    : `Opened by the [leanbump action](https://leanbump.grain64.com/docs/ci/) (${esc(rep.tool)}). Every change was kept only because \`lake build\` said it helped; review the diff before merging. Re-runs update this pull request rather than opening another.`);
  return L.join("\n") + "\n";
}

// ---- GitHub calls

export function github({ api = "https://api.github.com", token, fetchImpl = fetch }) {
  return async (method, path, body) => {
    const r = await fetchImpl(api.replace(/\/$/, "") + path, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "leanbump-action", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) {
      const e = new Error(`GitHub ${method} ${path}: ${r.status} ${data && data.message ? data.message : ""}`.trim());
      e.status = r.status;
      throw e;
    }
    return data;
  };
}

/**
 * Open or update the pull request (hasCommits) or the issue (no commit). Returns { kind, number, url, action }.
 * Idempotent: the PR is found by its head branch, the issue by the hidden marker; a re-run PATCHes, never POSTs twice.
 * Older open leanbump PRs for an earlier target are closed with a pointer to the new one.
 */
export async function deliver(gh, { repo, base, rep, body, hasCommits }) {
  const branch = branchName(rep);
  if (hasCommits) {
    const open = await gh("GET", `/repos/${repo}/pulls?state=open&per_page=100`);
    const mine = open.find((p) => p.head && p.head.ref === branch && (!p.head.repo || p.head.repo.full_name === repo));
    let pr, action;
    if (mine) {
      pr = await gh("PATCH", `/repos/${repo}/pulls/${mine.number}`, { title: prTitle(rep), body });
      action = "updated";
    } else {
      pr = await gh("POST", `/repos/${repo}/pulls`, { title: prTitle(rep), head: branch, base, body, maintainer_can_modify: true });
      action = "opened";
    }
    for (const old of open.filter((p) => p.head && p.head.ref !== branch && /^leanbump\/bump-v4\./.test(p.head.ref) && (!p.head.repo || p.head.repo.full_name === repo))) {
      await gh("POST", `/repos/${repo}/issues/${old.number}/comments`, { body: `Superseded by #${pr.number} (Mathlib ${rep.target}).` });
      await gh("PATCH", `/repos/${repo}/pulls/${old.number}`, { state: "closed" });
    }
    return { kind: "pull", number: pr.number, url: pr.html_url, action };
  }
  const issues = await gh("GET", `/repos/${repo}/issues?state=open&per_page=100`);
  const mine = issues.find((i) => !i.pull_request && typeof i.body === "string" && i.body.startsWith(MARKER(rep.target)));
  const is = mine
    ? await gh("PATCH", `/repos/${repo}/issues/${mine.number}`, { title: issueTitle(rep), body })
    : await gh("POST", `/repos/${repo}/issues`, { title: issueTitle(rep), body });
  return { kind: "issue", number: is.number, url: is.html_url, action: mine ? "updated" : "opened" };
}

/** Report as uploaded: no local paths, no environment. */
export function publicReport(rep) {
  const r = JSON.parse(JSON.stringify(rep));
  delete r.project;
  return r;
}

export async function upload({ host, rep, repo, workflowUrl, internal = false, fetchImpl = fetch }) {
  const headers = { "content-type": "application/json", "user-agent": "leanbump-action" };
  // Our own end-to-end test marks its uploads so they stay out of the usage counts (tests/action-e2e.sh).
  if (internal) headers["x-holdco-internal"] = "1";
  const r = await fetchImpl(host.replace(/\/$/, "") + "/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ report: publicReport(rep), repo, workflow_run: workflowUrl || null, source: "action" }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`upload refused: ${r.status} ${data.error?.message || data.message || ""}`);
  return data.url;
}

// ---- dry run (input dry-run: true): no push, no upload, no pull request or issue

export const isDryRun = (v) => String(v ?? "").trim().toLowerCase() === "true";
export const DRY_BODY = join(".leanbump", "pr-body.md");

/** Writes the title and body the action would have used to .leanbump/pr-body.md and the job summary; touches nothing on
 * GitHub, so it runs with a read-only token. Returns 0. */
export function dryRun({ dir, rep, base0, workflowUrl, env }) {
  const count = +git(dir, "rev-list", "--count", `${base0?.sha || rep.start_commit}..HEAD`).out.trim() || 0;
  const hasCommits = count > 0;
  const kind = hasCommits ? "pull" : "issue";
  const title = hasCommits ? prTitle(rep) : issueTitle(rep);
  const body = prBody(rep, { runUrl: null, workflowUrl, hasCommits, attemptPushed: false, commitCount: count });
  mkdirSync(join(dir, ".leanbump"), { recursive: true });
  const path = join(dir, DRY_BODY);
  writeFileSync(path, `${kind === "pull" ? "Pull request" : "Issue"} (branch ${branchName(rep)}): ${title}\n\n${body}`);
  console.log(`leanbump: dry run; nothing pushed, uploaded or opened. ${plural(count, "commit")} on top of the base; the ${kind === "pull" ? "pull request" : "issue"} body is in ${path}`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `Leanbump dry run: the ${kind === "pull" ? "pull request" : "issue"} it would open.\n\n**${title}**\n\n` + body);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `url=\nkind=${kind}\nnumber=\nrun-page=\ngreen=${rep.green}\npr-body=${resolve(path)}\nreport=${resolve(join(dir, "leanbump-report.json"))}\n`);
  return 0;
}

// ---- entry point (run by action.yml)

function git(dir, ...args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

async function main() {
  const env = process.env;
  const dir = env.LEANBUMP_DIR || ".";
  const reportPath = join(dir, "leanbump-report.json");
  if (!existsSync(reportPath)) { console.log("leanbump: no report (the project is already at the target, or the run stopped early); nothing to open."); return 0; }
  const rep = JSON.parse(readFileSync(reportPath, "utf8"));
  // action/continue.mjs recorded the base; when it continued an earlier run's branch, the PR starts at that run's pin.
  let base0 = null;
  try { base0 = JSON.parse(readFileSync(join(dir, ".leanbump", "base.json"), "utf8")); } catch {}
  if (base0 && base0.from && base0.from !== rep.from) rep.first_from = base0.from;
  const repo = env.GITHUB_REPOSITORY;
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const workflowUrl = env.GITHUB_RUN_ID && repo ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : null;
  if (isDryRun(env.LEANBUMP_DRY_RUN)) return dryRun({ dir, rep, base0, workflowUrl, env });
  const token = env.LEANBUMP_GITHUB_TOKEN || env.GITHUB_TOKEN;
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and a token are needed (the action passes github.token by default)");
  let base = env.LEANBUMP_BASE || rep.branch;

  const gh = github({ api: env.GITHUB_API_URL || "https://api.github.com", token });
  let runUrl = null;
  const isPrivate = String(env.LEANBUMP_UPLOAD || "auto").trim().toLowerCase() === "auto" ? await repoPrivate(gh, repo, env.LEANBUMP_REPO_PRIVATE) : env.LEANBUMP_REPO_PRIVATE;
  if (!shouldUpload(env.LEANBUMP_UPLOAD, isPrivate)) {
    console.log("leanbump: report not uploaded (private repository or upload: false); the PR links the workflow run instead.");
  } else {
    try { runUrl = await upload({ host: env.LEANBUMP_HOST || "https://leanbump.grain64.com", rep, repo, workflowUrl, internal: env.LEANBUMP_INTERNAL === "1" }); console.log(`leanbump: run page ${runUrl}`); }
    catch (e) { console.log(`leanbump: report not uploaded (${e.message}); the PR links the workflow run instead.`); }
  }

  const count = +git(dir, "rev-list", "--count", `${base0?.sha || rep.start_commit}..HEAD`).out.trim() || 0;
  const hasCommits = count > 0;
  if (!env.LEANBUMP_BASE && base0?.branch && base0.branch !== "HEAD") base = base0.branch;
  const branch = branchName(rep);
  const remote = env.LEANBUMP_REMOTE || `${server.replace("://", `://x-access-token:${token}@`)}/${repo}.git`;
  let attemptPushed = false;
  if (hasCommits) {
    const p = git(dir, "push", "--force", remote, `HEAD:refs/heads/${branch}`);
    if (p.code) throw new Error(`git push of ${branch} failed: ${p.out.replaceAll(token, "***").slice(-600)}`);
    console.log(`leanbump: pushed ${plural(count, "commit")} to ${branch}`);
  }
  const failed = rep.tags.find((t) => !t.status.startsWith("green"));
  if (failed && failed.attempt_branch) {
    const p = git(dir, "push", "--force", remote, `refs/heads/${failed.attempt_branch}:refs/heads/${failed.attempt_branch}`);
    attemptPushed = !p.code;
  }
  const body = prBody(rep, { runUrl, workflowUrl, hasCommits, attemptPushed, commitCount: count });
  let res;
  try {
    res = await deliver(gh, { repo, base, rep, body, hasCommits });
  } catch (e) {
    if (e.status === 403 && hasCommits) throw new Error(`${e.message}\nGitHub refused to let the workflow open a pull request. In the repository's Settings → Actions → General, tick "Allow GitHub Actions to create and approve pull requests", and give the job \`permissions: contents: write, pull-requests: write\`. The branch ${branch} is pushed; you can open the PR from it by hand.`);
    throw e;
  }
  console.log(`leanbump: ${res.action} ${res.kind === "pull" ? "pull request" : "issue"} #${res.number} ${res.url}`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `Leanbump ${res.action} ${res.kind === "pull" ? "pull request" : "issue"} [#${res.number}](${res.url}).\n\n` + body);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `url=${res.url}\nkind=${res.kind}\nnumber=${res.number}\nrun-page=${runUrl || ""}\ngreen=${rep.green}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((c) => process.exit(c), (e) => { console.error(`leanbump: ${e.message}`); process.exit(1); });
}
