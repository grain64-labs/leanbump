// The customer's words for a leanbump report, shared by the CLI report (report.mjs), the pull request body
// (action/pr.mjs) and, through a test that compares them, the run page (api/src/runs.ts). Critique M2.2 defect 3:
// count what was done, name who did it in plain words, no raw log lines, real plurals.

/** "1 commit", "3 commits"; irregular plural as the third argument. */
export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** Who made a change, as the reader says it. */
export const BY_TEXT = { "compiler-deprecation": "compiler notice", "rename-map": "rename map", agent: "model" };
export const byText = (by) => BY_TEXT[by] ?? String(by ?? "");

const PASS_TEXT = { "compiler-deprecation": "Compiler notices", "rename-map": "Rename map" };

/** One sentence for one no-model pass of one release (replaces the raw "x rewrite(s) of y candidate(s)" log line). */
export function stepSentence(d) {
  if (d.sentence) return d.sentence;
  const who = PASS_TEXT[d.pass] ?? String(d.pass ?? "");
  if (!d.candidates) return `${who}: nothing to apply.`;
  if (!d.applied) return `${who}: ${plural(d.candidates, "candidate")} found, none matched the source.`;
  if (!d.kept) return `${who}: ${plural(d.applied, "rewrite")} tried and undone, because they did not reduce the errors.`;
  const errs = d.errors_before === d.errors_after ? `errors stayed at ${d.errors_after}` : `errors ${d.errors_before} → ${d.errors_after}`;
  return `${who}: ${plural(d.applied, "old name")} rewritten and kept (${errs}).`;
}

/** Changes made without a model in one release record (or a whole report's tags). */
export const changesWithoutModel = (tags) => tags.reduce((s, t) => s + (t.changes || []).filter((c) => c.by !== "agent").length, 0);
export const changesByModel = (tags) => tags.reduce((s, t) => s + (t.changes || []).filter((c) => c.by === "agent").length, 0);

/** The model line: none, a person relaying replies from the command line, or the named model. */
export function modelText(agent, calls) {
  const p = agent?.provider ?? null;
  if (!p || p === "none" || !calls) return "Model: none (no key set, only the fixes that need none)";
  if (p === "handoff") return `Model: run by hand from the command line, ${plural(calls, "call")}`;
  return `Model: ${agent?.model || p}, ${plural(calls, "call")}`;
}

/** The one-line summary both the run page and the PR use. */
export function summaryLine(rep) {
  const T = rep.totals;
  const parts = [`changes without a model: ${changesWithoutModel(rep.tags)}`];
  const m = changesByModel(rep.tags);
  if (m) parts.push(`changes by the model: ${m}`);
  parts.push(`errors at the new pin: ${T.errors_before}`, `errors left: ${T.unresolved}`);
  return parts.join(" · ");
}
