// Deterministic fixes for `leanbump run`: no model.
//  1. compiler-reported deprecations: "`old` has been deprecated, use `new` instead" at file:line:col
//  2. the rename map: an "Unknown identifier `X`" whose X is a renamed or removed Mathlib name with a named replacement
// Each produces position-exact edits; the caller keeps a pass only if the build gets better.
import { identAt, replaceSpan } from "./lean.mjs";

const last = (n) => n.slice(n.lastIndexOf(".") + 1);
const ns = (n) => (n.includes(".") ? n.slice(0, n.lastIndexOf(".")) : "");

/** How the written token `tok` should read once `oldName` became `newName`; null when it cannot be told safely. */
export function rewriteToken(tok, oldName, newName) {
  if (!newName || tok === newName) return null;
  if (tok === oldName) return newName;
  if (tok === "_root_." + oldName) return "_root_." + newName;
  if (oldName.endsWith("." + tok)) {
    // written relative to an open namespace: keep it relative when the new name lives in the same prefix
    const prefix = oldName.slice(0, oldName.length - tok.length);
    return newName.startsWith(prefix) ? newName.slice(prefix.length) : newName;
  }
  if (last(tok) === last(oldName) && tok.includes(".") && ns(oldName) === ns(newName)) {
    // dot notation (`h.foo_bar`) or a partly qualified name: only the last component changed
    return tok.slice(0, tok.length - last(oldName).length) + last(newName);
  }
  return null;
}

/**
 * Turn located (file, line, col, old, new) facts into edits against `files` (path -> text).
 * Returns {edits:[{file,line,before,after,old,new}], skipped:n}. Several facts on one line apply right-to-left.
 */
export function planEdits(facts, files) {
  const byLine = new Map();
  for (const f of facts) {
    const k = `${f.file}\u0000${f.line}`;
    if (!byLine.has(k)) byLine.set(k, []);
    byLine.get(k).push(f);
  }
  const edits = [];
  let skipped = 0;
  for (const [, group] of byLine) {
    const { file, line } = group[0];
    const src = files.get(file);
    if (src == null) { skipped += group.length; continue; }
    const lines = src.split("\n");
    let text = lines[line - 1];
    if (text == null) { skipped += group.length; continue; }
    const before = text;
    const done = new Set();
    for (const f of [...group].sort((a, b) => b.col - a.col)) {
      const id = identAt(text, f.col);
      if (!id || done.has(id.start)) { skipped++; continue; }
      const rep = rewriteToken(id.text, f.old, f.new);
      if (!rep) { skipped++; continue; }
      text = replaceSpan(text, id.start, id.end, rep);
      done.add(id.start);
      edits.push({ file, line, old: f.old, new: f.new, written: id.text, rewritten: rep });
    }
    if (text !== before) {
      lines[line - 1] = text;
      files.set(file, lines.join("\n"));
    }
  }
  return { edits, skipped };
}

/** Facts from compiler deprecation warnings (only those that name a replacement). */
export function deprecationFacts(deprecations) {
  return deprecations.filter((d) => d.new).map((d) => ({ file: d.file, line: d.line, col: d.col, old: d.old, new: d.new, source: "compiler-deprecation" }));
}

/**
 * Facts from the rename map for unknown-identifier errors. `rows` are {old,new,confidence}; a written name X matches a row
 * whose old name is X or ends with ".X". Ambiguous matches (two different rewrites) are skipped.
 */
export function renameFacts(errors, rows) {
  const byLast = new Map();
  for (const r of rows) {
    if (!r.new || (r.confidence ?? 1) < 0.7) continue;
    const k = last(r.old);
    if (!byLast.has(k)) byLast.set(k, []);
    byLast.get(k).push(r);
  }
  const facts = [];
  for (const e of errors) {
    if (!e.ident || !/^unknown-/.test(e.kind)) continue;
    const cands = (byLast.get(last(e.ident)) || []).filter((r) => r.old === e.ident || r.old.endsWith("." + e.ident) || e.ident.endsWith("." + r.old));
    const outs = new Map();
    for (const r of cands) {
      const rep = rewriteToken(e.ident, r.old, r.new);
      if (rep) outs.set(rep, r);
    }
    if (outs.size !== 1) continue;
    const [r] = outs.values();
    facts.push({ file: e.file, line: e.line, col: e.col, old: r.old, new: r.new, source: "rename-map" });
  }
  return facts;
}
