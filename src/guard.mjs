// The mergeability guard. A model-returned edit is refused when a maintainer could not merge it as it stands:
//   - it touches a file outside the project's own sources: anything under .lake/ or lake-packages/ (dependency
//     checkouts, which a fresh clone fetches again, so an edit there is lost and the "green" was not real), or the pin
//     files lean-toolchain, lakefile.* and lake-manifest.json (only leanbump's mechanical pin move may change those);
//   - it adds sorry (or sorryAx, or the `stop` tactic), admit, an axiom declaration, native_decide, `decide +native`,
//     bv_decide, Lean.ofReduceBool or Lean.ofReduceNat;
//   - it adds or raises set_option maxHeartbeats / synthInstance.maxHeartbeats (0 means no limit, the highest value).
// Pure functions; src/run.mjs records every refusal and tells the model why in the next round.

export const RULES = {
  "protected-path": "edits outside the project's own sources (.lake/, lake-packages/, lean-toolchain, lakefile.*, lake-manifest.json, at any depth) are not allowed; only the pin move changes those",
  sorry: "adds sorry (or sorryAx, or the stop tactic, which closes every remaining goal with sorry)",
  admit: "adds admit",
  axiom: "adds an axiom declaration",
  native_decide: "adds native_decide, decide +native, bv_decide, ofReduceBool or ofReduceNat (it trusts the compiler, not the kernel)",
  maxHeartbeats: "adds or raises set_option maxHeartbeats",
  "synthInstance.maxHeartbeats": "adds or raises set_option synthInstance.maxHeartbeats",
};

/** True for a path the model may not edit. */
export function protectedPath(file) {
  const f = String(file ?? "").replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (/(^|\/)\.lake(\/|$)/.test(f) || /(^|\/)lake-packages(\/|$)/.test(f)) return true;
  // pin files by basename at any depth (multi-package repos), any case (case-insensitive filesystems)
  const base = f.split("/").pop().toLowerCase();
  return base === "lean-toolchain" || base === "lake-manifest.json" || /^lakefile\.[a-z]+$/.test(base);
}

// Lean comments are dropped first, so a "-- no sorry here" remark is not counted; strings are left alone (rare in proofs).
export function stripComments(s) {
  let out = "", i = 0, depth = 0;
  while (i < s.length) {
    if (s.startsWith("/-", i)) { depth++; i += 2; continue; }
    if (depth && s.startsWith("-/", i)) { depth--; i += 2; continue; }
    if (depth) { if (s[i] === "\n") out += "\n"; i++; continue; }
    if (s.startsWith("--", i)) { while (i < s.length && s[i] !== "\n") i++; continue; }
    out += s[i++];
  }
  return out;
}

const TOKENS = [
  // sorry and the sorryAx term it elaborates to (`exact sorryAx _ false` builds with the same warning)
  ["sorry", /(?<![\w.'])sorry(?![\w'])|(?<![\w'])sorryAx(?![\w'])/g],
  // the `stop` tactic: a core macro for `repeat sorry`. Any bare `stop` token outside comments counts, so combinators
  // (`all_goals stop`, `try stop`, `first | stop | simp`) are caught too. `h.stop`, `stop_lemma`, `nonstop` do not count.
  ["sorry", /(?<![\w.'])stop(?![\w'])/g],
  // metaprogram spellings of sorry: `run_tac do Lean.Elab.admitGoal …` and `Lean.Meta.mkSorry`
  ["sorry", /(?<![\w'])(?:admitGoal|mkSorry)(?![\w'])/g],
  ["admit", /(?<![\w.'])admit(?![\w'])/g],
  // native_decide and its newer spellings: `decide +native`, `native := true`, the Lean.ofReduceBool it expands to,
  // its Nat twin Lean.ofReduceNat (both core axioms that trust the compiler), and bv_decide, whose proof adds a <decl>._native.bv_decide.ax_* axiom through ofReduceBool
  ["native_decide", /(?<![\w.'])native_decide(?![\w'])|(?<![\w.'])bv_decide(?![\w'])|\+native(?![\w'])|(?<![\w'])native\s*:=\s*true(?![\w'])|(?<![\w'])(?:Lean\.)?ofReduce(?:Bool|Nat)(?![\w'])/g],
  // an axiom declaration: `axiom foo : P`. `axiom` is a reserved keyword that only starts a command, so it counts
  // anywhere (also after other code on the same line), not only at the start of a line
  ["axiom", /(?<![\w.'«])axiom[ \t]+[^\s:]/g],
];
const count = (s, re) => (s.match(re) || []).length;

/** Values of `set_option <name> N` in s (also in `set_option <name> N in`). 0 is no limit, returned as Infinity. */
export function heartbeatValues(s, name) {
  const esc = name.replace(/\./g, "\\.");
  const re = new RegExp(`set_option\\s+${esc}\\s+(\\d[\\d_]*)`, "g");
  return [...s.matchAll(re)].map((m) => { const v = Number(m[1].replace(/_/g, "")); return v === 0 ? Infinity : v; });
}

/** null when the edit may be applied, else { rule, why }. `old` and `new` are the exact-match edit's two texts. */
export function refuseEdit(file, oldText, newText) {
  if (protectedPath(file)) return { rule: "protected-path", why: RULES["protected-path"] };
  const o = stripComments(String(oldText ?? "")), n = stripComments(String(newText ?? ""));
  for (const [rule, re] of TOKENS) if (count(n, re) > count(o, re)) return { rule, why: RULES[rule] };
  for (const name of ["synthInstance.maxHeartbeats", "maxHeartbeats"]) {
    // `maxHeartbeats` must not also match the synthInstance one
    const strip = name === "maxHeartbeats" ? (s) => s.replace(/synthInstance\.maxHeartbeats/g, "") : (s) => s;
    const ov = heartbeatValues(strip(o), name), nv = heartbeatValues(strip(n), name);
    if (!nv.length) continue;
    // a new setting, or a higher one than any the old text had; lowering or removing one is fine
    if (nv.length > ov.length || Math.max(...nv) > Math.max(...ov)) return { rule: name, why: RULES[name] };
  }
  return null;
}

/** Counts by rule, for the report totals and the PR body. */
export function refusedByRule(refused) {
  return (refused || []).reduce((m, r) => ((m[r.rule] = (m[r.rule] || 0) + 1), m), {});
}

/** "3 edits (2 adds sorry, 1 protected path)" style text, or "" when nothing was refused. */
export function refusedText(refused) {
  const by = refusedByRule(refused);
  const n = (refused || []).length;
  if (!n) return "";
  const parts = Object.entries(by).map(([r, k]) => `${k} ${r === "protected-path" ? "outside the project's sources" : r === "axiom" ? "axiom" : r}`);
  return `${n} ${n === 1 ? "edit" : "edits"} (${parts.join(", ")})`;
}
