// The action's GitHub step against a mock GitHub API: branch name, PR body, request shapes, idempotent re-runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { branchName, prTitle, prBody, issueTitle, deliver, github, publicReport, upload, shouldUpload, repoPrivate, MARKER, BODY_CAP } from "../action/pr.mjs";

const fixture = (n) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${n}.json`, import.meta.url)), "utf8"));
const green = fixture("report-green");
const partial = fixture("report-partial");

function mockGitHub() {
  const st = { pulls: [], issues: [], comments: [], log: [] };
  let next = 1;
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      st.log.push({ method: req.method, path: req.url, body, auth: req.headers.authorization });
      const send = (code, data) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      const u = new URL(req.url, "http://x");
      const m = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/(pulls|issues)(?:\/(\d+))?(\/comments)?$/);
      if (!m) return send(404, { message: "Not Found" });
      const [, repo, kind, num, comments] = m;
      const list = kind === "pulls" ? st.pulls : st.issues;
      if (comments) { st.comments.push({ number: +num, body: body.body }); return send(201, { id: 1 }); }
      if (req.method === "GET") return send(200, list.filter((x) => x.state === (u.searchParams.get("state") || "open")));
      if (req.method === "POST") {
        if (kind === "pulls" && (!body.head || !body.base || !body.title)) return send(422, { message: "Validation Failed" });
        const x = { number: next++, state: "open", title: body.title, body: body.body, html_url: `https://github.com/${repo}/${kind === "pulls" ? "pull" : "issues"}/${next - 1}`, ...(kind === "pulls" ? { head: { ref: body.head, repo: { full_name: repo } }, base: { ref: body.base } } : {}) };
        list.push(x);
        return send(201, x);
      }
      if (req.method === "PATCH") {
        const x = list.find((p) => p.number === +num);
        if (!x) return send(404, { message: "Not Found" });
        Object.assign(x, body);
        return send(200, x);
      }
      send(405, {});
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ st, srv, api: `http://127.0.0.1:${srv.address().port}` })));
}

test("branch name and titles", () => {
  assert.equal(branchName(green), "leanbump/bump-v4.36.0");
  assert.match(prTitle(green), /v4\.35\.0 → v4\.36\.0.*lake build passes/);
  assert.match(prTitle(partial), /→ v4\.35\.0 .*v4\.36\.0 has 24 error/);
  assert.match(issueTitle(partial), /^Mathlib v4\.36\.0: 24 error/);
});

test("green body: marker, labelled groups, footer with run page and workflow run", () => {
  const b = prBody(green, { runUrl: "https://leanbump.grain64.com/run/abc123", workflowUrl: "https://github.com/o/r/actions/runs/9", hasCommits: true });
  assert.ok(b.startsWith(MARKER("v4.36.0")));
  assert.match(b, /lake build` passes at Mathlib v4\.36\.0/);
  assert.match(b, /#### Renames \(\d+\)/);
  assert.match(b, /#### Signature changes \(\d+\)/);
  assert.match(b, /\[Run page\]\(https:\/\/leanbump\.grain64\.com\/run\/abc123\)/);
  assert.match(b, /\[workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/9\)/);
  assert.doesNotMatch(b, /Left to do/);
  // count what was done, plain "by" words, real plurals
  assert.match(b, /changes without a model: \d+ · (changes by the model: \d+ · )?errors at the new pin: \d+ · errors left: 0/);
  assert.match(b, /\| Mathlib release \| errors at the new pin \| changes without a model \| errors left \| commit \|/);
  assert.doesNotMatch(b, /\(s\)|compiler-deprecation \||rename-map \||fixed without a model/);
});

test("partial body states what is left, with goal states", () => {
  const b = prBody(partial, { hasCommits: true });
  assert.match(b, /passes at Mathlib v4\.35\.0, not yet at v4\.36\.0/);
  assert.match(b, /### Left to do at v4\.36\.0 \(24\)/);
  assert.match(b, /<summary>goal state<\/summary>/);
  assert.match(b, /leanbump-report\.json/); // no run page: points at the local report
});

test("no model key: the body says so and how to add one", () => {
  const b = prBody({ ...green, agent: { provider: "none", model: null } }, {});
  assert.match(b, /No model key was set/);
  assert.match(b, /ANTHROPIC_API_KEY/);
});

test("body stays under GitHub's cap however large the report", () => {
  const big = JSON.parse(JSON.stringify(partial));
  const u = big.tags[big.tags.length - 1].unresolved[1];
  for (let i = 0; i < 400; i++) big.tags[big.tags.length - 1].unresolved.push({ ...u, line: i, goal: u.goal.repeat(3) });
  const t0 = big.tags[0];
  const c0 = green.tags[0].changes[0];
  for (let i = 0; i < 2000; i++) t0.changes.push({ ...c0, line: i });
  const b = prBody(big, { runUrl: "https://leanbump.grain64.com/run/x" });
  assert.ok(b.length <= BODY_CAP, `body ${b.length} chars`);
  assert.match(b, /more on the \[run page\]/);
});

test("deliver opens a PR once, then updates it on a re-run (no duplicate)", async () => {
  const { st, srv, api } = await mockGitHub();
  try {
    const gh = github({ api, token: "t0k" });
    const body = prBody(green, {});
    const a = await deliver(gh, { repo: "o/r", base: "main", rep: green, body, hasCommits: true });
    assert.deepEqual([a.kind, a.action, a.number], ["pull", "opened", 1]);
    const post = st.log.find((l) => l.method === "POST");
    assert.equal(post.path, "/repos/o/r/pulls");
    assert.deepEqual(Object.keys(post.body).sort(), ["base", "body", "head", "maintainer_can_modify", "title"]);
    assert.equal(post.body.head, "leanbump/bump-v4.36.0");
    assert.equal(post.body.base, "main");
    assert.equal(post.auth, "Bearer t0k");
    const b = await deliver(gh, { repo: "o/r", base: "main", rep: green, body: body + "x", hasCommits: true });
    assert.deepEqual([b.action, b.number], ["updated", 1]);
    assert.equal(st.pulls.length, 1);
    assert.equal(st.log.filter((l) => l.method === "POST").length, 1);
    assert.equal(st.log[st.log.length - 1].method, "PATCH");
    assert.equal(st.log[st.log.length - 1].path, "/repos/o/r/pulls/1");
    assert.ok(st.pulls[0].body.endsWith("x"));
  } finally { srv.close(); }
});

test("a newer target supersedes the older open leanbump PR", async () => {
  const { st, srv, api } = await mockGitHub();
  try {
    const gh = github({ api, token: "t" });
    const older = { ...green, target: "v4.35.0", from: "v4.34.0" };
    await deliver(gh, { repo: "o/r", base: "main", rep: older, body: prBody(older), hasCommits: true });
    st.pulls.push({ number: 50, state: "open", head: { ref: "feature/x", repo: { full_name: "o/r" } } });
    const r = await deliver(gh, { repo: "o/r", base: "main", rep: green, body: prBody(green), hasCommits: true });
    assert.equal(r.action, "opened");
    assert.equal(st.pulls.find((p) => p.number === 1).state, "closed");
    assert.equal(st.pulls.find((p) => p.number === 50).state, "open"); // not ours, untouched
    assert.deepEqual(st.comments, [{ number: 1, body: `Superseded by #${r.number} (Mathlib v4.36.0).` }]);
  } finally { srv.close(); }
});

test("nothing green: an issue instead of a PR, found again by its marker", async () => {
  const { st, srv, api } = await mockGitHub();
  try {
    const gh = github({ api, token: "t" });
    const none = { ...partial, tags: partial.tags.slice(-1).map((t) => ({ ...t })), reached: partial.from };
    const body = prBody(none, { hasCommits: false });
    assert.match(body, /No release went green/);
    const a = await deliver(gh, { repo: "o/r", base: "main", rep: none, body, hasCommits: false });
    assert.deepEqual([a.kind, a.action], ["issue", "opened"]);
    const b = await deliver(gh, { repo: "o/r", base: "main", rep: none, body, hasCommits: false });
    assert.deepEqual([b.kind, b.action, b.number], ["issue", "updated", a.number]);
    assert.equal(st.issues.length, 1);
    assert.equal(st.pulls.length, 0);
  } finally { srv.close(); }
});

test("GitHub errors carry the status (403 handled by the caller)", async () => {
  const gh = github({ api: "http://x", token: "t", fetchImpl: async () => new Response(JSON.stringify({ message: "GitHub Actions is not permitted to create or approve pull requests." }), { status: 403 }) });
  await assert.rejects(() => gh("POST", "/repos/o/r/pulls", {}), (e) => e.status === 403 && /not permitted/.test(e.message));
});

test("upload sends the report without the local path", async () => {
  let sent;
  const url = await upload({ host: "https://h", rep: green, repo: "o/r", fetchImpl: async (u, init) => { sent = { u, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ id: "abc", url: "https://h/run/abc" }), { status: 201 }); } });
  assert.equal(url, "https://h/run/abc");
  assert.equal(sent.u, "https://h/api/runs");
  assert.equal(sent.body.report.project, undefined);
  assert.equal(sent.body.repo, "o/r");
  assert.equal(publicReport(green).project, undefined);
  assert.ok(green.project); // the input is not mutated
});

test("upload auto: public uploads, private and unknown do not; explicit settings win", () => {
  assert.equal(shouldUpload(undefined, "false"), true);
  assert.equal(shouldUpload("auto", "false"), true);
  assert.equal(shouldUpload("auto", "true"), false);
  assert.equal(shouldUpload("auto", ""), false);
  assert.equal(shouldUpload("", undefined), false);
  assert.equal(shouldUpload("true", "true"), true);
  assert.equal(shouldUpload("false", "false"), false);
});

test("repoPrivate: event value wins; on schedule (no value) the API decides; an API failure counts as private", async () => {
  let calls = 0;
  const ghPublic = async (m, p) => { calls++; assert.equal(p, "/repos/o/r"); return { private: false }; };
  assert.equal(await repoPrivate(ghPublic, "o/r", "true"), "true");
  assert.equal(await repoPrivate(ghPublic, "o/r", "false"), "false");
  assert.equal(calls, 0);
  assert.equal(await repoPrivate(ghPublic, "o/r", ""), "false");
  assert.equal(await repoPrivate(async () => ({ private: true }), "o/r", undefined), "true");
  assert.equal(await repoPrivate(async () => { throw new Error("403"); }, "o/r", ""), "true");
  assert.equal(await repoPrivate(async () => ({}), "o/r", ""), "true");
});

test("upload: LEANBUMP_UPLOAD_HEADER adds one header; unset or malformed adds none; it cannot replace content-type", async () => {
  const seen = [];
  const f = async (_u, init) => { seen.push(init.headers); return new Response(JSON.stringify({ url: "https://h/run/abc" }), { status: 201 }); };
  await upload({ host: "https://h", rep: green, repo: "o/r", fetchImpl: f });
  await upload({ host: "https://h", rep: green, repo: "o/r", header: "X-Run-Tag: ci", fetchImpl: f });
  await upload({ host: "https://h", rep: green, repo: "o/r", header: "no colon here", fetchImpl: f });
  await upload({ host: "https://h", rep: green, repo: "o/r", header: "content-type: text/plain", fetchImpl: f });
  assert.deepEqual(Object.keys(seen[0]).sort(), ["content-type", "user-agent"]);
  assert.equal(seen[1]["x-run-tag"], "ci");
  assert.deepEqual(Object.keys(seen[2]).sort(), ["content-type", "user-agent"]);
  assert.equal(seen[3]["content-type"], "application/json");
});

// ---- label counts and refused edits in the body
import { labelLine, refusedLine } from "../action/pr.mjs";
import { renderMarkdown } from "../src/report.mjs";

test("PR body carries the label-count line", () => {
  const line = labelLine(green);
  assert.match(line, /^Labels: \d+ rename · \d+ signature · \d+ reproof · 0 unresolved$/);
  assert.ok(prBody(green).includes(line));
  assert.match(labelLine(partial), /· [1-9]\d* unresolved$/);
});

test("PR body says Refused: none when the guard refused nothing", () => {
  assert.match(prBody(green), /Refused: none\./);
  assert.ok(!prBody(green).includes("### Refused edits"));
});

test("PR body and report list refused edits with the reason", () => {
  const rep = JSON.parse(JSON.stringify(green));
  rep.tags[0].refused = [
    { file: ".lake/packages/AddCombi/X.lean", rule: "protected-path", why: "edits outside the project's own sources are not allowed" },
    { file: "Foo.lean", rule: "maxHeartbeats", why: "adds or raises set_option maxHeartbeats" },
  ];
  const b = prBody(rep);
  assert.match(refusedLine(rep), /\*\*Refused: 2 edits \(1 outside the project's sources, 1 maxHeartbeats\)\.\*\*/);
  assert.ok(b.includes("### Refused edits (2)"));
  assert.ok(b.includes("`.lake/packages/AddCombi/X.lean`"));
  const md = renderMarkdown(rep);
  assert.match(md, /Refused by the guard: 2 edits/);
  assert.match(md, /### Refused edits/);
});
