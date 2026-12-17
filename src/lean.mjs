// Lean/Lake helpers for `leanbump run`: run commands, parse `lake build` output, move the Mathlib pin.
// No dependencies beyond Node >= 18.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MATHLIB_URL = "https://github.com/leanprover-community/mathlib4";

// A build can print more than a JS string holds (a single error message with a huge term overflowed 512 MB on
// teorth/Analysis, M3). Keep every line, but cut a line at MAX_LINE chars; past MAX_TOTAL keep only message headers
// (what parseBuild reads) and say how much was dropped.
export const MAX_LINE = 20000, MAX_TOTAL = 64 * 1024 * 1024;
const HEADER_RE = /^(error|warning|info|trace): |^[✖✔⚠ℹ] |^Build completed|^Some required|^leanbump: |Stack overflow detected|INTERNAL PANIC/;
// Past the cap only these survive, and only up to a hard cap of twice the cap: a build whose every line is a warning
// header (teorth/Analysis, M3, 16 Dec) otherwise grew the kept text without bound and ran the CLI out of heap.
const ERROR_RE = /^error: |^✖ |^Build completed|^Some required|^leanbump: |Stack overflow detected|INTERNAL PANIC/;
// V8 keeps a sliced string's whole parent alive; copy what we keep so a kept line does not pin its 64 KB chunk.
const own = (s) => Buffer.from(s, "utf8").toString("utf8");
export function boundedOutput(maxLine = MAX_LINE, maxTotal = MAX_TOTAL) {
  const parts = [];
  let size = 0, partial = "", dropped = 0, cutLines = 0;
  const keep = (line) => {
    if (line.length > maxLine) { line = line.slice(0, maxLine) + ` [leanbump: line cut, ${line.length - maxLine} more chars]`; cutLines++; }
    const over = size + line.length + 1 > maxTotal;
    if (over && !(size + line.length + 1 <= 2 * maxTotal && (HEADER_RE.test(line) && (size < maxTotal * 1.5 || ERROR_RE.test(line))))) {
      dropped += line.length + 1; return;
    }
    parts.push(own(line)); size += line.length + 1;
  };
  return {
    push(d) {
      const s = partial + String(d);
      const lines = s.split("\n");
      partial = lines.pop();
      if (partial.length > maxLine * 4) { keep(partial); partial = ""; }
      for (const l of lines) keep(l);
    },
    done() {
      let t = parts.join("\n") + (parts.length ? "\n" : "") + partial;
      if (dropped) t += `\nleanbump: output over ${maxTotal} bytes; ${dropped} bytes of lines dropped (headers kept first, then error headers only)\n`;
      return t;
    },
    get cutLines() { return cutLines; },
  };
}

/** Run a command; resolve {code, out, secs}. Output is stdout+stderr interleaved. Never rejects. */
export function sh(cmd, args, { cwd, timeoutSec = 0, env } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { cwd, env: env || process.env, detached: true });
    const cap = boundedOutput();
    p.stdout.setEncoding("utf8"); p.stderr.setEncoding("utf8");
    let timer = null, timedOut = false;
    p.stdout.on("data", (d) => cap.push(d));
    p.stderr.on("data", (d) => cap.push(d));
    if (timeoutSec > 0)
      timer = setTimeout(() => {
        timedOut = true;
        cap.push(`\nleanbump: ${cmd} ${args.join(" ")} stopped after ${timeoutSec}s\n`);
        try { process.kill(-p.pid, "SIGKILL"); } catch {}
      }, timeoutSec * 1000);
    p.on("error", (e) => { if (timer) clearTimeout(timer); resolve({ code: 127, out: cap.done() + String(e), secs: (Date.now() - t0) / 1000 }); });
    p.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? 1, out: cap.done(), secs: (Date.now() - t0) / 1000, timedOut }); });
  });
}

export async function git(cwd, ...args) {
  const r = await sh("git", ["-c", "user.name=leanbump", "-c", "user.email=leanbump@grain64.com", ...args], { cwd });
  return r;
}

const MSG_RE = /^(error|warning): (?:\.\/)*(\S+?\.lean):(\d+):(\d+): (.*)$/;
const UNK_RE = /[Uu]nknown (identifier|constant) [`']([^`']+(?:'[^`']+)*)[`']/;
const DEPR_RE = /`([^`]+)` has been deprecated(?:[:,]\s*[Uu]se `([^`]+)` instead)?/;

/** Parse `lake build` output into errors (with detail = goal state etc.) and deprecation warnings. */
export function parseBuild(text) {
  const msgs = [];
  let cur = null;
  for (const line of text.split("\n")) {
    const m = MSG_RE.exec(line);
    if (m) {
      cur = { sev: m[1], file: m[2], line: +m[3], col: +m[4], msg: m[5], detail: [] };
      msgs.push(cur);
      continue;
    }
    if (/^(error|warning|info|trace): /.test(line) || /^[✖✔⚠ℹ] /.test(line) || line.startsWith("Some required") || /^Build completed/.test(line)) {
      cur = null;
      continue;
    }
    if (cur && cur.detail.length < 60) cur.detail.push(line);
  }
  const errors = msgs.filter((m) => m.sev === "error").map((e) => {
    const u = UNK_RE.exec(e.msg);
    const kind = u ? `unknown-${u[1]}` : /type mismatch/.test(e.msg) ? "type-mismatch" : /unsolved goals|failed|linarith|omega|simp made no progress/.test(e.msg) ? "proof-failed"
      : /synthesize/.test(e.msg) ? "instance" : /Function expected|application type mismatch|too many arguments|argument/.test(e.msg) ? "signature" : "other";
    return { ...e, kind, ident: u ? u[2] : null };
  });
  const deprecations = [];
  for (const m of msgs) {
    if (m.sev !== "warning") continue;
    const d = DEPR_RE.exec(m.msg);
    if (d) deprecations.push({ file: m.file, line: m.line, col: m.col, old: d[1], new: d[2] || null });
  }
  // Lake-level failures that name no .lean position (bad manifest, missing cache, toolchain download).
  const fatal = /^error: (?!.*\.lean:\d+:\d+)(.*)$/m.exec(text);
  const crash = /(Stack overflow detected[^\n]*|INTERNAL PANIC[^\n]*)/.exec(text);
  return { errors, deprecations, fatal: errors.length ? null : crash ? `Lake crashed: ${crash[1]}` : fatal ? fatal[1] : null };
}

export function errorKey(e) { return `${e.file}:${e.line}:${e.col}:${e.msg.slice(0, 80)}`; }

/** Mathlib release tags (v4.N.0 and point releases), sorted, from the public repository. */
export async function mathlibReleases() {
  const r = await sh("git", ["ls-remote", "--tags", MATHLIB_URL]);
  if (r.code) throw new Error(`git ls-remote failed: ${r.out.slice(-400)}`);
  const tags = [...r.out.matchAll(/refs\/tags\/(v4\.\d+\.\d+)$/gm)].map((m) => m[1]);
  return [...new Set(tags)].sort(cmpTag);
}

export function cmpTag(a, b) {
  const pa = a.replace(/^v/, "").split(/[.-]/), pb = b.replace(/^v/, "").split(/[.-]/);
  for (let i = 0; i < 3; i++) if (+pa[i] !== +pb[i]) return +pa[i] - +pb[i];
  // an rc sorts below its release
  const ra = a.includes("-rc") ? +a.split("-rc")[1] : 1e9, rb = b.includes("-rc") ? +b.split("-rc")[1] : 1e9;
  return ra - rb;
}

/** The Mathlib rev a project is pinned to: manifest inputRev, else lean-toolchain version. */
export function detectPin(dir) {
  try {
    const m = JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8"));
    const pk = (m.packages || []).find((p) => p.name === "mathlib");
    if (pk && /^v4\.\d+\.\d+(-rc\d+)?$/.test(pk.inputRev || "")) return pk.inputRev;
  } catch {}
  try {
    const v = /:(v4\.\d+\.\d+(?:-rc\d+)?)\b/.exec(readFileSync(join(dir, "lean-toolchain"), "utf8"));
    if (v) return v[1];
  } catch {}
  return null;
}

/** If the manifest pins Mathlib from somewhere other than leanprover-community/mathlib4, return "<url> @ <rev>". */
export function mathlibFork(dir) {
  try {
    const m = JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8"));
    const pk = (m.packages || []).find((p) => p.name === "mathlib");
    if (pk && pk.url && !/github\.com\/leanprover-community\/mathlib4?(\.git)?\/?$/.test(pk.url)) return `${pk.url} @ ${pk.inputRev || pk.rev}`;
  } catch {}
  return null;
}

export async function toolchainAt(tag) {
  const url = `https://raw.githubusercontent.com/leanprover-community/mathlib4/${tag}/lean-toolchain`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cannot read Mathlib's lean-toolchain at ${tag}: HTTP ${res.status}`);
  return (await res.text()).trim();
}

/** Point the lakefile's mathlib requirement at `tag`. Returns the lakefile name edited. */
export function bumpLakefile(dir, tag) {
  const toml = join(dir, "lakefile.toml"), lean = join(dir, "lakefile.lean");
  if (existsSync(toml)) {
    const s = readFileSync(toml, "utf8");
    const blocks = s.split(/^(?=\[)/m);
    let hit = false;
    const out = blocks.map((b) => {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(b);
      if (!b.startsWith("[[require]]") || !name || name[1] !== "mathlib") return b;
      hit = true;
      if (/^rev\s*=/m.test(b)) return b.replace(/^rev\s*=\s*"[^"]*"/m, `rev = "${tag}"`);
      const body = b.replace(/\s+$/, "");
      return body + `\nrev = "${tag}"` + (b.slice(body.length) || "\n");
    });
    if (!hit) throw new Error("lakefile.toml has no [[require]] named mathlib");
    writeFileSync(toml, out.join(""));
    return "lakefile.toml";
  }
  if (existsSync(lean)) {
    const s = readFileSync(lean, "utf8");
    // The require statement: its first line plus the indented continuation lines that follow it.
    const m = /^require\s+"?(?:leanprover-community"?\s*\/\s*"?)?[«"]?mathlib[»"]?(?=[\s@]|$)[^\n]*(?:\n[ \t]+[^\n]*)*/m.exec(s);
    if (!m) throw new Error("lakefile.lean has no `require mathlib`");
    const st = m[0];
    let rep;
    if (/from\s+git/.test(st)) rep = st.replace(/(from\s+git\s+"[^"]+")(\s*@\s*"[^"]*")?/, `$1 @ "${tag}"`);
    else if (/@\s*(?:git\s+)?"[^"]*"/.test(st)) rep = st.replace(/@\s*(git\s+)?"[^"]*"/, `@ git "${tag}"`);
    else { const nl = st.indexOf("\n"); rep = nl < 0 ? `${st.trimEnd()} @ git "${tag}"` : `${st.slice(0, nl).trimEnd()} @ git "${tag}"${st.slice(nl)}`; }
    writeFileSync(lean, s.replace(m[0], rep));
    return "lakefile.lean";
  }
  throw new Error("no lakefile.toml or lakefile.lean in this directory");
}

/** Split a source line into code points so Lean's column numbers (code points) index it correctly. */
export function cps(line) { return Array.from(line); }

const IDCH = /[\p{L}\p{N}_'!?₀-₉ₐ-ₜᵢ-ᵪ.]/u;
/** The identifier that starts at (or contains) column `col` of `line`, with its [start, end) code-point span. */
export function identAt(line, col) {
  const c = cps(line);
  if (col >= c.length) return null;
  let s = col, e = col;
  while (s > 0 && IDCH.test(c[s - 1])) s--;
  while (e < c.length && IDCH.test(c[e])) e++;
  while (s < e && c[s] === ".") s++;
  while (e > s && c[e - 1] === ".") e--;
  if (s === e) return null;
  return { text: c.slice(s, e).join(""), start: s, end: e };
}

export function replaceSpan(line, start, end, text) {
  const c = cps(line);
  return c.slice(0, start).join("") + text + c.slice(end).join("");
}

/** Does the project own a .lean file without a `module` header? (.lake, .git and hidden dirs skipped) */
function hasNonModuleFile(dir) {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(".lean") && !(d === dir && e.name === "lakefile.lean")) {
        // a `module` header is the first command after leading comments and blank lines
        const src = readFileSync(p, "utf8").replace(/\/-[\s\S]*?-\//g, "").replace(/^\s*--.*$/gm, "");
        if (!/^\s*module\b/.test(src)) return true;
      }
    }
  }
  return false;
}

/**
 * Mathlib v4.37.0 sets `requiresModuleSystem := true`. Lake then warns for every import of Mathlib from a file without
 * a `module` header, and replays those warnings through every downstream job: on teorth/Analysis (109 files) that was
 * 12.8 GB of warnings and a Lake "Stack overflow detected" (exit 134) with zero Lean errors. Lake's own opt-out is
 * `allowNonModules` on the importing package. Add it when Mathlib requires the module system, the project has
 * non-module files and does not set it already. Returns the file edited, or null.
 */
export function allowNonModules(dir) {
  const mlDir = join(dir, ".lake", "packages", "mathlib");
  const ml = ["lakefile.lean", "lakefile.toml"].map((f) => join(mlDir, f)).find((f) => existsSync(f));
  if (!ml || !/requiresModuleSystem\s*(:=|=)\s*true/.test(readFileSync(ml, "utf8"))) return null;
  const toml = join(dir, "lakefile.toml"), lean = join(dir, "lakefile.lean");
  if (existsSync(toml)) {
    const s = readFileSync(toml, "utf8");
    if (/^\s*allowNonModules\s*=/m.test(s.split(/^\[/m)[0]) || !hasNonModuleFile(dir)) return null;
    // a top-level key must come before the first [table]
    const i = s.search(/^\[/m);
    const head = i < 0 ? s : s.slice(0, i), rest = i < 0 ? "" : s.slice(i);
    writeFileSync(toml, head.replace(/\s*$/, "") + (head.trim() ? "\n" : "") + "allowNonModules = true\n" + (rest ? "\n" + rest : ""));
    return "lakefile.toml";
  }
  if (existsSync(lean)) {
    const s = readFileSync(lean, "utf8");
    if (/\ballowNonModules\s*:=/.test(s) || !hasNonModuleFile(dir)) return null;
    const m = /^package\s+(?:«[^»]+»|"[^"]+"|[\w.']+)[ \t]*(where)?[ \t]*(?:--[^\n]*)?$/m.exec(s);
    if (!m) return null; // `package x { ... }` or an unusual form: leave it, the build log says why
    const after = s.slice(m.index + m[0].length);
    const ind = m[1] ? (/^\n([ \t]+)\S/.exec(after)?.[1] ?? "  ") : "  ";
    const head = m[1] ? m[0] : m[0].replace(/[ \t]*(--[^\n]*)?$/, (_, c) => " where" + (c ? " " + c : ""));
    writeFileSync(lean, s.slice(0, m.index) + head + `\n${ind}allowNonModules := true` + after);
    return "lakefile.lean";
  }
  return null;
}
