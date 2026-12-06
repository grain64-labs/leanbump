// Name-level matcher: finds deprecated or removed Mathlib names in Lean source. No dependencies.
// It never elaborates Lean. Comments and strings are blanked, identifiers are tokenised,
// and each token is checked against the rename-map slice for (pin, target).
export function tagIdx(tag) {
    const m = /^v4\.(\d+)\.0$/.exec(tag ?? "");
    return m ? Number(m[1]) : null;
}
/** Rows that matter for a bump from `p` to `t`: deprecated by the target and not already gone at the pin. */
export function inSpan(r, p, t) {
    if (r.first_idx > t)
        return false;
    if (r.removed && r.last_idx < p)
        return false;
    return true;
}
const isIdStart = (c) => /[\p{L}_]/u.test(c) && c !== "λ" && c !== "Π" && c !== "Σ";
const ID_REST = /[\p{L}\p{N}_'!?₀-ₜᵢ-ᵪ]/u;
/** Blank comments and string literals, keeping every newline and the length, so offsets map to lines. */
export function stripLean(src) {
    const out = new Array(src.length);
    const n = src.length;
    let i = 0;
    const blank = (from, to) => {
        for (let k = from; k < to; k++)
            out[k] = src[k] === "\n" ? "\n" : " ";
    };
    while (i < n) {
        const c = src[i];
        const d = src[i + 1];
        if (c === "-" && d === "-") {
            let j = i;
            while (j < n && src[j] !== "\n")
                j++;
            blank(i, j);
            i = j;
        }
        else if (c === "/" && d === "-") {
            let depth = 1;
            let j = i + 2;
            while (j < n && depth > 0) {
                if (src[j] === "/" && src[j + 1] === "-") {
                    depth++;
                    j += 2;
                }
                else if (src[j] === "-" && src[j + 1] === "/") {
                    depth--;
                    j += 2;
                }
                else
                    j++;
            }
            blank(i, j);
            i = j;
        }
        else if (c === '"') {
            let j = i + 1;
            while (j < n && src[j] !== '"')
                j += src[j] === "\\" ? 2 : 1;
            j = Math.min(j + 1, n);
            blank(i, j);
            i = j;
        }
        else if (c === "'" && d === '"' && src[i + 2] === "'") {
            // the char literal '"'
            blank(i, i + 3);
            i += 3;
        }
        else {
            out[i] = c;
            i++;
        }
    }
    return out.join("");
}
/** Dotted identifiers, with «quoted» segments, from comment-free text. */
export function tokens(clean) {
    const toks = [];
    const n = clean.length;
    let line = 1;
    let lineStart = 0;
    let i = 0;
    while (i < n) {
        const c = clean[i];
        if (c === "\n") {
            line++;
            lineStart = i + 1;
            i++;
            continue;
        }
        if (isIdStart(c) || c === "«") {
            const start = i;
            // an identifier is not glued onto a preceding identifier character or a number
            let j = i;
            for (;;) {
                if (clean[j] === "«") {
                    const close = clean.indexOf("»", j + 1);
                    j = close < 0 ? n : close + 1;
                }
                else {
                    while (j < n && ID_REST.test(clean[j]))
                        j++;
                }
                if (clean[j] === "." && j + 1 < n && (isIdStart(clean[j + 1]) || clean[j + 1] === "«")) {
                    j++;
                    continue;
                }
                break;
            }
            toks.push({ text: clean.slice(start, j), line, col: start - lineStart + 1, pos: start, end: j });
            i = j;
        }
        else if (/\p{N}/u.test(c)) {
            // skip numerals so `2.foo` or `0x1F` do not start identifiers
            let j = i + 1;
            while (j < n && /[\p{L}\p{N}_]/u.test(clean[j]))
                j++;
            i = j;
        }
        else
            i++;
    }
    return toks;
}
const DECL_KW = new Set([
    "theorem", "lemma", "def", "abbrev", "instance", "structure", "class", "inductive", "axiom", "opaque",
    "irreducible_def", "alias",
]);
function nsPrefixes(name) {
    const parts = name.split(".");
    const out = [];
    for (let k = parts.length; k >= 1; k--)
        out.push(parts.slice(0, k).join("."));
    return out;
}
const lastPart = (s) => {
    const k = s.lastIndexOf(".");
    return k < 0 ? s : s.slice(k + 1);
};
export function buildIndex(rows) {
    const byOld = new Map();
    const byShort = new Map();
    for (const r of rows) {
        (byOld.get(r.old) ?? byOld.set(r.old, []).get(r.old)).push(r);
        const s = lastPart(r.old);
        (byShort.get(s) ?? byShort.set(s, []).get(s)).push(r);
    }
    return { byOld, byShort, size: rows.length };
}
function toHit(file, tk, r, certainty, target) {
    return {
        file, line: tk.line, col: tk.col, token: tk.text, old: r.old, new: r.new,
        label: r.new ? "rename" : "removed", certainty, confidence: r.conf,
        module: r.module, since: r.since, breaks: r.removed && r.last_idx < target,
    };
}
/** Scan one file's text. `target` is the target minor (v4.<target>.0). */
export function scanFile(file, src, index, target) {
    if (index.size === 0)
        return [];
    const clean = stripLean(src);
    const toks = tokens(clean);
    const hits = [];
    const stack = [{ kind: "sec", name: "", opens: [] }];
    const curNs = () => stack.filter((s) => s.kind === "ns").map((s) => s.name).join(".");
    const opensNow = () => {
        const set = new Set();
        const ns = curNs();
        if (ns)
            for (const p of nsPrefixes(ns))
                set.add(p);
        for (const s of stack)
            for (const o of s.opens)
                set.add(o);
        return set;
    };
    const lines = clean.split("\n");
    let tk = 0;
    for (let li = 0; li < lines.length; li++) {
        // structure commands are read per line (they start a line in Lean files)
        const ln = lines[li];
        const m = /^\s*(?:@\[[^\]]*\]\s*)*(namespace|section|end|open|export)\b(.*)$/.exec(ln);
        if (m) {
            const kw = m[1];
            const rest = m[2].trim();
            if (kw === "namespace") {
                // a dotted `namespace A.B` is closed by one `end A.B`: remember how many scopes it pushed
                const parts = (rest.split(/\s+/)[0] ?? "").split(".").filter(Boolean);
                for (const part of parts)
                    stack.push({ kind: "ns", name: part, opens: [] });
                if (parts.length > 1)
                    stack[stack.length - 1].group = parts.length;
            }
            else if (kw === "section") {
                stack.push({ kind: "sec", name: rest.split(/\s+/)[0] ?? "", opens: [] });
            }
            else if (kw === "end") {
                const endName = rest.split(/\s+/)[0] ?? "";
                if (stack.length > 1) {
                    const top = stack[stack.length - 1];
                    if (endName && top.kind === "ns" && top.group) {
                        for (let k = 0; k < top.group; k++)
                            stack.pop();
                    }
                    else
                        stack.pop();
                }
            }
            else {
                // open / export: `open A B in`, `open scoped X`, `open A hiding x`, `open A (x y)`, `open A renaming x → y`
                let body = rest.replace(/\bscoped\b/g, " ");
                body = body.split(/\b(?:in|hiding|renaming)\b|\(|—|→/)[0];
                const names = body.split(/\s+/).filter((s) => s && /^[\p{L}_«]/u.test(s));
                stack[stack.length - 1].opens.push(...names);
            }
        }
        // tokens on this line
        while (tk < toks.length && toks[tk].line === li + 1) {
            const t = toks[tk];
            const pt = tk > 0 ? toks[tk - 1] : null;
            tk++;
            // the declaration site (`theorem foo`): previous token is a declaration keyword with only blanks between
            if (pt && DECL_KW.has(pt.text) && /^\s*$/.test(clean.slice(pt.end, t.pos)))
                continue;
            const short = lastPart(t.text);
            const cands = index.byShort.get(short);
            if (!cands)
                continue;
            const exactRows = index.byOld.get(t.text) ?? index.byOld.get(t.text.replace(/^_root_\./, ""));
            if (exactRows) {
                // a bare lowercase word (`lo`, `def`) is as likely a local variable as the deprecated name: report it as possible only
                const bare = !t.text.includes(".") && !t.text.includes("_") && t.text === t.text.toLowerCase();
                for (const r of exactRows)
                    hits.push(toHit(file, t, r, bare ? "possible" : "exact", target));
                continue;
            }
            let matched = false;
            const opens = opensNow();
            for (const r of cands) {
                if (r.old === t.text)
                    continue;
                if (r.old.endsWith("." + t.text)) {
                    const prefix = r.old.slice(0, r.old.length - t.text.length - 1);
                    if (opens.has(prefix)) {
                        // `cases`, `induction`, `lo` with the namespace open are tactics and locals far more often than the old name
                        const bareWord = !t.text.includes(".") && !t.text.includes("_") && t.text === t.text.toLowerCase();
                        hits.push(toHit(file, t, r, bareWord ? "possible" : "by-open", target));
                        matched = true;
                    }
                }
            }
            if (matched)
                continue;
            // suffix-only: `h.foo` or a bare `foo` for an old name `Ns.foo`; counted apart. Only a distinctive lemma-like name
            // (underscore, 7+ characters) with few candidates is worth a line: `rfl`, `ext`, `zero`, `def` match everything.
            if (short.includes("_") && short.length >= 7 && cands.length <= 3) {
                for (const r of cands) {
                    if (r.old !== t.text && r.old.includes("."))
                        hits.push(toHit(file, t, r, "possible", target));
                }
            }
        }
    }
    return hits.filter((h) => h.new !== h.token);
}
const DECL_RE = /^[ \t]*(?:@\[[^\]\n]*\][ \t]*)*(?:(?:private|protected|noncomputable|nonrec|unsafe|partial|local|scoped)[ \t]+)*(?:theorem|lemma|def|abbrev|instance|structure|class|inductive|axiom|opaque|irreducible_def|alias)[ \t]+([^\s:({\[⟨,]+)/gmu;
const FIELD_RE = /^[ \t]+([\p{L}_][\p{L}\p{N}_'!?₀-ₜᵢ-ᵪ]*)[ \t]*(?::=|:(?!=))/gmu;
/**
 * Short names the project declares itself: `theorem|lemma|def|abbrev|instance|... <name>` and structure/class fields written
 * `  name : T` or `  name := v` at the start of a line. A hit on such a name is the project's own, not Mathlib's deprecated one.
 * Comments and strings are blanked first. Trade-off, stated: a project that also uses Mathlib's name of the same spelling is
 * moved to the declared group too (it is listed, not rewritten): a missed rename is cheaper than rewriting a name the project owns.
 */
export function declaredNames(sources) {
    const out = new Set();
    for (const src of sources) {
        const clean = stripLean(src);
        for (const m of clean.matchAll(DECL_RE))
            out.add(lastPart(m[1].replace(/^_root_\./, "")));
        for (const m of clean.matchAll(FIELD_RE))
            out.add(m[1]);
    }
    return out;
}
/** Move hits whose short name the project declares into the `declared` group. */
export function markDeclared(hits, declared) {
    return hits.map((h) => (declared.has(lastPart(h.token)) ? { ...h, certainty: "declared" } : h));
}
export function totals(hits) {
    const t = {
        occurrences: 0, files: 0, safe_renames: 0, check_renames: 0, removed_no_alias: 0,
        will_break: 0, warn_only: 0, possible: 0, declared: 0, lines: 0,
    };
    const files = new Set();
    const lines = new Set();
    for (const h of hits) {
        if (h.certainty === "declared") {
            t.declared++;
            continue;
        }
        if (h.certainty === "possible") {
            t.possible++;
            continue;
        }
        t.occurrences++;
        files.add(h.file);
        lines.add(h.file + ":" + h.line);
        if (!h.new)
            t.removed_no_alias++;
        else if (h.confidence >= 0.8)
            t.safe_renames++;
        else
            t.check_renames++;
        if (h.breaks)
            t.will_break++;
        else
            t.warn_only++;
    }
    t.files = files.size;
    t.lines = lines.size;
    return t;
}
/** "142 occurrences in 31 files: 118 safe renames, 17 removed with no alias, ..." */
export function totalsLine(t) {
    if (t.occurrences === 0)
        return "0 occurrences";
    const parts = [];
    if (t.safe_renames)
        parts.push(`${t.safe_renames} safe ${t.safe_renames === 1 ? "rename" : "renames"}`);
    if (t.check_renames)
        parts.push(`${t.check_renames} ${t.check_renames === 1 ? "rename" : "renames"} to check`);
    if (t.removed_no_alias)
        parts.push(`${t.removed_no_alias} with no replacement named`);
    return `${t.occurrences} ${t.occurrences === 1 ? "occurrence" : "occurrences"} in ${t.files} ${t.files === 1 ? "file" : "files"}: ${parts.join(", ")}`;
}
