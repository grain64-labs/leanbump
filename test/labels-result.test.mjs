// The action's `result` output and the leanbump / leanbump-partial labels, against a recording fake GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resultOf, applyLabels } from "../action/pr.mjs";

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));
function fakeGh({ existing = [], fail = null } = {}) {
  const calls = [], labels = new Set(existing);
  const gh = async (method, path, body) => {
    calls.push([method, path, body]);
    if (fail && path.includes(fail.path)) throw Object.assign(new Error(`GitHub ${method} ${path}: ${fail.status}`), { status: fail.status });
    if (method === "POST" && path.endsWith("/labels") && !path.includes("/issues/")) {
      if (labels.has(body.name)) throw Object.assign(new Error("exists"), { status: 422 });
      labels.add(body.name); return {};
    }
    if (method === "DELETE") throw Object.assign(new Error("not there"), { status: 404 });
    return {};
  };
  return { gh, calls, labels };
}

test("result: no-update, green, partial, failed", () => {
  assert.equal(resultOf(null, false), "no-update");
  assert.equal(resultOf(fx("report-green"), true), "green");
  assert.equal(resultOf(fx("report-partial"), true), "partial");
  assert.equal(resultOf(fx("report-partial"), false), "failed");
});

test("green PR: label leanbump created and applied, leanbump-partial removed", async () => {
  const f = fakeGh();
  const r = await applyLabels(f.gh, { repo: "o/r", number: 7, rep: fx("report-green"), hasCommits: true });
  assert.deepEqual(r.labels, ["leanbump"]);
  assert.ok(f.labels.has("leanbump"));
  assert.ok(f.calls.some(([m, p, b]) => m === "POST" && p === "/repos/o/r/issues/7/labels" && b.labels.join() === "leanbump"));
  assert.ok(f.calls.some(([m, p]) => m === "DELETE" && p === "/repos/o/r/issues/7/labels/leanbump-partial"));
});

test("partial PR: both labels; labels that already exist are fine (422)", async () => {
  const f = fakeGh({ existing: ["leanbump", "leanbump-partial"] });
  const r = await applyLabels(f.gh, { repo: "o/r", number: 8, rep: fx("report-partial"), hasCommits: true });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.labels, ["leanbump", "leanbump-partial"]);
  assert.ok(!f.calls.some(([m]) => m === "DELETE"));
});

test("a refused label call never fails the action", async () => {
  const f = fakeGh({ fail: { path: "/issues/9/labels", status: 403 } });
  const r = await applyLabels(f.gh, { repo: "o/r", number: 9, rep: fx("report-green"), hasCommits: true });
  assert.deepEqual(r.labels, []);
  assert.match(r.error, /403/);
});

test("action.yml declares the result output", () => {
  const a = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
  assert.match(a, /\n  result:\n    description: .*no-update.*green.*partial.*failed/);
  assert.match(a, /steps\.pr\.outputs\.result/);
});
