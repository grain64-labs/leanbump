// Lean/Lake helpers for `leanbump run`: run commands, parse `lake build` output, move the Mathlib pin.
// No dependencies beyond Node >= 18.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MATHLIB_URL = "https://github.com/leanprover-community/mathlib4";

/** Run a command; resolve {code, out, secs}. Output is stdout+stderr interleaved. Never rejects. */
export function sh(cmd, args, { cwd, timeoutSec = 0, env } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { cwd, env: env || process.env, detached: true });
    let out = "";
    let timer = null, timedOut = false;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    if (timeoutSec > 0)
      timer = setTimeout(() => {
        timedOut = true;
        out += `\nleanbump: ${cmd} ${args.join(" ")} stopped after ${timeoutSec}s\n`;
        try { process.kill(-p.pid, "SIGKILL"); } catch {}
      }, timeoutSec * 1000);
    p.on("error", (e) => { if (timer) clearTimeout(timer); resolve({ code: 127, out: out + String(e), secs: (Date.now() - t0) / 1000 }); });
    p.on("close", (code) => { if (timer) clearTimeout(timer); resolve({ code: code ?? 1, out, secs: (Date.now() - t0) / 1000, timedOut }); });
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
  return { errors, deprecations, fatal: errors.length ? null : fatal ? fatal[1] : null };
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
