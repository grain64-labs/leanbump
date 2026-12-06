// Render leanbump-report.json as the Markdown a maintainer reads (and pastes into a PR body).
const fmtS = (s) => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderMarkdown(rep) {
  const T = rep.totals;
  const L = [];
  L.push(`# Leanbump report: Mathlib ${rep.from} -> ${rep.target}`);
  L.push("");
  L.push(rep.green
    ? `**Green at ${rep.target}.** \`lake build\` passes after ${T.tags_green} release step(s), one commit each.`
    : `**Not green at ${rep.target}.** The tree is green at **${rep.reached}** (last commit). The unresolved errors at the next release are listed below; the attempt is kept on its own branch.`);
  L.push("");
  L.push(`- Errors at the new pins: ${T.errors_before}. Fixed without a model (compiler deprecations + rename map): **${T.errors_fixed_without_model}**${T.rewrites_without_model ? `; ${T.rewrites_without_model} deprecated name(s) rewritten ahead of their removal` : ""}.`);
  L.push(`- Changes: ${T.changes} (${Object.entries(T.changes_by_label).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}); by source: ${Object.entries(T.changes_by_source).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}.`);
  L.push(`- Agent: ${rep.agent.provider}${rep.agent.model ? ` (${rep.agent.model})` : ""}; ${T.model_calls} model call(s); tokens ${T.tokens_input} in / ${T.tokens_output} out${T.tokens_measured ? "" : " (estimated as characters / 4 where the provider gave no count)"}.`);
  L.push(`- Wall-clock: ${fmtS(T.wall_clock_s)} of leanbump work${T.agent_wait_s ? `, plus ${fmtS(T.agent_wait_s)} waiting for handed-off model replies` : ""}. Unresolved errors: ${T.unresolved}.`);
  L.push(`- ${rep.tool}, started ${rep.started_at}, from commit ${rep.start_commit.slice(0, 10)} on ${rep.branch}.`);
  for (const t of rep.tags) {
    L.push("");
    L.push(`## ${t.tag} (${t.toolchain || "toolchain not set"}): ${t.status}`);
    L.push("");
    L.push(`| errors at new pin | after deterministic fixes | after | iterations | tokens in/out | wall-clock | builds |`);
    L.push(`|---|---|---|---|---|---|---|`);
    L.push(`| ${t.errors_before ?? "-"} | ${t.errors_after_deterministic ?? "-"} | ${t.errors_after ?? "-"} | ${t.iterations} | ${t.tokens.input}/${t.tokens.output} | ${fmtS(t.wall_clock_s)} | ${t.builds} |`);
    if (t.commit) L.push(`\nCommit: \`${t.commit.slice(0, 10)}\`.`);
    if (t.attempt_branch) L.push(`\nUnfinished attempt kept on branch \`${t.attempt_branch}\`.`);
    for (const d of t.deterministic) L.push(`- ${d.pass}: ${d.applied} rewrite(s) of ${d.candidates} candidate(s), ${d.kept ? `kept (errors ${d.errors_before} -> ${d.errors_after})` : d.applied ? "reverted (did not help)" : "nothing to apply"}.`);
    for (const n of t.notes) L.push(`- Note: ${n}`);
    if (t.changes.length) {
      L.push("", "### Changes", "", "| file:line | label | by | reason |", "|---|---|---|---|");
      for (const c of t.changes) L.push(`| ${esc(c.file)}:${c.line} | ${c.label} | ${c.by} | ${esc(c.reason)} |`);
    }
    if (t.unresolved.length) {
      L.push("", "### Unresolved", "");
      for (const u of t.unresolved) {
        L.push(`- **${esc(u.file)}:${u.line}:${u.col}** (${u.kind}): ${esc(u.message)}`);
        if (u.goal) L.push("", "  ```", ...u.goal.split("\n").slice(0, 25).map((l) => "  " + l), "  ```");
      }
    }
  }
  L.push("", "---", "Made with [leanbump](https://leanbump.grain64.com). Every change above was kept only because `lake build` said it helped; review the diff before merging.", "");
  return L.join("\n");
}
