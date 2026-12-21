// The agent loop's model side for `leanbump run`. One stateless request per iteration: the remaining errors with their
// goal states and source context, rename-map hints, and the results of the model's own reads and Mathlib greps.
// The model answers with JSON: exact-match edits, plus optional reads/greps for the next iteration.
// Providers: ANTHROPIC_API_KEY, OPENROUTER_API_KEY, LEANBUMP_AGENT_CMD (a program and its arguments, run without
// a shell: request JSON on stdin, reply on stdout), or --agent handoff (writes the request to a file and stops; `leanbump run --resume` continues).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sh } from "./lean.mjs";

export const SYSTEM = `You repair a Lean 4 project after its Mathlib dependency was moved to a newer release.
You see the compiler errors that remain, with goal states and the surrounding source. Fix them with the smallest edits.
Reply with ONE JSON object and nothing else:
{"edits":[{"file":"path/From/Root.lean","old":"exact text currently in the file","new":"replacement","label":"rename|signature|reproof","reason":"one line: what changed in Mathlib and why this edit"}],
 "read":[{"file":"path.lean or Mathlib/Path/As/Grep/Prints.lean","start":10,"end":60}],
 "grep":["regex searched in Mathlib's sources, e.g. theorem foo_bar"],
 "notes":"optional, one line"}
Rules:
- "old" must occur exactly once in that file; include enough surrounding text to make it unique. Keep whitespace exact.
- label: rename (a name changed), signature (a lemma's arguments, implicitness or statement shape changed), reproof (a proof had to be rewritten).
- Edits that are refused (not applied, and you are told why): adding sorry (or sorryAx, or the stop tactic), admit, native_decide (or decide +native, bv_decide, Lean.ofReduceBool, Lean.ofReduceNat) or an axiom declaration; adding or raising set_option maxHeartbeats or synthInstance.maxHeartbeats; any file under .lake/ or lake-packages/ (dependencies), and lean-toolchain, lakefile.* or lake-manifest.json at any depth. Fix the project's own source files. Do not weaken a theorem's statement; if a statement must change, label it signature and say why.
- Prefer Mathlib's current names. Use grep to find a renamed lemma in Mathlib (it searches .lake/packages/mathlib/Mathlib); read a Mathlib file by the path grep prints.
- You may return reads/greps with no edits when you need more context; results arrive in the next request.
- Fix the first error of a file first: later errors in the same file are often consequences.`;

const MAX_ERRORS = 24, CTX = 10, MAX_CHARS = 60000;

/** Build the user prompt for one iteration. */
export function buildPrompt({ dir, from, to, errors, hints, extra, history }) {
  const parts = [`Mathlib moved from ${from} to ${to}. ${errors.length} error(s) remain${errors.length > MAX_ERRORS ? ` (first ${MAX_ERRORS} shown)` : ""}.`];
  const shown = errors.slice(0, MAX_ERRORS);
  const byFile = new Map();
  for (const e of shown) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  for (const [file, errs] of byFile) {
    parts.push(`\n## ${file}`);
    for (const e of errs) {
      parts.push(`error at ${e.line}:${e.col}: ${e.msg}`);
      const det = e.detail.join("\n").trim();
      if (det) parts.push(det.slice(0, 2500));
      const h = hints.get(e.ident);
      if (h && h.length) parts.push(`rename-map candidates for ${e.ident}: ${h.map((r) => `${r.old} -> ${r.new ?? "(removed, none named)"}`).join("; ")}`);
    }
    let lines = [];
    try { lines = readFileSync(join(dir, file), "utf8").split("\n"); } catch {}
    const spans = mergeSpans(errs.map((e) => [Math.max(1, e.line - CTX), Math.min(lines.length, e.line + CTX)]));
    for (const [a, b] of spans) parts.push("```lean\n" + numbered(lines, a, b) + "\n```");
  }
  if (extra.length) parts.push("\n## Results of your reads and greps\n" + extra.join("\n"));
  if (history.length) parts.push("\n## Earlier iterations\n" + history.join("\n"));
  let s = parts.join("\n");
  if (s.length > MAX_CHARS) s = s.slice(0, MAX_CHARS) + "\n[truncated]";
  return s;
}

function mergeSpans(spans) {
  spans.sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const s of spans) {
    if (out.length && s[0] <= out[out.length - 1][1] + 1) out[out.length - 1][1] = Math.max(out[out.length - 1][1], s[1]);
    else out.push([...s]);
  }
  return out;
}

export function numbered(lines, a, b) {
  const out = [];
  for (let i = a; i <= b && i <= lines.length; i++) out.push(`${String(i).padStart(5)}| ${lines[i - 1]}`);
  return out.join("\n");
}

/** Run the model's reads and greps; returns text blocks for the next prompt. */
export async function runLookups(dir, reply) {
  const out = [];
  for (const r of (reply.read || []).slice(0, 6)) {
    const p = readPath(dir, r.file);
    if (!p) { out.push(`read ${r.file}: no such file`); continue; }
    const lines = readFileSync(p, "utf8").split("\n");
    const a = Math.max(1, +r.start || 1), b = Math.min(lines.length, +r.end || a + 80, a + 200);
    out.push(`read ${r.file} ${a}-${b}:\n\`\`\`lean\n${numbered(lines, a, b)}\n\`\`\``);
  }
  const ml = join(dir, ".lake", "packages", "mathlib");
  for (const g of (reply.grep || []).slice(0, 6)) {
    if (typeof g !== "string" || !g) continue;
    const r = await sh("git", ["grep", "-n", "-E", "-e", g, "--", "Mathlib"], { cwd: ml, timeoutSec: 60 });
    const lines = r.out.split("\n").filter(Boolean);
    out.push(`grep ${JSON.stringify(g)} (${lines.length} hit${lines.length === 1 ? "" : "s"}${lines.length > 40 ? ", first 40" : ""}):\n` + lines.slice(0, 40).map((l) => l.slice(0, 300)).join("\n"));
  }
  return out;
}

/** Path for a read: a project file, or a Mathlib source path as grep prints it (Mathlib/...). Read-only. */
export function readPath(dir, file) {
  if (typeof file !== "string") return null;
  const f = file.replace(/^\.lake\/packages\/mathlib\//, "");
  const own = safePath(dir, f);
  if (own && existsSync(own)) return own;
  if (f.startsWith("Mathlib/") && !f.includes("..")) {
    const ml = join(dir, ".lake", "packages", "mathlib", f);
    if (existsSync(ml)) return ml;
  }
  return null;
}

export function safePath(dir, file) {
  if (typeof file !== "string" || !file || file.includes("..") || file.startsWith("/") || file.startsWith(".lake")) return null;
  return join(dir, file);
}

/** Pull the first JSON object out of a model reply. */
export function parseReply(text) {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fence ? fence[1] : text;
  const a = body.indexOf("{"), b = body.lastIndexOf("}");
  if (a < 0 || b < a) return { edits: [], read: [], grep: [], error: "no JSON object in the reply" };
  try {
    const o = JSON.parse(body.slice(a, b + 1));
    return { edits: Array.isArray(o.edits) ? o.edits : [], read: Array.isArray(o.read) ? o.read : [], grep: Array.isArray(o.grep) ? o.grep : [], notes: o.notes || "" };
  } catch (e) {
    return { edits: [], read: [], grep: [], error: "reply JSON did not parse: " + e.message };
  }
}

/** LEANBUMP_AGENT_CMD as a program and its arguments, split on spaces with '…' and "…" quoting. No shell runs it:
 *  pipes, redirects, $VARS and globs are passed as plain text. Wrap a pipeline in a script and name the script. */
export function splitCommand(cmd) {
  const argv = [];
  let cur = "", q = null, has = false;
  for (const ch of String(cmd)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has) { argv.push(cur); cur = ""; has = false; } continue; }
    cur += ch; has = true;
  }
  if (q) throw new Error("LEANBUMP_AGENT_CMD has an unclosed quote");
  if (has) argv.push(cur);
  if (!argv.length) throw new Error("LEANBUMP_AGENT_CMD is empty");
  return argv;
}

export function pickProvider(opt) {
  if (opt.agent === "none") return null;
  if (opt.agent === "handoff") return { name: "handoff" };
  if (process.env.LEANBUMP_AGENT_CMD) return { name: "cmd", argv: splitCommand(process.env.LEANBUMP_AGENT_CMD) };
  if (process.env.ANTHROPIC_API_KEY) return { name: "anthropic", model: opt.model || process.env.LEANBUMP_MODEL || "claude-sonnet-5-5" };
  if (process.env.OPENROUTER_API_KEY) return { name: "openrouter", model: opt.model || process.env.LEANBUMP_MODEL || "anthropic/claude-sonnet-5.5" };
  return null;
}

const est = (s) => Math.ceil(s.length / 4);

/** One model call. Returns {text, input_tokens, output_tokens, tokens_measured}. */
export async function callModel(provider, prompt) {
  if (provider.name === "anthropic") {
    const base = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: provider.model, max_tokens: 8000, system: SYSTEM, messages: [{ role: "user", content: prompt }] }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
    const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    return { text, input_tokens: j.usage?.input_tokens ?? est(SYSTEM + prompt), output_tokens: j.usage?.output_tokens ?? est(text), tokens_measured: !!j.usage };
  }
  if (provider.name === "openrouter") {
    const base = process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api";
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "x-title": "leanbump" },
      body: JSON.stringify({ model: provider.model, max_tokens: 8000, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }] }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
    const text = j.choices?.[0]?.message?.content || "";
    return { text, input_tokens: j.usage?.prompt_tokens ?? est(SYSTEM + prompt), output_tokens: j.usage?.completion_tokens ?? est(text), tokens_measured: !!j.usage };
  }
  if (provider.name === "cmd") {
    const { spawn } = await import("node:child_process");
    const text = await new Promise((resolve, reject) => {
      const [prog, ...args] = provider.argv;
      const p = spawn(prog, args, { shell: false, stdio: ["pipe", "pipe", "inherit"] });
      p.on("error", reject);
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => (code ? reject(new Error(`LEANBUMP_AGENT_CMD exited ${code}`)) : resolve(out)));
      p.stdin.end(JSON.stringify({ system: SYSTEM, prompt }));
    });
    return { text, input_tokens: est(SYSTEM + prompt), output_tokens: est(text), tokens_measured: false };
  }
  throw new Error("no model provider");
}

export const estimateTokens = est;
